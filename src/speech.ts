import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { Worker } from "node:worker_threads";
import { config } from "./config";
import { withoutSources } from "./text";

/**
 * Speech on this computer, for phone calls: hearing (speech to text), speaking (text to
 * speech), noticing when someone starts and stops talking, and judging whether they have
 * finished. All four are open models run inside this process. No audio leaves the computer except to the phone call itself.
 *
 *   hearing    NVIDIA Parakeet TDT 0.6b v2 (English)
 *   talk/quiet Silero VAD
 *   speaking   Phonon 31M (Gradium, English)
 *   finished?  Smart Turn v3.2
 *
 * The first two are run by the sherpa-onnx library, the last two on a thread of their own
 * (speech-worker.ts).
 *
 * The models are downloaded once by `npm run voice-setup` into data/speech-models.
 */

const RELEASES = "https://github.com/k2-fsa/sherpa-onnx/releases/download";
const GRADIUM = "https://huggingface.co/gradium";

/** The voices to choose from (VOICE_NAME), the first being the one used unless another is named. Phonon has more: https://huggingface.co/gradium/phonon-voices */
export const VOICES = [
  { name: "Everly", about: "soft and relaxed", id: "vjFyp2BcCyTlUmYb", print: "958ea94da14f46dd48c7f64adac11ed2ad2aa45f7ccd165dfebab5272664402e" },
  { name: "Hadley", about: "calm, even and kind", id: "bXwrkHhURL1VFJdG", print: "a879938aa9a2df0a8220bdadef88137929f71e887bd91e7db205bd5fa11661d2" },
  { name: "Harper", about: "modern, confident, friendly", id: "4SZHfMpw-p46Ywgs", print: "6b3da6e2d796a20c51af892c482bd6509fb88267a221aff83c870843dee2a123" },
  { name: "Delia", about: "low, grounded, to the point", id: "nGzMHMPAWGaJFHOo", print: "a0c3dcb91b2247eca56536be9ae8e8becc1c807b1136c5fe101552d6a155b24a" },
  { name: "Maeve", about: "British, quick and bright", id: "6PWnV0Nq4wu7RVBT", print: "56494ee67d533ad227ff0dfd0b1c13ff5aa91f1ad6e596e66c2986ba3005e844" },
  { name: "Preston", about: "male, steady and clear", id: "qIxlZ7Ei8KvWlyQH", print: "6e04b84d3ae8751b22bca0a4f63936f9cb648f4f2182b2d0788071ea1c0b68a1" },
];
const voiceFile = (v: (typeof VOICES)[number]) => `phonon-31m-en/${v.id}.safetensors`;
/** The voice of this name, or the usual one. */
export const voiceNamed = (name = config.voiceName) => VOICES.find((v) => v.name.toLowerCase() === name?.toLowerCase()) ?? VOICES[0];

