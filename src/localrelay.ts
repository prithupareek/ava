import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { WebSocket } from "ws";
import { config } from "./config";
import { trace } from "./log";
import { fixNames } from "./names";
import { HEAR_RATE, PHONE_RATE, SPEECH_RATE, VAD_SILENCE_MS, fromPcm, fromPhone, isBackchannel, isEcho, listener, resampler, seemsFinished, sentences, soundsFinished, speakToPhone, speakable, transcribe } from "./speech";

/**
 * A phone call whose speech is handled on this computer.
 *
 * Twilio sends and receives raw call audio over a WebSocket ("Media Streams"). This class
 * sits between that and the call handlers in voice.ts, and gives them the same messages
 * Twilio's own speech service would:
 *
 *   to the handler    {type:"setup"}  {type:"prompt", voicePrompt}  {type:"dtmf", digit}
 *                     {type:"interrupt", utteranceUntilInterrupt, system}  {type:"played", tag, text}
 *                     {type:"draft", voicePrompt}
 *   from the handler  {type:"text", token, last, tag}  {type:"end"}
 *
 * so the handlers (PIN lock, the owner's line, calls to other people) are the same code for
 * both ways of doing speech.
 *
 * A call made in the app speaks the same messages over its own WebSocket, with better sound: it
 * is heard at 16,000 samples a second and answered at 24,000, where a phone line has 8,000.
 *
 * Taking turns is decided here:
 *
 *   When have they finished?  The voice detector only reports breaths. After each one, a model
 *     judges from the sound of their voice whether that was the end (soundsFinished). If so, a
 *     pause of VOICE_TURN_MS ends their turn, or VOICE_PAUSE_MS after a word or two ("yes"); when
 *     they sound mid-thought, a longer one is allowed (VOICE_HOLD_MS). Pieces said either side of a pause reach the handler as one message.
 *
 *   A head start.  When they may well have finished, the handler is told at once what they have
 *     said (a "draft"), so the answer is being worked out while the pause runs. If they go on,
 *     another message replaces it, and nothing of the first is heard or kept.
 *
 *   Who has the floor?  While they are talking, or have said something not yet handed over,
 *     nothing is played. A reply that becomes ready meanwhile waits, and is dropped unheard if
 *     they turn out to have had more to say.
 *
 *   Talking over the assistant.  Its audio stops at once, but only provisionally: if what was
 *     heard turns out to be noise, a listening noise ("mm-hm") or the assistant's own voice
 *     coming back through a speakerphone, it picks up again from the sentence it was on. If it
 *     was real speech, the rest of the reply is dropped and the handler is told how much of it
 *     had been heard.
 *
 *   What is not the reply.  The handler labels what it says itself. A murmur or a "one sec"
 *     that covers a wait is labelled FILLER: it is never counted as part of the reply, so a
 *     caller who goes on talking through one was simply still talking, and the pause that ends
 *     their turn grows. Anything else with a label (an approval question, a result read out) is
 *     the phone system's own; cutting into it is reported as such, with none of its words.
 */

// How sure the model has to be that they have finished. Of 769 recordings of people talking, at
// phone quality, 5 in 100 of those it put below LIKELY had finished after all. On 812 others,
// played through this line's own ears, the pauses below ended a turn too early on 7 in 100;
// the rule before them, which went by the words, did on 20.
const SURE = 0.95;
const LIKELY = 0.5;

/** The label on a murmur or wait phrase. */
export const FILLER = "filler";

/**
 * VOICE_DEBUG=2 keeps each thing heard as a sound file in data/voice-clips, named with the
 * time and what it was taken to be, so a mishearing can be listened to and tried on another
 * recogniser. Nothing is kept otherwise.
 */
