import { calendarSaid } from "./calendar-card";
import { formatTime } from "./config";

/**
 * Tidying what the model wrote before a person sees it. The prompts ask for plain,
 * conversational text; this is the backstop for when markdown or raw data slips through.
 */

/** Drop the "Sources:" list of links that a web search tacks onto the end of a reply. */
export function withoutSources(text: string): string {
  const m = text.match(/\n+[ \t]*(?:\*\*|__)?Sources?:?(?:\*\*|__)?:?[ \t]*\n([\s\S]*)$/i);
  if (!m) return text;
  const lines = m[1].split("\n").filter((l) => l.trim());
  // Only when everything after the heading is links; a sentence there is part of the reply.
  if (!lines.length || !lines.every((l) => /^\s*(?:[-*•]\s*)?(?:\[[^\]]*\]\(https?:\/\/\S+\)|https?:\/\/\S+)\s*$/.test(l))) return text;
  return text.slice(0, m.index).trimEnd();
}

/** Text for a chat app that shows characters exactly as sent. */
export function plainText(text: string): string {
  return (
    withoutSources(text)
      .replace(/```[a-z]*\n?([\s\S]*?)```/g, "$1")
      // [label](url): keep the label, and the address only when the label does not already say it.
      .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, (_, label: string, url: string) => (label.includes("://") || label.includes(".com") ? url : `${label}: ${url}`))
      .replace(/^[ \t]{0,3}#{1,6}[ \t]+/gm, "")
      .replace(/(\*\*|__)(?=\S)([\s\S]*?\S)\1/g, "$2")
      .replace(/(^|[\s(])\*(?=\S)([^*\n]*?\S)\*(?=[\s).,!?:;]|$)/gm, "$1$2")
      .replace(/`([^`\n]+)`/g, "$1")
      .replace(/^[ \t]*[*•][ \t]+/gm, "- ")
      // Table rows become plain lines; the separator row goes.
      .replace(/^[ \t]*\|?[ \t]*:?-{2,}:?[ \t]*(\|[ \t]*:?-{2,}:?[ \t]*)*\|?[ \t]*$/gm, "")
      .replace(/^[ \t]*\|(.+)\|[ \t]*$/gm, (_, row: string) => row.split("|").map((c) => c.trim()).filter(Boolean).join(", "))
      .replace(/[ \t]+\n/g, "\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim()
  );
}

/** "GMAIL_MOVE_TO_TRASH" -> "Gmail: move to trash"; "schedule_task" -> "Schedule task". */
export function humanizeToolName(name: string, service?: string): string {
  const words = name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((w) => w.toLowerCase());
  const head = service?.toLowerCase().replace(/[^a-z0-9]/g, "");
  if (head && words.length > 1 && (words[0] === head || head.startsWith(words[0]))) {
    const rest = words.slice(1).join(" ");
    return `${cap(SERVICE_NAMES[words[0]] ?? words[0])}: ${rest}`;
  }
  return cap(words.join(" "));
}

const SERVICE_NAMES: Record<string, string> = { gmail: "Gmail", googlecalendar: "Google Calendar", googledrive: "Google Drive", googlesheets: "Google Sheets", googledocs: "Google Docs", github: "GitHub" };
const cap = (s: string) => (s ? s[0].toUpperCase() + s.slice(1) : s);

/** An action's arguments as lines a person can read, in place of raw JSON. */
export function readableInput(input: unknown, depth = 0): string {
  if (input === null || input === undefined) return "";
  // A time in machine form is shown as a time, with the machine form kept beside it.
  if (typeof input === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})$/.test(input) && !Number.isNaN(Date.parse(input))) return `${formatTime(Date.parse(input))} (${input})`;
  if (typeof input !== "object") return String(input);
  const pad = "  ".repeat(depth);
  if (Array.isArray(input)) {
    if (input.every((v) => v === null || typeof v !== "object")) return input.map(String).join(", ");
    return input.map((v, i) => `${pad}${i + 1}.\n${readableInput(v, depth + 1)}`).join("\n");
  }
  const lines: string[] = [];
  for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
    if (value === null || value === undefined || value === "" || (Array.isArray(value) && !value.length)) continue;
    const label = cap(key.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/[_-]+/g, " ").toLowerCase());
    if (typeof value === "object" && !(Array.isArray(value) && value.every((v) => v === null || typeof v !== "object"))) lines.push(`${pad}${label}:\n${readableInput(value, depth + 1)}`);
    else {
      const text = readableInput(value, depth + 1);
      lines.push(text.includes("\n") ? `${pad}${label}:\n${text}` : `${pad}${label}: ${text}`);
    }
  }
  return lines.join("\n") || `${pad}(no details)`;
}

/** What an approval card says: one sentence, the exact words where there are any, and everything else to fold away underneath. */
export interface CardText {
  headline: string;
  body: string;
  details: string;
}

/**
 * The card for an action that has no wording of its own, written from its real arguments: what
 * it is and who it goes to in a sentence, the words it carries in full, and every argument as
 * readable lines underneath for anyone who wants to check. A calendar action opens with what
 * it does in sentences (see calendar-card.ts).
 */
export function actionCard(name: string, input: unknown, title: string): CardText {
  const details = readableInput(input);
  const calendar = calendarSaid(name, input);
  if (calendar) return { headline: calendar.text, body: "", details };
  const i = (input && typeof input === "object" ? input : {}) as Record<string, any>;
  const hit = SPOKEN.find(([re]) => re.test(name))?.[1];
  const what = typeof hit === "string" ? hit : title.replace(/^[^:]+:\s*/, (m) => m.replace(":", ""));
  const to = firstText(i, /send|reply|forward|call|message|invite|share|text/i.test(name) ? TO : TO.filter((k) => k !== "name"));
  const number = firstText(i, NUMBER);
  const subject = firstText(i, to ? SUBJECT : [...SUBJECT, "name"]);
  const also = ALSO.flatMap((k) => (Array.isArray(i[k]) ? i[k] : typeof i[k] === "string" && i[k] ? [i[k]] : [])).map(String);
  const many = Object.values(i).find((v) => Array.isArray(v) && v.length > 1);
  const headline = [what + (to ? ` to ${to}` : "") + (number && number !== to ? ` at ${number}` : "") + (also.length ? `, copying ${also.join(" and ")}` : ""), ...(Array.isArray(many) && !also.length ? [`${many.length} of them`] : []), ...(subject && subject !== to ? [`called "${subject}"`] : [])].join(", ");
  return { headline: headline.replace(/[.\s]+$/, "") + (Object.keys(i).length ? "" : "."), body: firstText(i, WORDS), details };
}

// ---- an action said aloud -----------------------------------------------------------------

/** A whole sentence for one kind of action, with the arguments it says. `cut` when words in it ran past what is read. */
interface Said {
  text: string;
  says: string[];
  cut?: boolean;
}
export const READ_ALOUD = 280;
/** How many people a spoken yes can cover, each said aloud. */
export const SPOKEN_PEOPLE = 3;
const read = (v: unknown) => String(v ?? "").replace(/\s+/g, " ").trim().slice(0, READ_ALOUD);
const long = (v: unknown) => String(v ?? "").replace(/\s+/g, " ").trim().length > READ_ALOUD;
const when = (v: unknown) => (Number.isNaN(Date.parse(String(v))) ? String(v ?? "") : formatTime(Date.parse(String(v))));

const SPOKEN: Array<[RegExp, string | ((i: Record<string, any>) => string | Said)]> = [
  // The assistant's own record-keeping, each said in full: what a yes covers is what is heard.
  [/^settle_item$/, (i) => ({ text: `Record as ${String(i.status ?? "").replace("_", " ")}: ${read(i.what)}${i.key ? `, closing ${String(i.key).replace(":", " ")} in the record` : ""}`, says: ["what", "status"], cut: long(i.what) })],
  [/^schedule_task$/, (i) => ({ text: `Set a reminder called ${read(i.name)}, ${i.cron ? "repeating" : `for ${when(i.run_at)}`}. It will be told: ${read(i.prompt)}`, says: ["name", "prompt", "run_at", ...(i.deliver === "telegram" ? ["deliver"] : [])], cut: long(i.prompt) })],
  [/^remind_me$/, (i) => ({ text: `Set a reminder for ${when(i.run_at)}: ${read(i.text)}`, says: ["text", "run_at"], cut: long(i.text) })],
  [/^remember$/, (i) => ({ text: `Save a memory: ${read(i.content)}`, says: ["content", "category"], cut: long(i.content) })],
  [/^call_person$/, (i) => ({ text: `Place a phone call to ${read(i.name)} at ${String(i.phone_number ?? "").split("").join(" ")}. The goal: ${read(i.goal)}`, says: ["name", "phone_number", "goal"], cut: long(i.goal) })],
  [/^texts_send$/, "Send a text"],
  [/whatsapp.*send.*(file|audio)/i, "Send a file on WhatsApp"],
  [/whatsapp.*send/i, "Send a WhatsApp"],
  [/reply/i, "Send an email reply"],
  [/send.*draft/i, "Send an email draft"],
  [/draft/i, "Save an email draft"],
  [/send.*e?mail|e?mail.*send/i, "Send an email"],
  [/batch_modify|modify.*message|trash/i, (i) => (JSON.stringify(i).includes("TRASH") ? "Move emails to the trash" : "Change some emails")],
  [/delete.*event/i, "Delete a calendar event"],
  [/batch.*event|update.*event|patch.*event/i, "Change calendar events"],
  [/quick_add|create.*event|calendar.*create/i, "Add a calendar event"],
  [/^update_memory$/, "Change a memory"],
  [/^save_skill$/, "Save a procedure"],
  [/^start_background_task$/, "Start a background task"],
  [/^browser_/, "A step on a website"],
];

const TO = ["to", "recipient", "recipient_email", "to_email", "name"];
const SUBJECT = ["subject", "title", "summary"];
const WORDS = ["text", "message", "message_body", "body", "content", "note"];
const NUMBER = ["phone_number", "phone"];
const ALSO = ["cc", "bcc", "extra_recipients"];
const firstText = (i: Record<string, any>, keys: string[]) => {
  for (const k of keys) if (typeof i?.[k] === "string" && i[k].trim()) return String(i[k]).trim();
  return "";
};

/**
 * Ends the sentence for an action when a yes to it would allow more than the sentence says.
 * Put there by code, never by the model. It travels in the sentence itself because that is all
 * the phone line is given; it also shows wherever else the sentence is used, where it is true too.
 */
export const SPOKEN_MORE = "Not all of it is said here.";
/** Whether a sentence from `spokenAction` says everything the action does. When it does not, the phone does not take a yes for it. */
export const saysItAll = (spoken: string) => !spoken.includes(SPOKEN_MORE);

const filled = (v: unknown) => v !== null && v !== undefined && v !== "" && v !== false && !(Array.isArray(v) && !v.length);

/**
 * One action as a person would say it when asking for a yes or no on the phone: what it is,
 * who it goes to, and its words, taken from the real arguments and never from the model.
 * `complete` is false when the sentence leaves out something a yes would cover: words past
 * what is read, more than one recipient or item, anything attached, a second piece of text,
 * or a message whose recipient could not be named.
 *
 * The rule is the strict one: the sentence is complete only when every argument that is filled
 * in is one the sentence is known to say. An argument nobody thought of (a time, a guest, a
 * goal, an instruction) therefore sends the question to the card, and never rides along on a yes.
 * `also` names arguments the caller says itself, beside this sentence (a thread, read by code).
 */
export function spokenActionParts(name: string, input: unknown, title: string, also_: { says?: string[] } = {}): { text: string; complete: boolean } {
  const i = (input && typeof input === "object" ? input : {}) as Record<string, any>;
  // A calendar action is said in the same sentences its card opens with; a yes counts only when they cover all of it and are short enough to hear.
  const calendar = calendarSaid(name, input);
  if (calendar) return { text: calendar.text.replace(/\s+/g, " ").replace(/[.\s]+$/, "") + ".", complete: calendar.whole && calendar.text.length <= 420 };
  const hit = SPOKEN.find(([re]) => re.test(name))?.[1];
  const made = typeof hit === "function" ? hit(i) : hit;
  // Arguments that change nothing a listener would want to hear.
  const inert = (k: string, v: unknown) => (k === "user_id" && v === "me") || typeof v === "boolean" && k === "is_html";
  const unsaid = (says: string[]) => Object.entries(i).some(([k, v]) => filled(v) && !says.includes(k) && !(also_.says ?? []).includes(k) && !inert(k, v));
  if (made && typeof made === "object") return { text: made.text.replace(/[.\s]+$/, "") + ".", complete: !made.cut && !unsaid(made.says) };
  const what = made ?? title.replace(/^[^:]+:\s*/, (m) => m.replace(":", ""));
  const keyOf = (keys: string[]) => keys.find((k) => typeof i?.[k] === "string" && i[k].trim());
  const to = firstText(i, TO);
  const subject = firstText(i, SUBJECT);
  const words = firstText(i, WORDS);
  // Several of something is more than a yes can cover, except the people a message is copied to: those are said, one by one.
  const many = Object.entries(i).find(([k, v]) => Array.isArray(v) && v.length > 1 && !ALSO.includes(k))?.[1];
  const also = ALSO.flatMap((k) => (Array.isArray(i[k]) ? i[k] : typeof i[k] === "string" && i[k] ? String(i[k]).split(/[,;]/) : [])).map((x) => String(x).trim()).filter(Boolean);
  const everyone = [...to.split(/[,;]/).filter((x) => x.trim()), ...also].length;
  const number = firstText(i, NUMBER);
  const parts = [what + (to ? ` to ${to}` : "") + (number ? ` at ${number.split("").join(" ")}` : "") + (also.length ? `, copying ${also.join(" and ")}` : "")];
  if (Array.isArray(many)) parts.push(`${many.length} of them`);
  if (subject && subject !== to) parts.push(`called ${subject}`);
  let out = parts.join(", ") + ".";
  if (words) out += ` It says: ${words.replace(/\s+/g, " ").slice(0, READ_ALOUD)}${words.length > READ_ALOUD ? ", and so on" : ""}`;
  const attached = Object.entries(i).some(([k, v]) => /attach|file|media|image|photo|picture|document|audio|video/i.test(k) && filled(v));
  const otherWords = WORDS.filter((k) => typeof i[k] === "string" && i[k].trim() && i[k].trim() !== words).length > 0;
  // Something that goes to a person, where the sentence could not say who.
  const unnamed = /send|reply|forward|^call_person$/i.test(name) && !to && !number;
  const said = [keyOf(TO), subject && subject !== to ? keyOf(SUBJECT) : undefined, keyOf(WORDS), keyOf(NUMBER), ...ALSO.filter((k) => filled(i[k]))].filter((k): k is string => Boolean(k));
  const complete = !Object.keys(i).length || (words.length <= READ_ALOUD && !Array.isArray(many) && everyone <= SPOKEN_PEOPLE && !attached && !otherWords && !unnamed && !unsaid(said));
  return { text: out.replace(/[.\s]+$/, "") + ".", complete };
}

/** The sentence alone. One that leaves something out ends by saying so (`SPOKEN_MORE`), which is how the phone knows not to take a yes for it. */
export function spokenAction(name: string, input: unknown, title: string, also: { says?: string[] } = {}): string {
  const { text, complete } = spokenActionParts(name, input, title, also);
  return complete ? text : `${text} ${SPOKEN_MORE}`;
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
/**
 * A day of the week written beside a date it does not fall on ("Monday, Jan 5" when that is a
 * Tuesday), in a sentence saying what is right; nothing when every one is. A date with no year is
 * the nearest one to today. Said back to whoever wrote it: which of the two is wrong is not guessed.
 */
export function wrongWeekday(text: string, today: string): string | undefined {
  const now = Date.parse(`${today}T12:00:00Z`);
  for (const m of text.matchAll(/\b(Sun|Mon|Tue|Wed|Thu|Fri|Sat)(?:s|r|rs|nes|ur)?(?:day)?\.?,?\s+(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?\b(?:,?\s+(20\d{2}))?/gi)) {
    const month = MONTHS.indexOf(m[2].toLowerCase());
    const years = m[4] ? [Number(m[4])] : [-1, 0, 1].map((n) => new Date(now).getUTCFullYear() + n);
    const at = years.map((y) => Date.UTC(y, month, Number(m[3]), 12)).sort((a, b) => Math.abs(a - now) - Math.abs(b - now))[0];
    const day = WEEKDAYS[new Date(at).getUTCDay()];
    if (new Date(at).getUTCDate() === Number(m[3]) && !day.toLowerCase().startsWith(m[1].toLowerCase())) return `${m[2]} ${m[3]}, ${new Date(at).getUTCFullYear()} is a ${day}, not a ${WEEKDAYS.find((d) => d.toLowerCase().startsWith(m[1].toLowerCase()))}.`;
  }
  return undefined;
}
