import { config } from "./config";
/**
 * What the ids on an approval card stand for.
 *
 * A service names things by id: "move messages 1a1dfe62cc073e08, 1a1db7670d1ae34d to the
 * trash". The model knows what those are because it read them a moment ago; the owner, looking
 * at the card, does not. So whenever a tool returns things that have an id and a name (an
 * email's sender and subject, an event's title and time), the pairs are remembered here, by
 * code, straight from the service's answer. A card that mentions those ids then lists what
 * they are. Nothing here comes from the model, so it cannot label one email as another.
 *
 * A name is taken only from an item's own top-level fields, the ones the service sets (subject,
 * sender, title, name), and only from items near the top of the answer. Anything nested inside
 * an item (a guest list, a quoted message, properties someone else filled in) is never read for
 * names. And when the same id has been given two different names, a card shows both.
 */

const labels = new Map<string, string[]>();
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
/** Every name an id has been given, said together. */
const nameOf = (id: string): string => {
  const names = labels.get(id) ?? [];
  return names.length > 1 ? `${names[0]} [this id has also been called: ${names.slice(1).join("; ")}]` : (names[0] ?? "");
};
const MAX = 20_000;

// "jid" is what WhatsApp calls a chat or a contact.
const ID_KEYS = ["messageId", "message_id", "id", "threadId", "thread_id", "eventId", "event_id", "draftId", "draft_id", "jid", "chat_jid"];
const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : "");
const short = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s);
/** "Morning Brew <crew@morningbrew.com>" -> "Morning Brew" */
const who = (v: unknown): string => {
  if (v && typeof v === "object") return str((v as any).name) || str((v as any).displayName) || str((v as any).email);
  const s = str(v);
  return s.replace(/\s*<[^>]*>\s*$/, "").replace(/^"|"$/g, "") || s;
};
const when = (v: unknown): string => {
  const raw = v && typeof v === "object" ? str((v as any).dateTime) || str((v as any).date) : str(v);
  const ms = Date.parse(raw);
  if (!raw || Number.isNaN(ms)) return "";
  // In the owner's time zone, whatever zone the machine itself is set to. A date with no time is a day, not a moment, and is shown as written.
  return new Intl.DateTimeFormat("en-US", { timeZone: raw.length > 10 ? config.timezone : "UTC", weekday: "short", month: "short", day: "numeric", ...(raw.length > 10 ? { hour: "numeric", minute: "2-digit" } : {}) }).format(ms);
};

function labelFor(o: Record<string, unknown>): string {
  const subject = str(o.subject) || str(o.summary) || str(o.title) || str(o.name);
  const from = who(o.sender ?? o.from ?? o.organizer);
  const at = when(o.start) || "";
  if (!subject && !from) return "";
  return short(([from, subject || "(no subject)"].filter(Boolean).join(": ") + (at ? ` (${at})` : "")).replace(/\s+/g, " "), 110);
}

/** Depth counts objects only: the answer itself is 0, an item in its list is 1, an item in a list inside a wrapper is 2. */
function walk(v: unknown, depth = 0) {
  if (!v || typeof v !== "object" || depth > 2) return;
  if (Array.isArray(v)) return void v.forEach((x) => walk(x, depth));
  const o = v as Record<string, unknown>;
  const label = labelFor(o);
  if (label) {
    for (const k of ID_KEYS) {
      const id = str(o[k]);
      if (id.length >= 8 && !/\s/.test(id) && !DESTINATION.test(id)) {
        const known = labels.get(id);
        if (!known && labels.size >= MAX) labels.delete(labels.keys().next().value!);
        // A second, different name for the same id is kept beside the first, newest first, and both are shown.
        labels.set(id, [label, ...(known ?? []).filter((l) => !same(l, label))].slice(0, 3));
      }
    }
    // This is an item, and what is inside it is its content, not more items.
    return;
  }
  for (const x of Object.values(o)) walk(x, depth + 1);
}

/**
 * Name one id directly, for code that has just read an item itself (the agenda reads calendar
 * events and hands their ids to the model), so a later action on that id can say what it is.
 */
export function nameId(id: unknown, label: unknown): void {
  if (typeof id !== "string" || typeof label !== "string" || id.length < 8 || /\s/.test(id) || !label.trim()) return;
  const known = labels.get(id);
  if (!known && labels.size >= MAX) labels.delete(labels.keys().next().value!);
  const name = label.replace(/\s+/g, " ").trim().slice(0, 120);
  labels.set(id, [name, ...(known ?? []).filter((l) => !same(l, name))].slice(0, 3));
}

const KEYED = /"(?:subject|summary|title|name|jid)"/;
/** An id that is itself somewhere a message can be sent: never given a name, so a card always shows it. */
const DESTINATION = /^(?:[^@\s]+@(?!g\.us$|s\.whatsapp\.net$|lid$|broadcast$|newsletter$)[^@\s]+|\+?\d[\d().-]{6,})$/;

/**
 * Remember the names of anything with an id in a service's answer. Only an answer that is
 * JSON through and through is read: the whole of it, or one whole value per line. Text that
 * merely contains something shaped like JSON (a message someone wrote, quoted in a plain-text
 * answer) is never read, or anyone could name any id by sending the owner a message.
 */
