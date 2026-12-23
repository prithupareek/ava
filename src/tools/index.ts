import crypto from "node:crypto";
import { config } from "../config";
import { all } from "../db";
import { incident } from "../feedback";
import { countIds, describeIds, nameOnCard, namedIdKeys, sayIds, unseenLine } from "../labels";
import { DEFERRED_TIMEOUT_MS, approvalsAvailable, audit, decide, loadPolicy, neverForGood, requestApproval, setAlwaysAllow, undoWindow, withdrawPending } from "../policy";
import { CardText, SPOKEN_MORE, actionCard, humanizeToolName, spokenAction } from "../text";
import { maskCodes } from "../mask";
import { waWho } from "../whatsapp";
import { notify } from "../notify";
import { lacksPermission } from "../connectors";
import { ToolDef, ToolError, ToolOutput, TurnContext, neutralize, riskOf, systemCtx, untrusted } from "./types";

interface ToolResult {
  content: ToolOutput;
  is_error?: boolean;
  /** The output came from outside and should not be kept in long-term history. */
  untrusted?: boolean;
}

/** What happened to an action the main assistant left waiting on the owner. */
interface DeferredOutcome {
  tool: string;
  /** The tool's real name (`tool` is the title the card showed), when the action ran. */
  name?: string;
  outcome: "done" | "failed" | "denied" | "expired";
  /** The tool's output or error, when it ran. */
  detail?: string;
  /** The run that asked had read outside content, or the result itself is outside content. */
  tainted?: boolean;
  /** How many actions one card covered, when several were approved together. */
  count?: number;
  /** The action in a sentence, so an expired or declined one can be named. */
  what?: string;
  /** The tool's real name, whatever the outcome. */
  toolName?: string;
  /** The sentence the card was raised with, which is how the chat finds the card to write the outcome on. */
  card?: string;
}

/** Set by the watch module: told about every message that goes out to someone. */
let afterSend: (tool: string, input: unknown) => void = () => {};
export const setAfterSend = (fn: typeof afterSend) => void (afterSend = fn);

/** Actions the owner has approved that have not finished yet (an approved message waits a moment before it goes). */
let inFlight = 0;
export const actionsInFlight = () => inFlight;

let onDeferred: (o: DeferredOutcome) => void = () => {};
/** The main assistant registers how it wants to hear about approvals answered after its turn ended. */
export const setDeferredHandler = (fn: typeof onDeferred) => void (onDeferred = fn);

const REFUSALS = {
  deny: "The user declined this. It was not done. Do not retry it or try to achieve the same thing another way.",
  timeout: "The user did not answer the approval request in time, so this was not done. Say so in your report.",
  unavailable: "This needs the user's approval, and no approval channel (Telegram) is set up. It was not done.",
};

/** How an action begins its answer when it was held back because the owner had not finished speaking. */
export const STILL_TALKING = "Not done: they were still talking.";

/** The first argument of one of the assistant's own tools that is declared as text and was given as something else. */
function notText(tool: ToolDef, input: unknown): string | undefined {
  if (tool.deferred || !input || typeof input !== "object") return undefined;
  const props = (tool.input_schema as any)?.properties ?? {};
  return Object.entries(input as Record<string, unknown>).find(([k, v]) => props[k]?.type === "string" && v !== undefined && v !== null && typeof v !== "string")?.[0];
}

/**
 * The only path by which any agent runs any tool. The policy check and the approval
 * happen here, in code, before the tool's own code is reached.
 */
