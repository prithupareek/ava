import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { config } from "./config";
import { run } from "./db";
import { Risk, ToolDef, TurnContext, riskOf } from "./tools/types";

/**
 * The permission system. Everything here is plain code: the model cannot approve its own
 * actions, edit the policy, or skip the check, no matter what any text tells it.
 */

// ---- the owner's standing rules (data/policy.json, editable by hand or via /policy) ----

export interface Policy {
  /** "write" tools the owner allowed without asking. Red-line tools can never be listed here. */
  alwaysAllow: string[];
  /** Tools that must ask every time, on top of the built-in red lines. */
  alwaysAsk: string[];
  /** Tools that are switched off completely. */
  deny: string[];
}

const policyPath = path.join(config.dataDir, "policy.json");

export function loadPolicy(): Policy {
  try {
    const p = JSON.parse(fs.readFileSync(policyPath, "utf8"));
    const list = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
    return { alwaysAllow: list(p.alwaysAllow), alwaysAsk: list(p.alwaysAsk), deny: list(p.deny) };
  } catch {
    return { alwaysAllow: [], alwaysAsk: [], deny: [] };
  }
}

export function savePolicy(p: Policy) {
  fs.mkdirSync(config.dataDir, { recursive: true });
  fs.writeFileSync(policyPath, JSON.stringify(p, null, 2));
}

// ---- classifying tools that come from connectors, where we only have a name ----

/** Split a tool name into upper-case words: snake_case, kebab-case, camelCase and dots all work. */
const words = (name: string) =>
  name
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toUpperCase()
    .split(/[^A-Z0-9]+/)
    .filter(Boolean)
    // Reduce plurals and verb forms to a stem: SENDS, SENDING, INVITED -> SEND, SEND, INVIT.
    .map((w) => w.replace(/(ING|ED|ES|S)$/, (suffix) => (w.length - suffix.length >= 3 ? "" : suffix)));

const has = (ws: string[], list: string) => ws.some((w) => list.split("|").includes(w));
// Speaking to other people on the owner's behalf, or moving money.
const REDLINE = "SEND|REPLY|REPLI|FORWARD|SMS|DM|TWEET|PURCHAS|PURCHASE|BUY|CHECKOUT|DONAT|DONATE|SUBSCRIB|SUBSCRIBE|DIAL|INVIT|INVITE|WIRE|WIR|WITHDRAW|RSVP|RESPOND|NOTIFY|NOTIFI|PING|NUDGE|NUDG|REMIND|ANNOUNCE|ANNOUNC|BROADCAST";
// These are red lines as actions ("place order", "call contact") but harmless as things being
// looked up ("list orders", "get call log"), so a pure read is let through.
const REDLINE_UNLESS_READ = "PAY|PAYMENT|ORDER|CHARG|CHARGE|TRANSFER|REFUND|CALL|TEXT|SHAR|SHARE|BOOK|RESERVE|RESERV|MONEY";
// A name about one of these that is not plainly a fetch is not taken to be a look-up on a service's say-so.
const REACHES_PEOPLE = "EMAIL|MAIL|MESSAGE|MESSAG|SMS|CALL|INVITE|INVIT|INVITATION";
// A name written as one word ("sendmessage") has no word boundary to find these at.
const REDLINE_INSIDE = /SEND(MESSAGE|MAIL|EMAIL|SMS|TEXT|DM|REPLY|INVITE)|(MESSAGE|MAIL|EMAIL)SEND|PLACEORDER|MAKEPAYMENT|CHECKOUT/;
// Creating one of these is the same as sending it.
const OUTBOUND_THING = "MESSAGE|MESSAG|EMAIL|MAIL|COMMENT|POST|TWEET|INVITATION";
const CREATES = "POST|CREATE|CREAT|WRITE|WRIT|PUBLISH|ADD|SUBMIT|SCHEDULE|SCHEDUL";
// Giving someone else a way in, or a way for the owner's things to go out by themselves: who may
// see a file, who may act for the owner, where mail is forwarded or answered automatically,
// making something public. A red line unless the name is plainly only a look-up.
const GIVES_ACCESS = "PERMISSION|ACL|DELEGATE|DELEGAT|DELEGATION|AUTOFORWARD|VACATION|AUTOREPLY|AUTORESPONDER|COLLABORATOR|PUBLISH|PUBLIC|VISIBILITY|WEBHOOK|OWNERSHIP|GRANT";
const GIVES_ACCESS_INSIDE = /PERMISSION|AUTOFORWARD|FORWARDING|AUTOREPL|VACATION|COLLABORATOR|DELEGAT|MAKEPUBLIC|WEBHOOK/;
const JOINS = "MEMBER|COLLABORATOR|GUEST|DELEGATE|DELEGAT";
const CHAT = "SLACK|DISCORD|TEAMS|WHATSAPP|TELEGRAM|CHAT|CHANNEL";
/**
 * Actions that cannot be allowed for good, whatever the owner tapped before: they destroy
 * things, act on many things at once, or change who has access or what happens to mail by
 * itself. Each one is shown and asked for every time.
 */
