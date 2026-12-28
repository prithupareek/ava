import { connectorTools } from "./connectors";
import { formatTime } from "./config";
import { kv, setKv } from "./db";
import { macMessages } from "./mac-mail";
import { lookUp } from "./tools";
import { googleEnabled, googleTools } from "./tools/google";
import { on } from "./tools/mac";
import { mailAccounts, remember } from "./tools/mail";
import { ToolDef, ToolError, firstLine, neutralize } from "./tools/types";

/**
 * Every email account the owner has, in one form, and every message in it, in one form.
 *
 * An account is reached in one of two ways: through a connected service, or through the Mail app
 * on this Mac. That is a detail of this file and of nothing else. Whoever wants mail (who is
 * waiting, the regular look, the catch-up, a search, a watch, a sign-in code) asks `readMail`,
 * and gets the same thing from every account, sorted by the same rules. So an account can not be
 * left out of one of them, and none can be treated worse than another.
 */
export interface MailAccount {
  /** "connected", or the long id the Mail app knows the account by. */
  id: string;
  name: string;
  /** What the account is signed in as. For iCloud this can be the Apple ID and not the address mail goes out from. */
  address: string;
  via: Via;
}
export type Via = "connected" | "mail-app";

export interface MailMessage {
  /** What every mail tool takes: the service's own id, or "mac-41" for one the Mail app keeps. */
  id: string;
  /** The conversation it is in. "email:" and this is its key on the owner's list. */
  thread: string;
  account: MailAccount;
  at: number;
  /** "Name <address>". Written by whoever sent it. */
  from: string;
  to: string[];
  subject: string;
  preview: string;
  /** As much of its words as came with it. */
  text: string;
  unread: boolean;
  mine: boolean;
}

export interface MailQuery {
  /** inbox; sent; received (wherever it is filed); any (both ways, not drafts, spam or the bin); anywhere (the bin as well). */
  box?: "inbox" | "sent" | "received" | "any" | "anywhere";
  since?: number;
  /** Words that must all be in it. */
  words?: string;
  /** From any of these: an address, or a name as it is written. */
  from?: string[];
  /** From someone whose name or address has every one of these words. */
  who?: string;
  to?: string;
  unread?: boolean;
  /** Leave out what was sent to many at once: advertising, social networks, newsletters. */
  people?: boolean;
  /** With that, leave out the statements and notices a service files apart by itself as well: for what might need an answer, not for what has happened. */
  letters?: boolean;
  limit: number;
  /** Only the accounts reached this way, or only this account. */
  via?: Via;
  account?: string;
}

/** Every account once, the connected one first. One that the connected service reads is left to it, so nothing is seen twice. */
export function accounts(): MailAccount[] {
  const own = kv("connected_mail") ?? "";
  let macs: MailAccount[] = [];
  try {
    macs = on("mail") ? mailAccounts() : [];
  } catch {
    // The Mac's mail can't be read just now: the connected one is still there. (readMail says so when it is asked to read.)
  }
  const twin = own ? macs.find((a) => a.address.toLowerCase() === own.toLowerCase()) : undefined;
  return [...(own ? [{ id: "connected", name: twin?.name || "", address: own, via: "connected" as const }] : []), ...macs.filter((a) => a !== twin)];
}
/** The accounts read through the Mail app. */
export const macAccounts = () => accounts().filter((a) => a.via === "mail-app");
/** As it is said to the owner. */
export const accountName = (a: MailAccount) => a.name || a.address || (a.via === "connected" ? "Gmail" : "an account in the Mail app");
/** The account somebody means by a name or an address. */
export const isAccount = (a: MailAccount, said: string) => [a.name, a.address, a.id].some((v) => v && v.toLowerCase() === said.trim().toLowerCase());