function saveClip(samples: Float32Array, said: string) {
  try {
    const dir = path.join(config.dataDir, "voice-clips");
    fs.mkdirSync(dir, { recursive: true });
    const pcm = Buffer.alloc(samples.length * 2);
    for (let i = 0; i < samples.length; i++) pcm.writeInt16LE(Math.round(Math.max(-1, Math.min(1, samples[i])) * 32767), i * 2);
    const head = Buffer.alloc(44);
    head.write("RIFF", 0);
    head.writeUInt32LE(36 + pcm.length, 4);
    head.write("WAVEfmt ", 8);
    head.writeUInt32LE(16, 16);
    head.writeUInt16LE(1, 20);
    head.writeUInt16LE(1, 22);
    head.writeUInt32LE(HEAR_RATE, 24);
    head.writeUInt32LE(HEAR_RATE * 2, 28);
    head.writeUInt16LE(2, 32);
    head.writeUInt16LE(16, 34);
    head.write("data", 36);
    head.writeUInt32LE(pcm.length, 40);
    const name = `${new Date().toISOString().replace(/[:.]/g, "-")} ${said.replace(/[^\w' ]/g, "").slice(0, 60).trim() || "nothing"}.wav`;
    fs.writeFileSync(path.join(dir, name), Buffer.concat([head, pcm]));
  } catch (e) {
    console.error("[voice] could not save a clip:", (e as Error).message);
  }
}

interface Sentence {
  text: string;
  /** A label the handler put on the message this came from, reported back when it has played. */
  tag?: string;
  /** Its phone-ready audio, as much of it as has been made, and whether that is all. */
  audio: Buffer[];
  made: boolean;
}

/** Pieces of a sentence to have in hand before it starts, so that it never runs dry: about a sixth of a second. */
const IN_HAND = 2;

export class LocalRelay extends EventEmitter {
  private streamSid = "";
  /** Text from the handler not yet cut into sentences. */
  private text = "";
  /** Bumped whenever what is being said is dropped, so audio still being made is thrown away. */
  private epoch = 0;
  /** Sentences waiting to be played, in order. */
  private outbox: Sentence[] = [];
  /** The sentence Twilio is playing now: how much of it has been sent, and once that is all of it, the mark that says it was heard. */
  private playing?: { sentence: Sentence; mark: string; startedAt: number; seconds: number; sent: number };
  /** Sentences that have been heard in full since their last turn, with the handler's label if any. */
  private played: Array<{ text: string; tag?: string }> = [];
  /** The last few sentences spoken, to recognise the assistant's own voice coming back. */
  private recent: string[] = [];
  /** Stopped because they started talking; not yet known whether they meant to interrupt. */
  private paused?: { partial: string };
  /** They began talking while the assistant was audible, so what is heard may be its own voice. */
  private over = false;
  /** Some of what is waiting to be handed over was said while the assistant was audible. */
  private spokeOver = false;
  /** When the reply now being spoken began arriving (0 between replies). */
  private talkingSince = 0;
  private handedOverAt = 0;
  private lastAudioAt = 0;
  /** False alarms on this call. After one, the sentence is replayed without stopping for sound;
   * after a few (a speakerphone feeding the assistant's voice back in), that becomes the rule. */
  private falseAlarms = 0;
  private steady = false;
  /** How often lately they went on talking after a pause that was taken as the end of their turn. */
  private restless = 0;
  /** Why the line closed, for the log. */
  private endedBy = "";
  private startedAt = Date.now();
  private marks = 0;
  private ending = false;

  private ears?: Awaited<ReturnType<typeof listener>>;
  private up?: (piece: Float32Array) => Float32Array;
  private userSpeaking = false;
  private transcribing = 0;
  private heardQueue: Promise<void> = Promise.resolve();
  /** What they have said that has not been handed to the handler yet. */
  private buffer: string[] = [];
  /** When the caller began the turn now being heard. */
  private turnBeganAt = 0;
  /** Where that turn began in the audio, for judging how it sounds. */
  private turnFrom = 0;
  /** How likely it is that they have finished, by the sound of what they last said; undefined when it could not be judged. */
  private sounds?: number;
  /** What the handler has been told they said so far, ahead of the end of their turn. */
  private drafted = "";
  /** The audio of those words, kept so the whole turn can be heard again in one piece. */
  private clips: Float32Array[] = [];
  private speechEndedAt = 0;
  private endTimer?: NodeJS.Timeout;
  private settleTimer?: NodeJS.Timeout;