const NEVER_FOR_GOOD = /DELET|TRASH|EMPTY|PURG|REMOV|BATCH|BULK|FILTER|PERMISSION|ERASE|WIPE|DESTROY|CLEAR/;
export const neverForGood = (name: string) => NEVER_FOR_GOOD.test(name.toUpperCase().replace(/[^A-Z]/g, ""));
const READ = "GET|LIST|FETCH|SEARCH|FIND|READ|RETRIEVE|RETRIEV|QUERY|QUERI|VIEW|SHOW|LOOKUP|DESCRIBE|DESCRIB|COUNT";
const WRITE =
  "CREATE|CREAT|ADD|UPDATE|UPDAT|EDIT|DELETE|DELET|REMOVE|REMOV|SET|PUT|PATCH|POST|WRITE|WRIT|INSERT|MOVE|MOV|ARCHIVE|ARCHIV|TRASH|UPLOAD|PUBLISH|MODIFY|MODIFI|RENAME|RENAM|MERGE|MERG|CLOSE|CLOS|OPEN|RUN|EXECUTE|EXECUT|START|STOP|CANCEL|ACCEPT|DECLINE|DECLIN|APPROVE|APPROV|ASSIGN|MARK|STAR|LIKE|LIK|FOLLOW|CHECK|OUT|SUBMIT|EMPTY|EMPTI|PURGE|PURG|ERASE|ERAS|WIPE|WIP|CLEAR|DESTROY";

/** A connected service's action that reaches out to the open web, whatever it is called a read of. */
const OPEN_WEB = /(^|_)(HTTP|URL|WEBPAGE|WEB_?PAGE|SCRAPE|SCRAP|CRAWL|BROWSE|BROWSER|WEB_?SEARCH|SEARCH_?WEB|FETCH_?(URL|WEB)|OPEN_?URL)(_|$)/;

/** Whether a connected service's action reaches the open web. */
export const isOpenWeb = (name: string) => OPEN_WEB.test(name.toUpperCase());

