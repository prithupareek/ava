import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { parentPort, workerData } from "node:worker_threads";
import { FRAMES, MELS, melPicture } from "./mel";

/**
 * The part of speech that runs on a thread of its own, so the call's audio keeps flowing while
 * it works:
 *
 *   speaking   Phonon (Gradium), which gives the sound a twelfth of a second at a time as it is made
 *   finished?  Smart Turn, which judges from the sound of someone's voice whether their turn is over
 *
 * Both run as WebAssembly: they can read what they are handed and nothing else, no files and no
 * network.
 *
 *   asked with  {id, text, voice}   {id, audio}   {id, stop: true}
 *   answers     {id, piece}… {id, end: true}      {id, finished}      {id, error}
 */

const { threads, turnModel, voiceDir, voice: usual, speed } = workerData as { threads: number; turnModel?: string; voiceDir: string; voice: string; speed: number };
const say = (m: object, give: ArrayBuffer[] = []) => parentPort!.postMessage(m, give);

// ---- speaking ------------------------------------------------------------------------------

const phonon = await import("phonon-tts/raw");
await phonon.default({ module_or_path: fs.readFileSync(createRequire(import.meta.url).resolve("phonon-tts/wasm/phonon_tts_bg.wasm")) });
const read = (file: string) => fs.readFileSync(path.join(voiceDir, file));
// How long to take over the words. Measured on two voices: 0.2 makes a sentence an eighth longer, and -0.2 an eighth shorter.
const pace = Math.max(-0.4, Math.min(0.4, (1 / speed - 1) * 1.5));
const model = await phonon.Model.load(read("model.q8.gguf"), read("tokenizer.json"), read("config.json"), "q8", "en", null, pace ? [`duration_delta=${pace.toFixed(2)}`] : null, "cpu");
const voices = new Map<string, number>();
const TEMPERATURE = 0.3;
const SEED = 4242424242424242n; // the maker's own: the same words always sound the same
const stopped = new Set<number>();

async function speak(id: number, text: string, voice: string) {
  if (!voices.has(voice)) voices.set(voice, model.add_voice(read(voice)));
  model.start_generation(voices.get(voice)!, text, TEMPERATURE, SEED);
  while (model.next_chunk() !== undefined) {
    for (;;) {
      const piece = (await model.generation_step()) as Float32Array | undefined;
      if (!piece) break;
      const copy = Float32Array.from(piece);
      say({ id, piece: copy }, [copy.buffer]);
      // Let a word to stop, or a turn to judge, be heard between pieces.
      await new Promise((r) => setImmediate(r));
      if (stopped.has(id)) return model.stop_generation();
    }
  }
}

// ---- have they finished? -------------------------------------------------------------------

const ort = turnModel ? await import("onnxruntime-web") : undefined;
if (ort) ort.env.wasm.numThreads = threads;
const session = await ort?.InferenceSession.create(fs.readFileSync(turnModel!), { executionProviders: ["wasm"] });

async function finished(audio: Float32Array): Promise<number | undefined> {
  if (!ort || !session) return undefined;
  const out = await session.run({ input_features: new ort.Tensor("float32", melPicture(audio), [1, MELS, FRAMES]) });
  return Number(out[session.outputNames[0]].data[0]);
}
// The first run of each is slower than the rest; it is spent here, not on a call.
await finished(new Float32Array(16000));
await speak(0, "Hello there.", usual);

// ---- one thing said at a time, in the order asked ------------------------------------------

let speaking: Promise<unknown> = Promise.resolve();
parentPort!.on("message", (m: { id: number; text?: string; voice?: string; audio?: Float32Array; stop?: boolean }) => {
  const failed = (e: unknown) => say({ id: m.id, error: String((e as Error)?.message ?? e) });
  if (m.stop) stopped.add(m.id);
  else if (m.audio) finished(m.audio).then((p) => say({ id: m.id, finished: p }), failed);
  else {
    speaking = speaking
      .then(() => (stopped.has(m.id) ? undefined : speak(m.id, m.text!, m.voice!)))
      .then(() => say({ id: m.id, end: true }), failed)
      .finally(() => stopped.delete(m.id));
  }
});
say({ ready: true });
