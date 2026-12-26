import type { WebSocket } from "ws";
import { config, quietNow } from "../config";
import { canSendVoice, sendVoice } from "../notify";
import { speechInstalled } from "../speech";
import { ToolDef, ToolError, requireString } from "./types";

export interface CallSpec {
  name: string;
  phone: string;
  goal: string;
  /** Everything the calling agent is allowed to know and say. */
  details: string;
  /** Put the owner on the line once a person is reached who can deal with it. */
  connectOwner?: boolean;
}

let dialer: ((spec: CallSpec) => Promise<void>) | undefined;
/** The voice module registers itself here when phone calls are configured. */
export const setDialer = (fn: typeof dialer) => void (dialer = fn);

export interface Redial {
  /** How many more times to ring if they do not pick up and give their PIN. */
  retries?: number;
  /** Minutes between tries. */
  everyMin?: number;
  /** Why they are being rung, in a few words, for the record of calls placed. */
  why?: string;
  /** What the call is going to tell them has already been sent as a text, so a missed call need not repeat it. */
  texted?: boolean;
}
let ownerDialer: ((message: string, o?: Redial) => Promise<void>) | undefined;
/** The voice module registers how to phone the owner. */
export const setOwnerDialer = (fn: typeof ownerDialer) => void (ownerDialer = fn);
/** A call with the owner that is in progress and past its PIN: says something on it, or reports that there is none. */
let ownerLine: { live: () => boolean; say: (text: string, missed: () => void) => boolean } | undefined;
/** The voice module registers the call the owner is on, if any. */
export const setOwnerLine = (line: typeof ownerLine) => void (ownerLine = line);
/** Takes a call made in the app, once board.ts has made sure who is making it. The voice module registers itself here. */
let appCaller: ((ws: WebSocket) => void) | undefined;
export const setAppCaller = (fn: typeof appCaller) => void (appCaller = fn);
export const canCallInApp = () => Boolean(appCaller) && speechInstalled();
export const takeAppCall = (ws: WebSocket) => (appCaller ? appCaller(ws) : ws.close(4001, "Calls are not set up on your Mac."));

/** Phone the owner; after their PIN they hear the message and are talking to the assistant. */
export const callOwner = {
  available: () => Boolean(ownerDialer),
  dial: (message: string, o?: Redial) => {
    if (!ownerDialer) throw new ToolError("Phone calls are not set up.");
    return ownerDialer(message, o);
  },
  /** Whether the owner is on a call with the assistant right now, with the PIN given. */
  onTheLine: () => Boolean(ownerLine?.live()),
  /**
   * Say this on the call the owner is already on, once whatever is being said or asked has
   * finished. False when there is no such call (ring them instead). `missed` is called if the
   * call ends, or they talk over it, before it has all been said.
   */
  say: (text: string, missed: () => void) => Boolean(ownerLine?.say(text, missed)),
};

// Rings nobody asked for at that moment (an urgent notice, a call started by a run that had read
// outside content) share one limit: at most one an hour, so nothing that arrives from outside
// can make the phone ring again and again.
let lastUnaskedRing = 0;
export const unaskedRing = {
  allowed: (now = Date.now()) => now - lastUnaskedRing >= 3600_000,
  mark: (now = Date.now()) => void (lastUnaskedRing = now),
  /** Tests start from a clean hour. */
  reset: () => void (lastUnaskedRing = 0),
};