/** Anything not clearly a read is treated as a write, so unknown tools ask first. */
export function classifyByName(name: string, hints: { readOnly?: boolean } = {}): Risk {
  const w = words(name);
  const pureRead = has(w, READ) && !has(w, WRITE);
  if (has(w, REDLINE)) return "redline";
  if (has(w, REDLINE_UNLESS_READ) && !pureRead) return "redline";
  if (w.includes("CHECK") && w.includes("OUT")) return "redline";
  if (has(w, CREATES) && has(w, OUTBOUND_THING) && !w.includes("DRAFT")) return "redline";
  const inside = name.toUpperCase().replace(/[^A-Z]/g, "");
  if (REDLINE_INSIDE.test(inside)) return "redline";
  // Who has access, and what leaves by itself.
  if ((has(w, GIVES_ACCESS) || GIVES_ACCESS_INSIDE.test(inside)) && !pureRead) return "redline";
  if (w.includes("AUTO") && has(w, "FORWARD|REPLY|REPLI|RESPONSE|RESPOND|RESPONDER")) return "redline";
  if (has(w, JOINS) && has(w, "ADD|INVITE|INVIT|CREATE|CREAT|INSERT")) return "redline";
  if (w.includes("KEY") && has(w, "DEPLOY|SSH|API|ACCESS|ACCES") && !pureRead) return "redline";
  if (w.includes("REQUEST") && has(w, "ACCESS|ACCES|REVIEW|REVIEWER")) return "redline";
  // A mail filter can forward or delete what arrives, without anyone looking.
  if (w.includes("FILTER") && !pureRead && (has(w, "GMAIL|MAIL|EMAIL|OUTLOOK|INBOX") || has(w, "CREATE|CREAT|ADD|INSERT|UPDATE|UPDAT|SET|PUT|PATCH|DELETE|DELET|REMOVE|REMOV"))) return "redline";
  // Changing what was already posted, or putting a file into a chat, is speaking to the people there.
  if (has(w, "UPDATE|UPDAT|EDIT") && (has(w, "COMMENT|POST|TWEET") || (has(w, CHAT) && has(w, "MESSAGE|MESSAG")))) return "redline";
  if (w.includes("UPLOAD") && has(w, CHAT)) return "redline";
  // A service's own word that a tool only reads is believed when the name does not say otherwise:
  // it can turn an unknown tool into a look-up, never one whose name says it changes something.
  if (hints.readOnly && !has(w, WRITE) && (has(w, READ) || !has(w, REACHES_PEOPLE))) return "read";
  return pureRead ? "read" : "write";
}

/** An email address, or a filled-in list of attendees, anywhere in an action's arguments. */
const mentionsPeople = (input: unknown) => {
  const text = JSON.stringify(input ?? {});
  return /[^\s"@<>]+@[^\s"@<>]+\.[a-z]{2,}/i.test(text) || /"attendees?"\s*:\s*(\[\s*[^\]\s]|"[^"])/i.test(text);
};

/** Every email address in the action is one of the owner's own, and there is at least one. */
export function onlyToOwner(input: unknown): boolean {
  if (!config.ownerEmails.length || !input || typeof input !== "object") return false;
  const text = JSON.stringify(input).toLowerCase();
  // Recipients named some other way than by address (a contact, a group, a list) cannot be judged.
  if (Object.keys(input as object).some((k) => /contact|group|list|recipient_id|audience/i.test(k) && (input as any)[k] != null && String((input as any)[k]).length > 0 && !/@/.test(String((input as any)[k])))) return false;
  // Every "@" anywhere in the action must belong to one of the owner's own addresses. An
  // address this cannot recognise (quoted, unusual, in the body) therefore counts against it,
  // and the send asks as usual.
  const ats = (text.match(/@/g) ?? []).length;
  let own = 0;
  // Whole addresses only: "notme@home.test" is not "me@home.test".
  for (const mine of config.ownerEmails) own += (text.match(new RegExp(`(?<![a-z0-9._%+-])${mine.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![a-z0-9._%+-])`, "gi")) ?? []).length;
  return own > 0 && ats === own;
}

/**
 * The risk of a connector's action. Mostly decided by its name, but a calendar is a way of
 * writing to other people: an event with guests emails them an invitation, deleting or
 * changing one emails them too, and a sharing rule gives someone access. Those are red lines
 * (asked every time, never allowed for good), while an event that involves nobody else stays
 * an ordinary change.
 */
export function connectorRisk(name: string, hints: { readOnly?: boolean } = {}): Risk | ((input: unknown) => Risk) {
  const base = classifyByName(name, hints);
  const w = words(name);
  // Mail addressed to nobody but the owner is a note to self. Replies and forwards are not
  // judged this way: who they reach is decided by the thread, not by what is written here.
  if (base === "redline" && has(w, "EMAIL|MAIL|GMAIL") && has(w, "SEND") && !has(w, "REPLY|REPLI|FORWARD|DRAFT")) return (input) => (onlyToOwner(input) ? "safe" : "redline");
  // Emptying or deleting a whole calendar cancels every event on it, and the guests are told. Whatever the service says it only reads.
  if (base !== "redline" && /CALENDAR/.test(name.toUpperCase()) && has(w, "DELETE|DELET|CLEAR|REMOVE|REMOV")) return "redline";
  if (base !== "write") return base;
  if (w.includes("ACL")) return "redline";
  const event = has(w, "EVENT|QUICK|ATTENDEE|ATTENDE");
  if (!event) return base;
  if (has(w, "DELETE|DELET|REMOVE|REMOV|CANCEL|BATCH|ATTENDEE|ATTENDE|MOVE|MOV")) return "redline";
  return (input) => (mentionsPeople(input) ? "redline" : "write");
}