// `prints` are the SHA-256 fingerprints of the files each download must yield. They were taken
// (2026-12-07) from the copies this assistant has been running on, so a download that has been
// swapped or damaged is refused. When the publisher releases a new version, the fingerprint
// here has to be brought up to date together with the address.
// One marked `extra` makes calls better but is not needed for them: without it, speech still runs here.
export const MODELS: Array<{ name: string; url: string; file: string; mb: number; extra?: boolean; prints: Record<string, string> }> = [
  { name: "the voice detector", url: `${RELEASES}/asr-models/silero_vad.onnx`, file: "silero_vad.onnx", mb: 1, prints: { "silero_vad.onnx": "9e2449e1087496d8d4caba907f23e0bd3f78d91fa552479bb9c23ac09cbb1fd6" } },
  {
    name: "hearing (Parakeet)",
    url: `${RELEASES}/asr-models/sherpa-onnx-nemo-parakeet-tdt-0.6b-v2-int8.tar.bz2`,
    file: "sherpa-onnx-nemo-parakeet-tdt-0.6b-v2-int8/encoder.int8.onnx",
    mb: 480,
    prints: {
      "sherpa-onnx-nemo-parakeet-tdt-0.6b-v2-int8/encoder.int8.onnx": "92a10bd9c23936ea0566c29f963bc57c2a5df4261b6a8921c39abea66557ca8b",
      "sherpa-onnx-nemo-parakeet-tdt-0.6b-v2-int8/decoder.int8.onnx": "4d097bae3bac5c96018d5293ba39f1b657296102b142affda40378f38b020f41",
      "sherpa-onnx-nemo-parakeet-tdt-0.6b-v2-int8/joiner.int8.onnx": "77a29f3e5ac7d37074e0af465391b80f314015d5b97f0f90c6c7767f1d56f428",
    },
  },
  ...Object.entries({
    "model.q8.gguf": "a7d9aad2cd6dc66473f24a08bc6d2939030ef4d751ef82349361fbef3272dbae",
    "config.json": "b5d0f88353638370d94035b7d73d7d6577c0554d78f8d7ecfd40490aae39ae85",
    "tokenizer.json": "691a00068fa7b989f2f3e5ae5daa2d1a5bb319f2d5360deafcfb19a8bb6e7936",
  }).map(([file, print]) => ({ name: `speaking (Phonon, ${file})`, url: `${GRADIUM}/phonon-31m-en/resolve/a924866d9e6e2ad91fc3c797d3ef28587f021026/${file}`, file: `phonon-31m-en/${file}`, mb: file.endsWith("gguf") ? 65 : 1, prints: { [`phonon-31m-en/${file}`]: print } })),
  ...VOICES.map((v) => ({ name: `the voice ${v.name}`, url: `${GRADIUM}/phonon-voices/resolve/6eb682034a8b7ddf8b0cc14664975b93f1bcb403/voices/${v.id}.safetensors`, file: voiceFile(v), mb: 1, prints: { [voiceFile(v)]: v.print } })),
  {
    name: "turn-taking (Smart Turn)",
    url: "https://huggingface.co/pipecat-ai/smart-turn-v3/resolve/f766f81d3cfdf7737ac64aad813d91bbfd56bf93/smart-turn-v3.2-cpu.onnx",
    file: "smart-turn-v3.2-cpu.onnx",
    mb: 9,
    extra: true,
    prints: { "smart-turn-v3.2-cpu.onnx": "2bb026316b14a660486a75b1733cd3fbab8c2fd0314dc9af7be49f8cca967e4f" },
  },
];

/** The files of one model whose fingerprint is not the expected one (or that are missing), by name. */
export function modelMismatches(dir: string, m: (typeof MODELS)[number]): string[] {
  const bad: string[] = [];
  for (const [file, want] of Object.entries(m.prints)) {
    try {
      const hash = crypto.createHash("sha256");
      const fd = fs.openSync(path.join(dir, file), "r");
      try {
        const chunk = Buffer.alloc(1 << 20);
        for (let n = fs.readSync(fd, chunk, 0, chunk.length, null); n > 0; n = fs.readSync(fd, chunk, 0, chunk.length, null)) hash.update(chunk.subarray(0, n));
      } finally {
        fs.closeSync(fd);
      }
      if (hash.digest("hex") !== want) bad.push(file);
    } catch {
      bad.push(file);
    }
  }
  return bad;
}

export const speechDir = () => config.speechDir;
const has = (m: (typeof MODELS)[number]) => fs.existsSync(path.join(speechDir(), m.file));
/** Whether calls can be heard and spoken on this computer. */
export const speechInstalled = () => MODELS.every((m) => m.extra || has(m));
const TURN_MODEL = MODELS.find((m) => m.extra)!;
export const judgesTurns = () => has(TURN_MODEL);
/** The models `npm run voice-setup` has still to download. */
export const modelsMissing = () => MODELS.filter((m) => !has(m));

export const HEAR_RATE = 16000;
export const PHONE_RATE = 8000;

interface Engines {
  sherpa: any;
  asr: any;
}
let engines: Promise<Engines> | undefined;

