import { config } from "./config";
import { MailMessage, MailQuery, Via, accounts, addressOf, fromMachine, nameOf, readMail } from "./mailbox";
import { withoutQuoted } from "./replies";
import { entities } from "./rich";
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

/** An address nobody reads. A person can well be waiting on a support desk, so that is not one. */
const NOBODY = /no-?reply|do-?not-?reply|calendar-notification|mailer-daemon|unsubscribe/i;
/** Mail the calendar sends about somebody's answer, or about an invitation the calendar itself already shows. */
const CALENDAR_MAIL = /^\s*(?:accepted|declined|tentative(?:ly accepted)?|cancell?ed(?: event)?|(?:updated )?invitation(?: from [^:]+)?)\s*:/i;
const toWhom = (people: string[]) => `${nameOf(people[0])}${people.length > 1 ? ` and ${people.length - 1} other${people.length > 2 ? "s" : ""}` : ""}`;

const DAY = 24 * 3600_000;
/** How far back mail is read, whatever was asked for: one reading serves everyone who asks in the next few minutes. */
const MAIL_DAYS = 21;
const mailCache = new Map<Via, { at: number; rows: LastWord[] }>();
/** Tests start over. */
export const forgetMail = () => mailCache.clear();

/**
 * The last word in every mail conversation of the accounts reached one way. The two ways are asked
 * apart only so that one that cannot be read does not hide the other; what is done with the mail,
 * and which of it is left out, is the same for both.
 */
async function mail(via: Via, now: number): Promise<LastWord[] | undefined> {
  const had = mailCache.get(via);
  // The connected service is asked over the network, and seldom; the Mac's own index is always at hand.
  if (via === "connected" && had && now - had.at < 5 * 60_000) return had.rows;
  const ask = async (q: Omit<MailQuery, "via" | "since">): Promise<MailMessage[] | undefined> => {
    const r = await readMail({ ...q, via, since: now - MAIL_DAYS * DAY }, "needs a reply");
    if (r.missed.length) throw new Error(r.missed[0].why);
    return r.there.length ? r.messages : undefined;
  };
  const inbox = await ask({ box: "inbox", people: true, letters: true, limit: 80 });
  if (!inbox) return undefined;
  const sent = (await ask({ box: "sent", limit: 100 })) ?? [];
  const me = new Set([...accounts().map((a) => a.address.toLowerCase()), ...config.ownerEmails.map((a) => a.toLowerCase())].filter(Boolean));
  const answered = new Map<string, number>();
  for (const m of sent) answered.set(m.thread, Math.max(answered.get(m.thread) ?? 0, m.at));
  const newest = new Map<string, MailMessage & { count: number }>();
  for (const m of inbox) {
    // Whoever they have written to in it is not a machine, whatever the address looks like.
    if (m.mine || !m.thread || me.has(addressOf(m.from)) || CALENDAR_MAIL.test(m.subject) || (fromMachine(m.from) && !answered.has(m.thread))) continue;
    const before = newest.get(m.thread);
    const count = m.at > (answered.get(m.thread) ?? 0) ? 1 : 0;
    if (!before || m.at > before.at) newest.set(m.thread, { ...m, count: (before?.count ?? 0) + count });
    else before.count += count;
  }
  const rows: LastWord[] = [];
  for (const m of newest.values()) {
    const mine = answered.get(m.thread);
    if (mine !== undefined && mine >= m.at) continue;
    rows.push({ key: `email:${m.thread}`, where: "email", mine: false, who: nameOf(m.from) || m.from, at: m.at, preview: `${m.subject}${m.preview ? `: ${m.preview.slice(0, 100)}` : ""}`.slice(0, 140), count: m.count, known: mine !== undefined, gist: `${m.subject}: ${m.text.replace(/\s+/g, " ").slice(0, 600)}`, full: m.text });
  }

  // Where the last word is the owner's. An answer may have been filed away, or have come as a mail of
  // its own, so whoever was written to is looked for everywhere, and anything newer from them ends it.
  const last = new Map<string, { m: MailMessage; people: string[] }>();
  for (const m of sent) {
    const people = m.to.filter((p) => !me.has(addressOf(p)) && addressOf(p) !== addressOf(m.from) && !NOBODY.test(p));
    if (!m.thread || !people.length || CALENDAR_MAIL.test(m.subject) || (newest.get(m.thread)?.at ?? 0) > m.at || (last.get(m.thread)?.m.at ?? 0) >= m.at) continue;
    last.set(m.thread, { m, people });
  }
  const out = [...last.values()].sort((a, b) => b.m.at - a.m.at).slice(0, 50);
  const plain = (a: string) => /^[\w.+-]+@[\w-]+(?:\.[\w-]+)+$/.test(a);
  const who = [...new Set(out.flatMap((r) => r.people.map(addressOf)))].filter(plain);
  const back = [...inbox, ...(who.length ? ((await ask({ box: "received", from: who, limit: 100 })) ?? []) : [])];
  // Many a mail is addressed to a bare address: whoever has written from it has said their name.
  const names = new Map(back.filter((b) => !nameOf(b.from).includes("@")).map((b) => [addressOf(b.from), nameOf(b.from)]));
  for (const { m, people } of out) {
    const to = new Set(people.map(addressOf));
    if (back.some((b) => b.at > m.at && !me.has(addressOf(b.from)) && !CALENDAR_MAIL.test(b.subject) && (b.thread === m.thread || to.has(addressOf(b.from))))) continue;
    const said = withoutQuoted(entities(m.text || m.preview)).replace(/\s+/g, " ").slice(0, 600);
    rows.push({ key: `email:${m.thread}`, where: "email", mine: true, who: toWhom(people.map((p) => (nameOf(p).includes("@") && names.get(addressOf(p))) || p)), at: m.at, preview: `${m.subject}: ${said}`.slice(0, 700), count: 1, known: true });
  }
  mailCache.set(via, { at: now, rows });
  return rows;
}
/** The same, for as many days as were asked for. What was known a little while ago is better than nothing. */
const mailPlace = (via: Via) => async (days: number, now: number) => {
  const rows = await mail(via, now).catch((e) => ((had) => (had && now - had.at < 2 * 3600_000 ? had.rows : Promise.reject(e)))(mailCache.get(via)));
  return rows?.filter((r) => r.at >= now - days * DAY);
};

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
  { name: "email", keys: "email:", there: () => true, read: mailPlace("connected") },
  { name: "the Mail app", keys: "email:mac-", there: () => on("mail"), read: mailPlace("mail-app") },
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