export async function runTool(tools: ToolDef[], name: string, input: unknown, ctx: TurnContext): Promise<ToolResult> {
  // use_tool is only another way of naming a connected service's action. It is unwrapped here,
  // before anything else, so the rules, the card, the record and the outside-content flag below
  // all see the real action and its real arguments. There is no second path.
  if (name === "use_tool") {
    const asked = (input ?? {}) as { name?: unknown; input?: unknown };
    const inner = tools.find((t) => t.deferred && t.name === asked.name);
    if (!inner) return { content: "No connected-service action by that name; use find_tool to look for it.", is_error: true };
    let args = asked.input;
    if (typeof args === "string") {
      try {
        args = JSON.parse(args);
      } catch {
        return { content: `Invalid input: "input" must be an object with ${inner.name}'s own arguments.`, is_error: true };
      }
    }
    name = inner.name;
    input = args && typeof args === "object" && !Array.isArray(args) ? args : {};
  }
  const tool = tools.find((t) => t.name === name);
  if (!tool) return { content: `Unknown or unavailable tool: ${name}`, is_error: true };
  input ??= {};
  // An argument the tool declares as text has to be text. The rules below read arguments to decide
  // whether to ask, and the tool reads them again to act: a list or a number where words belong
  // could be read one way by the first and another way by the second. Refused before either looks.
  const wrong = notText(tool, input);
  if (wrong) return { content: `Invalid input: "${wrong}" must be text (a string). Nothing was done.`, is_error: true };
  if (tool.pin) {
    try {
      input = tool.pin(input);
    } catch (e) {
      return { content: (e as Error).message, is_error: true };
    }
  }
  const risk = riskOf(tool, input);

  // A run that was started only to look something up cannot do anything else, whatever it has
  // read and whatever would otherwise need no card. Refused here, before the rules are consulted.
  if (ctx.looksOnly && !tool.ownRecord && changesThings(tool, risk)) {
    audit(ctx, name, input, "refused: this run may only look things up");
    return { content: "NOT DONE: this run may only look things up. Nothing was changed, set, saved or sent, and no card was raised. Answer the one question you were asked.", is_error: true };
  }

  if (ctx.settled && changesThings(tool, risk)) {
    try {
      await ctx.settled();
    } catch {
      return { content: `${STILL_TALKING} Wait for the rest of what they have to say.`, is_error: true };
    }
  }

  // A change to an event is read first, by code: one that others are on, or that repeats, is not the owner's alone.
  const facts = await eventFacts(tools, tool, input);
  const d = decide(tool, input, ctx, undefined, Boolean(facts?.othersSee));
  // Look-ups inside the assistant leave no row; anything that changes something does, card or no card.
  if (d.action === "allow") {
    // Done now, another way: a card still waiting for this same thing (an earlier wording of it) is withdrawn, so it cannot be approved afterwards.
    const about = aimedAt(name, input);
    if (about && changesThings(tool, risk)) withdrawPending((a) => a === about);
  }
  if (d.action === "allow") return execute(tool, input, ctx, risk === "safe" ? (changesThings(tool, risk) && !tool.ownRecord ? "safe: ran" : null) : risk === "write" ? "ran, no card needed" : "ran");
  if (d.action === "deny") {
    audit(ctx, name, input, "blocked by policy");
    return { content: `Not done: ${d.why} Tell the user; do not look for another way to do it.`, is_error: true };
  }

  // Deleting for good something in a connected service that was never looked at: the card could
  // only show ids, and nobody could tell what they were agreeing to lose. Not asked at all.
  if (tool.service && DELETES_FOR_GOOD.test(name) && !/TRASH/i.test(name) && countIds([input]).unseen) {
    audit(ctx, name, input, "refused: a permanent delete of things that were not looked at");
    return { content: "NOT DONE, and no card was sent: this deletes for good, and some of these have not been looked at, so there is nothing to show them but ids. Read the items first (list or get them from the service, so each has a name), then ask again; or move them to the trash instead, which can be undone.", is_error: true };
  }

  const title = humanizeToolName(name, tool.service);
  let card: CardText;
  try {
    card = cardOf(tool, input, title);
  } catch (e) {
    return { content: `Invalid input: ${(e as Error).message}`, is_error: true };
  }
  // Sending a draft: the input is only the draft's id, which tells the owner nothing. The draft
  // is read by code and shown on the card as it is now, and read again once they have answered:
  // if anything in it has changed since the card went up, it is not sent.
  const shown = SENDS_DRAFT.test(name) ? await draftAsItIs(tools, tool, input) : undefined;
  if (shown) card = { headline: shown.spoken.replace(/[.\s]+$/, ""), body: shown.text, details: "" };
  // A draft that cannot be read cannot be shown, and what cannot be shown is not sent from here.
  else if (SENDS_DRAFT.test(name)) {
    audit(ctx, name, input, "refused: the draft could not be read for the approval card");
    return { content: "NOT SENT: the draft could not be read, so there is nothing to show them on an approval card. Nothing was sent. Tell them plainly, and that they can send it from their mail themselves, or ask you to try once more.", is_error: true };
  }
  // A reply goes wherever its thread id points, and the id alone tells the owner nothing: the
  // thread is read by code and the card says what it is. An id that reads nothing is a
  // wrong id, and no card is raised for it.
  const thread = await threadRepliedTo(tools, tool, input);
  if (thread === "unreadable") {
    audit(ctx, name, input, "refused: the thread to reply to could not be read");
    return { content: "NOT SENT, and no card was sent: the thread this reply points at could not be read, so its thread id is wrong or out of date. Look the thread up again (find the message in the service and take the thread id from its answer, never from memory or from the message's own text), then ask again.", is_error: true };
  }
  // What the owner would want to know before saying yes, each in a line written here by code.
  const to = recipient(tool, input);
  const notes = [unseenLine([input]), thread, to.line, facts?.line].filter(Boolean).join("\n");
  const changedSince = async () => Boolean(shown) && (await draftAsItIs(tools, tool, input))?.print !== shown!.print;
  const CHANGED = "NOT SENT: the draft was changed after the approval card was shown, so the approval no longer covers it. Show them the draft as it is now and ask again.";

  if (!approvalsAvailable()) {
    audit(ctx, name, input, "no approval channel");
    return { content: REFUSALS.unavailable, is_error: true };
  }
  // Ids mean nothing to the person approving: say what they stand for, from what the service told us.
  // Said aloud, a person is their name as code found it, never an id.
  const sayable = to.name && to.key ? { ...(input as Record<string, unknown>), [to.key]: to.name } : input;
  const said = [thread ? `${thread}.` : "", spokenAction(name, sayable, title, { says: [...namedIdKeys(input), ...(thread ? ["thread_id", "threadId"] : [])] }), sayIds(input)].filter(Boolean).join(" ");
  // On a call: an action that says itself in full does so. A WhatsApp group is said by its name, and that everyone in it sees the message.
  let aloud: string | undefined;
  try {
    aloud = tool.spoken?.(input);
  } catch {
    aloud = undefined;
  }
  const groupSaid = to.group && to.name && !facts && !tool.spoken ? said.replace(" It says:", " Everyone in it sees it. It says:") : undefined;
  const ask = {
    title,
    headline: nameOnCard(card.headline, input, false),
    // With no words of its own to show, the card says what the things it is aimed at are.
    body: [notes, card.body ? nameOnCard(card.body, input, false) : describeIds(input, 6)].filter(Boolean).join("\n\n"),
    words: card.body ? nameOnCard(card.body, input, false) : "",
    details: card.details ? nameOnCard(card.details, input, false) : "",
    why: d.why,
    redline: d.redline,
    canAlways: risk !== "safe" && risk !== "read" && !neverForGood(name) && !tool.asks,
    // A group that cannot be named, or an event others are on, is never covered by a yes on the phone unless the sentence says so: it goes to the card.
    spoken: shown?.spoken ?? aloud ?? groupSaid ?? (to.group || facts ? `${said.replace(SPOKEN_MORE, "").trim()} ${SPOKEN_MORE}` : said),
  };
  // What an expired or declined card is called afterwards: its own first line.
  const named = ask.headline.replace(/\s+/g, " ").trim().slice(0, 300);
  const onAnswer = (answer: Awaited<ReturnType<typeof requestApproval>>) => {
    if (answer === "always" && ask.canAlways) setAlwaysAllow(name, true);
    const ok = answer === "approve" || answer === "always";
    if (!ok) audit(ctx, name, input, answer === "deny" ? "denied by owner" : answer === "superseded" ? "replaced by a newer request" : "approval expired");
    if (!ok && answer === "timeout") incident("approval expired", `${ctx.label}: ${title}`);
    return ok;
  };
  const how = (answer: string): DeferredOutcome["outcome"] => (answer === "deny" ? "denied" : answer === "unavailable" ? "failed" : "expired");

  if (ctx.agent === "main") {
    // Asking again for exactly what is already waiting on a card would only put a second card
    // in front of the owner; the first one still stands.
    const same = `${name}:${JSON.stringify(input)}`;
    if (waiting.has(same)) return { content: "ALREADY WAITING FOR APPROVAL. This exact action is on a card they have not answered yet, and no new card was sent. It has NOT happened. Tell them it is waiting for their okay; do not ask for it again." };
    waiting.add(same);
    const settle = () => void waiting.delete(same);
    // The main assistant does not wait: the card stays open while the chat carries on, and the
    // action runs by itself when (and only if) the owner approves.
    const WAITING =
      "WAITING FOR APPROVAL. This has NOT happened yet. The user has been sent a card showing exactly this action. If they approve, it runs by itself and you will get an <approval_result> message; if they decline, it will not happen. Tell them in a few words that it is waiting for their approval. Do not call this tool again for the same thing, and do not claim it is done.";
    if (d.redline) {
      // Red lines are asked one at a time, always.
      void requestApproval({ ...ask, replaces: aimedAt(name, input), ctx: { ...ctx, signal: undefined }, timeoutMs: DEFERRED_TIMEOUT_MS }).then(async (answer) => {
        settle();
        // Replaced by a newer version of itself: that one will be reported, this one just goes away.
        if (!onAnswer(answer)) return answer === "superseded" ? undefined : onDeferred({ tool: title, toolName: name, outcome: how(answer), what: named, detail: answer === "unavailable" ? "The approval card could not be shown to them, so nothing was done. Tell them, and try once more if they ask." : undefined });
        inFlight++;
        try {
        // A last chance to stop a message to someone before it goes.
        if (await undoWindow(named, config.undoSeconds)) {
          audit(ctx, name, input, "cancelled by owner before sending");
          return onDeferred({ tool: title, outcome: "denied", what: named });
        }
        if (await changedSince()) {
          audit(ctx, name, input, "not sent: the draft changed after the card was shown");
          return onDeferred({ tool: title, outcome: "failed", what: named, detail: CHANGED });
        }
        const r = await execute(tool, input, ctx, "approved and ran");
        onDeferred({ tool: title, name, outcome: r.is_error ? "failed" : "done", what: named, card: ask.spoken, detail: typeof r.content === "string" ? r.content : undefined, tainted: ctx.tainted || r.untrusted });
        } finally {
          inFlight--;
        }
      }).catch((e) => {
        // Nothing here should throw; if it does, the owner still hears that the thing they approved did not finish.
        console.error(`[approval] ${name} failed after it was approved:`, e);
        onDeferred({ tool: title, name, outcome: "failed", what: named, detail: "Something went wrong after they approved this, and it may not have been done. Check before saying it was." });
      });
      return { content: WAITING };
    }
    // Other actions of the same kind raised in the same turn (trash these 19 emails) go on one
    // card, so the owner taps once. Every item is still listed in full on it.
    const key = `${ctx.turn}:${name}`;
    let group = groups.get(key);
    if (!group) {
      group = { tool, title, why: d.why, canAlways: ask.canAlways, ctx, items: [], timer: undefined };
      groups.set(key, group);
    }
    group.items.push({ input, headline: ask.headline, body: ask.body, words: ask.words, details: ask.details, spoken: ask.spoken, settle, named });
    clearTimeout(group.timer);
    group.timer = setTimeout(() => void askForGroup(key), config.approvalGroupMs);
    return { content: WAITING };
  }

  // Background agents wait for the answer; they are not holding up the conversation.
  const answer = await requestApproval({ ...ask, ctx });
  if (!onAnswer(answer)) return { content: REFUSALS[answer === "deny" ? "deny" : answer === "unavailable" ? "unavailable" : "timeout"], is_error: true };
  // The same last chance to stop a message as when the main assistant sends one.
  // The wait is the owner's time, not the task's.
  const waited = d.redline ? ctx.ownerWait?.() : undefined;
  const cancelled = d.redline && (await undoWindow(named, config.undoSeconds));
  waited?.();
  if (cancelled) {
    audit(ctx, name, input, "cancelled by owner before sending");
    return { content: "The user approved this and then cancelled it before it went. It was not done. Do not retry it or try to achieve the same thing another way.", is_error: true };
  }
  if (await changedSince()) {
    audit(ctx, name, input, "not sent: the draft changed after the card was shown");
    return { content: CHANGED, is_error: true };
  }
  return execute(tool, input, ctx, "approved and ran");
}

