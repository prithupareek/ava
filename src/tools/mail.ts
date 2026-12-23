import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { formatTime } from "../config";
import { connectorTools } from "../connectors";
import { loadPolicy, onlyToOwner } from "../policy";
import { NEEDS_DISK_ACCESS, macPaths, on, openReadOnly } from "./mac";
import { ToolDef, ToolError, neutralize, requireString } from "./types";

/**
 * The Mail app on this Mac.
 *
 * Mail keeps an index of every message from every account it shows (iCloud, Gmail, work
 * mail), and the messages themselves as files. Reading them here reaches accounts that no
 * connected service does, without signing in to anything. Like Contacts and Messages it needs
 * Full Disk Access, and "mail" in MAC_APPS.
 *
 * Writing a draft, sending, and marking a message read go through the Mail app itself (see
 * "writing" below), which macOS asks the owner to allow once. Nothing here moves or deletes.
 */

export const mailRoot = () => {
  const base = macPaths.mail;
  const version = fs.readdirSync(base).filter((d) => /^V\d+$/.test(d)).sort((a, b) => Number(b.slice(1)) - Number(a.slice(1)))[0];
  if (!version) throw new ToolError("The Mail app has no mail on this Mac.");
  return path.join(base, version);
};

export const indexFile = () => path.join(mailRoot(), "MailData", "Envelope Index");
const needOn = () => {
  if (!on("mail")) throw new ToolError("The Mail app is not switched on. Add mail to MAC_APPS in .env and restart.");
};

export interface Mail {
  id: number;
  at: number;
  from: string;
  subject: string;
  mailbox: string;
  unread: boolean;
  preview: string;
}

const SQL = `
  SELECT m.ROWID AS id, m.date_received AS at, a.address AS address, a.comment AS name, s.subject AS subject, mb.url AS mailbox, m.read AS read, su.summary AS summary
  FROM messages m
  LEFT JOIN addresses a ON a.ROWID = m.sender
  LEFT JOIN subjects s ON s.ROWID = m.subject
  LEFT JOIN mailboxes mb ON mb.ROWID = m.mailbox
  LEFT JOIN summaries su ON su.ROWID = m.summary
  WHERE m.deleted = 0`;