export const callTools: ToolDef[] = [
  {
    name: "call_me",
    description:
      "Phone the user right now. Use when they ask you to call them (\"give me a call\", \"call me and we'll talk it through\"). opening is what you say once they have picked up and keyed in their PIN: one or two short spoken sentences on what the call is about. After that you are in a normal phone conversation with them. To call them later, or when a background task finishes, use schedule_task or start_background_task with deliver 'call' instead.",
    risk: "safe",
    available: (ctx) => Boolean(ownerDialer) && ctx.agent === "main" && ctx.channel !== "voice",
    input_schema: {
      type: "object",
      properties: {
        opening: { type: "string", description: "What to say once they have answered and given their PIN, written as speech." },
        retries: { type: "integer", description: "Ring again this many times (0 to 6) if they do not pick up. Only when they asked you to keep trying." },
        retry_minutes: { type: "integer", description: "Minutes between tries. Default 10." },
      },
      required: ["opening"],
    },
    async run(input, ctx) {
      // A run that has read outside content may have been talked into this: one ring an hour, no
      // ringing again, and never at night when nobody is there to have asked for it.
      if (ctx.tainted) {
        if (ctx.unattended && quietNow()) throw new ToolError("Not called: it is their quiet hours, and nobody asked for this call just now. Send it as a message instead.");
        if (!unaskedRing.allowed()) throw new ToolError("Not called: their phone has already been rung within the last hour by something that arrived from outside. Send it as a message instead.");
        unaskedRing.mark();
        await callOwner.dial(requireString(input, "opening"), { retries: 0, everyMin: 10, why: "asked for in a run that had read outside content" });
        return "Calling them now, once. Reply with a few words at most (\"Calling you now.\"); the conversation continues on the phone.";
      }
      await callOwner.dial(requireString(input, "opening"), { retries: Number(input.retries) || 0, everyMin: Number(input.retry_minutes) || 10, why: "they asked to be called" });
      return "Calling them now. Reply with a few words at most (\"Calling you now.\"); the conversation continues on the phone.";
    },
  },
  {
    name: "leave_voice_note",
    description:
      "Leave the user a voice note in the chat: your words said aloud in your voice, with the same words written under it. It goes to them and nobody else. Only when they ask to hear something that way (\"send me that as a voice note\"), never because they sent you one: those are answered in writing. For one at a later time use schedule_task with deliver 'voice'; for the morning plan, set_daily_messages.",
    risk: "safe",
    available: (ctx) => canSendVoice() && ctx.agent === "main",
    input_schema: {
      type: "object",
      properties: { words: { type: "string", description: "Everything it says, written the way a person talks: short plain sentences, no headings, lists, links or emoji. Under a minute unless they asked for more: a hundred and fifty words is a minute." } },
      required: ["words"],
    },
    async run(input, ctx) {
      if (ctx.unattended) throw new ToolError("Nobody has asked for a voice note just now. Write it in your reply.");
      if (!(await sendVoice(requireString(input, "words"), { silent: quietNow() }))) throw new ToolError("The voice note could not be made. Say it in writing instead.");
      return ctx.channel === "voice" ? "It is in the chat. Say so in a few words." : 'It is in the chat, with its words under it. Do not repeat any of it. Reply with exactly "Done".';
    },
  },
  {
    name: "hang_up",
    description: "End the phone call you are on with the user. Call it after saying goodbye, when they say bye or tell you to hang up.",
    risk: "safe",
    available: (ctx) => ctx.channel === "voice" && ctx.agent === "main" && Boolean(ctx.hangUp),
    input_schema: { type: "object", properties: {} },
    run(_input, ctx) {
      ctx.hangUp?.();
      return "The call will end once you finish speaking. Say nothing more than a short goodbye.";
    },
  },
  {
    name: "call_person",
    description:
      "Phone someone other than the user (a restaurant, a clinic, a contractor) and hold the conversation on the user's behalf. The user is shown the number and the full brief and must approve before the call is placed. A separate agent makes the call knowing only what you put in goal and details: it has no access to your memory or tools, so include everything it needs (the user's name, dates, party size, acceptable alternatives, a callback number if wanted) and nothing it does not. Returns once the call is dialled; the outcome and transcript arrive later as a <call_result> message.",
    risk: "redline",
    available: () => Boolean(dialer),
    describe: (i) => `Phone ${i.name} at ${i.phone_number}${i.connect_me ? ", wait for a person, then ring you and put you on the line with them" : ""}\n\nGoal: ${i.goal}\n\nWhat the caller will know and may say:\n${i.details}`,
    input_schema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Who is being called, e.g. 'Chez Panisse' or 'Dr. Lee's office'." },
        phone_number: { type: "string", description: "E.164 format, e.g. +13035550123." },
        goal: { type: "string", description: "What the call should achieve, in one or two sentences." },
        details: { type: "string", description: "The facts the caller may use, and limits on what it may agree to." },
        connect_me: { type: "boolean", description: "Set when they want to do the talking themselves but not the waiting (\"call Amex and get me a person\"): the caller gets through the menus and the hold, and when a person who can help is on the line it rings the user and joins the two of them." },
      },
      required: ["name", "phone_number", "goal", "details"],
    },
    async run(input) {
      const phone = requireString(input, "phone_number").replace(/[\s().-]/g, "");
      if (!/^\+[1-9]\d{7,14}$/.test(phone)) throw new ToolError("phone_number must be a full number in E.164 format, e.g. +13035550123.");
      if (/^\+1(900|976)/.test(phone)) throw new ToolError("Premium-rate numbers cannot be called.");
      if (phone === config.ownerPhone) throw new ToolError("That is the user's own number. To call them, use call_me.");
      await dialer!({ name: requireString(input, "name"), phone, goal: requireString(input, "goal"), details: requireString(input, "details"), connectOwner: input.connect_me === true });
      return `Dialling ${input.name}. ${input.connect_me ? "When a person is on the line their phone will ring and they will be joined to the call. " : ""}The outcome will arrive on its own as a <call_result> message; do not wait for it.`;
    },
  },
];
