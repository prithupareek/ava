import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { WebSocket } from "ws";
import { tempDir } from "./helpers";

// A whole phone call with speech handled on this computer: a stand-in for Twilio sends real
// spoken audio at phone quality and listens to what comes back. Needs the speech models
// (npm run voice-setup, or SPEECH_DIR pointing at them); skipped without them.
const dir = tempDir("assistant-voice-");
const models = path.resolve(process.env.SPEECH_DIR ?? "data/speech-models");
Object.assign(process.env, {
  // Never the owner's real keys, apps or connected services: tests reach nothing outside.
  COMPOSIO_API_KEY: "",
  MAC_APPS: "",
  MCP_CONFIG: path.join(dir, "mcp.json"),
  APPROVAL_GROUP_MS: "20",
  QUIET_HOURS: "off",
  // The owner's own switches must not leak into the tests.
  CLAUDE_MEMORY: "off",
  FILE_FOLDERS: "",
  CALL_RECAP: "off",
  OWNER_EMAIL: "",
  DATA_DIR: dir,
  SPEECH_DIR: models,
  VOICE_ENGINE: "local",
  TIMEZONE: "America/Los_Angeles",
  OWNER_NAME: "Sam",
  PORT: "39219",
  PUBLIC_URL: "http://127.0.0.1:39219",
  TWILIO_ACCOUNT_SID: "ACtest",
  TWILIO_AUTH_TOKEN: "secret",
  TWILIO_PHONE_NUMBER: "+15550001111",
  OWNER_PHONE_NUMBER: "+15552223333",
  VOICE_PIN: "4821",
  WARM_MINUTES: "0",
});

const { setDriver } = await import("../src/agent");
const speech = await import("../src/speech");
const { startVoice } = await import("../src/voice");
const installed = speech.speechInstalled();

// The model, scripted: it records what it was asked and says the next line.
const asked: string[] = [];
const lines: string[] = [];
setDriver(async (req) => {
  const last = req.fresh.at(-1)!.content;
  asked.push(typeof last === "string" ? last : JSON.stringify(last));
  // A head start on half a thought is asked too, and dropped: it must not use up the line meant for the whole of it.
  const half = typeof last === "string" && /we should\W*$/.test(last);
  const reply = half ? "Half a thought." : (lines.shift() ?? "I have nothing to say.");
  req.onText?.(reply);
  return { text: reply, usage: { calls: 1, input: 0, cached: 0, output: 0, costUsd: 0 } };
});