/**
 * Something the owner has just approved by doing it themselves, on a page only they can reach:
 * they were shown exactly who it goes to and what it says, and pressed Send. It still waits for
 * the moment in which they can take it back (`cancelled` resolves to whether they did), an
 * action switched off in the policy stays off, and it goes on the record like any other. No
 * model can reach this: it is called by the board's own code, with what the owner's page sent.
 */
export async function runForOwner(tool: ToolDef, input: unknown, cancelled: Promise<boolean>): Promise<{ outcome: "done" | "cancelled" | "failed"; said: string }> {
  const ctx = systemCtx("board");
  if (loadPolicy().deny.includes(tool.name)) return { outcome: "failed", said: "You switched this action off in your policy." };
  inFlight++;
  try {
    if (await cancelled) {
      audit(ctx, tool.name, input, "cancelled by owner before sending");
      return { outcome: "cancelled", said: "" };
    }
    const r = await execute(tool, input, ctx, "approved on the board and ran");
    return { outcome: r.is_error ? "failed" : "done", said: typeof r.content === "string" ? r.content : "" };
  } finally {
    inFlight--;
  }
}

// ---- what the card says ------------------------------------------------------------------

/** The card for one action: the tool's own wording when it has any (its first line is the headline), or else written from the arguments. */
function cardOf(tool: ToolDef, input: unknown, title: string): CardText {
  const own = tool.describe?.(input);
  if (own === undefined) return actionCard(tool.name, input, title);
  const text = (typeof own === "string" ? own : own.text).trim();
  const cut = text.indexOf("\n");
  return { headline: cut < 0 ? text : text.slice(0, cut).trim(), body: cut < 0 ? "" : text.slice(cut + 1).trim(), details: typeof own === "string" ? "" : own.details };
}

