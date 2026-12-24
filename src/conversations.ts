import { config } from "./config";
import { connectorTools } from "./connectors";
import { kv, setKv } from "./db";
import { macUnreplied, macWaiting, sentToMany } from "./mac-mail";
import { withoutQuoted } from "./replies";
import { entities } from "./rich";
import { lookUp } from "./tools";
import { mailQueryInput, mailTool } from "./tools/brief";
import { googleTools } from "./tools/google";
import { on, textsUnanswered, textsUnreplied } from "./tools/mac";
import { waUnanswered, waUnreplied, whatsappOn } from "./whatsapp";

/**
 * Every conversation the owner has, wherever it is, and who had the last word in it. Read by code
 * from the messages themselves each time it is asked for. Two things rest on it: who is waiting on
 * the owner (needs-reply.ts, where the last word is someone else's) and who the owner is waiting on
 * (waiting-on.ts, where it is their own).
 *
 * A place is one entry in PLACES. To follow another one (a work chat, say), add its entry: it has
 * to say whether it is there, and give the last word in each of its conversations. Nothing else in
 * the program has to know about it, except how an answer is sent there (conversationOf in replies.ts).
 */
export type Where = "text" | "WhatsApp" | "email" | "calendar";
export interface LastWord {
  /** "texts:<chat>", "whatsapp:<key>" or "email:<thread id>". */
  key: string;
  where: Where;
  /** The other side: a person, or a group. */
  who: string;
  at: number;
  /** Whether the last word is the owner's. */
  mine: boolean;
  /** The newest message, in short; for the owner's own, everything they wrote since the other side last did. */
  preview: string;
  count: number;
  /** Someone in their contacts, or a mail thread both have written in. */
  known: boolean;
  /** More of what a mail says than the preview shows, for judging it. */
  gist?: string;
  /** All a mail says, as the inbox gave it: shown when its thread cannot be read just then. */
  full?: string;
}
interface Place {
  /** As it is said when it could not be read. */
  name: string;
  /** What the keys of its conversations begin with. */
  keys: string;
  there: () => boolean;
  /** Nothing at all (not an empty list) when it turns out not to be connected. */
  read: (days: number, now: number) => LastWord[] | undefined | Promise<LastWord[] | undefined>;
}

const AUTOMATED = /no-?reply|do-?not-?reply|notification|mailer|newsletter|digest|receipts?|billing|invoice|alerts?@|updates?@|news@|info@|hello@|team@|support@|marketing|bounce|calendar-notification|@.*\.(?:substack|mailchimp|sendgrid)\./i;
/** An address nobody reads. A person can well be waiting on a support desk, so that is not one. */
const NOBODY = /no-?reply|do-?not-?reply|calendar-notification|mailer-daemon|unsubscribe/i;
/** Mail the calendar sends about somebody's answer, or about an invitation the calendar itself already shows. */
const CALENDAR_MAIL = /^\s*(?:accepted|declined|tentative(?:ly accepted)?|cancell?ed(?: event)?|(?:updated )?invitation(?: from [^:]+)?)\s*:/i;
const nameOf = (from: string) => from.replace(/\s*<[^>]*>\s*$/, "").replace(/^"|"$/g, "").trim() || from.replace(/[<>]/g, "").trim();
const addressOf = (from: string) => from.match(/[^\s<>"',;]+@[^\s<>"',;]+/)?.[0]?.toLowerCase() ?? "";
/** The people a mail went to, one string each: a comma inside a quoted name does not end it. */
const peopleIn = (to: string) => (to.match(/(?:"[^"]*"|[^,"])+/g) ?? []).map((t) => t.trim()).filter((t) => addressOf(t));
const toWhom = (people: string[]) => `${nameOf(people[0])}${people.length > 1 ? ` and ${people.length - 1} other${people.length > 2 ? "s" : ""}` : ""}`;

interface Mail {
  thread: string;
  from: string;
  to: string;
  subject: string;
  at: number;
  preview: string;
  gist: string;
  full: string;
}
function mailsIn(json: unknown, out: Mail[] = [], depth = 0): Mail[] {
  if (!json || typeof json !== "object" || depth > 5) return out;
  if (Array.isArray(json)) {
    for (const x of json) mailsIn(x, out, depth + 1);
    return out;
  }
  const o = json as Record<string, any>;
  if (typeof o.subject === "string" && (o.sender || o.from || o.to)) {
    const when = o.messageTimestamp || o.internalDate || o.date;
    const at = when ? (Number.isFinite(Number(when)) ? Number(when) : Date.parse(String(when))) : 0;
    out.push({ thread: String(o.threadId ?? o.thread_id ?? o.messageId ?? o.id ?? ""), from: String(o.sender ?? o.from ?? ""), to: Array.isArray(o.to) ? o.to.join(", ") : String(o.to ?? o.recipient ?? ""), subject: o.subject, at: Number.isNaN(at) ? 0 : at, preview: String(o.preview?.body ?? o.snippet ?? o.messageText ?? "").replace(/\s+/g, " ").slice(0, 100), gist: String(o.messageText || o.preview?.body || o.snippet || "").replace(/\s+/g, " ").slice(0, 600), full: String(o.messageText ?? "").slice(0, 20_000) });
    return out;
  }
  for (const v of Object.values(o)) mailsIn(v, out, depth + 1);
  return out;
}
const parse = (text: string): Mail[] => {
  const start = text.indexOf("{");
  if (start < 0) return [];
  try {
    return mailsIn(JSON.parse(text.slice(start, text.lastIndexOf("}") + 1)));
  } catch {
    return [];
  }
};