export function learnLabels(output: string): void {
  const text = output.trim();
  if (!/^[[{]/.test(text) || !KEYED.test(text)) return;
  try {
    return walk(JSON.parse(text));
  } catch {
    // not one value: perhaps one per line
  }
  const lines = text.split("\n").map((l) => l.trim()).filter(Boolean);
  const values: unknown[] = [];
  for (const line of lines) {
    try {
      values.push(JSON.parse(line));
    } catch {
      return; // some of it is not JSON, so none of it is trusted to be the service's own structure
    }
  }
  values.forEach((v) => walk(v));
}

/** The ids in an action: those with a name (looked at: a service's answer named them) and those without. */
function idsIn(input: unknown): { found: string[]; unseen: string[] } {
  const found: string[] = [];
  const unseen: string[] = [];
  const visit = (v: unknown, key = "") => {
    if (typeof v === "string") {
      if (labels.has(v)) found.push(v);
      // A label or a calendar is where a thing goes, not the thing; an address is shown as it is.
      else if (/(?:^|[_-])ids?$|[a-z](?:Ids?|IDs?)$/.test(key) && !/label|calendar|user|account/i.test(key) && v.length >= 8 && !/\s/.test(v) && !DESTINATION.test(v)) unseen.push(v);
    } else if (Array.isArray(v)) v.forEach((x) => visit(x, key));
    else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) visit(x, k);
  };
  visit(input);
  return { found, unseen };
}

/** How many things one or more actions are aimed at, and how many of those no service's answer has named. */
export function countIds(inputs: unknown[]): { total: number; unseen: number } {
  const all = inputs.map(idsIn);
  const unseen = all.reduce((n, x) => n + x.unseen.length, 0);
  return { total: unseen + all.reduce((n, x) => n + x.found.length, 0), unseen };
}

/** The line a card for several things opens with when some of them were never looked at. */
export function unseenLine(inputs: unknown[]): string {
  const { total, unseen } = countIds(inputs);
  return unseen && total > 1 ? `${total} items; ${unseen} of them I have not looked at` : "";
}

/** The lines to add to a card: what each id in the action stands for, as far as is known. Every one is listed. */
export function describeIds(input: unknown, limit = Infinity): string {
  const { found, unseen } = idsIn(input);
  if (!found.length) return "";
  const lines = found.slice(0, limit).map((id) => `- ${nameOf(id)}`);
  if (found.length > limit) lines.push(`- and ${found.length - limit} more`);
  if (unseen.length) lines.push(`- and ${unseen.length} I have not looked at, shown by ${unseen.length === 1 ? "its id" : "their ids"} above`);
  return `What these are:\n${lines.join("\n")}`;
}

/** The arguments of an action that are ids a service's answer has named, each of them, so the sentence said for them (see sayIds) covers them. */
export const namedIdKeys = (input: unknown): string[] =>
  Object.entries(input && typeof input === "object" ? (input as Record<string, unknown>) : {})
    .filter(([, v]) => (typeof v === "string" ? labels.has(v) : Array.isArray(v) && v.length > 0 && v.every((x) => typeof x === "string" && labels.has(x))))
    .map(([k]) => k);

/** For the phone: the first few, said plainly. */
export function sayIds(input: unknown): string {
  const text = describeIds(input, 3);
  const lines = text.split("\n").slice(1).map((l) => l.replace(/^- /, "").replace(/, shown by .*$/, ""));
  return lines.length ? `Including: ${lines.join("; ")}.` : "";
}

/**
 * The text of a card with its ids made readable. A name is only ever added, never put in
 * place of where something is going: an id that stands alone, or names a chat, keeps the id
 * beside its name ("Recipient: Board 2026 (1203…@g.us)"), because the name is whatever the
 * other end chose to call itself. Only a run of several ids that are not addresses of any kind
 * ("Message ids: a, b, c, …") is folded into a count, with what each is listed underneath.
 */
export function nameOnCard(body: string, input: unknown, withOpening = true): string {
  const ids = new Set<string>();
  const visit = (v: unknown) => {
    if (typeof v === "string") labels.has(v) && ids.add(v);
    else if (Array.isArray(v)) v.forEach(visit);
    else if (v && typeof v === "object") Object.values(v).forEach(visit);
  };
  visit(input);
  // Said first, before anything else on the card.
  const opening = withOpening ? unseenLine([input]) : "";
  const open = (t: string) => (opening ? `${opening}\n\n${t}` : t);
  if (!ids.size) return open(body);
  const MARK = "\u0000";
  let text = body;
  // Longest first, so an id that is the start of another is not cut out of it.
  for (const id of [...ids].sort((a, b) => b.length - a.length)) text = text.split(id).join(`${MARK}${id}${MARK}`);
  let listed = false;
  text = text.replace(/\u0000([^\u0000]*)\u0000(?:, \u0000[^\u0000]*\u0000)*/g, (run) => {
    const found = run.split(", ").map((x) => x.replace(/\u0000/g, ""));
    if (found.length === 1 || found.some((id) => id.includes("@"))) return found.map((id) => `${nameOf(id)} (${id})`).join(", ");
    listed = true;
    return `${found.length} named below`;
  });
  if (!listed) return open(text);
  const named = describeIds(input);
  return open(named ? `${text}\n\n${named}` : text);
}