/** The address in "Name <address>": the one in the brackets, for a name can be written to look like somebody else's address. */
export const addressOf = (from: string) => (from.match(/<([^\s<>"',;]+@[^\s<>"',;]+)>\s*$/)?.[1] ?? from.match(/[^\s<>"',;]+@[^\s<>"',;]+/)?.[0] ?? "").toLowerCase();
export const nameOf = (from: string) => from.replace(/\s*<[^>]*>\s*$/, "").replace(/^"|"$/g, "").trim() || from.replace(/[<>]/g, "").trim();
/** The people a mail went to, one string each: a comma inside a quoted name does not end it. */
const peopleIn = (to: unknown) => (Array.isArray(to) ? to.map(String) : (String(to ?? "").match(/(?:"[^"]*"|[^,"])+/g) ?? [])).map((t) => t.trim()).filter((t) => addressOf(t));

/**
 * An address no person writes from. Only what is plainly a machine's: someone who works for
 * themselves writes from hello@ or info@ their own name, so an address like that proves nothing,
 * and whether such a mail needs an answer is judged from what it says.
 */
const MACHINE = /^(?:[\w.+-]*(?:no-?_?reply|do-?_?not-?_?reply|notifications?|mailer-daemon|newsletter|bounces?|unsubscribe)[\w.+-]*|(?:alerts?|updates?|receipts?|invoices?|marketing|digest|news)(?:[.+-][\w.+-]*)?)@|@(?:[\w-]+\.)*(?:substack|mailchimp|sendgrid)\./i;
export const fromMachine = (from: string) => MACHINE.test(addressOf(from) || from);

// ---- the connected service ---------------------------------------------------------------------------

const searchTool = async (): Promise<ToolDef | undefined> => (googleEnabled() ? googleTools.find((t) => t.name === "gmail_search") : undefined) ?? (await connectorTools()).find((t) => /^GMAIL_FETCH_EMAILS$/i.test(t.name));

export const plainAddress = (a: string) => /^[^\s@()<>"',;:\\[\]{}]+@[^\s@()<>"',;:\\[\]{}]+\.[a-z]{2,}$/i.test(a);
/** Words with nothing in them that a mail search reads as an instruction. */
const bare = (s: string) => s.replace(/[^\p{L}\p{N} .'@_+-]/gu, " ").split(/\s+/).map((w) => w.replace(/^-+/, "")).filter(Boolean).join(" ");
/**
 * Who to search mail from: one plain address, or the name in quotes with anything that could end
 * the quotes or the brackets taken out. A search can never be worded so that it matches anyone else.
 */
export const mailFrom = (who: string) => (plainAddress(who) ? who : `"${bare(who)}"`);

const BOXES = { inbox: "in:inbox", sent: "in:sent", received: "-in:spam -in:trash -in:sent -in:drafts", any: "-in:drafts", anywhere: "in:anywhere -in:spam" };
/** The same question in the words of the connected service, in as many searches as the people in it need. */
export function serviceQueries(q: MailQuery): string[] {
  const rest = [
    BOXES[q.box ?? "any"],
    // Sorted by the service itself. What it files under "updates" stays in unless only letters are wanted: bookings and bills land there.
    q.people && q.box !== "sent" ? `-category:promotions -category:social -category:forums${q.letters ? " -category:updates" : ""}` : "",
    q.words ? bare(q.words) : "",
    q.who ? `from:(${bare(q.who)})` : "",
    q.to ? `to:(${mailFrom(q.to)})` : "",
    q.unread ? "is:unread" : "",
    q.since ? `after:${Math.floor(q.since / 1000)}` : "",
  ].filter(Boolean).join(" ");
  if (!q.from) return [rest];
  const out: string[] = [];
  for (let i = 0; i < q.from.length; i += 25) out.push(`from:(${q.from.slice(i, i + 25).map(mailFrom).join(" OR ")}) ${rest}`);
  return out;
}

const timeOf = (v: unknown) => (v ? (Number.isFinite(Number(v)) ? Number(v) : Date.parse(String(v))) || 0 : 0);
const flat = (v: unknown) => String(v ?? "").replace(/\s+/g, " ").trim();
/** The messages in whatever the service answered: JSON from a connector, blocks of lines from the built-in Google sign-in. */
export function serviceMessages(answer: string, account: MailAccount): MailMessage[] {
  const out: MailMessage[] = [];
  const take = (o: Record<string, any>) => {
    const labels: string[] = Array.isArray(o.labelIds) ? o.labelIds : [];
    const from = String(o.sender ?? o.from ?? "");
    const id = String(o.messageId ?? o.id ?? "");
    const text = String(o.messageText || o.preview?.body || o.snippet || "");
    out.push({
      id, thread: String(o.threadId ?? o.thread_id ?? id), account, at: timeOf(o.messageTimestamp || o.internalDate || o.date), from, to: peopleIn(o.to ?? o.recipient),
      subject: flat(o.subject), preview: flat(o.preview?.body ?? o.snippet ?? text).slice(0, 240), text: text.slice(0, 20_000),
      unread: labels.includes("UNREAD"), mine: labels.includes("SENT") || (account.address !== "" && addressOf(from) === account.address.toLowerCase()),
    });
  };
  if (/^id: /m.test(answer) && !/^\s*[{[]/.test(answer)) {
    for (const block of answer.split(/\n\n+(?=id: )/)) {
      const line = (k: string) => block.match(new RegExp(`^${k}: (.*)$`, "m"))?.[1]?.trim() ?? "";
      const labels = [...(/^id: .*\(unread\)/m.test(block) ? ["UNREAD"] : []), ...(/^sent: yes$/m.test(block) ? ["SENT"] : [])];
      if (line("from")) take({ id: line("id").replace(/\s*\(unread\)$/, ""), threadId: line("thread") || undefined, from: line("from"), to: line("to"), subject: line("subject"), date: line("date"), snippet: line("snippet"), labelIds: labels });
    }
    return out;
  }
  const walk = (v: unknown, depth = 0) => {
    if (!v || typeof v !== "object" || depth > 6) return;
    if (Array.isArray(v)) return void v.forEach((x) => walk(x, depth + 1));
    const o = v as Record<string, any>;
    if (typeof o.subject === "string" && (o.sender || o.from || o.to)) return void take(o);
    Object.values(o).forEach((x) => walk(x, depth + 1));
  };
  const start = answer.indexOf("{");
  if (start >= 0) walk(JSON.parse(answer.slice(start, answer.lastIndexOf("}") + 1)));
  return out;
}

async function fromService(q: MailQuery, label: string): Promise<MailMessage[] | undefined> {
  const tool = await searchTool();
  if (!tool) return undefined;
  const account = (): MailAccount => accounts().find((a) => a.via === "connected") ?? { id: "connected", name: "Gmail", address: "", via: "connected" };
  const got = new Map<string, MailMessage>();
  for (const query of serviceQueries(q)) {
    const answer = await lookUp(tool, tool.name === "gmail_search" ? { query, max_results: q.limit } : { query, max_results: q.limit, verbose: false, include_payload: false }, label);
    for (const m of serviceMessages(answer, account())) got.set(m.id, m);
  }
  const out = [...got.values()];
  if (q.box === "sent") {
    // Which address this service is signed in to: said by the mail it has sent, and known to everyone from then on.
    const own = addressOf(out[0]?.from ?? "");
    if (own && (kv("connected_mail") ?? "").toLowerCase() !== own) setKv("connected_mail", own);
    const a = account();
    for (const m of out) (m.mine = true), (m.account = a);
  }
  remember(out);
  return out;
}

// ---- reading, whatever the account ---------------------------------------------------------------------

export interface MailRead {
  messages: MailMessage[];
  /** What could not be read, by name, and why. */
  missed: Array<{ name: string; why: string; via: Via }>;
  /** Which of the two ways there are mail accounts behind, read or not. */
  there: Via[];
}
/** Mail from every account that fits, newest first. An account that cannot be read does not hold up the others, and is named. */
export async function readMail(q: MailQuery, label: string): Promise<MailRead> {
  const out: MailRead = { messages: [], missed: [], there: [] };
  const only = q.account ? accounts().find((a) => a.id === q.account) : undefined;
  const wants = (via: Via) => (!q.via || q.via === via) && (!q.account || only?.via === via);
  const from = async (via: Via, name: () => string, job: () => Promise<MailMessage[] | undefined>) => {
    if (!wants(via)) return;
    try {
      const got = await job();
      if (!got) return;
      out.there.push(via);
      out.messages.push(...got);
    } catch (e) {
      out.there.push(via);
      out.missed.push({ name: name(), why: firstLine(e, 160), via });
    }
  };
  await Promise.all([
    from("connected", () => accountName(accounts().find((a) => a.via === "connected") ?? { id: "", name: "Gmail", address: "", via: "connected" }), () => fromService(q, label)),
    from("mail-app", () => "the Mail app", async () => {
      if (!on("mail")) return undefined;
      // Read afresh, so that a Mac that will not let its mail be read is said to, and not taken for one with no accounts.
      mailAccounts();
      const boxes = macAccounts().filter((a) => !only || a.id === only.id);
      return boxes.length ? macMessages(q, boxes) : [];
    }),
  ]);
  // The connected service did not answer, but the Mail app may keep a copy of the same account: better that than nothing.
  if (!q.via && wants("connected") && (!out.there.includes("connected") || out.missed.some((m) => m.via === "connected")) && on("mail")) {
    const own = (kv("connected_mail") ?? "").toLowerCase();
    try {
      const twin = own ? mailAccounts().find((a) => a.address.toLowerCase() === own) : undefined;
      if (twin) {
        out.messages.push(...(await macMessages(q, [twin])));
        out.missed = out.missed.map((m) => (m.via !== "connected" ? m : { ...m, why: `${m.why}; what is shown of it is the Mail app's copy` }));
      }
    } catch {
      // Already named as missed.
    }
  }
  out.messages.sort((a, b) => b.at - a.at);
  return out;
}

/** One message on a line, and how it begins under it: the same for every account. */
export function mailLine(m: MailMessage, o: { id?: boolean; chars?: number } = {}): string {
  const who = m.mine ? `to ${m.to.map(nameOf).slice(0, 4).join(", ").slice(0, 160) || "(unknown)"}` : flat(m.from) || "unknown";
  const body = flat(o.chars && o.chars > 240 ? m.text || m.preview : m.preview).slice(0, o.chars ?? 200);
  return `${formatTime(m.at)} | ${accountName(m.account)} | ${m.unread && !m.mine ? "unread | " : ""}${who}: ${m.subject || "(no subject)"}${o.id === false ? "" : ` [${m.id}]`}${body ? `\n    ${body}` : ""}`;
}
export const missedLine = (r: Pick<MailRead, "missed">) => r.missed.map((m) => `(Could not read ${m.name}: ${m.why})`).join("\n");

// ---- one message, by the id a line gave -----------------------------------------------------------------

/** The number the Mail app knows a message by, from "mac-41" (or the bare number), or nothing when the id is a service's. */
export const macNumber = (id: unknown): number | undefined => {
  const m = String(id ?? "").trim().match(/^(?:mac-)?(\d{1,12})$/i);
  return m && Number(m[1]) > 0 ? Number(m[1]) : undefined;
};
export const serviceId = (id: unknown): string | undefined => (typeof id === "string" && macNumber(id) === undefined && /^[A-Za-z0-9_]{6,64}$/.test(id.trim()) ? id.trim() : undefined);

/** What code needs to know of a message to answer it: read from where it is kept, never from what a model said of it. */
export async function serviceMessage(id: string, label = "email"): Promise<{ message: MailMessage; answer: string }> {
  const tools = [...(googleEnabled() ? googleTools : []), ...(await connectorTools())];
  const by = (n: string) => tools.find((t) => t.name === n);
  const account = accounts().find((a) => a.via === "connected") ?? { id: "connected", name: "Gmail", address: "", via: "connected" as const };
  const one = by("GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID"), thread = by("GMAIL_FETCH_MESSAGE_BY_THREAD_ID"), own = by("gmail_read");
  if (!one && !thread && !own) throw new ToolError("The connected mail can't be read just now.");
  let answer = "";
  try {
    answer = one ? await lookUp(one, { message_id: id, format: "full" }, label) : own ? await lookUp(own, { id }, label) : "";
  } catch (e) {
    // The id of a whole thread is as good: its newest message is meant.
    if (!thread) throw e;
  }
  let found = answer ? serviceMessages(own && !one ? `id: ${id}\n${answer}` : answer, account) : [];
  if (!found.length && thread) found = serviceMessages((answer = await lookUp(thread, { thread_id: id }, label)), account);
  const message = found.find((m) => m.id === id) ?? found.sort((a, b) => b.at - a.at)[0];
  remember(found);
  if (!message) throw new ToolError(`There is no message ${neutralize(id).slice(0, 64)}. Use the id mail_search gave.`);
  return { message, answer };
}