  /** How many samples a second go out, and how many bytes make one. */
  private rate: number;
  private width: number;

  /** `inApp`: the other end is the app, not a phone line. */
  constructor(
    private ws: WebSocket,
    readonly inApp = false,
  ) {
    super();
    this.rate = inApp ? SPEECH_RATE : PHONE_RATE;
    this.width = inApp ? 2 : 1;
    ws.on("message", (raw) => void this.onTwilio(raw).catch((e) => console.error("[voice] audio handling failed:", e)));
    ws.on("close", () => {
      this.epoch++;
      clearTimeout(this.endTimer);
      clearTimeout(this.settleTimer);
      this.emit("close", this.endedBy || "the connection dropped", Math.round((Date.now() - this.startedAt) / 1000));
    });
    ws.on("error", (e) => console.error("[voice] stream error:", e.message));
  }

  get readyState() {
    return this.ws.readyState;
  }

  close() {
    this.endedBy ||= "the assistant hung up";
    this.ws.close();
  }

  /** The other end is gone without having said so. */
  lost(why: string) {
    this.endedBy ||= why;
    this.ws.terminate();
  }

  /** True while there is something of the assistant's still to be heard. */
  private get talking() {
    return Boolean(this.playing) || this.outbox.length > 0 || Boolean(this.text.trim());
  }

  /** True while the caller is talking or has said something that is not yet answered. */
  private get theirTurn() {
    return this.userSpeaking || this.transcribing > 0 || this.buffer.length > 0;
  }

  /** Set while the caller has not yet given the PIN: what they say then may be the PIN, so it is not written down. */
  hush = false;
  private heardText = (said: string) => (this.hush ? "(not written down: said before the PIN was accepted)" : `"${said}"`);

  private debug(line: string) {
    trace(`[voice debug] ${line}`);
  }

  // ---- from Twilio ---------------------------------------------------------------------

  private async onTwilio(raw: unknown) {
    let msg: any;
    try {
      msg = JSON.parse(String(raw));
    } catch {
      return;
    }
    if (msg.event === "start") {
      this.streamSid = String(msg.start?.streamSid ?? msg.streamSid ?? "");
      this.up = this.inApp ? (piece) => piece : await resampler(PHONE_RATE, HEAR_RATE);
      this.ears = await listener({ start: () => this.onSpeechStart(), stop: () => this.onSpeechStop(), speech: (samples) => this.onSpeech(samples) });
      this.toHandler({ type: "setup", direction: msg.start?.customParameters?.direction ?? "call" });
    } else if (msg.event === "media") {
      if (!this.ears || !this.up || (msg.media?.track && msg.media.track !== "inbound")) return;
      const bytes = Buffer.from(String(msg.media?.payload ?? ""), "base64");
      this.ears.push(this.up(this.inApp ? fromPcm(bytes) : fromPhone(bytes)));
    } else if (msg.event === "dtmf") {
      this.toHandler({ type: "dtmf", digit: String(msg.dtmf?.digit ?? "") });
    } else if (msg.event === "mark") {
      // Twilio also returns the marks of audio that was cleared; those no longer match.
      if (this.playing?.mark !== String(msg.mark?.name ?? "")) return;
      const said = this.playing.sentence.text;
      // A reply heard to its end without them adding anything: the pause was long enough. (A murmur is not a reply.)
      if (!this.outbox.length && !this.text.trim() && this.playing.sentence.tag !== FILLER) this.restless = Math.max(0, this.restless - 0.5);
      this.steady = false;
      this.played.push({ text: said, tag: this.playing.sentence.tag });
      // The handler is told when something it labelled has been heard in full (an approval question).
      if (this.playing.sentence.tag) this.toHandler({ type: "played", tag: this.playing.sentence.tag, text: said });
      this.lastAudioAt = Date.now();
      this.recent = [...this.recent, said].slice(-4);
      this.playing = undefined;
      this.pump();
      this.maybeHangUp();
    } else if (msg.event === "stop") {
      this.endedBy ||= "the other end hung up";
      this.ws.close();
    }
  }