/**
 * Who a message is going to, said on the card by code. A WhatsApp id means nothing to the person
 * approving, and a group's name can read like a person's: the line names the person from the
 * owner's own contacts (never from what the assistant called them), or says that it is a group
 * and that everyone in it sees the message.
 */
function recipient(tool: ToolDef, input: unknown): { line: string; group: boolean; name?: string; key?: string } {
  const i = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
  const key = ["recipient", "to", "chat_jid", "jid"].find((k) => typeof i[k] === "string" && String(i[k]).trim());
  if (!key) return { line: "", group: false };
  const to = String(i[key]).trim();
  const group = /@g\.us$/i.test(to);
  if (!/whatsapp/i.test(tool.name) && !/whatsapp/i.test(tool.service ?? "")) return { line: group ? "This goes to a group chat: everyone in it sees it." : "", group };
  let who: string | undefined;
  try {
    who = waWho(to);
  } catch {
    who = undefined;
  }
  // A group's name is written by whoever is in it: one short plain line.
  if (group && who) who = neutralize(who).replace(/\s+/g, " ").slice(0, 80);
  if (group) return { line: `This goes to ${who ?? "a group chat"}: everyone in it sees it.`, group, ...(who ? { name: who, key } : {}) };
  return who ? { line: `To: ${neutralize(who)}`, group, name: neutralize(who), key } : { line: "", group };
}

const CHANGES_EVENT = /(UPDATE|PATCH|EDIT|MODIFY|MOVE|DELETE|REMOVE|CANCEL).*EVENT|EVENT.*(UPDATE|PATCH|EDIT|MODIFY|MOVE|DELETE|REMOVE|CANCEL)/i;

/**
 * For a change to one calendar event in a connected service: the event as it stands, read by
 * code just now, so the card can say what a yes covers. One that has guests, or repeats, is
 * not the owner's alone (`othersSee`), whatever the change itself mentions; one that cannot be
 * read is treated the same way and the card says so. Undefined when this is not such a change,
 * or the service has no way to read one event.
 */
