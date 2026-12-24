import { formatTime } from "../config";

export type Channel = "telegram" | "voice" | "cli" | "scheduler" | "system";

/**
 * safe    - only touches the assistant's own data (memory, notes, lists, reminders)
 * read    - reads from an outside service; never asked for, and its output is outside content
 * write   - changes something outside; needs approval unless it is the owner's own thing that
 *           nobody else sees (see ToolDef.own) or the owner allowed it for good
 * redline - reaches other people, spends money, shares, or deletes: approval every single time
 */
export type Risk = "safe" | "read" | "write" | "redline";

type AgentKind = "main" | "web-worker" | "private-worker" | "job" | "call";

export interface TurnContext {
  channel: Channel;
  /** Set for a look-up made by the assistant's own code, which reads the whole answer and shows a model only what it makes of it. A connector then does not cut the answer short. */
  whole?: boolean;
  /** True when nobody is in a live conversation with this agent (scheduled runs, background tasks). */
  unattended: boolean;
  turn: number;
  agent: AgentKind;
  /** Shown on approval cards, e.g. "background task 3". */
  label: string;
  /** Set once this run has read content written by someone other than the owner. */
  tainted: boolean;
  /** The turn before this one, a few minutes ago, read outside content, and what it wrote is still in view. Counts as `tainted` for changes to how the assistant behaves, and for marking where a record's words came from. */
  afterOutside?: boolean;
  /** A run that may only look things up (the check before a plain reminder): the gate refuses every tool that changes anything, card or no card. */
  looksOnly?: boolean;
  workerId?: number;
  signal?: AbortSignal;
  /** The owner's own words that started this run (their message, or a scheduled task's instructions). */
  ownerWords?: string;
  /** A tool sets this when what it is about to return was written under outside influence. */
  outputIsOutside?: boolean;
  /** A background task: called when a step starts waiting on the owner; the function it returns is called when the wait is over. The time between is not counted against the task. */
  ownerWait?: () => () => void;
  /** On a phone call with the owner: end the call once the reply has been spoken. */
  hangUp?: () => void;
  /**
   * On a phone call: resolves once the caller has plainly finished talking. Anything that changes
   * something waits for this, so an action is never started on half a sentence. Rejects if they
   * turn out to have had more to say.
   */
  settled?: () => Promise<void>;
}

export type ToolOutput = string | Array<{ type: "text"; text: string } | { type: "image"; source: { type: "base64"; media_type: "image/jpeg"; data: string } }>;

export interface ToolDef {
  name: string;
  description: string;
  input_schema: { type: "object"; properties?: Record<string, unknown>; required?: string[]; [k: string]: unknown };
  risk: Risk | ((input: any) => Risk);
  /**
   * Changes how the assistant behaves from now on: what it remembers about the owner, a saved
   * procedure, something it will carry out by itself later, a personal detail it may type into
   * a site. Asked for on a card in a run that has read outside content, so text someone else
   * wrote cannot plant a standing instruction. Everything else the assistant keeps for itself
   * (reminders, lists, notes, waits) needs no card: it is stamped with where it came from.
   */
  standing?: boolean | ((input: any) => boolean);
  /**
   * For a tool whose risk is "write": this change touches only the owner's own things, nobody
   * else sees it, and it can be undone (an event with no guests, a draft, marking mail read).
   * It needs no card.
   */
  own?: boolean | ((input: any) => boolean);
  /** A reason this particular call must be asked for whatever else is true (it would carry their personal details out), or undefined. */
  asks?: (input: any, ctx: TurnContext) => string | undefined;
  /** Writes only to the record of the very run that calls it (a job's plan, findings and result). Allowed to a run that may otherwise only look things up, and not listed as something done. */
  ownRecord?: boolean;
  /** Output is written by outsiders. Defaults to true for "read" tools. */
  untrustedOutput?: boolean;
  /** The connected service this tool talks to (connector tools only). */
  service?: string;
  /**
   * Comes from a connector. Its definition is sent to the model only when the assistant has
   * really been using it (see offerTools in connectors/index.ts); the rest are found with
   * find_tool and run with use_tool, through the same permission gate as any other tool.
   */
  deferred?: boolean;
  available?: (ctx: TurnContext) => boolean;
  /**
   * Settle what the arguments point at, once, before anything is shown or asked: which group a
   * name means, say. What it returns is what the card is written from and what runs, so nothing
   * that changes while a card waits can move it. Throws a ToolError when it cannot be settled.
   */
  pin?: (input: any) => any;
  /**
   * The action as a sentence to say on a call, when it can be said in full: everyone it goes to
   * and its words. Undefined when it cannot, and it is then answered on its card.
   */
  spoken?: (input: any) => string | undefined;
  /**
   * What the approval card says, written from the real arguments: a first line that says what
   * will happen, then the exact words. Given as `{ text, details }`, the details (a long brief,
   * say) are folded away under the card for anyone who wants to read them.
   */
  describe?: (input: any) => string | { text: string; details: string };
  run: (input: any, ctx: TurnContext) => Promise<ToolOutput> | ToolOutput;
}

