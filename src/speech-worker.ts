import fs from "node:fs";
import { parentPort, workerData } from "node:worker_threads";
import { FRAMES, MELS, melPicture } from "./mel";

/**
 * The part of speech that runs on a thread of its own, so the call's audio keeps flowing while
 * it works: judging from the sound of someone's voice whether they have finished their turn
 * (Smart Turn, an open model that listens to the last eight seconds). The model runs as
 * WebAssembly: it can read what it is handed and nothing else, no files and no network.
 *
 * Asked with {id, audio}; answers {id, finished} with how likely it is, 0 to 1.
 */

const ort = await import("onnxruntime-web");
ort.env.wasm.numThreads = workerData.threads;
const session = await ort.InferenceSession.create(fs.readFileSync(workerData.turnModel), { executionProviders: ["wasm"] });

async function finished(audio: Float32Array): Promise<number> {
  const out = await session.run({ input_features: new ort.Tensor("float32", melPicture(audio), [1, MELS, FRAMES]) });
  return Number(out[session.outputNames[0]].data[0]);
}

// The first run is slower than the rest; it is spent here, not on a call.
await finished(new Float32Array(16000));

parentPort!.on("message", (msg: { id: number; audio: Float32Array }) => {
  finished(msg.audio).then(
    (p) => parentPort!.postMessage({ id: msg.id, finished: p }),
    (e) => parentPort!.postMessage({ id: msg.id, error: String((e as Error).message ?? e) }),
  );
});
parentPort!.postMessage({ ready: true });