const post = (pathname: string, params: Record<string, string>) => {
  const url = `http://127.0.0.1:39219${pathname}`;
  const data = Object.keys(params).sort().reduce((acc, k) => acc + k + params[k], url);
  const signature = crypto.createHmac("sha1", "secret").update(data).digest("base64");
  return fetch(url, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", "x-twilio-signature": signature }, body: new URLSearchParams(params) });
};
const until = async (cond: () => boolean, what: string, ms = 30_000) => {
  for (const t0 = Date.now(); Date.now() - t0 < ms; ) {
    if (cond()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.fail(`timed out waiting for ${what}`);
};

/** Twilio's end of a call: sends the caller's audio, collects the assistant's, reports what has "played". */
async function phoneCall() {
  const twiml = await (await post("/twilio/voice", { From: "+15552223333", To: "+15550001111", Direction: "inbound" })).text();
  const url = twiml.match(/<Stream url="([^"]+)"/)?.[1];
  assert.ok(url, twiml);
  const ws = new WebSocket(url);
  let audio: Buffer[] = [];
  const events: string[] = [];
  let played = 0;
  let holdMarks = false;
  const held: object[] = [];
  let closed = false;
  ws.on("close", () => (closed = true));
  ws.on("message", (raw) => {
    const m = JSON.parse(raw.toString());
    events.push(m.event);
    if (m.event === "media") audio.push(Buffer.from(m.media.payload, "base64"));
    if (m.event === "clear") audio = [];
    if (m.event === "mark") {
      const echo = { event: "mark", streamSid: "MZ1", mark: m.mark };
      if (holdMarks) return void held.push(echo);
      played++;
      ws.send(JSON.stringify(echo));
    }
  });
  await new Promise((r) => ws.on("open", r));
  ws.send(JSON.stringify({ event: "connected" }));
  ws.send(JSON.stringify({ event: "start", streamSid: "MZ1", start: { streamSid: "MZ1", customParameters: { direction: "inbound" } } }));

  const frames = (bytes: Buffer) => {
    for (let i = 0; i < bytes.length; i += 160) ws.send(JSON.stringify({ event: "media", streamSid: "MZ1", media: { track: "inbound", payload: bytes.subarray(i, i + 160).toString("base64") } }));
  };
  return {
    ws,
    events,
    closed: () => closed,
    /** Hold back "that has played" reports, as while the assistant is still mid-sentence. */
    midSentence: (on: boolean) => {
      holdMarks = on;
      if (!on) for (const e of held.splice(0)) (played++, ws.send(JSON.stringify(e)));
    },
    /** The caller says something (in a different voice from the assistant's), then goes quiet. */
    async say(text: string) {
      const a = await speech.speak(text, { voice: "Preston" });
      frames(speech.toPhone(await speech.resample(a.samples, a.rate, 8000)));
      frames(Buffer.alloc(8000 * 1.5, 0xff));
    },
    /** The caller says one thing in two parts, with a pause between them longer than a finished sentence gets. */
    async sayInTwo(first: string, second: string, pauseMs: number) {
      const [a, b] = [await speech.speak(first, { voice: "Preston" }), await speech.speak(second, { voice: "Preston" })];
      const [one, two] = [speech.toPhone(await speech.resample(a.samples, a.rate, 8000)), speech.toPhone(await speech.resample(b.samples, b.rate, 8000))];
      frames(one);
      frames(Buffer.alloc(8000 * 0.8, 0xff));
      await new Promise((r) => setTimeout(r, pauseMs));
      frames(two);
      frames(Buffer.alloc(8000 * 1.5, 0xff));
    },
    key: (digits: string) => [...digits].forEach((digit) => ws.send(JSON.stringify({ event: "dtmf", streamSid: "MZ1", dtmf: { digit } }))),
    /** Wait for the assistant to finish its next remark, and return what a listener would make of the audio. */
    async hear() {
      const n = played;
      await until(() => played > n, "the assistant to speak");
      // A remark can be several sentences: wait until no more audio has arrived for a while.
      for (let last = -1; last !== audio.length; ) {
        last = audio.length;
        await new Promise((r) => setTimeout(r, 2500));
      }
      const bytes = Buffer.concat(audio);
      audio = [];
      return speech.transcribe(await speech.resample(speech.fromPhone(bytes), 8000, 16000));
    },
  };
}

let server: http.Server | undefined;
after(() => {
  server?.closeAllConnections();
  server?.close();
});

test("text is cut into speakable sentences", () => {
  const { ready, rest } = speech.sentences("Sure. It's **3.5 miles** away, see [the map](https://x.test/a). Next is");
  assert.deepEqual(ready, ["Sure. It's 3.5 miles away, see the map."]);
  assert.equal(rest, "Next is");
  assert.deepEqual(speech.sentences("Next is Tuesday", true).ready, ["Next is Tuesday"]);
  // Phone audio survives the round trip through its one-byte form closely enough.
  const wave = Float32Array.from({ length: 800 }, (_, i) => 0.5 * Math.sin(i / 5));
  const back = speech.fromPhone(speech.toPhone(wave));
  assert.ok(wave.every((v, i) => Math.abs(v - back[i]) < 0.03));
});

test("turn-taking: a trailing-off sentence is waited for; noises and echoes are not interruptions", () => {
  for (const done of ["What's on my calendar today?", "Remind me at four.", "Yes", "No thanks", "I want advice."]) assert.equal(speech.seemsFinished(done), true, done);
  for (const open of ["The idea was that we would have like", "And then afterwards, all the", "My question is.", "So", "Um and we're going to attend a book talk", "No, no, no. So just", "I was thinking,"]) assert.equal(speech.seemsFinished(open), false, open);
  assert.ok(speech.isBackchannel("Mm-hmm.") && speech.isBackchannel("Yeah") && speech.isBackchannel("uh huh"));
  assert.ok(!speech.isBackchannel("Stop.") && !speech.isBackchannel("Yeah, do that."));
  // A speakerphone feeding the assistant's own words back is recognised as such; a real remark is not.
  const said = ["You have three meetings today.", "The first one is at ten with Sam."];
  assert.ok(speech.isEcho("The first one is at ten with Sam", said));
  assert.ok(!speech.isEcho("Actually, cancel the first one", said));
  // Nothing unpronounceable reaches the voice.
  assert.equal(speech.speakable("About 54 and overcast.\n\nSources:\n- [The Weather Network](https://x.test/sf)"), "About 54 and overcast.");
});

test("local speech: a call is locked by the PIN, hears the caller, answers aloud, and stops when talked over", { skip: !installed && "speech models not downloaded", timeout: 240_000 }, async () => {
  server = startVoice().server;
  await new Promise((r) => server!.once("listening", r));
  await speech.loadSpeech();

  const call = await phoneCall();
  assert.match(await call.hear(), /PIN/i);
  // Speech before the PIN goes nowhere near the model.
  await call.say("Read me my email.");
  assert.match(await call.hear(), /PIN/i);
  assert.equal(asked.length, 0);
  // The PIN can be spoken.
  await call.say("Four, eight, two, one.");
  assert.match(await call.hear(), /what's up/i);

  lines.push("It's sunny today. Bring sunglasses anyway.");
  await call.say("How is the weather looking today?");
  assert.match(await call.hear(), /sunny today.*sunglasses/i);
  assert.match(asked.at(-1)!, /weather/i);

  // A pause in the middle of a thought does not split it: both halves reach the model as one message.
  const before = asked.length;
  lines.push("The beach sounds great.");
  await call.sayInTwo("I was thinking that tomorrow we should", "go to the beach in the afternoon.", 600);
  const answer = await call.hear();
  assert.match(answer, /beach sounds great/i);
  assert.doesNotMatch(answer, /half a thought/i);
  assert.equal(asked.slice(before).filter((a) => /beach/i.test(a)).length, 1);
  assert.match(asked.at(-1)!, /thinking.*should.*beach/i);

  // Talking over the assistant: what it was saying is cancelled on the line, and the new remark is answered.
  lines.push("Here is a long answer. It has several sentences in it. Nobody needs to hear all of them.", "Okay, stopping.");
  call.midSentence(true);
  const marks = call.events.filter((e) => e === "mark").length;
  await call.say("Tell me everything about my week.");
  await until(() => call.events.filter((e) => e === "mark").length > marks, "the long answer to start playing");
  const clears = call.events.filter((e) => e === "clear").length;
  await call.say("Actually, never mind that.");
  await until(() => call.events.filter((e) => e === "clear").length > clears, "the audio to be cancelled");
  call.midSentence(false);
  assert.match(await call.hear(), /stopping/i);
  assert.match(asked.at(-1)!, /never mind/i);
  call.ws.close();

  // A second call: the PIN by keypad, and three wrong tries end the call once the goodbye has been heard.
  const second = await phoneCall();
  assert.match(await second.hear(), /PIN/i);
  second.key("4821");
  assert.match(await second.hear(), /what's up/i);
  second.ws.close();

  // Talking from this computer's own microphone: no PIN, because the secret is a file only this
  // account can read. Anything arriving through the public address is refused, secret or not.
  const local = JSON.parse(fs.readFileSync(path.join(dir, "local-voice.json"), "utf8"));
  assert.equal(fs.statSync(path.join(dir, "local-voice.json")).mode & 0o077, 0);
  const refused = async (url: string, headers: Record<string, string> = {}) => {
    const w = new WebSocket(url, { headers });
    return new Promise<boolean>((resolve) => (w.on("open", () => (w.close(), resolve(false))), w.on("error", () => resolve(true))));
  };
  assert.ok(await refused(`ws://127.0.0.1:39219/local/${"x".repeat(local.token.length)}`));
  assert.ok(await refused(`ws://127.0.0.1:39219/local/${local.token}`, { "x-forwarded-for": "203.0.113.9" }));
  const mic = new WebSocket(`ws://127.0.0.1:39219/local/${local.token}`);
  const spoken: Buffer[] = [];
  let localMarks = 0;
  mic.on("message", (raw) => {
    const m = JSON.parse(raw.toString());
    if (m.event === "media") spoken.push(Buffer.from(m.media.payload, "base64"));
    if (m.event === "mark") (localMarks++, mic.send(JSON.stringify({ event: "mark", streamSid: "local", mark: m.mark })));
  });
  await new Promise((r) => mic.on("open", r));
  mic.send(JSON.stringify({ event: "start", streamSid: "local", start: { streamSid: "local", customParameters: { direction: "local" } } }));
  await until(() => localMarks > 0, "the greeting, with no PIN asked");
  assert.match(await speech.transcribe(await speech.resample(speech.fromPhone(Buffer.concat(spoken)), 8000, 16000)), /hey/i);
  assert.doesNotMatch(await speech.transcribe(await speech.resample(speech.fromPhone(Buffer.concat(spoken)), 8000, 16000)), /PIN/i);
  mic.close();

  const third = await phoneCall();
  await third.hear();
  for (let i = 0; i < 3; i++) {
    third.key("0000");
    assert.match(await third.hear(), i < 2 ? /try again/i : /goodbye/i);
  }
  await until(() => third.closed(), "the call to be hung up");
});

test("a call in the app: the owner's own line with no PIN, heard and answered in clearer sound, and over when the app falls silent", { skip: !installed && "speech models not downloaded", timeout: 120_000 }, async () => {
  const { appTiming, callInApp } = await import("../src/voice");
  const { WebSocketServer } = await import("ws");
  await speech.loadSpeech();
  const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  wss.on("connection", callInApp);
  await new Promise((r) => wss.once("listening", r));
  const ring = async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${(wss.address() as any).port}`);
    const c = { ws, said: [] as Buffer[], marks: 0, clears: 0, closed: "", send: (m: object) => ws.send(JSON.stringify(m)) };
    ws.on("message", (raw) => {
      const m = JSON.parse(raw.toString());
      if (m.event === "media") c.said.push(Buffer.from(m.media.payload, "base64"));
      if (m.event === "clear") c.clears++;
      if (m.event === "mark") (c.marks++, c.send({ event: "mark", mark: m.mark }));
    });
    ws.on("close", (code) => (c.closed = String(code)));
    await new Promise((r) => ws.once("open", r));
    c.send({ event: "start", start: { customParameters: { direction: "in the app" } } });
    return c;
  };
  const words = async (c: { said: Buffer[] }) => speech.transcribe(await speech.resample(speech.fromPcm(Buffer.concat(c.said.splice(0))), speech.SPEECH_RATE, 16000));
  try {
    const one = await ring();
    await until(() => one.marks > 0, "the greeting");
    assert.match(await words(one), /what's up/i);
    lines.push("It's sunny today.");
    const a = await speech.speak("How is the weather looking today?", { voice: "Preston" });
    const pcm = Buffer.concat([speech.toPcm(await speech.resample(a.samples, a.rate, 16000)), Buffer.alloc(16000 * 2 * 1.5)]);
    for (let i = 0; i < pcm.length; i += 1280) one.send({ event: "media", media: { payload: pcm.subarray(i, i + 1280).toString("base64") } });
    const before = one.marks;
    await until(() => one.marks > before, "the answer");
    assert.match(await words(one), /sunny today/i);
    assert.match(asked.at(-1)!, /weather/i);

    // Opened again before the first was missed: the new one is the call.
    const two = await ring();
    await until(() => Boolean(one.closed) && two.marks > 0, "the new call to take over");
    // Nothing more comes from the app: the call does not stay open.
    appTiming.silentMs = 300;
    const three = await ring();
    await until(() => Boolean(two.closed) && Boolean(three.closed), "a silent call to end", 5000);
  } finally {
    appTiming.silentMs = 20_000;
    wss.close();
  }
});

test("the app's sound: the rate is changed without harm, a mark is reported once all before it was played, and what is cut off is gone", async () => {
  const { runInNewContext } = await import("node:vm");
  for (const rate of [48000, 44100, 16000]) {
    const posted: any[] = [];
    let Line: any;
    class AudioWorkletProcessor {
      port = { onmessage: (_: any) => {}, postMessage: (m: any) => void posted.push(m) };
    }
    runInNewContext(fs.readFileSync("src/board/call-audio.js", "utf8"), { AudioWorkletProcessor, sampleRate: rate, registerProcessor: (_: string, c: any) => (Line = c), Float32Array, Int16Array, Math });
    const line = new Line();
    const tone = (hz: number, r: number, n: number) => Float32Array.from({ length: n }, (_, i) => 0.5 * Math.sin((2 * Math.PI * hz * i) / r));
    /** How strong one note is in this sound. */
    const strength = (x: ArrayLike<number>, hz: number, r: number) => {
      let [c, s] = [0, 0];
      for (let i = 0; i < x.length; i++) (c += x[i] * Math.cos((2 * Math.PI * hz * i) / r)), (s += x[i] * Math.sin((2 * Math.PI * hz * i) / r));
      return (2 * Math.hypot(c, s)) / x.length;
    };
    const run = (n: number, mic?: Float32Array) => {
      const out: number[] = [];
      for (let i = 0; i < n; i += 128) {
        const o = new Float32Array(128);
        line.process([mic ? [mic.subarray(i, i + 128)] : []], [[o]]);
        out.push(...o);
      }
      return out;
    };
    // The microphone: a second of a note is a second of the same note at 16,000.
    run(rate, tone(1000, rate, rate + 128));
    const heard = posted.filter((p) => p.mic).flatMap((p) => [...new Int16Array(p.mic)]).map((v) => v / 32768);
    assert.ok(Math.abs(heard.length - 16000) < 700, `${heard.length} heard at ${rate}`);
    assert.ok(Math.abs(strength(heard.slice(1600, 14400), 1000, 16000) - 0.5) < 0.02);
    // One too high for that rate is left out, and does not come back as another.
    if (rate > 40000) {
      posted.length = 0;
      run(rate, tone(11000, rate, rate + 128));
      const high = posted.filter((p) => p.mic).flatMap((p) => [...new Int16Array(p.mic)]).map((v) => v / 32768);
      assert.ok(strength(high.slice(1600, 14400), 5000, 16000) < 0.005);
    }
    // What the assistant says, in pieces, then the mark.
    posted.length = 0;
    const said = tone(1000, 24000, 24000);
    for (let i = 0; i < said.length; i += 1920) line.port.onmessage({ data: { play: Int16Array.from(said.subarray(i, i + 1920), (v) => Math.round(v * 32767)).buffer } });
    line.port.onmessage({ data: { mark: "m1" } });
    const early = run(rate * 0.8);
    assert.deepEqual(posted.map((p) => p.on ?? p.mark), [true]);
    assert.ok(Math.abs(strength(early.slice(rate * 0.1), 1000, rate) - 0.5) < 0.02);
    run(rate * 0.4);
    assert.deepEqual(posted.map((p) => p.on ?? p.mark), [true, "m1", false]);
    // Cut off: silence at once, and its mark is never reported.
    posted.length = 0;
    line.port.onmessage({ data: { play: Int16Array.from(said, (v) => Math.round(v * 32767)).buffer } });
    line.port.onmessage({ data: { mark: "m2" } });
    run(rate * 0.3);
    line.port.onmessage({ data: { clear: true } });
    assert.ok(Math.max(...run(rate).slice(1024).map(Math.abs)) < 0.001);
    assert.ok(!posted.some((p) => p.mark));
  }
});

const ffmpeg = !spawnSync("ffmpeg", ["-version"]).error;
test("a voice note says its words, and arrives in the chat with them under it", { skip: !(installed && ffmpeg) && "speech models or ffmpeg not installed", timeout: 120_000 }, async () => {
  const { Bot } = await import("grammy");
  const { keepChat, chatRows } = await import("../src/chat");
  const { buildTelegram, heard } = await import("../src/telegram");
  const sent: Array<{ method: string; payload: any }> = [];
  let n = 0;
  const bot = new Bot("1:test", { botInfo: { id: 1, is_bot: true, first_name: "Ava", username: "a_bot" } as any });
  bot.api.config.use((async (_p: unknown, method: string, payload: any) => (sent.push({ method, payload }), { ok: true, result: { message_id: ++n, date: 0, chat: { id: 7, type: "private" }, ...(method === "sendVoice" ? { voice: { file_id: "v1", duration: payload.duration, mime_type: "audio/ogg" } } : {}) } })) as any);
  keepChat(bot, 7);
  const front = buildTelegram(bot, 7);
  await front.sendVoiceNote("The dentist can see you on Friday.\nIt's at 240 Maple Street, and the cleaning is $85.", { taskId: 5 });
  const [{ method, payload }] = sent;
  assert.equal(method, "sendVoice");
  const bytes = Buffer.from(await (payload.voice as any).toRaw());
  assert.equal(bytes.subarray(0, 4).toString(), "OggS");
  assert.match(await heard(bytes), /dentist can see you on Friday.*240 Maple Street.*85/i);
  assert.ok(payload.duration >= 4 && payload.duration <= 12, `${payload.duration} seconds`);
  const row = chatRows().at(-1)!;
  assert.deepEqual([row.kind, row.mine, /^The dentist can see you/.test(row.text), row.file!.seconds, row.buttons.flat().length], ["voice", false, true, payload.duration, 3]);
  // More words than fit under it follow in writing, without a sound, and carry the buttons.
  sent.length = 0;
  await front.sendVoiceNote("Done.", { taskId: 6, caption: "All of it. ".repeat(120) });
  assert.deepEqual(sent.map((s) => [s.method, Boolean(s.payload.reply_markup), Boolean(s.payload.disable_notification)]), [["sendVoice", false, false], ["sendMessage", true, true]]);
  await assert.rejects(front.sendVoiceNote("word ".repeat(900)), /too long/);
});

test("turn-taking: the sound decides, and the handler gets a head start", { timeout: 60_000 }, async () => {
  const { EventEmitter } = await import("node:events");
  const { LocalRelay } = await import("../src/localrelay");
  const line = () => {
    const relay = new LocalRelay(Object.assign(new EventEmitter(), { readyState: WebSocket.OPEN, send: () => {}, close: () => {} }) as any) as any;
    const got: any[] = [];
    relay.on("message", (m: string) => got.push(JSON.parse(m)));
    /** They have just gone quiet after this, sounding this finished. */
    const breath = (said: string, sounds?: number) => {
      relay.buffer = [said];
      relay.sounds = sounds;
      relay.speechEndedAt = Date.now();
      relay.settle();
    };
    return { relay, got, breath };
  };
  const { relay } = line();
  const [short, turn, long] = [650, 1200, 1700];
  assert.equal(relay.pauseFor("Move my dinner to six.", 0.98), turn);
  assert.equal(relay.pauseFor("Move my dinner to six.", 0.1), long, "a whole sentence said as if more is coming");
  assert.equal(relay.pauseFor("Yes, please.", 0.98), short);
  assert.equal(relay.pauseFor("Yes, please.", 0.7), turn, "not sure enough to be quick");
  assert.equal(relay.pauseFor("Move my dinner to six."), short, "without the model, the words decide");
  assert.equal(relay.pauseFor("Move my dinner to"), long);

  // The handler is told what they said so far at once, and again only when it changes.
  const a = line();
  a.breath("What's on today?", 0.98);
  assert.deepEqual(a.got, [{ type: "draft", voicePrompt: "What's on today?" }]);
  a.breath("What's on today?", 0.98);
  assert.equal(a.got.length, 1);
  a.breath("What's on today? And tomorrow?", 0.98);
  assert.equal(a.got.at(-1)!.voicePrompt, "What's on today? And tomorrow?");
  await until(() => a.got.at(-1)!.type === "prompt", "the end of the turn", 2000);
  assert.equal(a.got.at(-1)!.voicePrompt, "What's on today? And tomorrow?");
  assert.equal(a.got.length, 3);
  // Not mid-thought, not before the PIN, and not when it may be the assistant's own voice.
  const b = line();
  b.breath("What's on today?", 0.1);
  b.relay.hush = true;
  b.breath("Four eight two one.", 0.98);
  b.relay.hush = false;
  b.relay.spokeOver = true;
  b.breath("You have two meetings.", 0.98);
  assert.equal(b.got.length, 0);
  clearTimeout(b.relay.endTimer);

  // The picture the model is given: silence is one flat level, a steady tone is one bright band that starts where the tone does.
  const { FRAMES, MELS, melPicture } = await import("../src/mel");
  assert.equal(new Set(melPicture(new Float32Array(16000))).size, 1);
  const tone = melPicture(Float32Array.from({ length: 16000 }, (_, i) => 0.3 * Math.sin((2 * Math.PI * 1000 * i) / 16000)));
  assert.equal(tone.length, MELS * FRAMES);
  const at = (frame: number) => Array.from({ length: MELS }, (_, m) => tone[m * FRAMES + frame]);
  const loud = at(750);
  // 1000 Hz is mel 15 on Slaney's scale, of 45.2 mels shared out over 81 steps.
  assert.equal(loud.indexOf(Math.max(...loud)), 26);
  assert.ok(Math.max(...at(690)) < Math.max(...loud) - 1.5 && Math.max(...at(710)) > Math.max(...loud) - 0.1);
});

test("turn-taking: the model tells a finished sentence from one broken off", { skip: !(installed && !speech.modelsMissing().length) && "speech models not downloaded", timeout: 60_000 }, async () => {
  const say = async (text: string, share = 1) => {
    const a = await speech.speak(text, { voice: "Preston" });
    const heard = await speech.resample(speech.fromPhone(speech.toPhone(await speech.resample(a.samples, a.rate, 8000))), 8000, 16000);
    return speech.soundsFinished(heard.subarray(0, Math.round(heard.length * share)));
  };
  const whole = await say("Could you move my dinner with Jay to six o'clock?");
  const broken = await say("Could you move my dinner with Jay to six o'clock?", 0.5);
  assert.ok(whole! > 0.5 && broken! < 0.5, `${whole} and ${broken}`);
});

test("version 2, the local line: a murmur is not the reply, the phone system's own words are reported as its own, and the PIN clears what came before it", async () => {
  const { EventEmitter } = await import("node:events");
  const { FILLER, LocalRelay } = await import("../src/localrelay");
  // The line with a stand-in for Twilio's socket. No audio is made here: what is "playing" and what has "played" are set as Twilio's marks would leave them.
  const line = () => {
    const sent: any[] = [];
    const socket = Object.assign(new EventEmitter(), { readyState: WebSocket.OPEN, send: (m: string) => void sent.push(JSON.parse(m)), close: () => {} });
    const relay = new LocalRelay(socket as any) as any;
    const got: any[] = [];
    relay.on("message", (m: string) => got.push(JSON.parse(m)));
    const sentence = (text: string, tag?: string) => ({ text, tag, audio: [], made: true });
    const play = (text: string, tag?: string) => void (relay.playing = { sentence: sentence(text, tag), mark: "m1", startedAt: Date.now() - 300, seconds: 0.6, sent: 0 });
    const finish = async () => relay.onTwilio(JSON.stringify({ event: "mark", mark: { name: "m1" } }));
    return { relay, sent, got, sentence, play, finish };
  };

  // A pause was taken as the end of their turn, a murmur started, and they went on talking.
  // Before: the murmur was reported as what they talked over. Now nothing of the reply was heard,
  // so the handler joins their words into one turn, and the pause that ends a turn grows at once.
  const a = line();
  a.play("Okay.", FILLER);
  a.relay.outbox.push(a.sentence("Your dinner is at six."));
  const pauseBefore = a.relay.pauseFor("Move my dinner.");
  a.relay.interrupt();
  assert.deepEqual(a.got.at(-1), { type: "interrupt", utteranceUntilInterrupt: "", system: false });
  assert.equal(a.relay.restless, 2);
  assert.equal(a.relay.pauseFor("Move my dinner."), pauseBefore + 400);
  assert.ok(a.sent.some((m) => m.event === "clear") && !a.relay.outbox.length && !a.relay.playing);

  // The murmur had finished and nothing else had sounded: the same.
  const b = line();
  b.play("Let me check.", FILLER);
  await b.finish();
  assert.equal(b.relay.restless, 0, "a murmur heard to its end is not a reply heard to its end");
  b.relay.outbox.push(b.sentence("It is at six."));
  b.relay.interrupt();
  assert.deepEqual(b.got.at(-1), { type: "interrupt", utteranceUntilInterrupt: "", system: false });
  assert.equal(b.relay.restless, 2);

  // A real reply cut part-way is still reported with what was heard of it, the murmur left out.
  const c = line();
  c.play("Okay.", FILLER);
  await c.finish();
  c.play("You have three meetings today.");
  await c.finish();
  c.play("The first one is at ten with Sam and the second is at noon.");
  c.relay.interrupt();
  assert.match(c.got.at(-1).utteranceUntilInterrupt, /^You have three meetings today\. The first .*\.\.\.$/);
  assert.equal(c.got.at(-1).system, false);
  assert.equal(c.relay.restless, 0);

  // An approval question cut into: reported as the phone system's own, with none of its words and none of the reply's.
  const d = line();
  d.play("You have three meetings today.");
  await d.finish();
  d.play("I need a yes or no.", "ask:1");
  d.relay.outbox.push(d.sentence("Yes or no?", "ask:1:end"));
  d.relay.interrupt();
  assert.deepEqual(d.got.at(-1), { type: "interrupt", utteranceUntilInterrupt: "", system: true });
  assert.equal(d.relay.restless, 0);
  // A labelled sentence heard to the end is reported with its label, which is what opens the wait for a spoken answer.
  d.play("Yes or no?", "ask:2:end");
  await d.finish();
  assert.deepEqual(d.got.at(-1), { type: "played", tag: "ask:2:end", text: "Yes or no?" });

  // A sentence starts while the rest of it is still being made, and its mark, which is what says it has been heard, goes after the last of it.
  const f = line();
  const long = { text: "One two three four five.", audio: [Buffer.alloc(640)], made: false } as any;
  f.relay.outbox.push(long);
  f.relay.pump();
  assert.equal(f.sent.length, 0, "not with too little in hand");
  long.audio.push(Buffer.alloc(640));
  f.relay.pump();
  assert.deepEqual(f.sent.map((m) => m.event), ["media", "media", "media"], "a little quiet, and the two pieces");
  long.audio.push(Buffer.alloc(640));
  f.relay.feed();
  long.made = true;
  f.relay.feed();
  f.relay.feed();
  assert.deepEqual(f.sent.slice(3).map((m) => m.event), ["media", "mark"]);
  // Stopped for a noise, it is played again from its start, with all that was made of it.
  f.relay.pause();
  f.sent.length = 0;
  f.relay.paused = undefined;
  f.relay.pump();
  assert.deepEqual(f.sent.map((m) => m.event), ["media", "media", "media", "media", "mark"]);
  // One that could not be made at all does not hold up what follows it.
  const g = line();
  g.relay.outbox.push({ text: "Lost.", audio: [], made: true }, { text: "Next.", audio: [Buffer.alloc(640)], made: true });
  g.relay.pump();
  assert.equal(g.relay.playing.sentence.text, "Next.");

  // The PIN is accepted while the line before it is still being said: all of it is dropped, and the handler hears nothing about it.
  const e = line();
  e.play("Hi, it's Sage with what you asked for.");
  e.relay.outbox.push(e.sentence("Key in your PIN and I'll go through it."));
  e.relay.text = "and something half written";
  e.relay.drop();
  assert.ok(e.sent.some((m) => m.event === "clear"));
  assert.ok(!e.relay.playing && !e.relay.outbox.length && e.relay.text === "" && !e.relay.talking);
  assert.equal(e.got.length, 0);
});