/** Load the models (a few seconds, once). Later calls return the same ones. */
export function loadSpeech(): Promise<Engines> {
  return (engines ??= (async () => {
    if (!speechInstalled()) throw new Error("the speech models are not downloaded yet. Run: npm run voice-setup");
    const sherpa = createRequire(import.meta.url)("sherpa-onnx-node");
    const dir = speechDir();
    const threads = Math.max(1, Math.min(4, os.cpus().length - 1));
    const p = path.join(dir, "sherpa-onnx-nemo-parakeet-tdt-0.6b-v2-int8");
    const t0 = Date.now();
    const asr = new sherpa.OfflineRecognizer({
      featConfig: { sampleRate: HEAR_RATE, featureDim: 80 },
      modelConfig: {
        transducer: { encoder: path.join(p, "encoder.int8.onnx"), decoder: path.join(p, "decoder.int8.onnx"), joiner: path.join(p, "joiner.int8.onnx") },
        tokens: path.join(p, "tokens.txt"),
        numThreads: threads,
        provider: "cpu",
        modelType: "nemo_transducer",
      },
    });
    await helper();
    console.log(`[speech] models loaded in ${Date.now() - t0} ms`);
    return { sherpa, asr };
  })().catch((e) => {
    engines = undefined;
    throw e;
  }));
}

// ---- the thread that speaks and judges turns ------------------------------------------------

/** The rate the voice is made at. */
export const SPEECH_RATE = 24000;
type Answer = { id?: number; ready?: boolean; piece?: Float32Array; end?: boolean; finished?: number; error?: string };
interface Helper {
  /** Ask for something; `on` gets every answer to it, and an error if the thread ends first. Returns its number. */
  ask: (what: object, on: (a: Answer) => void) => number;
  stop: (id: number) => void;
}
let thread: Promise<Helper> | undefined;

/** Start the thread, once. If it ever ends, the next thing asked of it starts another. */
function helper(): Promise<Helper> {
  return (thread ??= new Promise<Helper>((resolve, reject) => {
    const turnModel = path.join(speechDir(), TURN_MODEL.file);
    const worker = new Worker(new URL("./speech-worker.ts", import.meta.url), {
      workerData: { threads: Math.max(1, Math.min(4, os.cpus().length - 1)), voiceDir: path.join(speechDir(), "phonon-31m-en"), voice: `${voiceNamed().id}.safetensors`, speed: config.voiceSpeed, turnModel: has(TURN_MODEL) ? turnModel : undefined },
    });
    // It must not keep the program running by itself.
    worker.unref();
    const waiting = new Map<number, (a: Answer) => void>();
    let n = 0;
    let gone = false;
    const fail = (e: Error) => {
      if (gone) return;
      gone = true;
      thread = undefined;
      console.error("[speech] the speaking thread ended:", e.message);
      for (const on of waiting.values()) on({ error: e.message });
      waiting.clear();
      reject(e);
    };
    worker.on("error", fail);
    worker.on("exit", (code) => fail(new Error(`it stopped (${code})`)));
    worker.on("message", (a: Answer) => {
      if (a.ready) {
        return resolve({
          ask: (what, on) => {
            waiting.set(++n, on);
            worker.postMessage({ ...what, id: n });
            return n;
          },
          stop: (id) => worker.postMessage({ id, stop: true }),
        });
      }
      const on = waiting.get(a.id!);
      if (!a.piece) waiting.delete(a.id!);
      on?.(a);
    });
  }));
}

/**
 * Text to audio, handed over piece by piece as it is made (the first within a few hundredths of
 * a second), at `SPEECH_RATE`. Resolves when all of it has been handed over, or once `cancelled`
 * says it is no longer wanted.
 */
export async function speakInPieces(text: string, onPiece: (samples: Float32Array) => void, o: { voice?: string; cancelled?: () => boolean } = {}): Promise<void> {
  const h = await helper();
  if (o.cancelled?.()) return;
  await new Promise<void>((resolve, reject) => {
    let over = false;
    const id = h.ask({ text, voice: `${voiceNamed(o.voice).id}.safetensors` }, (a) => {
      if (a.error) return reject(new Error(a.error));
      if (a.piece && !over && o.cancelled?.()) {
        over = true;
        h.stop(id);
        return resolve();
      }
      if (a.piece && !over) onPiece(a.piece);
      if (a.end) resolve();
    });
  });
}