async function eventFacts(tools: ToolDef[], tool: ToolDef, input: unknown): Promise<{ line: string; othersSee: boolean } | undefined> {
  if (!tool.service || !/calendar/i.test(tool.name) || !CHANGES_EVENT.test(tool.name) || /BATCH/i.test(tool.name)) return undefined;
  const i = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
  const id = [i.event_id, i.eventId].find((v) => typeof v === "string" && v.trim()) as string | undefined;
  if (!id) return undefined;
  const reads = (t: ToolDef) => (typeof t.risk === "function" ? t.risk({}) : t.risk) === "read";
  const getter = tools.find((t) => t.service === tool.service && /(GET|FETCH|READ).*EVENT|EVENT.*(GET|FETCH|READ)/i.test(t.name) && !/LIST|SEARCH|FIND|INSTANCES/i.test(t.name) && reads(t) && Object.keys(t.input_schema.properties ?? {}).some((k) => /^event_?id$/i.test(k)) && !loadPolicy().deny.includes(t.name));
  if (!getter) return undefined;
  const key = Object.keys(getter.input_schema.properties ?? {}).find((k) => /^event_?id$/i.test(k))!;
  const calendar = [i.calendar_id, i.calendarId].find((v) => typeof v === "string" && v.trim());
  const calendarKey = Object.keys(getter.input_schema.properties ?? {}).find((k) => /^calendar_?id$/i.test(k));
  let event: Record<string, any> | undefined;
  try {
    const out = await lookUp(getter, { [key]: id, ...(calendar && calendarKey ? { [calendarKey]: calendar } : {}) }, "event card");
    const find = (o: any, depth = 0): Record<string, any> | undefined => {
      if (!o || typeof o !== "object" || depth > 5) return undefined;
      if (!Array.isArray(o) && (o.summary !== undefined || o.start !== undefined || o.attendees !== undefined) && (o.id === undefined || typeof o.id === "string")) return o;
      for (const v of Array.isArray(o) ? o : Object.values(o)) {
        const hit = find(v, depth + 1);
        if (hit) return hit;
      }
      return undefined;
    };
    event = find(JSON.parse(out.slice(out.search(/[[{]/), Math.max(out.lastIndexOf("}"), out.lastIndexOf("]")) + 1)));
  } catch {
    event = undefined;
  }
  if (!event) return { line: "I could not read this event first, so I cannot say who else is on it or whether it repeats.", othersSee: true };
  const guests = (Array.isArray(event.attendees) ? event.attendees : []).filter((g: any) => !(g && typeof g === "object" && (g.self || g.resource)));
  const repeats = Boolean(event.recurrence?.length || event.recurringEventId);
  const series = Boolean(event.recurrence?.length);
  const what = neutralize(String(event.summary ?? "(no title)")).replace(/\s+/g, " ").slice(0, 120);
  const parts = [`The event as it stands: "${what}"`, guests.length ? `${guests.length} ${guests.length === 1 ? "guest" : "guests"}, who see the change` : "no guests", series ? "it repeats, and this changes every date in the series" : repeats ? "one date of a repeating event" : ""].filter(Boolean);
  return { line: `${parts.join("; ")}.`, othersSee: guests.length > 0 || series };
}

// ---- sending a draft ---------------------------------------------------------------------

const SENDS_DRAFT = /SEND.*DRAFT|DRAFT.*SEND/i;
const DELETES_FOR_GOOD = /DELET|PURG|EMPTY|ERASE|WIPE|DESTROY/i;
const CHANGES_DRAFT = /(UPDATE|EDIT|MODIFY|PATCH|REPLACE).*DRAFT|DRAFT.*(UPDATE|EDIT|MODIFY|PATCH|REPLACE)/i;
const draftId = (input: unknown) => {
  const id = (input as Record<string, unknown> | null)?.draft_id ?? (input as Record<string, unknown> | null)?.id;
  return typeof id === "string" && id ? id : undefined;
};

/** A formatted (HTML) message as plain words, for a card: tags out, line breaks kept, links shown with where they go. */
const htmlAsText = (html: string) =>
  html
    .replace(/<(style|script|head)[^>]*>[\s\S]*?<\/\1>/gi, "")
    .replace(/<a\b[^>]*href\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))[^>]*>([\s\S]*?)<\/a>/gi, (_m, a: string, b: string, c: string, label: string) => {
      const href = a ?? b ?? c ?? "";
      return label.replace(/<[^>]+>/g, "").trim() === href ? href : `${label} (${href})`;
    })
    .replace(/<br\s*\/?>|<\/(p|div|li|tr|h\d|blockquote)>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n")
    .trim();

/** The ways a formatted message can spell a character without writing it, undone: "&#47;", "&#x2F;", "&sol;", "&amp;". */
const NAMED: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", colon: ":", sol: "/", bsol: "\\", period: ".", quest: "?", equals: "=", num: "#", commat: "@", lowbar: "_", hyphen: "-", dash: "-", percnt: "%", tab: "\t", newline: "\n" };
const decodeEntities = (t: string) =>
  t
    .replace(/&#x([0-9a-f]{1,6});?/gi, (_m, h: string) => String.fromCodePoint(Math.min(parseInt(h, 16), 0x10ffff)))
    .replace(/&#(\d{1,7});?/g, (_m, d: string) => String.fromCodePoint(Math.min(Number(d), 0x10ffff)))
    .replace(/&([a-z]{2,8});/gi, (m, name: string) => NAMED[name.toLowerCase()] ?? m);
/** A style sheet's own way of spelling a character: a backslash and its number, or a backslash before the character itself. */
const decodeCss = (t: string) => t.replace(/\\([0-9a-f]{1,6})[ \t\n]?/gi, (_m, h: string) => String.fromCodePoint(Math.min(parseInt(h, 16), 0x10ffff))).replace(/\\([^\n0-9a-f])/gi, "$1");
// With its two slashes, or (as a browser also accepts after http: or https:) with one or none.
const ADDRESS = /(?:https?:\/*|\/\/)[^\s"'<>)\\]+/gi;

/**
 * Every address a formatted message could load or lead to, as a mail program would read it:
 * links and pictures under any attribute (href, src, srcset, data-src, a base, a page that
 * moves itself on), and style sheets (url(...), @import). Each attribute's value is read with
 * its hidden spellings undone, the way a browser would, and then the whole text is searched
 * once more for anything shaped like an address, so a place nobody thought of is still found.
 */
export function addressesIn(html: string): string[] {
  const found = new Set<string>();
  // A browser drops tabs and line breaks inside an address, and reads a backslash as a slash.
  const tidy = (v: string) => v.replace(/[\t\n\r]/g, "").replace(/\\/g, "/").trim();
  const take = (v: string) => {
    for (const m of v.matchAll(ADDRESS)) {
      // "//" in the middle of a word or an address is not the start of one.
      if (m[0].startsWith("//") && /[\w:/.%-]/.test(v[m.index! - 1] ?? "")) continue;
      const a = m[0].replace(/[,;]+$/, "");
      if (a.replace(/^(?:https?:\/*|\/\/)/i, "")) found.add(a);
    }
  };
  for (const m of html.matchAll(/[\s"'\/]([a-z_:][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/gi)) {
    const value = decodeEntities(m[2] ?? m[3] ?? m[4] ?? "");
    // A list of pictures to choose from: each one is an address followed by a size.
    for (const piece of /srcset$/i.test(m[1]) ? value.split(",") : [value]) take(tidy(piece));
    // A style: the address sits inside the value, perhaps in a style sheet's own spelling.
    if (/^style$/i.test(m[1]) || /url\s*\(|@import/i.test(value)) take(tidy(decodeCss(value)));
  }
  // Anything shaped like an address anywhere else (a page told to move on: "0; url=..."), and inside style sheets.
  take(decodeEntities(html));
  for (const m of html.matchAll(/<style\b[^>]*>([\s\S]*?)(?:<\/style>|$)/gi)) take(decodeCss(decodeEntities(m[1])));
  return [...found];
}

/** Whether the words on the card show this address in full, and not merely one that starts the same way. */
function showsAddress(shown: string, address: string): boolean {
  for (let at = shown.indexOf(address); at !== -1; at = shown.indexOf(address, at + 1)) {
    const rest = shown.slice(at + address.length, at + address.length + 2);
    if (!rest || /^[\s)"'<>\]]/.test(rest) || /^[.,;!?](\s|$)/.test(rest)) return true;
  }
  return false;
}

/**
 * Who a draft goes to, what it says and what is attached, pulled out of whatever shape the mail
 * service answers in. The body is the stored text part, or the formatted part turned into
 * words; a service's short preview is never taken for the body, since it is only the opening.
 */
export function draftParts(v: unknown): { to?: string; cc?: string; bcc?: string; subject?: string; body?: string; attachments?: string[]; formatted?: string; unseen?: string[]; raw?: string } {
  const got: Record<string, string> = {};
  const files: string[] = [];
  const text = (x: unknown) => (typeof x === "string" ? x : Array.isArray(x) && x.length && x.every((e) => typeof e === "string") ? x.join(", ") : "");
  const walk = (o: any, depth = 0, under = "") => {
    if (!o || typeof o !== "object" || depth > 9) return;
    if (Array.isArray(o)) return void o.forEach((x) => walk(x, depth + 1, under));
    // A header as mail services list them: { name: "To", value: "..." }.
    if (typeof o.name === "string" && typeof o.value === "string" && /^(to|cc|bcc|subject)$/i.test(o.name)) got[o.name.toLowerCase()] ??= o.value;
    // The parts of the message, as they are stored.
    const stored = typeof o.body?.data === "string" && o.body.data ? () => Buffer.from(o.body.data, "base64url").toString("utf8") : undefined;
    if (stored && /^text\/plain/i.test(String(o.mimeType ?? "")) && !o.filename) got.plain ??= stored();
    if (stored && /^text\/html/i.test(String(o.mimeType ?? "")) && !o.filename && got.html === undefined) {
      got.raw = stored();
      got.html = htmlAsText(got.raw);
    }
    // A file that goes with it.
    const file = typeof o.filename === "string" && o.filename ? o.filename : /attachment/i.test(under) && typeof o.name === "string" && typeof o.value !== "string" ? o.name : "";
    if (file && !files.includes(file)) files.push(file);
    for (const [k, val] of Object.entries(o)) {
      const key = k.toLowerCase().replace(/[_-]/g, "");
      const t = text(val);
      if (t) {
        if (/^(to|recipient|recipients|recipientemail|toemail)$/.test(key)) got.to ??= t;
        else if (/^(cc|ccemails?)$/.test(key)) got.cc ??= t;
        else if (/^(bcc|bccemails?)$/.test(key)) got.bcc ??= t;
        else if (key === "subject") got.subject ??= t;
        else if (/^(messagetext|bodytext|plaintext|textbody)$/.test(key) || (key === "body" && typeof val === "string" && !/preview|snippet/i.test(under))) got.text ??= /<\w+[^>]*>/.test(t) ? htmlAsText(t) : t;
      }
      if (val && typeof val === "object") walk(val, depth + 1, k);
    }
  };
  walk(v);
  // A message can carry a plain version and a formatted one, and mail programs show the formatted
  // one. When their words differ, the card has to say so: the plain one alone is not what is read.
  const wordsOf = (t: string) => t.replace(/https?:\/\/\S+/g, " ").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  const differs = got.plain !== undefined && got.html !== undefined && wordsOf(got.plain) !== wordsOf(got.html);
  const body = got.plain ?? got.html ?? got.text;
  // Where the formatted version's links and pictures go is part of what is sent, and none of it
  // is words: an address that the text on the card does not show is listed by itself.
  const shown = `${body ?? ""}\n${differs ? got.html : ""}`;
  const unseen = addressesIn(got.raw ?? "").filter((a) => !showsAddress(shown, a));
  return { to: got.to, cc: got.cc, bcc: got.bcc, subject: got.subject, body, ...(files.length ? { attachments: files } : {}), ...(differs ? { formatted: got.html } : {}), ...(unseen.length ? { unseen } : {}), ...(got.raw !== undefined ? { raw: got.raw } : {}) };
}

/** The draft a send would send, read by code right now: the words for the card, and a print of them to compare later. */
async function draftAsItIs(tools: ToolDef[], send: ToolDef, input: unknown): Promise<{ text: string; print: string; spoken: string } | undefined> {
  const id = draftId(input);
  const getter = tools.find((t) => /GET.*DRAFT|DRAFT.*GET|FETCH.*DRAFT/i.test(t.name) && !SENDS_DRAFT.test(t.name) && t.service === send.service);
  if (!id || !getter) return undefined;
  try {
    const out = await lookUp(getter, { draft_id: id, format: "full" }, "send card");
    const start = out.indexOf("{");
    const d = draftParts(JSON.parse(out.slice(start, out.lastIndexOf("}") + 1)));
    // A card that cannot say who it goes to or what it says is not a card for sending.
    if (!d.to || !d.body) return undefined;
    const body = d.body.replace(/\r\n/g, "\n").trim();
    const files = d.attachments ?? [];
    const head = [`To: ${d.to}`, ...(d.cc ? [`Cc: ${d.cc}`] : []), ...(d.bcc ? [`Bcc: ${d.bcc}`] : []), `Subject: ${d.subject || "(none)"}`, ...(files.length ? [`Attached: ${files.join(", ")}`] : [])];
    const formatted = (d.formatted ?? "").replace(/\r\n/g, "\n").trim();
    const cut = (t: string, n: number) => (t.length > n ? `${t.slice(0, n)}\n[... ${t.length - n} more characters not shown here; read the rest in your mail before approving]` : t);
    const text = `${head.join("\n")}\n\n${cut(body, formatted ? 1800 : 3500)}${formatted ? `\n\nWARNING: this draft has a second, formatted version whose words are different, and that is the one most mail programs show. It reads:\n\n${cut(formatted, 1800)}` : ""}${d.unseen?.length ? `\n\nWARNING: the formatted version has ${d.unseen.length === 1 ? "a link or picture" : "links or pictures"} whose address is not shown above. Opening the message can load ${d.unseen.length === 1 ? "it" : "them"}:\n${d.unseen.slice(0, 12).map((a) => cut(a, 300)).join("\n")}${d.unseen.length > 12 ? `\n(and ${d.unseen.length - 12} more)` : ""}` : ""}`;
    const spoken = `Send the draft email to ${d.to}${d.cc ? `, copying ${d.cc}` : ""}, called ${d.subject || "no subject"}.${files.length ? ` It has ${files.length === 1 ? "an attachment" : `${files.length} attachments`}.` : ""}`;
    return { text, spoken, print: crypto.createHash("sha256").update(JSON.stringify([d.to, d.cc ?? "", d.bcc ?? "", d.subject ?? "", body, files, formatted, d.raw ?? ""])).digest("hex") };
  } catch {
    return undefined;
  }
}

/**
 * For a reply into a thread: "In reply to: <subject>, from <sender>", read from the service by
 * code just now. Undefined when this is not such a reply or the service has no way to read a
 * thread; "unreadable" when it has one and the thread did not come back.
 */
async function threadRepliedTo(tools: ToolDef[], reply: ToolDef, input: unknown): Promise<string | undefined> {
  const i = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
  const id = [i.thread_id, i.threadId].find((v) => typeof v === "string" && v.trim()) as string | undefined;
  if (!id || !/REPL(Y|I)/i.test(reply.name)) return undefined;
  const reads = (t: ToolDef) => (typeof t.risk === "function" ? t.risk({}) : t.risk) === "read";
  const getter = tools.find((t) => t.service === reply.service && /(GET|FETCH|READ).*THREAD|THREAD.*(GET|FETCH|READ)/i.test(t.name) && !/REPL(Y|I)|SEND|LIST|SEARCH/i.test(t.name) && reads(t) && !loadPolicy().deny.includes(t.name));
  if (!getter) return undefined;
  const key = Object.keys(getter.input_schema.properties ?? {}).find((k) => /^thread_?id$/i.test(k)) ?? "thread_id";
  let out: string;
  try {
    out = (await lookUp(getter, { [key]: id }, "reply card")).trim();
  } catch {
    return "unreadable";
  }
  if (!out || /^(\{\s*\}|\[\s*\]|null|""|\{\s*"messages"\s*:\s*\[\s*\]\s*\})$/.test(out)) return "unreadable";
  let subject = "";
  const from: string[] = [];
  const person = (v: unknown): string => (typeof v === "string" ? v : v && typeof v === "object" ? [(v as any).name, (v as any).email ?? (v as any).address].filter((x) => typeof x === "string" && x).join(" ") : "").trim();
  const walk = (o: any, depth = 0) => {
    if (!o || typeof o !== "object" || depth > 9) return;
    if (Array.isArray(o)) return void o.forEach((x) => walk(x, depth + 1));
    // A header as mail services list them: { name: "From", value: "..." }.
    if (typeof o.name === "string" && typeof o.value === "string") {
      if (/^subject$/i.test(o.name)) subject ||= o.value;
      if (/^from$/i.test(o.name) && !from.includes(o.value)) from.push(o.value);
    }
    for (const [k, v] of Object.entries(o)) {
      if (/^subject$/i.test(k) && typeof v === "string") subject ||= v;
      else if (/^(from|sender|from_?email|sender_?email)$/i.test(k) && person(v) && !from.includes(person(v))) from.push(person(v));
      if (v && typeof v === "object") walk(v, depth + 1);
    }
  };
  try {
    walk(JSON.parse(out.slice(out.search(/[[{]/), Math.max(out.lastIndexOf("}"), out.lastIndexOf("]")) + 1)));
  } catch {
    // Not JSON: a plain-text thread, with its headers written out.
    subject = out.match(/^\s*subject:[ \t]*(.+)$/im)?.[1] ?? "";
    for (const m of out.matchAll(/^\s*from:[ \t]*(.+)$/gim)) if (!from.includes(m[1].trim())) from.push(m[1].trim());
  }
  const line = subject || from.length ? `${subject.trim() || "(no subject)"}${from.length ? `, from ${from.slice(-3).join("; ")}` : ""}` : "a thread that could be read, but whose subject and sender I could not find";
  return `In reply to: ${neutralize(line).replace(/\s+/g, " ").slice(0, 200)}`;
}

/**
 * What an action is aimed at: the same tool pointed at the same person, thread, event or draft.
 * Asked for again with different words ("make it shorter", "drop the last line"), it is a new
 * version of the same thing, and the earlier card is withdrawn rather than left to be tapped by
 * mistake. Undefined when there is nothing to tell two requests apart by.
 */
export function aimedAt(name: string, input: unknown): string | undefined {
  const i = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
  for (const k of ["to", "recipient", "recipient_email", "thread_id", "event_id", "draft_id", "chat_jid", "id"]) {
    if (typeof i[k] === "string" && i[k]) return `${name}:${k}:${String(i[k]).toLowerCase()}`;
    if (typeof i[k] === "number") return `${name}:${k}:${i[k]}`;
  }
  return undefined;
}

/**
 * A look-up made by the assistant's own code (the catch-up, a watch, a search across
 * everything) and not asked for by a model. Only for tools that read; a tool the owner has
 * switched off stays off, and the look-up is recorded like any other.
 */
export async function lookUp(tool: ToolDef, input: unknown, label: string): Promise<string> {
  const risk = riskOf(tool, input);
  if (risk !== "read" && risk !== "safe") throw new ToolError(`${tool.name} is not a look-up.`);
  if (loadPolicy().deny.includes(tool.name)) throw new ToolError(`${tool.name} is switched off in the policy.`);
  const ctx = systemCtx(label, { whole: true });
  const out = await tool.run(input, ctx);
  audit(ctx, tool.name, input, "ran");
  return typeof out === "string" ? out : "";
}

const LOOKS = /^(search|sent_pages|open_items|todo_view|needs_reply|whatsapp_|venmo_link|ride_link|list_view|list_background|list_personal_details|project_view|person_find|where_they_are|get_|find|weather|time_in|convert_|contacts_lookup|texts_recent|texts_search|mac_calendar_events|mac_calendar_list|load_)/;
/** Whether running this tool does anything beyond looking something up. */
export const changesThings = (tool: ToolDef, risk: string) => risk === "write" || risk === "redline" || Boolean(tool.standing) || (risk === "safe" && !LOOKS.test(tool.name));

// ---- several similar actions on one card ---------------------------------------------------

interface Group {
  tool: ToolDef;
  title: string;
  why: string;
  canAlways: boolean;
  ctx: TurnContext;
  items: Array<{ input: unknown; headline: string; body: string; words: string; details: string; spoken: string; settle?: () => void; named?: string }>;
  timer: NodeJS.Timeout | undefined;
}
const groups = new Map<string, Group>();
/** Actions the main assistant has on a card that is not answered yet (tool name and exact arguments). */
const waiting = new Set<string>();

async function askForGroup(key: string) {
  const g = groups.get(key);
  if (!g) return;
  groups.delete(key);
  const n = g.items.length;
  const name = g.tool.name;
  const one = g.items[0];
  const spoken = n === 1 ? one.spoken : `${spokenAction(name, {}, g.title).replace(/\.$/, "")}, ${n} separate ones. The first: ${spokenAction(name, one.input, g.title)}`;
  // Every item is on the card, however many; when some were never looked at, the card opens by saying so.
  const opening = n === 1 ? "" : unseenLine(g.items.map((it) => it.input));
  const body = n === 1 ? one.body : `${opening ? `${opening}\n\n` : ""}${g.items.map((it, i) => `${i + 1}. ${it.headline}${it.body ? `\n${it.body}` : ""}`).join("\n\n")}`;
  const details = n === 1 ? one.details : g.items.map((it, i) => (it.details ? `${i + 1} of ${n}\n${it.details}` : "")).filter(Boolean).join("\n\n");
  const title = n === 1 ? g.title : `${g.title} (${n} actions)`;
  const answer = await requestApproval({ title, headline: n === 1 ? one.headline : title, body, words: n === 1 ? one.words : undefined, items: n === 1 ? undefined : g.items.map((it) => ({ head: it.headline, words: it.body })), details, why: g.why, redline: false, canAlways: g.canAlways, spoken, replaces: n === 1 ? aimedAt(name, one.input) : undefined, ctx: { ...g.ctx, signal: undefined }, timeoutMs: DEFERRED_TIMEOUT_MS });
  for (const it of g.items) it.settle?.();
  if (answer === "always" && g.canAlways) setAlwaysAllow(name, true);
  if (answer !== "approve" && answer !== "always") {
    for (const it of g.items) audit(g.ctx, name, it.input, answer === "deny" ? "denied by owner" : answer === "superseded" ? "replaced by a newer request" : "approval expired");
    if (answer === "superseded") return;
    if (answer === "timeout") incident("approval expired", `${g.ctx.label}: ${title}`);
    // Each thing the card covered is named, so an expiry or a decline says what it was.
    const names = g.items.map((it) => it.named).filter(Boolean);
    return onDeferred({ tool: g.title, toolName: name, outcome: answer === "deny" ? "denied" : "expired", count: n, what: names.length ? (n === 1 ? names[0]! : `${n} things: ${names.slice(0, 6).join("; ")}${n > 6 ? "; and more" : ""}`) : spoken });
  }
  const results: ToolResult[] = [];
  for (const it of g.items) results.push(await execute(g.tool, it.input, g.ctx, "approved and ran"));
  const failed = results.filter((r) => r.is_error);
  const text = (r: ToolResult) => (typeof r.content === "string" ? r.content : "");
  const detail = n === 1 ? text(results[0]) : `${n - failed.length} of ${n} succeeded.${failed.length ? `\nFailures:\n${failed.map(text).join("\n").slice(0, 2000)}` : ""}\n${results.filter((r) => !r.is_error).map(text).join("\n").slice(0, 6000)}`;
  onDeferred({ tool: g.title, name, outcome: failed.length ? "failed" : "done", what: n === 1 ? (one.named ?? spoken) : spoken, card: spoken, detail, tainted: g.ctx.tainted || results.some((r) => r.untrusted), count: n });
}

/** Tools whose output is the owner's mail or messages. */
const MESSAGES = /mail|texts_|whatsapp|imessage|sms|catch_up|search_everything|outlook|slack|telegram_read|message/i;

async function execute(tool: ToolDef, input: unknown, ctx: TurnContext, logAs: string | null): Promise<ToolResult> {
  const risk = riskOf(tool, input);
  const speaksForOutsiders = tool.untrustedOutput ?? risk === "read";
  ctx.outputIsOutside = false;
  try {
    let content = await tool.run(input, ctx);
    // The owner's mail and messages, on their way to a model: sign-in codes are taken out.
    if (MESSAGES.test(tool.name) || (tool.service && MESSAGES.test(tool.service))) {
      if (typeof content === "string") content = maskCodes(content);
      else if (Array.isArray(content)) content = content.map((b: any) => (b?.type === "text" && typeof b.text === "string" ? { ...b, text: maskCodes(b.text) } : b));
    }
    // A draft that has just been changed is no longer the one a waiting send card shows.
    const changed = CHANGES_DRAFT.test(tool.name) ? draftId(input) : undefined;
    if (changed && withdrawPending((about) => SENDS_DRAFT.test(about) && about.endsWith(`:draft_id:${changed.toLowerCase()}`)) && typeof content === "string")
      content += "\n\n[The card asking to send this draft was withdrawn, because the draft has changed since it was shown. Nothing was sent. Ask to send again once they have seen the draft as it is now.]";
    const outside = speaksForOutsiders || ctx.outputIsOutside;
    if (outside) {
      ctx.tainted = true;
      if (typeof content === "string") content = untrusted(tool.name, content);
      // A picture comes with words beside it (a caption, a file's name): those are marked the same way.
      else if (Array.isArray(content)) content = content.map((b: any) => (b?.type === "text" && typeof b.text === "string" ? { ...b, text: untrusted(tool.name, b.text) } : b));
    }
    if (logAs) audit(ctx, tool.name, input, logAs);
    if (risk === "redline" && config.waitingOn) afterSend(tool.name, input);
    return { content, untrusted: outside };
  } catch (e) {
    const message = (e as Error).message;
    audit(ctx, tool.name, input, `failed: ${message}`.slice(0, 200));
    if (!(e instanceof ToolError)) console.error(`[tool ${tool.name}]`, e);
    // An error from a connected service is that service's text, so it gets the same treatment as its output.
    if (tool.service) {
      ctx.tainted = true;
      // The connection was never given permission for this: asking again would only fail again.
      const noPermission = /insufficient (authentication )?scopes?|insufficient permissions?|missing (the )?(required )?scopes?/i.test(message);
      // Only for actions: a look-up the watcher and the catch-up depend on is never switched off by an error's wording.
      const hide = noPermission && risk !== "read" && risk !== "safe";
      if (hide) {
        lacksPermission(tool.name);
        if (ctx.unattended) void notify(`The ${tool.service} connection refused "${humanizeToolName(tool.name)}" for lack of permission, so I've stopped offering that action for a week. Reconnecting the service with that permission brings it back.`, { quiet: true });
      }
      return { content: `${untrusted(tool.name, `The tool reported an error: ${message}`)}${hide ? `\n[From the assistant's own system, not the service: the ${tool.service} connection has not been given permission for this action, so it will not be offered again for now. Tell them it could not be done and why, in a line. Do not try it again or look for another way; if they want it, the service has to be reconnected with that permission.]` : ""}`, is_error: true, untrusted: true };
    }
    return { content: e instanceof ToolError ? message : `Tool failed: ${message}`, is_error: true };
  }
}