const boxName = (url: string) => decodeURIComponent(String(url ?? "").replace(/^[a-z]+:\/\/?[^/]*\//i, "")) || "mailbox";
/** Every account keeps its own copy of "All Mail", "Important" and so on; the same message shows up in each. */
const SKIP_BOXES = /(\/|^)(All Mail|Important|Starred|Spam|Junk|Trash|Deleted Messages|Drafts|Outbox|SendLater)$/i;

export function searchMail(o: { query?: string; from?: string; sinceMs?: number; unreadOnly?: boolean; inboxOnly?: boolean; sentOnly?: boolean; limit?: number; accounts?: string[] }): Mail[] {
  needOn();
  const db = openReadOnly(indexFile());
  try {
    const where: string[] = [];
    const params: any[] = [];
    for (const word of (o.query ?? "").split(/\s+/).filter(Boolean).slice(0, 6)) {
      where.push("(s.subject LIKE ? OR a.address LIKE ? OR a.comment LIKE ? OR su.summary LIKE ?)");
      params.push(...Array(4).fill(`%${word}%`));
    }
    if (o.from) {
      where.push("(a.address LIKE ? OR a.comment LIKE ?)");
      params.push(`%${o.from}%`, `%${o.from}%`);
    }
    if (o.sinceMs) {
      where.push("m.date_received >= ?");
      params.push(Math.floor(o.sinceMs / 1000));
    }
    if (o.unreadOnly) where.push("m.read = 0");
    // A Google account keeps everything in one mailbox, and says what is in the inbox with a label.
    const labels = o.inboxOnly && db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'labels'").get();
    if (o.inboxOnly) where.push(`(mb.url LIKE '%/INBOX'${labels ? " OR m.ROWID IN (SELECT l.message_id FROM labels l JOIN mailboxes lb ON lb.ROWID = l.mailbox_id WHERE lb.url LIKE '%/INBOX')" : ""})`);
    if (o.accounts) {
      where.push(o.accounts.length ? `(${o.accounts.map(() => "mb.url LIKE ?").join(" OR ")})` : "0");
      params.push(...o.accounts.map((a) => `%://${a}/%`));
    }
    // What they sent themselves: each account's own sent folder, whatever it calls it.
    if (o.sentOnly) where.push("(mb.url LIKE '%/Sent%' OR mb.url LIKE '%/Sent%20Messages' OR mb.url LIKE '%Sent%20Mail')");
    const rows = db.prepare(`${SQL} ${where.map((w) => `AND ${w}`).join(" ")} ORDER BY m.date_received DESC LIMIT ?`).all(...params, Math.min(o.limit ?? 20, 60) * 3) as any[];
    const seen = new Set<string>();
    const out: Mail[] = [];
    for (const r of rows) {
      const mailbox = boxName(r.mailbox);
      if (SKIP_BOXES.test(mailbox) && !o.inboxOnly) {
        // Keep it only if no other copy turns up (a message that lives only in All Mail).
        if (rows.some((x) => x !== r && x.at === r.at && x.subject === r.subject && !SKIP_BOXES.test(boxName(x.mailbox)))) continue;
      }
      const key = `${r.at}|${r.subject}|${r.address}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ id: Number(r.id), at: Number(r.at) * 1000, from: [r.name, r.address && `<${r.address}>`].filter(Boolean).join(" ") || "unknown", subject: String(r.subject ?? "(no subject)"), mailbox, unread: Number(r.read) === 0, preview: String(r.summary ?? "").replace(/\s+/g, " ").slice(0, 240) });
      if (out.length >= Math.min(o.limit ?? 20, 60)) break;
    }
    return out;
  } catch (e) {
    if (e instanceof ToolError) throw e;
    throw new ToolError(/authorization|permission|not permitted/i.test((e as Error).message) ? NEEDS_DISK_ACCESS : `Could not read Mail: ${(e as Error).message}`);
  } finally {
    db.close();
  }
}

/** Mail they sent from the Mail app since a time, a line each: when, what it was called, and how it began. Who it went to is not in the Mac's index. */
export const sentMailLines = (sinceMs: number, limit: number, accounts?: string[]): string[] =>
  searchMail({ sinceMs, sentOnly: true, limit, accounts }).map((m) => `${formatTime(m.at)} | sent: ${m.subject}${m.preview ? ` | ${m.preview.replace(/\s+/g, " ").slice(0, 200)}` : ""}`);

export const renderMail = (rows: Mail[]) => rows.map((m) => `[${m.id}] ${formatTime(m.at)} | ${m.unread ? "unread | " : ""}${m.mailbox} | ${m.from}: ${m.subject}${m.preview ? `\n    ${m.preview}` : ""}`).join("\n");

const find = (root: string, id: number) =>
  new Promise<string>((resolve) => execFile("find", [root, "-name", `${id}.emlx`, "-o", "-name", `${id}.partial.emlx`], { timeout: 20_000, maxBuffer: 1 << 20 }, (_e, out) => resolve(String(out ?? "").split("\n").filter(Boolean)[0] ?? "")));

export const decodeWords = (s: string) =>
  s.replace(/=\?([^?]+)\?([bq])\?([^?]*)\?=/gi, (_, charset: string, enc: string, text: string) => {
    try {
      const bytes = enc.toLowerCase() === "b" ? Buffer.from(text, "base64") : Buffer.from(text.replace(/_/g, " ").replace(/=([0-9a-f]{2})/gi, (_m, h) => String.fromCharCode(parseInt(h, 16))), "latin1");
      return new TextDecoder(charset).decode(bytes);
    } catch {
      return text;
    }
  });

function decodeBody(body: string, encoding: string, charset: string): string {
  let bytes: Buffer;
  if (/base64/i.test(encoding)) bytes = Buffer.from(body.replace(/\s+/g, ""), "base64");
  else if (/quoted-printable/i.test(encoding)) bytes = Buffer.from(body.replace(/=\r?\n/g, "").replace(/=([0-9a-f]{2})/gi, (_m, h) => String.fromCharCode(parseInt(h, 16))), "latin1");
  else bytes = Buffer.from(body, "latin1");
  try {
    return new TextDecoder(charset || "utf-8").decode(bytes);
  } catch {
    return bytes.toString("utf8");
  }
}

const plain = (html: string) =>
  html
    .replace(/<(style|script|head)[\s\S]*?<\/\1>/gi, " ")
    .replace(/<br\s*\/?>|<\/(p|div|tr|li|h\d)>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&#(\d+);/g, (_m, n) => String.fromCodePoint(Number(n)))
    .replace(/[ \t]+/g, " ")
    .replace(/\n\s*\n\s*\n+/g, "\n\n")
    .trim();

/** The readable text of one part of a message, descending into multipart containers. Prefers plain text. */
function textOf(raw: string, depth = 0): string {
  const split = raw.search(/\r?\n\r?\n/);
  const head = (split < 0 ? raw : raw.slice(0, split)).replace(/\r?\n[ \t]+/g, " ");
  const body = split < 0 ? "" : raw.slice(split).replace(/^\r?\n\r?\n/, "");
  const type = head.match(/^content-type:\s*([^;\r\n]+)/im)?.[1]?.trim().toLowerCase() ?? "text/plain";
  const boundary = head.match(/boundary="?([^";\r\n]+)"?/i)?.[1];
  if (type.startsWith("multipart/") && boundary && depth < 6) {
    const parts = body.split(`--${boundary}`).slice(1).filter((p) => !p.startsWith("--")).map((p) => p.replace(/^\r?\n/, ""));
    const texts = parts.map((p) => ({ kind: p.match(/^content-type:\s*([^;\r\n]+)/im)?.[1]?.trim().toLowerCase() ?? "text/plain", text: textOf(p, depth + 1) })).filter((p) => p.text);
    return (texts.find((t) => t.kind === "text/plain") ?? texts.find((t) => t.kind.startsWith("multipart/")) ?? texts[0])?.text ?? "";
  }
  if (!type.startsWith("text/")) return "";
  const decoded = decodeBody(body, head.match(/^content-transfer-encoding:\s*(\S+)/im)?.[1] ?? "", head.match(/charset="?([^";\s]+)/i)?.[1] ?? "utf-8");
  return type === "text/html" ? plain(decoded) : decoded.trim();
}

async function readMail(id: number): Promise<string> {
  needOn();
  const file = await find(mailRoot(), id);
  if (!file) throw new ToolError(`The text of message ${id} is not on this Mac (Mail has only its header). Open it in the Mail app once to download it.`);
  let raw = fs.readFileSync(file).toString("latin1");
  // An .emlx file is a byte count on the first line, the message, then a property list.
  const first = raw.indexOf("\n");
  const count = Number(raw.slice(0, first).trim());
  raw = Number.isFinite(count) && count > 0 ? raw.slice(first + 1, first + 1 + count) : raw.slice(first + 1);
  const head = raw.slice(0, Math.max(0, raw.search(/\r?\n\r?\n/))).replace(/\r?\n[ \t]+/g, " ");
  const h = (name: string) => decodeWords(head.match(new RegExp(`^${name}:\\s*(.*)$`, "im"))?.[1]?.trim() ?? "");
  const text = textOf(raw) || (file.includes(".partial.") ? "(Only part of this message is on this Mac; open it in Mail to download the rest.)" : "(no readable text)");
  return `From: ${h("from")}\nTo: ${h("to")}${h("cc") ? `\nCc: ${h("cc")}` : ""}\nDate: ${h("date")}\nSubject: ${h("subject")}\n\n${text.slice(0, 12_000)}${text.length > 12_000 ? "\n[cut; the message is longer]" : ""}`;
}

// ---- writing: drafts, sending, marking read -------------------------------------------------
//
// These ask the Mail app to do the work, through a script whose text is fixed here. Everything
// that varies (who it goes to, the words, which message is answered) is handed over as an
// argument after "--", never built into the script, so nothing in a message can become part of
// it. Which account and which message are worked out by code from the Mac's own records: the
// model gives only the number mail_search showed. That number is the message's row in Mail's
// index, and it is also the `id` the Mail app knows the message by; the mailbox it sits in is
// read from the same row, so the app is asked for one message in one mailbox, not to search.

export interface MailAccount {
  /** The long id the Mail app and its index know the account by. */
  id: string;
  name: string;
  /** What the account is signed in as. For iCloud this can be the Apple ID and not the address mail goes out from. */
  address: string;
}

/** Where a mailbox is, from the address Mail's index keeps for it: "imap://<account id>/INBOX". */
export const boxOf = (url: unknown) => {
  const m = String(url ?? "").match(/^([a-z]+):\/\/([^/]*)\/?(.*)$/i);
  let box = m?.[3] ?? "";
  try {
    box = decodeURIComponent(box);
  } catch {
    // kept as written
  }
  return { scheme: (m?.[1] ?? "").toLowerCase(), account: m?.[2] ?? "", path: box };
};

/** The accounts the Mail app holds mail for, read from the Mac's own records: no question is put to the Mail app. */
export function mailAccounts(): MailAccount[] {
  needOn();
  const db = openReadOnly(indexFile());
  let ids: string[];
  try {
    // "local" is mail kept only on this Mac: there is no account to send from.
    ids = [...new Set((db.prepare("SELECT url FROM mailboxes").all() as any[]).map((r) => boxOf(r.url)).filter((b) => b.account && b.scheme !== "local").map((b) => b.account))];
  } catch (e) {
    throw new ToolError(/authorization|permission|not permitted/i.test((e as Error).message) ? NEEDS_DISK_ACCESS : `Could not read Mail: ${(e as Error).message}`);
  } finally {
    db.close();
  }
  let known: any[];
  try {
    const acc = openReadOnly(macPaths.accounts);
    try {
      // A mail account sits under the sign-in it belongs to (iCloud, Google), which is where its name is kept.
      known = acc.prepare("SELECT a.ZIDENTIFIER AS id, COALESCE(NULLIF(a.ZACCOUNTDESCRIPTION, ''), p.ZACCOUNTDESCRIPTION) AS name, COALESCE(NULLIF(a.ZUSERNAME, ''), p.ZUSERNAME) AS user FROM ZACCOUNT a LEFT JOIN ZACCOUNT p ON p.Z_PK = a.ZPARENTACCOUNT").all() as any[];
    } finally {
      acc.close();
    }
  } catch {
    // The names cannot be read: the accounts are still there, known by id.
    return ids.map((id) => ({ id, name: "", address: "" }));
  }
  // A mailbox left behind by an account that has since been removed is not an account.
  return ids.flatMap((id) => {
    const k = known.find((r) => r.id === id);
    return k ? [{ id, name: String(k.name ?? "").trim(), address: /@/.test(String(k.user ?? "")) ? String(k.user).trim() : "" }] : [];
  });
}

const accountLabel = (a: MailAccount) => (a.name && a.name.toLowerCase() !== a.address.toLowerCase() ? `the ${a.name} account${a.address ? ` (signed in as ${a.address})` : ""}` : a.address || "an account in the Mail app that I only know by its id");
const isAccount = (a: MailAccount, said: string) => [a.name, a.address, a.id].some((v) => v && v.toLowerCase() === said.trim().toLowerCase());

/** A message already in the Mail app, as far as a reply or a mark needs to know it. */
interface Original {
  id: number;
  subject: string;
  /** "Name <address>", as mail_search shows it. Written by whoever sent it. */
  from: string;
  address: string;
  account: string;
  mailbox: string;
}

function originalMail(id: number): Original {
  needOn();
  const db = openReadOnly(indexFile());
  try {
    const r = db
      .prepare("SELECT m.ROWID AS id, m.subject_prefix AS prefix, s.subject AS subject, a.address AS address, a.comment AS name, mb.url AS url FROM messages m LEFT JOIN addresses a ON a.ROWID = m.sender LEFT JOIN subjects s ON s.ROWID = m.subject LEFT JOIN mailboxes mb ON mb.ROWID = m.mailbox WHERE m.ROWID = ? AND m.deleted = 0")
      .get(id) as any;
    if (!r) throw new ToolError(`There is no message ${id} in the Mail app. Use the id mail_search gave.`);
    const box = boxOf(r.url);
    if (!box.account || box.scheme === "local") throw new ToolError(`Message ${id} is kept only on this Mac, not in a mail account, so the Mail app cannot be asked for it.`);
    const one = (v: unknown) => String(v ?? "").replace(/[\x00-\x1f\x7f]+/g, " ").trim();
    return { id: Number(r.id), subject: `${one(r.prefix) ? `${one(r.prefix)} ` : ""}${one(r.subject)}`.trim() || "(no subject)", from: [one(r.name), one(r.address) && `<${one(r.address)}>`].filter(Boolean).join(" ") || "unknown", address: one(r.address), account: box.account, mailbox: box.path };
  } catch (e) {
    if (e instanceof ToolError) throw e;
    throw new ToolError(/authorization|permission|not permitted/i.test((e as Error).message) ? NEEDS_DISK_ACCESS : `Could not read Mail: ${(e as Error).message}`);
  } finally {
    db.close();
  }
}

const ADDRESS = /^[^\s@()<>"',;:\\[\]{}]+@[^\s@()<>"',;:\\[\]{}]+\.[a-z]{2,}$/i;
const MAX_BODY = 100_000;
const MAX_PEOPLE = 50;

export interface MailFields {
  to: string[];
  cc: string[];
  bcc: string[];
  subject: string;
  body: string;
  from?: string;
  replyTo?: number;
}

/**
 * What the model asked for, checked. A line break in an address or a subject is how one header
 * is made to carry a second, so it is refused outright, as is anything that is not a bare address.
 */
export function mailFields(input: any): MailFields {
  const people = (key: "to" | "cc" | "bcc") => {
    const v = input?.[key];
    if (v == null || v === "") return [];
    const out: string[] = [];
    for (const piece of Array.isArray(v) ? v : [v]) {
      if (typeof piece !== "string") throw new ToolError(`"${key}" must be email addresses, separated by commas.`);
      if (/[\x00-\x1f\x7f]/.test(piece)) throw new ToolError(`"${key}" must not contain line breaks or other control characters.`);
      for (const a of piece.split(/[,;]/).map((x) => x.trim()).filter(Boolean)) {
        if (!ADDRESS.test(a) || a.length > 254) throw new ToolError(`"${a.slice(0, 80)}" in "${key}" is not an email address. Give bare addresses (name@example.com), separated by commas; look a person's address up first.`);
        if (!out.some((x) => x.toLowerCase() === a.toLowerCase())) out.push(a);
      }
    }
    return out;
  };
  const line = (key: "subject" | "from_account", max: number) => {
    const v = input?.[key];
    if (v == null) return "";
    if (typeof v !== "string") throw new ToolError(`"${key}" must be text.`);
    if (/[\x00-\x1f\x7f]/.test(v)) throw new ToolError(`"${key}" must be one line: no line breaks or other control characters.`);
    if (v.trim().length > max) throw new ToolError(`"${key}" is too long (at most ${max} characters).`);
    return v.trim();
  };
  const [to, cc, bcc] = [people("to"), people("cc"), people("bcc")];
  if (to.length + cc.length + bcc.length > MAX_PEOPLE) throw new ToolError(`That is more than ${MAX_PEOPLE} people in one message.`);
  const subject = line("subject", 400);
  const from = line("from_account", 200);
  if (typeof input?.body !== "string" || !input.body.trim()) throw new ToolError(`"body" is required: the words of the message.`);
  if (input.body.length > MAX_BODY) throw new ToolError(`"body" is too long (at most ${MAX_BODY} characters).`);
  let replyTo: number | undefined;
  if (input.reply_to_id != null && input.reply_to_id !== "") {
    replyTo = Number(input.reply_to_id);
    if (!Number.isSafeInteger(replyTo) || replyTo <= 0) throw new ToolError(`"reply_to_id" must be the number mail_search gave for the message.`);
  } else {
    if (!to.length) throw new ToolError(`"to" is required for a new message.`);
    if (!subject) throw new ToolError(`"subject" is required for a new message.`);
  }
  return { to, cc, bcc, subject, body: input.body.replace(/\r\n?/g, "\n").replace(/\0/g, ""), ...(from ? { from } : {}), ...(replyTo ? { replyTo } : {}) };
}

/** A message ready to hand to the Mail app: the account it leaves from is settled, and so is everyone it goes to. */
export interface MailPlan {
  account: MailAccount;
  to: string[];
  cc: string[];
  bcc: string[];
  subject: string;
  body: string;
  reply?: Original;
  /** For a reply: whether the earlier message goes underneath. Only when it goes to nobody but that message's sender. */
  quote?: boolean;
}

/**
 * Settle the account and, for a reply, who it goes to and what it is called, from the Mac's own
 * records. Nothing is left for the Mail app to decide, so the card can say exactly what happens.
 */
export function planMail(input: any): MailPlan {
  needOn();
  const f = mailFields(input);
  const accounts = mailAccounts();
  const list = () => accounts.map((a) => [a.name, a.address].filter(Boolean).join(" | ") || a.id).join("; ");
  if (f.replyTo) {
    const reply = originalMail(f.replyTo);
    const account = accounts.find((a) => a.id === reply.account) ?? { id: reply.account, name: "", address: "" };
    // A reply leaves from the account the message came in to; from another account it would be a new conversation.
    if (f.from && !isAccount(account, f.from)) throw new ToolError(`A reply goes from the account the message arrived in (${accountLabel(account)}). Leave from_account out, or write a new message from the other account.`);
    if (!f.to.length && !ADDRESS.test(reply.address)) throw new ToolError(`The sender of message ${reply.id} has no address I can reply to. Give "to".`);
    const to = f.to.length ? f.to : [reply.address];
    // The earlier message is quoted only back to the person who wrote it. Addressed to anyone
    // else, a one-line reply would carry the whole thread to them, so the quote is left out.
    const quote = [...to, ...f.cc, ...f.bcc].every((a) => a.toLowerCase() === reply.address.toLowerCase());
    return { account, to, cc: f.cc, bcc: f.bcc, subject: f.subject || (/^\s*re\s*:/i.test(reply.subject) ? reply.subject : `Re: ${reply.subject}`).slice(0, 400), body: f.body, reply, quote };
  }
  if (!accounts.length) throw new ToolError("The Mail app has no mail account on this Mac to send from.");
  if (!f.from) {
    // Never a guess: with more than one account, which one is theirs to say.
    if (accounts.length > 1) throw new ToolError(`The Mail app has ${accounts.length} accounts: ${list()}. Say which one in from_account (ask them if they have not said).`);
    return { account: accounts[0], to: f.to, cc: f.cc, bcc: f.bcc, subject: f.subject, body: f.body };
  }
  const hits = accounts.filter((a) => isAccount(a, f.from!));
  if (hits.length !== 1) throw new ToolError(`${hits.length ? "More than one account in the Mail app is" : "No account in the Mail app is"} called "${f.from}". The accounts are: ${list()}.`);
  return { account: hits[0], to: f.to, cc: f.cc, bcc: f.bcc, subject: f.subject, body: f.body };
}

/** What the owner sees before a draft is saved or a message goes: the message itself. */
export function mailCard(mode: "draft" | "send", p: MailPlan): string {
  const said = (t: string) => neutralize(t).replace(/\s+/g, " ").trim();
  return `${[
    mode === "send" ? "Send from the Mail app" : "Save a draft in the Mail app (not sent)",
    ...(p.reply ? [`In reply to: ${said(`${p.reply.subject}, from ${p.reply.from}`).slice(0, 200)}`] : []),
    // What else travels with these words is part of what is being approved.
    ...(p.reply ? [p.quote ? "The earlier message is quoted in full underneath these words." : "The earlier message is NOT quoted underneath: this goes to someone other than its sender."] : []),
    `From: ${accountLabel(p.account)}`,
    `To: ${p.to.join(", ")}`,
    ...(p.cc.length ? [`Cc: ${p.cc.join(", ")}`] : []),
    ...(p.bcc.length ? [`Bcc: ${p.bcc.join(", ")}`] : []),
    `Subject: ${said(p.subject)}`,
  ].join("\n")}\n\n${p.body}`;
}

// Finding the account and the message, shared by both scripts. An account is asked for by its
// id, and by its name only if the app does not know the id. A refusal by macOS (-1743) is never
// swallowed as "not found".
const FIND = `on acctOf(acctId, acctName)
tell application "Mail"
try
set a to account id acctId
get name of a
return a
on error msg number n
if n is -1743 then error msg number n
end try
try
set a to account acctName
get name of a
return a
on error msg number n
if n is -1743 then error msg number n
end try
end tell
error "AVA:NOACCOUNT"
end acctOf
on msgOf(acct, boxPath, msgId)
tell application "Mail"
try
return (first message of (mailbox boxPath of acct) whose id is msgId)
on error msg number n
if n is -1743 then error msg number n
end try
repeat with b in (every mailbox of acct)
try
return (first message of b whose id is msgId)
on error msg number n
if n is -1743 then error msg number n
end try
end repeat
end tell
error "AVA:NOMESSAGE"
end msgOf`;

// Arguments: 1 "draft" or "send", 2 account id, 3 account name, 4 to, 5 cc, 6 bcc (one address a
// line), 7 subject, 8 body, 9 the mailbox of the message answered, 10 its id ("" for a new message),
// 11 "noquote" when a reply is to go without the earlier message underneath.
// The message is never shown in a window. For a reply the app's own choice of recipients is
// thrown away and the ones given are put in; before anything is saved or sent, who the message
// is addressed to is read back and must be exactly who was asked for. If anything goes wrong the
// half-made message is thrown away, not left open and not saved.
const COMPOSE = `${FIND}
on linesOf(t)
if t is "" then return {}
return paragraphs of t
end linesOf
on run argv
set mode to item 1 of argv
set toList to my linesOf(item 4 of argv)
set ccList to my linesOf(item 5 of argv)
set bccList to my linesOf(item 6 of argv)
set subj to item 7 of argv
set body to item 8 of argv
set acct to my acctOf(item 2 of argv, item 3 of argv)
tell application "Mail"
set newMsg to missing value
try
if (item 10 of argv) is "" then
set fromAddr to ""
try
set fromAddr to item 1 of (email addresses of acct)
end try
if fromAddr is "" then error "AVA:NOADDRESS"
set newMsg to make new outgoing message with properties {visible:false, subject:subj, content:body, sender:fromAddr}
else
set orig to my msgOf(acct, item 9 of argv, (item 10 of argv) as integer)
set newMsg to reply orig opening window false
set visible of newMsg to false
set quoted to ""
try
set quoted to (content of newMsg) as text
end try
if quoted is "" then
set quoted to "On " & ((date received of orig) as text) & ", " & (sender of orig) & " wrote:" & linefeed
set n to 0
repeat with p in paragraphs of ((content of orig) as text)
set quoted to quoted & "> " & p & linefeed
set n to n + 1
if n > 400 then exit repeat
end repeat
end if
set subject of newMsg to subj
if (count of argv) > 10 and (item 11 of argv) is "noquote" then
set content of newMsg to body
else
set content of newMsg to body & linefeed & linefeed & quoted
end if
try
delete every to recipient of newMsg
end try
try
delete every cc recipient of newMsg
end try
try
delete every bcc recipient of newMsg
end try
set fromAddr to sender of newMsg
end if
tell newMsg
repeat with a in toList
make new to recipient at end of to recipients with properties {address:(a as text)}
end repeat
repeat with a in ccList
make new cc recipient at end of cc recipients with properties {address:(a as text)}
end repeat
repeat with a in bccList
make new bcc recipient at end of bcc recipients with properties {address:(a as text)}
end repeat
end tell
set gotTo to address of every to recipient of newMsg
set gotCc to address of every cc recipient of newMsg
set gotBcc to address of every bcc recipient of newMsg
if (count of gotTo) is not (count of toList) or (count of gotCc) is not (count of ccList) or (count of gotBcc) is not (count of bccList) then error "AVA:RECIPIENTS"
repeat with a in toList
if gotTo does not contain (a as text) then error "AVA:RECIPIENTS"
end repeat
repeat with a in ccList
if gotCc does not contain (a as text) then error "AVA:RECIPIENTS"
end repeat
repeat with a in bccList
if gotBcc does not contain (a as text) then error "AVA:RECIPIENTS"
end repeat
if mode is "send" then
delay 1
if not (send newMsg) then error "AVA:NOTSENT"
return "sent" & tab & fromAddr
end if
save newMsg
return "draft" & tab & fromAddr & tab & (id of newMsg)
on error msg number n
if newMsg is not missing value then
try
set visible of newMsg to false
end try
try
close newMsg saving no
end try
try
delete newMsg
end try
end if
error msg number n
end try
end tell
end run`;

// Arguments in fours: account id, account name, mailbox, message id. Each message has its unread
// mark taken off and nothing else about it is touched. Answers with how many were done and the
// ids of any that could not be found.
const MARK_READ = `${FIND}
on run argv
set done to 0
set failed to ""
repeat with i from 1 to (count of argv) by 4
try
set acct to my acctOf(item i of argv, item (i + 1) of argv)
set m to my msgOf(acct, item (i + 2) of argv, (item (i + 3) of argv) as integer)
tell application "Mail" to set read status of m to true
set done to done + 1
on error msg number n
if n is -1743 then error msg number n
set failed to failed & (item (i + 3) of argv) & " "
end try
end repeat
return (done as text) & tab & failed
end run`;

const asArgs = (script: string) => script.split("\n").flatMap((l) => ["-e", l]);

/** What is handed to the Mac's script runner to write or send a message: the fixed script, "--", then only arguments. */
export const mailArgs = (mode: "draft" | "send", p: MailPlan): string[] => [...asArgs(COMPOSE), "--", mode, p.account.id, p.account.name, p.to.join("\n"), p.cc.join("\n"), p.bcc.join("\n"), p.subject, p.body, p.reply?.mailbox ?? "", p.reply ? String(p.reply.id) : "", p.reply && !p.quote ? "noquote" : "quote"];

/** The same, to take the unread mark off messages. */
export const markReadArgs = (messages: Array<{ account: MailAccount; mailbox: string; id: number }>): string[] => [...asArgs(MARK_READ), "--", ...messages.flatMap((m) => [m.account.id, m.account.name, m.mailbox, String(m.id)])];

type Runner = (args: string[]) => Promise<string>;
const osascript: Runner = (args) =>
  new Promise((resolve, reject) => {
    execFile("/usr/bin/osascript", args, { timeout: 120_000, maxBuffer: 1 << 20 }, (err, stdout, stderr) => (err ? reject(Object.assign(new Error(String(stderr || err.message).trim().split("\n").at(-1) ?? ""), { killed: err.killed })) : resolve(String(stdout).trim())));
  });
let runner = osascript;
/** Tests stand in for the Mac's script runner, so nothing is ever asked of the real Mail app there. */
export const setMailRunner = (fn?: Runner) => void (runner = fn ?? osascript);

export const MAIL_NOT_ALLOWED =
  "NOT DONE: macOS has not yet allowed the assistant to control the Mail app, so nothing was written, sent or changed. Tell them to allow it on the Mac: System Settings > Privacy & Security > Automation, switch on Mail under the terminal app that runs the assistant (or choose Allow if the question is showing on the Mac's screen). Running `npm run mac-setup mail` in that terminal asks for it and checks it. Then ask again.";

const SCRIPT_ERRORS: Record<string, string> = {
  NOACCOUNT: "NOT DONE: the Mail app does not have that account any more (or it is switched off for mail there). mail_accounts lists the ones it has.",
  NOADDRESS: "NOT DONE: the Mail app has no address to send from for that account.",
  NOMESSAGE: "NOT DONE: the Mail app could not find that message; it may have been moved or deleted since. Look it up again with mail_search and use the new id.",
  RECIPIENTS: "NOT DONE: the Mail app did not address the message exactly as asked, so it was thrown away, not saved and not sent. Offer them the text to paste into Mail themselves.",
  NOTSENT: "NOT SENT: the Mail app refused to send it, and the message was thrown away. The account may be offline or need signing in to again in the Mail app. Offer them the text to paste.",
};

async function askMail(args: string[]): Promise<string> {
  try {
    return await runner(args);
  } catch (e) {
    const detail = String((e as Error).message ?? "");
    if (/-1743|not authori[sz]ed|not allowed to send/i.test(detail)) throw new ToolError(MAIL_NOT_ALLOWED);
    const known = SCRIPT_ERRORS[detail.match(/AVA:([A-Z]+)/)?.[1] ?? ""];
    if (known) throw new ToolError(known);
    if ((e as any).killed) throw new ToolError("The Mail app did not answer in time, so I cannot say whether it was done. If a permission question is showing on the Mac's screen it needs answering first. Before trying again, they should look in the Mail app's Sent and Drafts.");
    throw new ToolError(`NOT DONE: the Mail app reported: ${neutralize(detail).replace(/\s+/g, " ").slice(0, 300)}`);
  }
}

const mailSchema = {
  type: "object" as const,
  properties: {
    to: { type: "string", description: "Bare email addresses, separated by commas. Optional for a reply: it then goes to the sender of the message answered." },
    cc: { type: "string", description: "Bare email addresses, separated by commas." },
    bcc: { type: "string", description: "Bare email addresses, separated by commas." },
    subject: { type: "string", description: 'Optional for a reply: it is then "Re: " and the original subject.' },
    body: { type: "string", description: "The words of the message, as plain text. For a reply, the earlier message is quoted underneath by itself." },
    from_account: { type: "string", description: "Which of the Mail app's accounts it leaves from: a name or address from mail_accounts. Needed for a new message when there is more than one account. Leave out for a reply, which leaves from the account the message arrived in." },
    reply_to_id: { type: "integer", description: "To reply inside a thread: the id mail_search gave for the message being answered." },
  },
  required: ["body"],
};

/** Gmail's own action for changing a thread's labels, as the connector names it. */
const GMAIL_LABELS = /^GMAIL_MODIFY_THREAD_LABELS$/i;
const MAX_MARKED = 50;
let connected = connectorTools;
/** Tests stand in for the connected services. */
export const setMailConnectors = (fn?: typeof connectorTools) => void (connected = fn ?? connectorTools);

/** What mail_mark_read was asked to mark, checked: Gmail threads by id, Mail-app messages by number. */
export function markFields(input: any): { threads: string[]; messages: number[] } {
  const list = (v: unknown, key: string) => {
    if (v == null) return [];
    if (!Array.isArray(v)) throw new ToolError(`"${key}" must be a list.`);
    return [...new Set(v)];
  };
  const threads = list(input?.thread_ids, "thread_ids").map((id) => {
    if (typeof id !== "string" || !/^[A-Za-z0-9_-]{6,64}$/.test(id)) throw new ToolError(`"${String(id).slice(0, 40)}" is not a Gmail thread id. Take thread ids from the mail service's own answer.`);
    return id;
  });
  const messages = list(input?.mail_app_ids, "mail_app_ids").map((id) => {
    const n = Number(id);
    if ((typeof id !== "number" && typeof id !== "string") || !Number.isSafeInteger(n) || n <= 0) throw new ToolError(`"mail_app_ids" must be the numbers mail_search gave.`);
    return n;
  });
  if (!threads.length && !messages.length) throw new ToolError("Give thread_ids (Gmail threads) or mail_app_ids (messages from mail_search) to mark read.");
  if (threads.length > MAX_MARKED || messages.length > MAX_MARKED) throw new ToolError(`At most ${MAX_MARKED} at a time.`);
  return { threads, messages };
}

export const mailTools: ToolDef[] = [
  {
    name: "mail_search",
    description:
      "Search the Mail app on their Mac, which holds every email account the Mac shows (iCloud, and any others added there). Use it for mail that is not in a connected email service, or when a search of the connected one comes up empty. Returns sender, subject, time and a preview; read one in full with mail_read. It cannot move or delete; mail_draft and mail_send write from these accounts.",
    risk: "read",
    available: () => on("mail"),
    input_schema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Words that must all appear in the sender, subject or preview." },
        from: { type: "string", description: "Part of the sender's name or address." },
        since: { type: "string", description: "Only mail received after this time, ISO 8601 with a UTC offset." },
        unread_only: { type: "boolean" },
        limit: { type: "integer", description: "Default 20, at most 60." },
      },
    },
    run(input) {
      const since = typeof input.since === "string" && input.since.trim() ? Date.parse(input.since) : undefined;
      if (since !== undefined && Number.isNaN(since)) throw new ToolError("since is not a valid ISO 8601 date-time.");
      const rows = searchMail({ query: typeof input.query === "string" ? input.query : undefined, from: typeof input.from === "string" ? input.from : undefined, sinceMs: since, unreadOnly: input.unread_only === true, limit: Number(input.limit) || 20 });
      return rows.length ? renderMail(rows) : "No mail in the Mail app matches that.";
    },
  },
  {
    name: "mail_read",
    description: "Read one message from the Mail app in full, by the id mail_search gave.",
    risk: "read",
    available: () => on("mail"),
    input_schema: { type: "object", properties: { id: { type: "integer" } }, required: ["id"] },
    run: (input) => readMail(Number(requireString({ id: String(input.id ?? "") }, "id"))),
  },
  {
    name: "mail_accounts",
    description: "List the email accounts in the Mail app on their Mac (iCloud and any others added there), by name and address: the accounts mail_draft and mail_send can write from.",
    risk: "read",
    // The Mac's own list of the owner's accounts: nobody else wrote any of it.
    untrustedOutput: false,
    available: () => on("mail"),
    input_schema: { type: "object", properties: {} },
    run() {
      const accounts = mailAccounts();
      if (!accounts.length) return "The Mail app has no mail account on this Mac.";
      return accounts.map((a) => [a.name || "(no name)", a.address || "(address not known here)"].join(" | ")).join("\n");
    },
  },
  {
    name: "mail_draft",
    description:
      "Write a draft in the Mail app on their Mac, from one of its accounts (iCloud, for one). It is saved in that account's Drafts for them to look at and is NOT sent. With reply_to_id it is a reply inside that thread, with the earlier message quoted underneath; `to` then defaults to the sender. Plain text only, no attachments in this version. To send, use mail_send with the same fields.",
    risk: "write",
    // The owner's own mailbox, nobody else sees it, and it can be undone: no card.
    own: true,
    available: () => on("mail"),
    describe: (i) => mailCard("draft", planMail(i)),
    input_schema: mailSchema,
    async run(input) {
      const p = planMail(input);
      const [, from, id] = (await askMail(mailArgs("draft", p))).split("\t");
      return `Draft saved in the Mail app's Drafts${from ? `, from ${from}` : ""}, to ${p.to.join(", ")}${p.reply ? `, as a reply in the thread of message ${p.reply.id}` : ""}${id ? ` (the Mail app's number for the draft: ${id})` : ""}. It has NOT been sent. If they ask to send it, call mail_send with the same fields: that sends a fresh copy, and this draft stays in Drafts for them to delete.`;
    },
  },
  {
    name: "mail_send",
    description:
      "Send an email from one of the accounts in the Mail app on their Mac (iCloud, for one). With reply_to_id it is a reply inside that thread, with the earlier message quoted underneath; `to` then defaults to the sender. The user is shown the account, everyone it goes to, the subject and the whole body, and must approve every message, so call this directly when they ask you to send; do not ask for confirmation in chat first. Plain text only, no attachments in this version.",
    // As with the connected mail service: a new message to nobody but the owner's own addresses is a
    // note to self. A reply is never judged this way; who it reaches is decided by the thread.
    risk: (i) => ((i?.reply_to_id == null || i.reply_to_id === "") && onlyToOwner(i) ? "safe" : "redline"),
    available: () => on("mail"),
    describe: (i) => mailCard("send", planMail(i)),
    input_schema: mailSchema,
    async run(input) {
      const p = planMail(input);
      const [, from] = (await askMail(mailArgs("send", p))).split("\t");
      return `Sent${from ? ` from ${from}` : ""} to ${[...p.to, ...p.cc, ...p.bcc].join(", ")}${p.reply ? `, as a reply in the thread of message ${p.reply.id}` : ""}. Do not send it again.`;
    },
  },
  {
    name: "mail_mark_read",
    description:
      "Mark mail as read once you and they have dealt with it. thread_ids are Gmail threads in the connected mail service (the thread id from its own answers); mail_app_ids are messages in the Mail app on their Mac (the ids mail_search gave). It takes the unread mark off and can do nothing else. At most 50 of each at a time. It is for email only: there is no marking texts or WhatsApp read.",
    risk: "write",
    // The owner's own mailbox, nobody else sees it, and it can be undone: no card.
    own: true,
    describe(i) {
      const { threads, messages } = markFields(i);
      return [
        "Mark as read (takes the unread mark off and changes nothing else)",
        ...(threads.length ? [`In Gmail, ${threads.length === 1 ? "the thread" : "the threads"}: ${threads.join(", ")}`] : []),
        // Read from the Mac's own records by code; the words are the senders', so they are made harmless.
        ...(messages.length ? ["In the Mail app:", ...messages.map((id) => originalMail(id)).map((m) => `- ${neutralize(`${m.from}: ${m.subject}`).replace(/\s+/g, " ").slice(0, 160)}`)] : []),
      ].join("\n");
    },
    input_schema: {
      type: "object",
      properties: {
        thread_ids: { type: "array", items: { type: "string" }, description: "Gmail thread ids, from the connected mail service's own answers." },
        mail_app_ids: { type: "array", items: { type: "integer" }, description: "Message ids from mail_search (the Mail app on the Mac)." },
      },
    },
    async run(input, ctx) {
      const { threads, messages } = markFields(input);
      const said: string[] = [];
      if (threads.length) {
        const tool = (await connected()).find((t) => GMAIL_LABELS.test(t.name) && t.service);
        if (!tool) throw new ToolError("Nothing was marked: Gmail is not connected (the connected services have no action for changing a thread's labels). They can connect it with /connect gmail.");
        if (loadPolicy().deny.includes(tool.name)) throw new ToolError("Nothing was marked: changing a Gmail thread's labels is switched off in their policy.");
        const failed: string[] = [];
        // Exactly this and nothing else, whatever was asked for: the unread label comes off, one thread at a time.
        for (const id of threads) await (async () => tool.run({ thread_id: id, remove_label_ids: ["UNREAD"] }, ctx))().catch(() => void failed.push(id));
        // What the service said when it refused is its text, not ours, and is not passed on.
        if (failed.length === threads.length) throw new ToolError(`Nothing was marked: Gmail refused ${threads.length === 1 ? "the thread" : `all ${threads.length} threads`}. The ids may be wrong (use the thread id from the mail service's own answer), or the connection may lack permission to change labels.`);
        said.push(`${threads.length - failed.length} Gmail thread${threads.length - failed.length === 1 ? "" : "s"} marked read.${failed.length ? ` Gmail refused ${failed.length}: ${failed.join(", ")}.` : ""}`);
      }
      if (messages.length) {
        const accounts = mailAccounts();
        const found = messages.map((id) => originalMail(id));
        const out = await askMail(markReadArgs(found.map((m) => ({ account: accounts.find((a) => a.id === m.account) ?? { id: m.account, name: "", address: "" }, mailbox: m.mailbox, id: m.id })))).catch((e) => {
          // What was already done in Gmail is still said.
          if (said.length) throw new ToolError(`${said.join(" ")} The Mail app part was not done. ${(e as Error).message}`);
          throw e;
        });
        const [done, failed] = out.split("\t");
        const missed = (failed ?? "").split(/\s+/).filter((x) => /^\d+$/.test(x));
        said.push(`${Number(done) || 0} message${Number(done) === 1 ? "" : "s"} in the Mail app marked read.${missed.length ? ` The Mail app could not find ${missed.join(", ")} (moved or deleted since; look again with mail_search).` : ""}`);
      }
      return said.join(" ");
    },
  },
];