/** Text to audio, whole. Returns samples at `rate`. */
export async function speak(text: string, o: { voice?: string } = {}): Promise<{ samples: Float32Array; rate: number }> {
  const pieces: Float32Array[] = [];
  await speakInPieces(text, (p) => pieces.push(p), o);
  const samples = new Float32Array(pieces.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of pieces) {
    samples.set(p, at);
    at += p.length;
  }
  return { samples, rate: SPEECH_RATE };
}

/** The same, piece by piece as a phone carries it, or `clear`, as it is made; with the silence the model opens on left out. */
export async function speakToPhone(text: string, onPiece: (bytes: Buffer) => void, o: { voice?: string; cancelled?: () => boolean; clear?: boolean } = {}): Promise<void> {
  const down = o.clear ? undefined : await resampler(SPEECH_RATE, PHONE_RATE);
  let started = false;
  await speakInPieces(
    text,
    (piece) => {
      if (!started) {
        const first = piece.findIndex((v) => Math.abs(v) > 0.01);
        if (first < 0) return;
        started = true;
        piece = piece.subarray(Math.max(0, first - SPEECH_RATE * 0.02));
      }
      const bytes = down ? toPhone(down(piece)) : toPcm(piece);
      if (bytes.length) onPiece(bytes);
    },
    o,
  );
}

// ---- hearing ----------------------------------------------------------------------------------

// One at a time: the model uses every core it is given.
let hearing: Promise<unknown> = Promise.resolve();

/** Audio (16 kHz) to text. */
export async function transcribe(samples: Float32Array): Promise<string> {
  const { asr } = await loadSpeech();
  const job = async () => {
    // A clip that starts and ends hard against the speech is heard badly; a little quiet on
    // each side fixes that.
    const PAD = HEAR_RATE * 0.3;
    const padded = new Float32Array(samples.length + 2 * PAD);
    padded.set(samples, PAD);
    const stream = asr.createStream();
    stream.acceptWaveform({ samples: padded, sampleRate: HEAR_RATE });
    const result = await asr.decodeAsync(stream);
    return String(result.text ?? "").trim();
  };
  const next = hearing.then(job, job);
  hearing = next.catch(() => {});
  return next;
}

// ---- have they finished, by the sound of it? ---------------------------------------------------

/**
 * How likely it is, 0 to 1, that someone has finished their turn, by how they sound: `audio` is
 * the turn so far (16 kHz), of which the last eight seconds count. Undefined when it cannot be
 * judged, or not soon enough to be of use.
 */
export async function soundsFinished(audio: Float32Array): Promise<number | undefined> {
  if (!has(TURN_MODEL)) return undefined;
  const h = await helper().catch(() => undefined);
  return new Promise((resolve) => {
    if (!h) return resolve(undefined);
    const timer = setTimeout(() => resolve(undefined), 1000);
    h.ask({ audio }, (a) => (clearTimeout(timer), resolve(a.finished)));
  });
}

/**
 * Splits a stream of 16 kHz audio into stretches of speech. `start` fires when someone begins
 * talking, `stop` and then `speech` (with the audio) once they have been quiet for
 * VAD_SILENCE_MS. That is only a breath, not the end of their turn: deciding when they have
 * finished is left to the caller, which can look at what was said.
 */
