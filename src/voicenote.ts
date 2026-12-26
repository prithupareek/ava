import { spawn } from "node:child_process";
import { SPEECH_RATE, sentences, speak, speechInstalled } from "./speech";

/**
 * A voice note from the assistant: its words, said on this computer in the voice it has on calls,
 * as the kind of file chats play in place (Opus in an Ogg container).
 */

/** Longer than this (some four minutes) is reading, not listening: it is sent in writing. */
const MOST = 3500;

export const canLeaveNotes = () => speechInstalled();

export async function voiceNote(text: string): Promise<{ bytes: Buffer; seconds: number }> {
  if (!speechInstalled()) throw new Error("the speech models are not on this computer");
  if (text.length > MOST) throw new Error("that is too long for a voice note");
  const said = sentences(text, true).ready;
  if (!said.length) throw new Error("there is nothing in it to say");
  const pieces: Float32Array[] = [];
  // A sentence at a time, so that a call in progress never waits for more than one of them.
  for (const s of said) {
    const { samples } = await speak(s);
    // The silence the model opens on is left out; the pause it ends on is kept.
    const first = samples.findIndex((v) => Math.abs(v) > 0.01);
    if (first >= 0) pieces.push(samples.subarray(Math.max(0, first - SPEECH_RATE * 0.02)));
  }
  if (!pieces.length) throw new Error("no sound was made");
  const pcm = Buffer.concat(pieces.map((p) => Buffer.from(p.buffer, p.byteOffset, p.byteLength)));
  return { bytes: await asOpus(pcm), seconds: Math.max(1, Math.round(pcm.length / 4 / SPEECH_RATE)) };
}

const asOpus = (pcm: Buffer) =>
  new Promise<Buffer>((resolve, reject) => {
    const ff = spawn("ffmpeg", ["-hide_banner", "-loglevel", "error", "-f", "f32le", "-ar", String(SPEECH_RATE), "-ac", "1", "-i", "pipe:0", "-c:a", "libopus", "-b:a", "40k", "-application", "voip", "-f", "ogg", "pipe:1"], { stdio: ["pipe", "pipe", "ignore"] });
    const out: Buffer[] = [];
    ff.stdout.on("data", (d) => out.push(d));
    ff.on("error", () => reject(new Error("ffmpeg is not installed on the Mac (brew install ffmpeg)")));
    ff.on("close", (code) => (code === 0 && out.length ? resolve(Buffer.concat(out)) : reject(new Error("the recording could not be made"))));
    ff.stdin.on("error", () => {});
    ff.stdin.end(pcm);
  });