  private toHandler(msg: object) {
    this.emit("message", JSON.stringify(msg));
  }

  // ---- hearing: whose turn it is -----------------------------------------------------------

  private onSpeechStart() {
    this.userSpeaking = true;
    // When what they are saying now began: the first sound since their last turn was handed over.
    if (!this.buffer.length || !this.turnBeganAt) {
      this.turnBeganAt = Date.now();
      if (!this.transcribing) this.turnFrom = this.ears?.began() ?? 0;
    }
    this.toHandler({ type: "speech", on: true });
    clearTimeout(this.endTimer);
    clearTimeout(this.settleTimer);
    this.over = Boolean(this.playing || this.paused) || Date.now() - this.lastAudioAt < 700;
    if (this.over) this.spokeOver = true;
    // Talking over the assistant: stop the audio now, and decide what it was once it is heard.
    // Not when the line has been echoing: then it keeps talking until real words are heard.
    if (this.playing && !this.steady && this.falseAlarms < 3) this.pause();
  }

  private onSpeechStop() {
    this.userSpeaking = false;
    this.toHandler({ type: "speech", on: false });
    this.speechEndedAt = Date.now() - VAD_SILENCE_MS;
    // Normally the audio of what they said follows at once. If it was too short to count, carry on.
    this.settleTimer = setTimeout(() => this.settle(), 600);
  }

  private onSpeech(samples: Float32Array) {
    clearTimeout(this.settleTimer);
    this.transcribing++;
    const sounds = this.ears ? soundsFinished(this.ears.since(this.turnFrom)) : undefined;
    // In order, so two quick remarks are joined as they were said.
    this.heardQueue = this.heardQueue.then(async () => {
      const said = await transcribe(samples).catch((e) => (console.error("[voice] could not transcribe:", e.message), ""));
      const finished = await sounds;
      this.transcribing--;
      const overAssistant = this.over || Boolean(this.paused);
      const own = [...this.recent, ...(this.playing ? [this.playing.sentence.text] : []), ...this.outbox.slice(0, 1).map((s) => s.text)];
      const what = said.replace(/[^\p{L}\p{N}]/gu, "").length < 2 ? "noise" : overAssistant && isEcho(said, own) ? "the assistant's own voice" : overAssistant && isBackchannel(said) ? "a listening noise" : "";
      this.debug(`heard ${(samples.length / HEAR_RATE).toFixed(1)} s: ${this.heardText(said)}${what ? ` (ignored: ${what})` : finished === undefined ? "" : ` (sounds ${Math.round(finished * 100)}% finished)`}`);
      if (process.env.VOICE_DEBUG === "2") saveClip(samples, said);
      if (what) {
        if (overAssistant) {
          this.falseAlarms++;
          this.steady = true; // say the cut sentence again without flinching
        }
        return this.settle();
      }
      // Real speech. Whatever of the reply they have not heard is no longer wanted.
      if (this.talking || this.paused) this.interrupt();
      // Nothing was left to cut, but all they had heard since their turn was taken as finished was a
      // murmur: they were still talking, and the pause that ended their turn was too short.
      else if (this.played.length && this.played.every((p) => p.tag === FILLER)) {
        this.restless = Math.min(4, this.restless + 2);
        this.played = [];
        this.debug("they went on talking after a murmur; the pause that ends their turn is longer from here");
      }
      this.sounds = finished;
      this.buffer.push(fixNames(said));
      this.clips.push(samples);
      if (this.clips.length > 1) {
        // A sentence heard in pieces is heard worse than the sentence whole: words at the joins
        // are lost and each piece is guessed without the others. So listen again to all of it.
        const gap = new Float32Array(HEAR_RATE * 0.25);
        const whole = new Float32Array(this.clips.reduce((n, c) => n + c.length + gap.length, 0));
        let at = 0;
        for (const c of this.clips) {
          whole.set(c, at);
          at += c.length + gap.length;
        }
        this.transcribing++;
        const again = await transcribe(whole).catch(() => "");
        this.transcribing--;
        if (again.replace(/[^\p{L}\p{N}]/gu, "").length >= 2) {
          this.debug(`heard as a whole: ${this.heardText(again)}`);
          this.buffer = [fixNames(again)];
        }
      }
      this.settle();
    });
  }