// ---- the decision ----

interface Decision {
  action: "allow" | "ask" | "deny";
  /** Must be answered by the owner in person, every time: no "Always allow", no automatic review. */
  redline: boolean;
  why: string;
}

/**
 * A change in a connected service that touches only the owner's own things, that nobody else
 * sees, and that can be undone: an event with no guests added or changed, a draft saved (never
 * sent), mail marked read. Decided by code from the action's name and its real arguments.
 * `othersSee` is what code found when it read the thing being changed (an event that already
 * has guests, or repeats): then it is not the owner's alone, whatever the arguments say.
 */
export function ownChange(tool: ToolDef, input: unknown, othersSee = false): boolean {
  if (othersSee) return false;
  if (tool.own !== undefined) return typeof tool.own === "function" ? tool.own(input) : tool.own;
  if (!tool.service || neverForGood(tool.name)) return false;
  const w = words(tool.name);
  // A draft is words waiting in the owner's own mailbox.
  if (w.includes("DRAFT") && has(w, "CREATE|CREAT|UPDATE|UPDAT|SAVE|SAV|EDIT|PATCH") && !has(w, "SEND|DELETE|DELET")) return true;
  // An event that involves nobody else (connectorRisk has already made one with guests a red line).
  if (/CALENDAR/.test(tool.name.toUpperCase()) && has(w, "EVENT|QUICK") && has(w, "CREATE|CREAT|ADD|INSERT|UPDATE|UPDAT|PATCH|EDIT")) return true;
  // Marking mail read, and nothing else done to it in the same call.
  if (has(w, "MARK") && has(w, "READ")) return true;
  if (has(w, "LABEL|MODIFY|MODIFI") && has(w, "MAIL|GMAIL|EMAIL|MESSAGE|MESSAG|THREAD")) {
    const text = JSON.stringify(input ?? {});
    const removes = text.match(/"remove_?label_?ids?"\s*:\s*\[([^\]]*)\]/i)?.[1] ?? "";
    const adds = text.match(/"add_?label_?ids?"\s*:\s*\[([^\]]*)\]/i)?.[1] ?? "";
    return /^\s*"UNREAD"\s*$/.test(removes) && !adds.trim();
  }
  return false;
}

/**
 * The whole rule, in order. A card is for what leaves the owner's hands: words sent to another
 * person, a call, money, their details given to someone, a thing deleted or changed where
 * others see it; and for a change to how the assistant itself behaves from now on, made while
 * text from outside is in view. Looking something up never asks, and neither does the
 * assistant's own record-keeping or a change to the owner's own things that nobody else sees.
 * What makes that safe is that the exits are closed here, in code, whatever a run has read.
 */
export function decide(tool: ToolDef, input: unknown, ctx: TurnContext, policy = loadPolicy(), othersSee = false): Decision {
  const risk = riskOf(tool, input);
  if (policy.deny.includes(tool.name)) return { action: "deny", redline: false, why: "You switched this action off in your policy." };
  if (risk === "redline") return { action: "ask", redline: true, why: "" };
  if (policy.alwaysAsk.includes(tool.name)) return { action: "ask", redline: true, why: "Your policy says to ask every time for this." };
  const special = tool.asks?.(input, ctx);
  if (special) return { action: "ask", redline: true, why: special };
  if (risk === "write") {
    if (othersSee) return { action: "ask", redline: true, why: "" };
    if (ownChange(tool, input)) return { action: "allow", redline: false, why: "" };
    // Deleting, bulk changes and access changes are asked for each time, even if the name sits in the allowed list.
    if (neverForGood(tool.name)) return { action: "ask", redline: false, why: "This deletes things, changes many at once, or changes who has access." };
    if (!policy.alwaysAllow.includes(tool.name)) return { action: "ask", redline: false, why: "This changes something in one of your services, and you have not allowed it for good." };
    if (ctx.tainted) return { action: "ask", redline: false, why: "You normally allow this, but I have just read text from outside, so I am checking." };
  }
  // Looking something up in the owner's own accounts never asks. The one kind of "look-up" that is also a way out is a
  // connected service that fetches from the open web: after outside content has been read, what it is asked to fetch
  // could carry something of theirs with it, so that one is checked.
  if (risk === "read" && tool.service && ctx.tainted && OPEN_WEB.test(tool.name.toUpperCase())) return { action: "ask", redline: false, why: "This fetches from the open web through a connected service, and I have just read text from outside." };
  if ((ctx.tainted || ctx.afterOutside) && (typeof tool.standing === "function" ? tool.standing(input) : tool.standing)) return { action: "ask", redline: false, why: "This changes what I remember or do from now on, and I have just read text from outside." };
  return { action: "allow", redline: false, why: "" };
}