export const VAD_SILENCE_MS = 250;
export async function listener(on: { start: () => void; stop?: () => void; speech: (samples: Float32Array) => void }) {
  const { sherpa } = await loadSpeech();
  const WINDOW = 512;
  const vad = new sherpa.Vad(
    {
      sileroVad: { model: path.join(speechDir(), "silero_vad.onnx"), threshold: 0.5, minSpeechDuration: 0.2, minSilenceDuration: VAD_SILENCE_MS / 1000, maxSpeechDuration: 30, windowSize: WINDOW },
      sampleRate: HEAR_RATE,
      numThreads: 1,
      provider: "cpu",
      debug: false,
    },
    60,
  );
  let pending = new Float32Array(0);
  let talking = false;
  // The detector only notices speech a moment after it starts, so what it hands over is
  // missing the first sounds of the first word. Recent audio is kept so each stretch can be
  // given back with a lead-in.
  const KEEP = HEAR_RATE * 40;
  const LEAD = HEAR_RATE * 0.65;
  let recent = new Float32Array(0);
  /** How much audio has gone by, and where the last stretch of speech ended, in samples. */
  let heard = 0;
  let endedAt = 0;
  return {
    /** Where a turn that has just been noticed began: a moment ago, with its lead-in. */
    began: () => Math.max(0, heard - LEAD),
    /** Everything heard since that point, up to the last eight seconds of it. */
    since: (from: number) => Float32Array.from(recent.subarray(Math.max(0, recent.length - Math.min(heard - from, HEAR_RATE * 8)))),
    /** Feed the next piece of audio, any length. */
    push(samples: Float32Array) {
      const joined = new Float32Array(pending.length + samples.length);
      joined.set(pending);
      joined.set(samples, pending.length);
      let i = 0;
      for (; i + WINDOW <= joined.length; i += WINDOW) {
        const piece = joined.subarray(i, i + WINDOW);
        vad.acceptWaveform(piece);
        const grown = new Float32Array(Math.min(KEEP, recent.length + WINDOW));
        grown.set(recent.subarray(recent.length + WINDOW - grown.length));
        grown.set(piece, grown.length - WINDOW);
        recent = grown;
        heard += WINDOW;
        const now = Boolean(vad.isDetected());
        if (now && !talking) on.start();
        if (!now && talking) on.stop?.();
        talking = now;
        while (!vad.isEmpty()) {
          // Copy before releasing it: the detector reuses that memory.
          const found = vad.front(false).samples as Float32Array;
          // The stretch ended one pause ago; take it from the kept audio with the pause after it and
          // its lead-in, which stops where the stretch before it ended so that no word is given twice.
          const whole = Math.round(found.length + (VAD_SILENCE_MS / 1000) * HEAR_RATE);
          const want = Math.min(recent.length, Math.max(whole, Math.min(whole + LEAD, heard - endedAt)));
          endedAt = heard;
          const samples = want > found.length ? Float32Array.from(recent.subarray(recent.length - want)) : Float32Array.from(found);
          vad.pop();
          on.speech(samples);
        }
      }
      pending = joined.slice(i);
    },
  };
}

// ---- phone audio ---------------------------------------------------------------------
// A phone line carries 8 kHz audio, one byte per sample, in "mu-law" form (G.711).

const DECODE = new Float32Array(256);
for (let i = 0; i < 256; i++) {
  const u = ~i & 0xff;
  const magnitude = (((u & 0x0f) << 3) + 0x84) << ((u & 0x70) >> 4);
  DECODE[i] = (u & 0x80 ? 0x84 - magnitude : magnitude - 0x84) / 32768;
}

export function fromPhone(bytes: Uint8Array): Float32Array {
  const out = new Float32Array(bytes.length);
  for (let i = 0; i < bytes.length; i++) out[i] = DECODE[bytes[i]];
  return out;
}

export function toPhone(samples: Float32Array): Buffer {
  const out = Buffer.alloc(samples.length);
  for (let i = 0; i < samples.length; i++) {
    let s = Math.round(Math.max(-1, Math.min(1, samples[i])) * 32767);
    const sign = s < 0 ? 0x80 : 0;
    if (s < 0) s = -s;
    s = Math.min(s, 32635) + 0x84;
    let exponent = 7;
    for (let mask = 0x4000; (s & mask) === 0 && exponent > 0; mask >>= 1) exponent--;
    out[i] = ~(sign | (exponent << 4) | ((s >> (exponent + 3)) & 0x0f)) & 0xff;
  }
  return out;
}

/** Sound as whole numbers of two bytes, the lower one first: what the app sends and is sent. */
export function toPcm(samples: Float32Array): Buffer {
  const out = Buffer.alloc(samples.length * 2);
  for (let i = 0; i < samples.length; i++) out.writeInt16LE(Math.round(Math.max(-1, Math.min(1, samples[i])) * 32767), i * 2);
  return out;
}
export function fromPcm(bytes: Buffer): Float32Array {
  const out = new Float32Array(bytes.length >> 1);
  for (let i = 0; i < out.length; i++) out[i] = bytes.readInt16LE(i * 2) / 32768;
  return out;
}

/** Change the sample rate of one whole piece of audio. */
export async function resample(samples: Float32Array, from: number, to: number): Promise<Float32Array> {
  if (from === to) return samples;
  const { sherpa } = await loadSpeech();
  return new sherpa.LinearResampler(from, to).flush(samples);
}

