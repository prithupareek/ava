// Talk to the assistant out loud from this Mac: your microphone and speakers in place of a
// phone call. The assistant must already be running (npm start).
//
//   npm run talk                   with speakers: it does not listen while it is speaking
//   npm run talk -- --headphones   with headphones: you can talk over it, as on a call
//
// Needs ffmpeg and ffplay (brew install ffmpeg). The first time, macOS asks whether your
// terminal may use the microphone. Ctrl+C ends the conversation.
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { WebSocket } from "ws";
import { config } from "./config";

const headphones = process.argv.includes("--headphones");
let where: { port: number; token: string };
try {
  where = JSON.parse(fs.readFileSync(path.join(config.dataDir, "local-voice.json"), "utf8"));
} catch {
  console.error("The assistant is not running, or phone calls are not set up. Start it with npm start, then try again.");
  process.exit(1);
}

const ws = new WebSocket(`ws://127.0.0.1:${where.port}/local/${where.token}`);
const RATE = 8000;
const FRAME = 160; // 20 ms, as a phone line sends it

// ---- speaking: what the assistant says goes to the speakers ------------------------------
let player: ReturnType<typeof spawn> | undefined;
let playUntil = 0;
const startPlayer = () => {
  player = spawn("ffplay", ["-loglevel", "quiet", "-nodisp", "-fflags", "nobuffer", "-flags", "low_delay", "-probesize", "32", "-analyzeduration", "0", "-f", "mulaw", "-ar", String(RATE), "-ch_layout", "mono", "-i", "pipe:0"], { stdio: ["pipe", "ignore", "ignore"] });
  player.on("error", () => (console.error("ffplay is not installed. Run: brew install ffmpeg"), process.exit(1)));
  player.stdin!.on("error", () => {});
};
startPlayer();

ws.on("message", (raw) => {
  const m = JSON.parse(raw.toString());
  if (m.event === "media") {
    const bytes = Buffer.from(m.media.payload, "base64");
    player?.stdin!.write(bytes);
    playUntil = Math.max(Date.now(), playUntil) + (bytes.length / RATE) * 1000;
  } else if (m.event === "mark") {
    // Tell the assistant when those words have actually been heard.
    setTimeout(() => ws.readyState === WebSocket.OPEN && ws.send(JSON.stringify({ event: "mark", streamSid: "local", mark: m.mark })), Math.max(0, playUntil - Date.now()));
  } else if (m.event === "clear") {
    // It was talked over: stop mid-word.
    player?.kill();
    playUntil = 0;
    startPlayer();
  }
});

// ---- listening: the microphone goes to the assistant ----------------------------------------
ws.on("open", () => {
  ws.send(JSON.stringify({ event: "connected" }));
  ws.send(JSON.stringify({ event: "start", streamSid: "local", start: { streamSid: "local", customParameters: { direction: "local" } } }));
  const mic = spawn("ffmpeg", ["-hide_banner", "-loglevel", "error", "-f", "avfoundation", "-i", ":default", "-ac", "1", "-ar", String(RATE), "-f", "mulaw", "pipe:1"], { stdio: ["ignore", "pipe", "pipe"] });
  mic.on("error", () => (console.error("ffmpeg is not installed. Run: brew install ffmpeg"), process.exit(1)));
  let err = "";
  mic.stderr!.on("data", (d) => (err += d));
  mic.on("close", (code) => {
    if (code) console.error(`The microphone could not be opened. ${/permission|denied|not authorized/i.test(err) ? "Allow your terminal to use the microphone in System Settings > Privacy & Security > Microphone." : err.trim().split("\n").at(-1) ?? ""}`);
    process.exit(code ?? 0);
  });
  let rest = Buffer.alloc(0);
  const silence = Buffer.alloc(FRAME, 0xff).toString("base64");
  mic.stdout!.on("data", (d: Buffer) => {
    rest = Buffer.concat([rest, d]);
    while (rest.length >= FRAME) {
      const frame = rest.subarray(0, FRAME);
      rest = rest.subarray(FRAME);
      // Through speakers the microphone hears the assistant too, so it is closed while it speaks.
      const muted = !headphones && Date.now() < playUntil + 300;
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ event: "media", streamSid: "local", media: { track: "inbound", payload: muted ? silence : frame.toString("base64") } }));
    }
  });
  console.log(`Talking with ${config.assistantName}. ${headphones ? "You can talk over it." : "It listens when it is not speaking (use --headphones to be able to talk over it)."} Ctrl+C to end.`);
  const end = () => (mic.kill(), player?.kill(), ws.close(), process.exit(0));
  process.on("SIGINT", end);
  ws.on("close", () => (console.log("Ended."), mic.kill(), player?.kill(), process.exit(0)));
});
ws.on("error", (e) => (console.error(`Could not reach the assistant on this computer (${(e as Error).message}). Is it running?`), process.exit(1)));