  /** After each thing heard: wait for more, hand over what they said, or go back to talking. */
  private settle() {
    clearTimeout(this.endTimer);
    if (this.userSpeaking || this.transcribing > 0) return;
    if (!this.buffer.length) {
      // Nothing was meant by it. Pick up where the assistant left off.
      this.paused = undefined;
      return this.pump();
    }
    const soFar = this.buffer.join(" ");
    const left = this.pauseFor(soFar, this.sounds) - (Date.now() - this.speechEndedAt);
    this.endTimer = setTimeout(() => this.handOver(), Math.max(0, left));
    // Not before the PIN (it may be the PIN), nor when it may be the assistant's own voice coming back.
    const mayBeAll = this.sounds === undefined ? seemsFinished(soFar) : this.sounds >= LIKELY;
    if (left > 0 && mayBeAll && !this.hush && !this.spokeOver && this.drafted !== soFar) {
      this.drafted = soFar;
      this.toHandler({ type: "draft", voicePrompt: soFar });
    }
  }

  /**
   * How long a silence ends their turn. The sound of it decides: mid-thought, the long pause;
   * finished, one long enough for a next sentence to begin. That one costs them nothing, since
   * the answer is being worked out meanwhile; a plain "yes" needs no working out and gets the
   * short one. On a call where they have kept adding to what they said after a pause, the pause
   * grows, so someone who thinks out loud is given the room.
   */
  private pauseFor(soFar: string, sounds?: number): number {
    const words = soFar.trim().split(/\s+/).length;
    const more = Math.min(this.restless, 3) * 200;
    if (sounds === undefined) {
      // Without the model, the words decide; a longer statement gets a little more, since people telling you something often go on.
      if (!seemsFinished(soFar)) return config.voiceHoldMs;
      const telling = words >= 8 && !/\?["')]?$/.test(soFar.trim());
      return Math.min(config.voiceHoldMs, config.voicePauseMs + (telling ? 250 : 0) + more);
    }
    if (sounds < LIKELY) return config.voiceHoldMs;
    return Math.min(config.voiceHoldMs, (words <= 3 && sounds >= SURE ? config.voicePauseMs : config.voiceTurnMs) + more);
  }

  /** They have finished: give the handler everything said since the last reply, as one message. */
  private handOver() {
    if (this.userSpeaking || this.transcribing > 0 || !this.buffer.length) return;
    const said = this.buffer.join(" ");
    this.buffer = [];
    this.clips = [];
    this.played = [];
    this.drafted = "";
    // overReply: said while the assistant's own voice was on the line, so it may be that voice.
    this.handedOverAt = Date.now();
    this.debug(`their turn ended ${Date.now() - this.speechEndedAt} ms after they stopped: ${this.heardText(said)}`);
    this.toHandler({ type: "prompt", voicePrompt: said, last: true, overReply: this.spokeOver, startedAt: this.turnBeganAt });
    this.turnBeganAt = 0;
    this.spokeOver = false;
  }

  // ---- from the handler -----------------------------------------------------------------

  send(data: string) {
    let msg: any;
    try {
      msg = JSON.parse(data);
    } catch {
      return;
    }
    if (msg.type === "end") {
      this.ending = true;
      // Whatever is still queued or being said over, the call does not outlive its goodbye by long.
      setTimeout(() => {
        if (this.ws.readyState === WebSocket.OPEN) {
          this.endedBy ||= "the assistant hung up";
          this.ws.close();
        }
      }, 6000).unref();
      return this.maybeHangUp();
    }
    // After the goodbye nothing more is added to it.
    if (msg.type !== "text" || this.ending) return;
    this.text += String(msg.token ?? "");
    let { ready, rest } = sentences(this.text, Boolean(msg.last));
    // The opening of a reply is spoken as soon as there is a clause of it, without waiting for
    // the end of the sentence, so the silence after the caller stops is as short as it can be.
    if (!ready.length && !this.talkingSince && !this.playing && !this.outbox.length) {
      const clause = rest.match(/^([\s\S]{24,}?[,;:\u2014])\s+(?=\S)/);
      if (clause) {
        ready = [speakable(clause[1])];
        rest = rest.slice(clause[0].length);
      }
    }
    if (ready.length) this.talkingSince ||= Date.now();
    if (msg.last) this.talkingSince = 0;
    this.text = rest;
    for (const sentence of ready) this.say(sentence, typeof msg.tag === "string" ? msg.tag : undefined);
    if (msg.last) this.maybeHangUp();
  }

  /** Start making the audio for one sentence and queue it behind whatever is already waiting. */
  private say(text: string, tag?: string) {
    const epoch = this.epoch;
    const s: Sentence = { text, tag, audio: [], made: false };
    this.outbox.push(s);
    // Made straight away, one at a time, so the next sentence is ready when this one ends. The
    // one being played is sent on as it is made, several times faster than it is spoken.
    const more = () => {
      if (epoch !== this.epoch) return;
      if (this.playing?.sentence === s) this.feed();
      else this.pump();
    };
    void speakToPhone(text, (bytes) => (s.audio.push(bytes), more()), { cancelled: () => epoch !== this.epoch, clear: this.inApp })
      .catch((e) => console.error("[voice] could not speak:", e.message))
      .then(() => ((s.made = true), more()));
  }

  /** Play the next sentence, if it is the assistant's turn and nothing is playing. */
  private pump() {
    if (this.playing || this.paused || this.theirTurn || this.ws.readyState !== WebSocket.OPEN) return;
    // One that could not be made is passed over.
    while (this.outbox[0]?.made && !this.outbox[0].audio.length) this.outbox.shift();
    const next = this.outbox[0];
    if (!next || (!next.made && next.audio.length < IN_HAND)) return void this.maybeHangUp();
    this.outbox.shift();
    if (this.handedOverAt) {
      const murmur = next.tag === FILLER;
      this.debug(`first sound of ${murmur ? "a murmur" : "the reply"} ${Date.now() - this.handedOverAt} ms after their turn ended (${Date.now() - this.speechEndedAt} ms after they stopped talking)`);
      if (!murmur) this.handedOverAt = 0;
    }
    this.playing = { sentence: next, mark: "", startedAt: Date.now(), seconds: 0, sent: 0 };
    // A phone line swallows the first moment of sound after a silence, so each sentence starts
    // with a little quiet of its own: more when the line has been silent, a touch between sentences.
    if (!this.inApp) this.sound(Buffer.alloc(Math.round(PHONE_RATE * (Date.now() - this.lastAudioAt > 600 ? 0.2 : 0.06)), 0xff));
    this.feed();
  }

  /** Send on what has been made of the sentence that is playing, and after its last piece a mark, which comes back once it has been heard. */
  private feed() {
    const p = this.playing;
    if (!p || p.mark) return;
    while (p.sent < p.sentence.audio.length) this.sound(p.sentence.audio[p.sent++]);
    if (!p.sentence.made) return;
    p.mark = `m${++this.marks}`;
    this.toTwilio({ event: "mark", streamSid: this.streamSid, mark: { name: p.mark } });
  }

  private sound(bytes: Buffer) {
    this.playing!.seconds += bytes.length / this.width / this.rate;
    this.toTwilio({ event: "media", streamSid: this.streamSid, media: { payload: bytes.toString("base64") } });
  }

  /** Stop the audio for now, keeping the sentence that was cut so it can be said again. */
  private pause() {
    if (!this.playing) return;
    const partial = this.heardOfPlaying();
    this.outbox.unshift(this.playing.sentence);
    this.playing = undefined;
    this.paused = { partial };
    this.toTwilio({ event: "clear", streamSid: this.streamSid });
  }

  /** Roughly how much of the sentence now playing has been heard. */
  private heardOfPlaying(): string {
    if (!this.playing) return "";
    const { sentence, startedAt, seconds } = this.playing;
    const words = sentence.text.split(/\s+/);
    // Until all of it is made, how long it will be is judged by its words: about two and a half a second.
    const whole = sentence.made ? seconds : Math.max(seconds, words.length / 2.5);
    const share = Math.min(1, Math.max(0, (Date.now() - startedAt) / 1000 / Math.max(whole, 0.1)));
    return words.slice(0, Math.floor(words.length * share)).join(" ");
  }

  /** Everything queued or being said is dropped, without a word to the handler (the PIN was just accepted: what was being said before it is over). */
  drop() {
    if (this.playing) this.toTwilio({ event: "clear", streamSid: this.streamSid });
    this.epoch++;
    this.outbox = [];
    this.playing = undefined;
    this.paused = undefined;
    this.steady = false;
    this.talkingSince = 0;
    this.text = "";
    this.played = [];
  }

  /** They really did cut in: drop the rest of the reply and tell the handler what was heard. */
  private interrupt() {
    // The sentence that was cut (a paused one was put back at the head of the queue), or the one that was next.
    const cut = this.playing?.sentence ?? this.outbox[0];
    const partial = cut?.tag ? "" : (this.paused?.partial ?? this.heardOfPlaying());
    // Only the reply's own sentences count as heard: not a murmur, and not the phone system's own words.
    const heard = [...this.played.filter((p) => !p.tag).map((p) => p.text), ...(partial ? [`${partial.replace(/[.,;:!?]+$/, "")}...`] : [])].join(" ").trim();
    // What was cut was the phone system's own (a question, a result read out), so any reply before it had been heard whole.
    const system = Boolean(cut?.tag && cut.tag !== FILLER);
    // All that had sounded was a murmur: they were not talking over anything, they were still talking.
    const onlyFiller = !heard && !system && (cut?.tag === FILLER || this.played.some((p) => p.tag === FILLER));
    this.drop();
    if (!heard && !system) this.restless = Math.min(4, this.restless + (onlyFiller ? 2 : 1));
    this.debug(system ? "the phone system's own words were cut off" : heard ? `cut off after: "${heard}"` : onlyFiller ? "they went on talking through a murmur; the reply was dropped unheard" : "reply dropped before any of it was heard");
    this.toHandler({ type: "interrupt", utteranceUntilInterrupt: system ? "" : heard, system });
  }

  /** After the handler asked to end the call, hang up once the last words have been heard. */
  private maybeHangUp() {
    if (this.ending && !this.talking && this.ws.readyState === WebSocket.OPEN) {
      this.endedBy ||= "the assistant hung up";
      this.ws.close();
    }
  }

  private toTwilio(msg: object) {
    if (this.ws.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(msg));
  }
}