/** Change the sample rate of audio that arrives in pieces, without clicks where the pieces join. */
export async function resampler(from: number, to: number): Promise<(piece: Float32Array) => Float32Array> {
  const { sherpa } = await loadSpeech();
  const r = new sherpa.LinearResampler(from, to);
  return (piece) => r.resample(piece);
}

// ---- text for speaking ------------------------------------------------------------------

/** Remove what should not be read aloud: markdown marks, links, source lists, emoji. */
export function speakable(text: string): string {
  return withoutSources(text)
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/\(?https?:\/\/\S+\)?/g, " ")
    .replace(/[*_`#>|~]+/g, "")
    .replace(/^\s*[-•]\s+/gm, "")
    .replace(/[\p{Extended_Pictographic}\uFE0F]/gu, "")
    .replace(/\s+/g, " ")
    .trim();
}

// ---- has the caller finished? ---------------------------------------------------------------

// Words a sentence does not end on. Stopping on one of these means the thought is still coming.
const TRAILING = new Set(
  "and but so or because cause um uh er like the a an to of my is are was were that with for i if when then which who in on at just also plus well actually basically about from we they he she it's i'm we're you're they're would could should can will its their our your this these those as than by into not really very maybe while until though although since been being have has had do does did am".split(" "),
);

/**
 * Whether what was said sounds like a finished thought, so a short pause after it can be taken
 * as the end of their turn. When it does not ("and then I, um"), the caller waits longer.
 */
export function seemsFinished(text: string): boolean {
  const t = text.trim();
  const words = t.toLowerCase().match(/[a-z0-9']+/g) ?? [];
  if (!words.length) return false;
  if (TRAILING.has(words.at(-1)!)) return false;
  if (/(?:[,;:\u2013\u2014-]|\.\.\.|\u2026)$/.test(t)) return false;
  if (/[.?!]["')]?$/.test(t)) return true;
  // The recogniser punctuates finished sentences. Without it, only a short answer ("yes", "no thanks") counts.
  return words.length <= 4;
}

/** Small noises a listener makes that are not a request to speak. */
export const isBackchannel = (text: string) => /^(?:m+-?h+m+|mhm+|uh[- ]?huh|h+m+|yeah|right|got it|i see)$/i.test(text.replace(/[^\p{L}\p{N}' -]/gu, "").trim());

/** Whether `heard` is mostly the assistant's own recent words coming back through the microphone. */
export function isEcho(heard: string, said: string[]): boolean {
  const words = heard.toLowerCase().match(/[a-z0-9']+/g) ?? [];
  if (words.length < 3) return false;
  const own = new Set(said.join(" ").toLowerCase().match(/[a-z0-9']+/g) ?? []);
  return words.filter((w) => own.has(w)).length / words.length >= 0.7;
}

/**
 * Cut a growing piece of text into sentences that are ready to speak. Returns the sentences
 * and whatever is left over (an unfinished sentence).
 */
export function sentences(buffer: string, flush = false): { ready: string[]; rest: string } {
  const ready: string[] = [];
  let rest = buffer;
  for (;;) {
    // A sentence end is . ! ? or a line break, followed by a space. "3.5" and "e.g." style dots inside words are left alone.
    const m = rest.match(/^([\s\S]*?(?:[.!?]["')\]]?(?=\s)|\n+))\s*/);
    if (!m) break;
    const piece = m[1];
    // Very short pieces ("Sure.", "1.") are kept with what follows so the voice does not stutter.
    if (speakable(piece).length < 12) {
      const next = rest.slice(m[0].length).match(/^([\s\S]*?(?:[.!?]["')\]]?(?=\s)|\n+))\s*/);
      if (!next) break;
      ready.push(piece + " " + next[1]);
      rest = rest.slice(m[0].length + next[0].length);
      continue;
    }
    ready.push(piece);
    rest = rest.slice(m[0].length);
  }
  if (flush && rest.trim()) {
    ready.push(rest);
    rest = "";
  }
  return { ready: ready.map(speakable).filter(Boolean), rest };
}