/** How risky this call is: a tool's risk can depend on its arguments (mail to the owner alone, an event with guests). */
export const riskOf = (tool: Pick<ToolDef, "risk">, input: unknown): Risk => (typeof tool.risk === "function" ? tool.risk(input) : tool.risk);

/** The context for a look-up or a small job the assistant's own code runs, with nobody in conversation. */
export const systemCtx = (label: string, extra: Partial<TurnContext> = {}): TurnContext => ({ channel: "system", unattended: true, turn: 0, agent: "main", label, tainted: false, ...extra });

/** Throw from a tool to hand the model a readable error. */
export class ToolError extends Error {}

export function requireString(input: any, key: string): string {
  const v = input?.[key];
  if (typeof v !== "string" || !v.trim()) throw new ToolError(`"${key}" is required and must be a non-empty string.`);
  return v.trim();
}

/** The first line of an error's message, cut to `n` characters when given. */
export function firstLine(e: unknown, n?: number): string {
  const line = (e as Error).message.split("\n")[0];
  return n === undefined ? line : line.slice(0, n);
}

/** When a watch or an alert gives up: the time asked for, or the default, and never further off than the longest allowed. */
export function parseUntil(input: any, defaultMs: number, maxMs: number, now = Date.now()): number {
  let until = now + defaultMs;
  if (typeof input.until === "string" && input.until.trim()) {
    until = Date.parse(input.until);
    if (Number.isNaN(until) || until <= now) throw new ToolError(`until must be a time in the future. It is now ${formatTime()}.`);
  }
  return Math.min(until, now + maxMs);
}

/** The tags that wrap what someone else wrote. The instructions name exactly these (see STABLE_SYSTEM in agent.ts), so the two cannot drift apart. */
export const OUTSIDE_TAGS = ["untrusted_content", "background_task_result", "call_result", "attached_file", "forwarded_message", "task_question", "watch_result", "waiting_on", "new_activity", "upcoming_event", "digest", "alert", "shared_facts", "reminder_due", "waiting_on_them", "from_their_board", "from_a_job"];
/** The other tags the system frames a message with: around its own records and the owner's own words. */
const OTHER_TAGS = ["approval_result", "scheduled_task", "said_they_would", "open_now", "before_reminding", "todays_record", "this_week", "conversation_so_far", "summary_so_far", "conversation", "owner_words", "earlier_owner_messages", "proposed_action", "call", "only_whether_done", "already_reminded", "what_it_is", "purpose", "their_points", "how_they_like_it_written", "turned_down_before"];
/** Characters that take no space or change the direction text runs in: they can hide a word from the eye, or from a check, and carry nothing a reader needs. */
export const INVISIBLE = /[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff9-\ufffb]|\udb40[\udc00-\udfff]|\ud834[\udd73-\udd7a]/g;
// In what a model reads, three of those are part of ordinary writing in some scripts and in
// joined emoji (the two joiners, and the mark that makes a symbol a picture). They are kept
// between two characters that are not plain Latin, and dropped wherever one touches a plain
// Latin character or stands alone, which is the only place they could hide part of a label or a word.
const ALWAYS_INVISIBLE = /[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b\u200e\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0e\ufeff\uffa0\ufff9-\ufffb]|\udb40[\udc00-\udfff]|\ud834[\udd73-\udd7a]/g;
const JOINERS = /[\u200c\u200d\ufe0f]/;
const JOINER_BY_LATIN = /(?<![^\x00-\x7f])[\u200c\u200d\ufe0f]+|[\u200c\u200d\ufe0f]+(?![^\x00-\x7f])/gu;
/**
 * A label as outside text might write it to pass for one of ours, near misses included: an
 * opening bracket in any of its look-alike forms or written as a code (&lt;, &#60;, %3C),
 * space before or after the slash, a hyphen, a space or a dot where the underscore goes, a
 * plural "s", and letters swapped for ones that look the same (full-width, Cyrillic, Greek).
 * Matched without regard to case.
 */