// ---- asking the owner ----

interface ApprovalRequest {
  id: string;
  /** What will happen, rendered by code from the real arguments: a sentence, then the exact words. */
  text: string;
  /** Everything else about the action, for anyone who wants to check it: shown folded under the card. */
  details?: string;
  /** Whether to offer "Always allow". Never true for red lines. */
  canAlways: boolean;
  /** Button wording, when the question is not approve/deny. */
  labels?: { yes: string; no: string };
}

export type Answer = "approve" | "always" | "deny";
type Outcome = Answer | "timeout" | "unavailable" | "superseded";

let approver: ((req: ApprovalRequest) => Promise<void> | void) | undefined;
/** The chat channel registers how to show an approval card to the owner. */
export const setApprover = (fn: typeof approver) => void (approver = fn);

/**
 * An approval card taken apart, for a screen that can lay it out. It holds everything the
 * printed card says and nothing it does not: what will happen, the facts about it that code
 * wrote (who it goes to, what it replies to), the exact words, and what is folded away.
 */
export interface CardView {
  head: string;
  /** "To", "Subject", "When": a label and what it says. */
  facts: Array<[string, string]>;
  /** Lines of code's own with no label ("everyone in it sees it"). */
  notes: string[];
  /** The exact words that will go out. */
  words: string;
  /** Several actions on one card, each with its own first line and words. */
  items: Array<{ head: string; words: string }>;
  why: string;
  more: string;
}
const views = new Map<string, CardView>();
/** The parts of a card that has been raised. */
export const cardView = (id: string): CardView | undefined => views.get(id);
/** Lines like "To: Ada" at the top of a text are facts; what follows them is not. */
const LABELLED = /^([A-Z][A-Za-z' ]{1,22}): (\S.*)$/;
export function viewOf(o: { head: string; body: string; words?: string; items?: CardView["items"]; why: string; details?: string }): CardView {
  const facts: CardView["facts"] = [];
  const notes: string[] = [];
  let words = o.words?.trim() ?? "";
  // The words are known to code: what is left of the body is what it wrote about them.
  let rest = o.items?.length ? "" : words && o.body.trim().endsWith(words) ? o.body.trim().slice(0, -words.length).trim() : words ? o.body.replace(words, "").trim() : o.body.trim();
  const sort = (block: string) => {
    for (const l of block.split("\n").map((x) => x.trim()).filter(Boolean)) {
      const m = l.match(LABELLED);
      if (m) facts.push([m[1], m[2]]);
      else notes.push(l);
    }
  };
  if (words) {
    sort(rest);
    // A mail written out whole: its To and Subject, a gap, and then what it says.
    const [first, ...after] = words.split(/\n{2,}/);
    if (after.length && first.split("\n").every((l) => LABELLED.test(l.trim()))) (sort(first), (words = after.join("\n\n")));
  } else if (rest) {
    const [first, ...after] = rest.split(/\n{2,}/);
    if (first.split("\n").every((l) => LABELLED.test(l.trim()))) (sort(first), (rest = after.join("\n\n")));
    words = rest;
  }
  return { head: o.head.trim().replace(/:$/, ""), facts, notes, words, items: o.items ?? [], why: o.why.trim(), more: o.details?.trim() ?? "" };
}

const pending = new Map<string, { done: (a: Outcome) => void; replaces?: string; turn: number; title: string; line: string; at: number; print: string }>();
/** The cards still waiting for an answer: each one's first line, and when it was raised. */
export const pendingCards = (): Array<{ id: string; line: string; at: number }> => [...pending].map(([id, p]) => ({ id, line: p.line, at: p.at }));

/**
 * Told when a request stops waiting, with how: answered in the chat, answered on the phone,
 * timed out, or replaced by a newer version of the same action. The chat uses this to take the
 * buttons off a card that can no longer be answered.
 */
export const approvalClosers = new Set<(id: string, outcome: string, via: "chat" | "phone" | "system") => void>();
const closed = (id: string, outcome: string, via: "chat" | "phone" | "system") => {
  for (const fn of approvalClosers) {
    try {
      fn(id, outcome, via);
    } catch (e) {
      console.error("[policy] an approval closer failed:", e);
    }
  }
};

/** An approval request as something other than the chat can present it (the phone line). */
export interface Ask {
  id: string;
  title: string;
  body: string;
  /** The action as a sentence to say aloud, built from its real arguments. */
  spoken: string;
  /** Who raised it ("main assistant", a task's label) and, for the main assistant, in which turn. */
  label: string;
  turn: number;
}
/** Told about every approval request as it is raised. The chat card is still sent as well. */
export const approvalWatchers = new Set<(ask: Ask) => void>();
/** Whether a request is still waiting for an answer. */
export const approvalPending = (id: string) => pending.has(id);

/**
 * Called by the chat channel when the owner taps a button, and by the phone line when they press
 * a key or say yes or no. Returns false if the request is gone. How it was answered is written
 * down, with the card's title and never what the card said.
 */
export function answerApproval(id: string, answer: Answer, via: "chat" | "phone" | "phone key" | "phone voice" = "chat"): boolean {
  const p = pending.get(id);
  if (!p) return false;
  p.done(answer);
  try {
    // The card's kind, a fingerprint of exactly what it said (its words are not kept), and how long it waited.
    audit({ label: "owner" }, "approval", { card: p.title.replace(/\s+/g, " ").slice(0, 200), print: p.print, waited_s: Math.round((Date.now() - p.at) / 1000) }, `${answer} by ${via}`);
  } catch (e) {
    console.error("[policy] could not record how an approval was answered:", (e as Error).message);
  }
  closed(id, answer, via === "chat" ? "chat" : "phone");
  return true;
}

/** How long a background task waits on a card before giving up on that step. */
const WORKER_TIMEOUT_MS = 20 * 60_000;
/** Cards from the main assistant do not hold up the chat, so they can wait much longer. */
export const DEFERRED_TIMEOUT_MS = 24 * 60 * 60_000;

export const approvalsAvailable = () => Boolean(approver);

export async function requestApproval(opts: {
  /** The kind of action, in a few words. Kept in the record of how the card was answered. */
  title: string;
  /** The first line of the card, when it says more than the title does: what will happen, in a sentence. */
  headline?: string;
  body: string;
  /** Shown folded under the card. */
  details?: string;
  /** The part of `body` that is the exact words to go out, and, for several actions on one card, each of them. Only how the card is laid out rests on these. */
  words?: string;
  items?: CardView["items"];
  /** Said on the card only when it is not obvious why this one asks. */
  why: string;
  redline: boolean;
  /** False when this action may never be allowed for good, though it is not a red line (a delete, a bulk change). Red lines never offer it either way. */
  canAlways?: boolean;
  ctx: TurnContext;
  timeoutMs?: number;
  labels?: { yes: string; no: string };
  /** How to say it on the phone. */
  spoken?: string;
  /**
   * What this request is about (the action and who or what it is aimed at). A request still
   * waiting with the same key is an earlier version of this one, and is withdrawn.
   */
  replaces?: string;
}): Promise<Outcome> {
  if (!approver) return "unavailable";
  const id = crypto.randomBytes(9).toString("base64url");
  // A card from a background task says which one; the main assistant's needs no label.
  const from = opts.ctx.agent === "main" || opts.ctx.label === "main assistant" ? "" : `(${opts.ctx.label}) `;
  const text = [`${from}${(opts.headline ?? opts.title).trim()}`, opts.body.trim(), opts.why ? `Asking because: ${opts.why.replace(/^This /, "this ").replace(/^You /, "you ")}` : ""].filter(Boolean).join("\n\n");
  const timeoutMs = opts.timeoutMs ?? WORKER_TIMEOUT_MS;
  views.set(id, viewOf({ head: `${from}${(opts.headline ?? opts.title).trim()}`, body: opts.body, words: opts.words, items: opts.items, why: opts.why, details: opts.details }));
  if (views.size > 200) views.delete(views.keys().next().value!);

  return new Promise<Outcome>((resolve) => {
    const done = (a: Outcome) => {
      clearTimeout(timer);
      pending.delete(id);
      opts.ctx.signal?.removeEventListener("abort", onAbort);
      resolve(a);
    };
    const onAbort = () => done("timeout");
    const timer = setTimeout(() => (done("timeout"), closed(id, "timeout", "system")), timeoutMs);
    timer.unref?.();
    opts.ctx.signal?.addEventListener("abort", onAbort);
    if (opts.replaces) {
      for (const [old, p] of pending) {
        // Two requests in one turn are two things ("text Arun the address, and separately the
        // door code"), not two versions of one.
        if (p.replaces !== opts.replaces || p.turn === opts.ctx.turn) continue;
        p.done("superseded");
        closed(old, "superseded", "system");
      }
    }
    pending.set(id, { done, replaces: opts.replaces, turn: opts.ctx.turn, title: opts.title, line: text.split("\n")[0].slice(0, 200), at: Date.now(), print: crypto.createHash("sha256").update(`${text}\n${opts.details ?? ""}`).digest("hex").slice(0, 16) });
    for (const watch of approvalWatchers) {
      try {
        watch({ id, title: opts.title, body: opts.body, spoken: opts.spoken ?? `${opts.title}.`, label: opts.ctx.label, turn: opts.ctx.turn });
      } catch (e) {
        console.error("[policy] an approval watcher failed:", e);
      }
    }
    Promise.resolve(approver!({ id, text, details: opts.details?.trim() || undefined, canAlways: !opts.redline && opts.canAlways !== false, labels: opts.labels })).catch((e) => {
      console.error("[policy] could not show approval card:", e);
      done("unavailable");
    });
  });
}

/**
 * Withdraw cards that are still waiting, because what they were about has changed under them
 * (a draft was edited after its send card went up). Returns how many were withdrawn.
 */
export function withdrawPending(match: (about: string) => boolean): number {
  let n = 0;
  for (const [id, p] of [...pending]) {
    if (!p.replaces || !match(p.replaces)) continue;
    p.done("superseded");
    closed(id, "superseded", "system");
    n++;
  }
  return n;
}

/** How many approval cards are waiting for an answer. */
export const approvalsWaiting = () => pending.size;

/** Every card still waiting is given up on now, as if its time had run out: each closes as "expired" on the card and to whoever asked. */
export function expirePending(): number {
  const n = pending.size;
  for (const [id, p] of [...pending]) {
    p.done("timeout");
    closed(id, "timeout", "system");
  }
  return n;
}

let auditScrub: (workerId: number | undefined, text: string) => string = (_id, text) => text;
/** The browser registers how a web task's sign-in names and codes are taken out of what is written down. */
export const setAuditScrub = (fn: typeof auditScrub) => void (auditScrub = fn);

/**
 * A link can itself be a key: the part after "token=" or "code=" manages a booking, resets a
 * password or signs someone in. The record keeps where a link went and not that part.
 */
export const hideLinkSecrets = (text: string) =>
  text
    .replace(/([?&#;](?:[\w.-]*(?:token|key|sig|signature|secret|session|sid|jwt|ticket|password|passwd|auth|otp|code|magic|invite|verif|confirm|reset|unsub|nonce|hash)[\w.-]*)=)[^&#"'\s\\<>]{6,}/gi, "$1[hidden]")
    // A short link whose whole path is one opaque key (a booking's manage link): the site is kept, the key is not.
    .replace(/(https?:\/\/[^\s"'<>?#/]+\/(?:l|r|m|go|link|manage|booking|reservation|confirm)\/)[A-Za-z0-9_-]{8,}(?=["'\s<>?#]|$)/gi, "$1[hidden]")
    // The same kind of key written into the path: /reset/<key>, /verify/<key>, /invite/<key>.
    .replace(/(https?:\/\/[^\s"'<>?#]*\/(?:reset|reset-password|verify|verification|confirm|confirmation|magic|magic-link|token|invite|invitation|unsubscribe|activate|activation|auth|login|signin|sso|callback)\/)[A-Za-z0-9._~%-]{16,}/gi, "$1[hidden]");

export function audit(ctx: Pick<TurnContext, "label"> & { workerId?: number }, tool: string, input: unknown, outcome: string) {
  // A web task that has signed in may have put the owner's sign-in name in what it wrote (a caption, a note): not kept.
  const text = (s: string) => hideLinkSecrets(auditScrub(ctx.workerId, s));
  run("INSERT INTO audit (at, agent, tool, input, outcome) VALUES (?, ?, ?, ?, ?)", Date.now(), ctx.label, tool, text(JSON.stringify(input ?? {})).slice(0, 4000), text(outcome));
}

/** Give or withdraw a standing permission. Only ever called from a button press or a typed command. */
export function setAlwaysAllow(tool: string, allowed: boolean, lookUp = false) {
  // Withdrawing is always possible; granting is refused for what must be asked each time. A
  // look-up changes nothing, whatever its name mentions ("list filters").
  if (allowed && neverForGood(tool) && !lookUp) return;
  const p = loadPolicy();
  const has = p.alwaysAllow.includes(tool);
  if (allowed === has) return;
  savePolicy({ ...p, alwaysAllow: allowed ? [...p.alwaysAllow, tool] : p.alwaysAllow.filter((n) => n !== tool) });
  audit({ label: "owner" }, tool, {}, allowed ? "standing permission granted" : "standing permission withdrawn");
}

/** Plain-language rules, shown to the owner by /policy and to the model in its prompt. */
export function policySummary(p = loadPolicy()): string {
  return [
    "Always needs approval, with no exceptions: sending email or messages to other people, posting comments, phoning other people, anything that spends money or commits them (a buy, pay or confirm button in the browser included), inviting people or changing an event other people are on, sharing, changing who has access to something or what happens to their mail by itself, signing in to a website as them or working inside one of their accounts there, giving their personal details to a site, a web task whose instructions carry their personal details, and deleting things.",
    "Needs approval unless they allowed it for good: any other change in a connected service that is not theirs alone.",
    "Never needs approval: reading and searching anything of theirs; reminders, lists, notes, waits, the people and projects files; saving a draft that is not sent; adding or changing an event of their own with no guests; marking mail read. They are told about these, not asked.",
    "Needs approval only after text from outside has been read in the same run: saving or changing a memory, a skill, a saved personal detail, or anything to be carried out by itself later.",
    "Never, under any circumstances: a model seeing, holding or typing one of their passwords or codes (the program types them, only into the site they belong to), typing card numbers into web pages, opening addresses on their home network, a web search that carries their saved personal details.",
    `Allowed for good: ${p.alwaysAllow.join(", ") || "nothing yet"}.`,
    ...(p.alwaysAsk.length ? [`Extra actions that always ask: ${p.alwaysAsk.join(", ")}.`] : []),
    ...(p.deny.length ? [`Switched off: ${p.deny.join(", ")}.`] : []),
  ].join("\n");
}

// ---- a moment to change your mind ---------------------------------------------------------

/**
 * After a send has been approved, the chat shows "Sending in 20 seconds" with a Cancel button.
 * Returns true if the owner cancelled. With no chat to show it in, there is no wait.
 */
let undoer: ((what: string, seconds: number) => Promise<boolean>) | undefined;
export const setUndoer = (fn: typeof undoer) => void (undoer = fn);
export const undoWindow = (what: string, seconds: number): Promise<boolean> => (undoer && seconds > 0 ? undoer(what, seconds).catch(() => false) : Promise.resolve(false));