let mailCache: { at: number; rows: LastWord[] } | undefined;
/** Tests start over. */
export const forgetMail = () => void (mailCache = undefined);
/** How far back mail is read, whatever was asked for: one reading serves everyone who asks in the next few minutes. */
const MAIL_DAYS = 21;
async function connectedMail(now: number): Promise<LastWord[] | undefined> {
  if (mailCache && now - mailCache.at < 5 * 60_000) return mailCache.rows;
  const tool = mailTool([...googleTools, ...(await connectorTools())]);
  if (!tool) return undefined;
  const ask = async (query: string, max: number) => parse(await lookUp(tool, mailQueryInput(tool, query, max), "needs a reply"));
  const inbox = await ask(`in:inbox -category:promotions -category:social -category:updates -category:forums newer_than:${MAIL_DAYS}d`, 80);
  const sent = await ask(`in:sent newer_than:${MAIL_DAYS}d`, 100);
  const answered = new Map<string, number>();
  // Which address this service is signed in to, so the same account in the Mac's Mail app is not read a second time.
  const own = addressOf(sent[0]?.from ?? "") || undefined;
  if (own && kv("connected_mail") !== own) setKv("connected_mail", own);
  for (const m of sent) if (m.thread) answered.set(m.thread, Math.max(answered.get(m.thread) ?? 0, m.at));
  const newest = new Map<string, Mail & { count: number }>();
  for (const m of inbox) {
    if (!m.thread || AUTOMATED.test(m.from) || CALENDAR_MAIL.test(m.subject)) continue;
    const had = newest.get(m.thread);
    if (!had || m.at > had.at) newest.set(m.thread, { ...m, count: (had?.count ?? 0) + 1 });
    else had.count++;
  }
  const rows: LastWord[] = [];
  for (const m of newest.values()) {
    const mine = answered.get(m.thread);
    if (mine !== undefined && mine >= m.at) continue;
    rows.push({ key: `email:${m.thread}`, where: "email", mine: false, who: nameOf(m.from) || m.from, at: m.at, preview: `${m.subject}${m.preview ? `: ${m.preview}` : ""}`.slice(0, 140), count: m.count, known: mine !== undefined, gist: `${m.subject}: ${m.gist}`, full: m.full });
  }

  // Where the last word is the owner's. An answer may have been filed away, or have come as a mail of
  // its own, so whoever was written to is looked for everywhere, and anything newer from them ends it.
  const me = new Set([own, ...config.ownerEmails.map((a) => a.toLowerCase())].filter(Boolean));
  const last = new Map<string, { m: Mail; people: string[] }>();
  for (const m of sent) {
    const people = peopleIn(m.to).filter((p) => !me.has(addressOf(p)) && !NOBODY.test(p));
    if (!m.thread || !people.length || CALENDAR_MAIL.test(m.subject) || (newest.get(m.thread)?.at ?? 0) > m.at || (last.get(m.thread)?.m.at ?? 0) >= m.at) continue;
    last.set(m.thread, { m, people });
  }
  const out = [...last.values()].sort((a, b) => b.m.at - a.m.at).slice(0, 50);
  const plain = (a: string) => /^[\w.+-]+@[\w-]+(?:\.[\w-]+)+$/.test(a);
  const who = [...new Set(out.flatMap((r) => r.people.map(addressOf)))].filter(plain);
  const back: Mail[] = [...inbox];
  for (let i = 0; i < who.length; i += 25) back.push(...(await ask(`from:(${who.slice(i, i + 25).join(" OR ")}) -in:spam -in:trash newer_than:${MAIL_DAYS}d`, 100)));
  // Many a mail is addressed to a bare address: whoever has written from it has said their name.
  const names = new Map(back.filter((b) => !nameOf(b.from).includes("@")).map((b) => [addressOf(b.from), nameOf(b.from)]));
  for (const { m, people } of out) {
    const to = new Set(people.map(addressOf));
    if (back.some((b) => b.at > m.at && !me.has(addressOf(b.from)) && !CALENDAR_MAIL.test(b.subject) && (b.thread === m.thread || to.has(addressOf(b.from))))) continue;
    const said = withoutQuoted(entities(m.full || m.gist)).replace(/\s+/g, " ").slice(0, 600);
    rows.push({ key: `email:${m.thread}`, where: "email", mine: true, who: toWhom(people.map((p) => (nameOf(p).includes("@") && names.get(addressOf(p))) || p)), at: m.at, preview: `${m.subject}: ${said}`.slice(0, 700), count: 1, known: true });
  }
  mailCache = { at: now, rows };
  return rows;
}