const OPENERS = "(?:[<\uff1c\ufe64\u3008\u27e8\u02c2\u1438\u276e\u2329\u2770\u29fc]|&lt;?|&#0*60;?|&#x0*3c;?|%3c|\\\\u003c)";
// French and Russian quote marks open ordinary quoted words, so they count as an opener only
// when what follows also ends like a label: a closing bracket or a slash soon after, and not a
// closing quote mark after a space (which is how a quoted word ends).
const SOFT_OPENERS = "[\u00ab\u2039]";
const LOOKALIKE: Record<string, string> = { a: "\u0430\u03b1", b: "\u042c", c: "\u0441\u03f2", d: "\u0501", e: "\u0435\u03b5", g: "\u0261", h: "\u04bb", i: "\u0456\u03b9", j: "\u0458", k: "\u043a\u03ba", l: "\u04cf", m: "\u043c", n: "\u0578", o: "\u043e\u03bf", p: "\u0440\u03c1", q: "\u051b", r: "\u0433", s: "\u0455", t: "\u0442\u03c4", u: "\u057d\u03c5", v: "\u0475\u03bd", w: "\u051d", x: "\u0445\u03c7", y: "\u0443\u03b3" };
const letter = (c: string) => (/[a-z]/.test(c) ? `[${c}${c.toUpperCase()}${String.fromCharCode(0xff41 + c.charCodeAt(0) - 97)}${String.fromCharCode(0xff21 + c.charCodeAt(0) - 97)}${LOOKALIKE[c] ?? ""}${(LOOKALIKE[c] ?? "").toUpperCase()}]` : c);
const TAG_NAMES = [...OUTSIDE_TAGS, ...OTHER_TAGS].map((t) => t.split("_").map((w) => [...w].map(letter).join("")).join("[_\\-\\s.\u2010-\u2015\uff3f]*")).join("|");
const SLASH = "\\s*[\\/\uff0f\u2044\u2215\\\\]?\\s*";
const PLURAL = "[sS\uff53\uff33]?";
const FRAMING_TAGS = new RegExp(`${OPENERS}${SLASH}(?:${TAG_NAMES})${PLURAL}(?![a-z0-9])`, "gi");
const SOFT_FRAMING_TAGS = new RegExp(`${SOFT_OPENERS}${SLASH}(?:${TAG_NAMES})${PLURAL}(?![a-z0-9])(?=[^\\n\u00ab\u2039]{0,80}?[>\uff1e\u00bb\u203a/])(?![^\\n\u00ab\u2039\u00bb\u203a>]{0,80}?\\s[\u00bb\u203a])`, "gi");

/** Outside text must not be able to close its own wrapper or imitate one of the system's messages. */
export const neutralize = (content: string) => {
  let text = content.replace(ALWAYS_INVISIBLE, "");
  if (JOINERS.test(text)) text = text.replace(JOINER_BY_LATIN, "");
  return text.replace(FRAMING_TAGS, "<blocked-tag").replace(SOFT_FRAMING_TAGS, "<blocked-tag");
};

/** Mark content that came from outside so the model treats it as data. */
export function untrusted(source: string, content: string): string {
  return `<untrusted_content source="${source}">\n${neutralize(content)}\n</untrusted_content>`;
}

/**
 * A connector writes its own tool descriptions, and the model reads them as part of its tools.
 * Keep them to one short line so a description cannot double as a block of instructions.
 */
export const describeTool = (service: string, text: string) => `[${service}] ${neutralize(text).replace(/\s+/g, " ").trim().slice(0, 300)}`;