/** Every other account signed in on this Mac, from the Mail app's own index. */
async function mailApp(days: number, now: number): Promise<LastWord[]> {
  const key = (m: { conversation: number; id: number; account: { id: string } }) => `email:mac-${m.conversation ? `c${m.conversation}-${m.account.id.slice(0, 8)}` : `m${m.id}`}`;
  const theirs = macWaiting(days, now).filter((m) => !AUTOMATED.test(m.from) && !CALENDAR_MAIL.test(m.subject));
  const many = await sentToMany(theirs.filter((m) => !m.wroteIn).map((m) => m.id));
  return [
    ...theirs.filter((m) => !many.has(m.id)).map((m): LastWord => ({ key: key(m), where: "email", mine: false, who: nameOf(m.from) || m.from, at: m.at, preview: `${m.subject}${m.preview ? `: ${m.preview}` : ""}`.slice(0, 140), count: m.count, known: m.wroteIn, gist: `${m.subject}: ${m.preview}` })),
    ...macUnreplied(days, now).filter((m) => !m.to.some((t) => NOBODY.test(t)) && !CALENDAR_MAIL.test(m.subject)).map((m): LastWord => ({ key: key(m), where: "email", mine: true, who: toWhom(m.to), at: m.at, preview: `${m.subject}${m.preview ? `: ${m.preview}` : ""}`.slice(0, 700), count: 1, known: true })),
  ];
}

const PLACES: Place[] = [
  {
    name: "texts", keys: "texts:", there: () => on("messages"),
    read: (days, now) => [
      ...textsUnanswered(days, now).map((t): LastWord => ({ key: `texts:${t.chat}`, where: "text", mine: false, who: t.who, at: t.at, preview: t.preview, count: t.count, known: t.known })),
      ...textsUnreplied(days, now).map((t): LastWord => ({ key: `texts:${t.chat}`, where: "text", mine: true, who: t.who, at: t.at, preview: t.said, count: t.count, known: true })),
    ],
  },
  {
    name: "WhatsApp", keys: "whatsapp:", there: whatsappOn,
    read: (days, now) => [
      ...waUnanswered(days, now).map((u): LastWord => ({ key: `whatsapp:${u.key}`, where: "WhatsApp", mine: false, who: u.who, at: u.at, preview: u.preview, count: u.count, known: !/^an unknown number|^someone not in your contacts|not in your contacts\)/.test(u.who) })),
      ...waUnreplied(days, now).map((u): LastWord => ({ key: `whatsapp:${u.key}`, where: "WhatsApp", mine: true, who: u.who, at: u.at, preview: u.said, count: u.count, known: true })),
    ],
  },
  { name: "email", keys: "email:", there: () => true, read: async (days, now) => (await connectedMail(now).catch((e) => (mailCache && now - mailCache.at < 2 * 3600_000 ? mailCache.rows : Promise.reject(e))))?.filter((r) => r.at >= now - days * 24 * 3600_000) },
  { name: "the Mail app", keys: "email:mac-", there: () => on("mail"), read: mailApp },
];

/** The last word in every conversation of the last so many days. A place that cannot be read just now is left out, and named in `missed`; the ones that were read are named in `read`. */
export async function lastWords(days: number, now = Date.now()): Promise<{ rows: LastWord[]; read: string[]; missed: string[] }> {
  const rows: LastWord[] = [];
  const read: string[] = [];
  const missed: string[] = [];
  for (const p of PLACES) {
    if (!p.there()) continue;
    try {
      const got = await p.read(days, now);
      if (got) (rows.push(...got), read.push(p.name));
    } catch (e) {
      console.warn(`[conversations] could not read ${p.name}: ${(e as Error).message.slice(0, 120)}`);
      missed.push(p.name);
    }
  }
  return { rows, read, missed };
}
/** The place a conversation is in, by its key: the most particular one that fits. */
export const placeOf = (key: string) => PLACES.filter((p) => key.toLowerCase().startsWith(p.keys)).sort((a, b) => b.keys.length - a.keys.length)[0]?.name ?? "";
