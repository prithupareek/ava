import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { connectorTools } from "../connectors";
import { MailAccount, MailMessage, accountName, accounts as allAccounts, addressOf, isAccount, macNumber, mailLine, missedLine, readMail as readEvery, serviceId, serviceMessage } from "../mailbox";
import { formatTime } from "../config";
import { kv } from "../db";
import { loadPolicy, onlyToOwner } from "../policy";
import { googleEnabled, googleTools } from "./google";
import { NEEDS_DISK_ACCESS, macPaths, on, openReadOnly } from "./mac";
import { ToolDef, ToolError, TurnContext, firstLine, neutralize } from "./types";

/**
 * The email tools, the same for every account (see mailbox.ts), and the Mail app on this Mac.
 *
 * The Mail app keeps an index of every message from every account it shows (iCloud, Gmail, work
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
    return ids.map((id) => ({ id, name: "", address: "", via: "mail-app" }));
  }
  // A mailbox left behind by an account that has since been removed is not an account.
  return ids.flatMap((id) => {
    const k = known.find((r) => r.id === id);
    return k ? [{ id, name: String(k.name ?? "").trim(), address: /@/.test(String(k.user ?? "")) ? String(k.user).trim() : "", via: "mail-app" as const }] : [];
  });
}

const accountLabel = (a: MailAccount) => (a.name && a.name.toLowerCase() !== a.address.toLowerCase() ? `the ${a.name} account${a.address ? ` (signed in as ${a.address})` : ""}` : a.address || "an email account that I only know by its id");

/** A message already there, as far as a reply or a mark needs to know it. */
interface Original {
  /** The Mail app's number for it; for the connected service, its own id. */
  id: number | string;
  subject: string;
  /** "Name <address>", as mail_search shows it. Written by whoever sent it. */
  from: string;
  address: string;
  account: string;
  mailbox: string;
  /** Of the connected service: the conversation a reply goes into. */
  thread?: string;
  /** Everyone who has it already: who wrote it, and who it went to. */
  had?: string[];
}

/**
 * The messages of the connected service that code has read, by id. A reply is planned from these:
 * who wrote the message and what it is called come from the service's own answer, never from the model.
 */
const read = new Map<string, Omit<MailMessage, "text">>();
export function remember(messages: MailMessage[]): void {
  for (const { text: _, ...m } of messages) if (m.account.via === "connected" && m.id) (read.delete(m.id), read.set(m.id, m));
  for (const id of read.keys()) if (read.size > 3000) read.delete(id); else break;
}
/** A message by its own id, or the newest of a conversation by that one's. */
export const remembered = (id: string) => read.get(id) ?? [...read.values()].filter((m) => m.thread === id).sort((a, b) => Number(a.mine) - Number(b.mine) || b.at - a.at)[0];

function originalMail(id: number): Original & { id: number } {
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
    const recipients = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'recipients'").get() ? (db.prepare("SELECT a.address AS address FROM recipients r JOIN addresses a ON a.ROWID = r.address WHERE r.message = ?").all(id) as any[]) : [];
    return { had: [r.address, ...recipients.map((x) => x.address)].map((a) => one(a).toLowerCase()).filter(Boolean), id: Number(r.id), subject: `${one(r.prefix) ? `${one(r.prefix)} ` : ""}${one(r.subject)}`.trim() || "(no subject)", from: [one(r.name), one(r.address) && `<${one(r.address)}>`].filter(Boolean).join(" ") || "unknown", address: one(r.address), account: box.account, mailbox: box.path };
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
  replyTo?: number | string;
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
  let replyTo: number | string | undefined;
  if (input.reply_to_id != null && input.reply_to_id !== "") {
    replyTo = macNumber(input.reply_to_id) ?? serviceId(input.reply_to_id);
    if (!replyTo) throw new ToolError(`"reply_to_id" must be the id mail_search gave for the message.`);
  } else {
    if (!to.length) throw new ToolError(`"to" is required for a new message.`);
    if (!subject) throw new ToolError(`"subject" is required for a new message.`);
  }
  return { to, cc, bcc, subject, body: input.body.replace(/\r\n?/g, "\n").replace(/\0/g, ""), ...(from ? { from } : {}), ...(replyTo ? { replyTo } : {}) };
}

/** A message ready to go: the account it leaves from is settled, and so is everyone it goes to. */
export interface MailPlan {
  account: MailAccount;
  to: string[];
  cc: string[];
  bcc: string[];
  subject: string;
  body: string;
  reply?: Original;
  /** For a reply: whether the earlier message goes underneath. Only when everyone it goes to has that message already. */
  quote?: boolean;
  /** The owner's own signature for that account, which goes under the words. */
  signature?: string;
}

/** One of the Mail app's own settings, or "" when it has none by that name. */
function mailSetting(name: string): string {
  if (!fs.existsSync(macPaths.mailSettings)) return "";
  try {
    return execFileSync("/usr/bin/plutil", ["-extract", name, "raw", "-o", "-", macPaths.mailSettings], { timeout: 5000, stdio: ["ignore", "pipe", "ignore"] }).toString().trim();
  } catch {
    return "";
  }
}
/** The signature the owner has the Mail app put under what they send from an account, as plain text. Read from its files: asking the app for one hangs it. */
function signatureOf(account: string): string {
  const id = /^[\w-]+$/.test(account) ? mailSetting(`SignaturesSelected.${account}`) : "";
  if (!/^[\w-]{8,60}$/.test(id)) return "";
  try {
    return textOf(fs.readFileSync(path.join(mailRoot(), "MailData", "Signatures", `${id}.mailsignature`)).toString("latin1")).replace(/[\u00a0 \t]+/g, " ").replace(/ ?\n ?/g, "\n").trim().slice(0, 2000);
  } catch {
    return "";
  }
}
/** What goes under the words, unless they end with it already. */
const signed = (account: MailAccount, body: string) => {
  const s = signatureOf(account.id);
  return s && !body.replace(/\s+/g, " ").trim().endsWith(s.replace(/\s+/g, " ")) ? { signature: s } : {};
};

/**
 * Settle the account and, for a reply, who it goes to and what it is called, from the Mac's own
 * records or the connected service's answer. Nothing is left open, so the card can say exactly what happens.
 */
export function planMail(input: any): MailPlan {
  const f = mailFields(input);
  const accounts = allAccounts();
  const list = () => accounts.map((a) => [a.name, a.address].filter(Boolean).join(" | ") || a.id).join("; ");
  if (typeof f.replyTo === "string") {
    const m = remembered(f.replyTo);
    if (!m) throw new ToolError(`I have not read message ${f.replyTo} yet, so I cannot say who it is from. Look it up with mail_search, then reply with the id it gives.`);
    if (f.from && !isAccount(m.account, f.from)) throw new ToolError(`A reply goes from the account the message arrived in (${accountLabel(m.account)}). Leave from_account out, or write a new message from the other account.`);
    const theirs = (m.mine ? m.to : [m.from]).map(addressOf).filter((a) => ADDRESS.test(a));
    if (!f.to.length && !theirs.length) throw new ToolError(`The sender of message ${m.id} has no address I can reply to. Give "to".`);
    return { account: m.account, to: f.to.length ? f.to : theirs, cc: f.cc, bcc: f.bcc, subject: (/^\s*re\s*:/i.test(m.subject) ? m.subject : `Re: ${m.subject}`).slice(0, 400), body: f.body, reply: { id: m.id, subject: m.subject || "(no subject)", from: m.from, address: addressOf(m.from), account: m.account.id, mailbox: "", thread: m.thread } };
  }
  if (f.replyTo) {
    needOn();
    const reply = originalMail(f.replyTo);
    const account = accounts.find((a) => a.id === reply.account) ?? { id: reply.account, name: "", address: "", via: "mail-app" as const };
    // A reply leaves from the account the message came in to; from another account it would be a new conversation.
    if (f.from && !isAccount(account, f.from)) throw new ToolError(`A reply goes from the account the message arrived in (${accountLabel(account)}). Leave from_account out, or write a new message from the other account.`);
    if (!f.to.length && !ADDRESS.test(reply.address)) throw new ToolError(`The sender of message ${reply.id} has no address I can reply to. Give "to".`);
    const to = f.to.length ? f.to : [reply.address];
    // The earlier message is quoted only to people who have it already: whoever wrote it, and whoever
    // it went to. With anyone else among them, a one-line reply would carry the whole thread to them, so
    // the quote is left out. So it is where the owner has the Mail app put what is new under the quote.
    const quote = [...to, ...f.cc, ...f.bcc].every((a) => reply.had!.includes(a.toLowerCase())) && mailSetting("SignaturePlacedAboveQuotedText") !== "false";
    return { account, to, cc: f.cc, bcc: f.bcc, subject: f.subject || (/^\s*re\s*:/i.test(reply.subject) ? reply.subject : `Re: ${reply.subject}`).slice(0, 400), body: f.body, reply, quote, ...signed(account, f.body) };
  }
  if (!accounts.length) throw new ToolError("There is no email account to send from.");
  const from = (account: MailAccount): MailPlan => ({ account, to: f.to, cc: f.cc, bcc: f.bcc, subject: f.subject, body: f.body, ...(account.via === "mail-app" ? signed(account, f.body) : {}) });
  if (!f.from) {
    // The connected account is the one they write from unless they say another. Without it, never a guess: which one is theirs to say.
    if (accounts.length > 1 && accounts[0].via !== "connected") throw new ToolError(`There are ${accounts.length} accounts: ${list()}. Say which one in from_account (ask them if they have not said).`);
    return from(accounts[0]);
  }
  const hits = accounts.filter((a) => isAccount(a, f.from!));
  if (hits.length !== 1) throw new ToolError(`${hits.length ? "More than one email account is" : "No email account is"} called "${f.from}". The accounts are: ${list()}.`);
  return from(hits[0]);
}

/** The words as they go out from the Mail app, with the owner's signature there under them. */
const withSignature = (p: MailPlan) => (p.signature ? `${p.body.trimEnd()}\n\n${p.signature}` : p.body);
/** What the owner sees before a draft is saved or a message goes: the message itself. */
export function mailCard(mode: "draft" | "send", p: MailPlan): string {
  const said = (t: string) => neutralize(t).replace(/\s+/g, " ").trim();
  const service = p.account.via === "connected";
  return `${[
    `${mode === "send" ? "Send an email" : "Save a draft (not sent)"}${service ? "" : ", through the Mail app"}`,
    ...(p.reply ? [`In reply to: ${said(`${p.reply.subject}, from ${p.reply.from}`).slice(0, 200)}`] : []),
    // What else travels with these words is part of what is being approved.
    ...(p.reply && !service ? [p.quote ? "The earlier message is quoted in full underneath these words." : "The earlier message is NOT quoted underneath."] : []),
    `From: ${accountLabel(p.account)}`,
    `To: ${p.to.join(", ")}`,
    ...(p.cc.length ? [`Cc: ${p.cc.join(", ")}`] : []),
    ...(p.bcc.length ? [`Bcc: ${p.bcc.join(", ")}`] : []),
    `Subject: ${said(p.subject)}`,
  ].join("\n")}\n\n${withSignature(p)}`;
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
//
// The words go in as a signature made for this one message and removed after it. Setting the
// message's "content" is not safe: this version of the Mail app puts such words inside a hidden
// quotation, and when the content has been read first it loses them, while still answering that they
// are there. Nor is a signature's own content ever read: the Mail app hangs on it.
//
// So nothing the app says of an unsent message is believed. It is saved, and what was really saved is
// read back from Drafts: it has to begin with the whole body and be addressed to exactly the people
// given, or it is thrown away and nothing is sent. The message is never shown in a window.
const COMPOSE = `${FIND}
property tempName : "Being sent by the assistant"
on linesOf(t)
if t is "" then return {}
return paragraphs of t
end linesOf
on squash(t)
set d to AppleScript's text item delimiters
repeat with c in {space, tab, return, linefeed, character id 160, character id 8232, character id 8203, character id 65532}
set AppleScript's text item delimiters to (contents of c)
set p to text items of t
set AppleScript's text item delimiters to ""
set t to p as text
end repeat
set AppleScript's text item delimiters to d
return t
end squash
on sameList(wanted, got)
if (count of wanted) is not (count of got) then return false
repeat with a in wanted
if got does not contain (a as text) then return false
end repeat
return true
end sameList
on dropTemp()
tell application "Mail"
try
delete (every signature whose name is tempName)
end try
end tell
end dropTemp
on run argv
set mode to item 1 of argv
set toList to my linesOf(item 4 of argv)
set ccList to my linesOf(item 5 of argv)
set bccList to my linesOf(item 6 of argv)
set subj to item 7 of argv
set body to item 8 of argv
set acct to my acctOf(item 2 of argv, item 3 of argv)
my dropTemp()
tell application "Mail"
set newMsg to missing value
set kept to missing value
try
set oldIds to id of (every message of drafts mailbox whose subject is subj)
if (item 10 of argv) is "" then
set fromAddr to ""
try
set own to email addresses of acct
set fromAddr to item 1 of own
end try
if fromAddr is "" then error "AVA:NOADDRESS"
set newMsg to make new outgoing message with properties {visible:false, subject:subj, sender:fromAddr}
else
set orig to my msgOf(acct, item 9 of argv, (item 10 of argv) as integer)
set newMsg to reply orig opening window false
set visible of newMsg to false
set subject of newMsg to subj
if (item 11 of argv) is "noquote" then set content of newMsg to ""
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
make new signature with properties {name:tempName, content:body}
set tries to 0
repeat
try
set message signature of newMsg to signature tempName
exit repeat
on error msg number n
set tries to tries + 1
if n is -1743 or tries > 20 then error msg number n
delay 0.25
end try
end repeat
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
delay 1
save newMsg
repeat 40 times
repeat with d in (every message of drafts mailbox whose subject is subj)
if oldIds does not contain (id of d) then
set kept to contents of d
exit repeat
end if
end repeat
if kept is not missing value then exit repeat
delay 0.5
end repeat
if kept is missing value then error "AVA:UNCHECKED"
set found to my squash((content of kept) as text)
if found does not start with my squash(body) then error "AVA:WORDS"
if not my sameList(toList, address of every to recipient of kept) then error "AVA:RECIPIENTS"
if not my sameList(ccList, address of every cc recipient of kept) then error "AVA:RECIPIENTS"
if not my sameList(bccList, address of every bcc recipient of kept) then error "AVA:RECIPIENTS"
if mode is "send" then
if not (send newMsg) then error "AVA:NOTSENT"
delay 2
my dropTemp()
return "sent" & tab & fromAddr
end if
close newMsg saving no
my dropTemp()
return "draft" & tab & fromAddr & tab & (id of kept)
on error msg number n
if newMsg is not missing value then
try
close newMsg saving no
end try
try
delete newMsg
end try
end if
if kept is not missing value then
try
delete kept
end try
end if
my dropTemp()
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
export const mailArgs = (mode: "draft" | "send", p: MailPlan): string[] => [...asArgs(COMPOSE), "--", mode, p.account.id, p.account.name, p.to.join("\n"), p.cc.join("\n"), p.bcc.join("\n"), p.subject, withSignature(p), p.reply?.mailbox ?? "", p.reply ? String(p.reply.id) : "", p.reply && !p.quote ? "noquote" : "quote"];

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
  WORDS: "NOT SENT: the Mail app lost the words of the message, so it was thrown away before it could go out empty. Offer them the text to paste into Mail themselves.",
  UNCHECKED: "NOT SENT: the message could not be read back from Drafts to check that it was whole, so it did not go out. There may be a copy of it in Drafts. Offer them the text to paste into Mail themselves.",
  NOTSENT: "NOT SENT: the Mail app refused to send it, and the message was thrown away. The account may be offline or need signing in to again in the Mail app. Offer them the text to paste.",
};

let asked: Promise<unknown> = Promise.resolve();
async function askMail(args: string[]): Promise<string> {
  try {
    // One at a time: two messages being made at once would share the signature their words go in by.
    const answer = asked.then(() => runner(args));
    asked = answer.catch(() => {});
    return await answer;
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
    from_account: { type: "string", description: "Which account it leaves from: a name or address from mail_accounts. Leave out for a reply, which leaves from the account the message arrived in, and for a new message from their main account (the first one mail_accounts gives)." },
    reply_to_id: { type: "string", description: "To reply inside a thread: the id mail_search gave for the message being answered." },
  },
  required: ["body"],
};

/** Gmail's own action for changing a thread's labels, as the connector names it. */
const GMAIL_LABELS = /^GMAIL_MODIFY_THREAD_LABELS$/i;
const MAX_MARKED = 50;
let connected = connectorTools;
/** Tests stand in for the connected services. */
export const setMailConnectors = (fn?: typeof connectorTools) => void (connected = fn ?? connectorTools);

/** What mail_mark_read was asked to mark, checked: the connected service marks whole threads, the Mail app single messages. */
export function markFields(input: any): { threads: string[]; messages: number[] } {
  if (!Array.isArray(input?.ids) || !input.ids.length) throw new ToolError('"ids" must be a list of the ids mail_search gave.');
  const messages = new Set<number>();
  const threads = new Set<string>();
  for (const id of input.ids) {
    const n = macNumber(id);
    const own = n === undefined ? serviceId(id) : undefined;
    if (n !== undefined) messages.add(n);
    // A message's own id stands for the thread it is in.
    else if (own !== undefined) threads.add(remembered(own)?.thread ?? own);
    else throw new ToolError(`"${String(id).slice(0, 40)}" is not the id of a message. Use the ids mail_search gave.`);
  }
  if (threads.size > MAX_MARKED || messages.size > MAX_MARKED) throw new ToolError(`At most ${MAX_MARKED} at a time.`);
  return { threads: [...threads], messages: [...messages] };
}

/** How a plan goes out through the connected service: which of its actions, and with what. */
async function throughService(mode: "draft" | "send", p: MailPlan, ctx: TurnContext): Promise<string> {
  const tools = [...(googleEnabled() ? googleTools : []), ...(await connected())];
  const rest = { ...(p.to.length > 1 ? { extra_recipients: p.to.slice(1) } : {}), ...(p.cc.length ? { cc: p.cc } : {}), ...(p.bcc.length ? { bcc: p.bcc } : {}), is_html: false };
  // Google's own sign-in, or the connector: whichever is there. Each is given exactly what the card showed.
  const ways: Array<[string, Record<string, unknown>]> = [
    mode === "send" && p.reply?.thread
      ? ["GMAIL_REPLY_TO_THREAD", { thread_id: p.reply.thread, recipient_email: p.to[0], message_body: p.body, ...rest }]
      : mode === "send"
        ? ["GMAIL_SEND_EMAIL", { recipient_email: p.to[0], ...rest, subject: p.subject, body: p.body }]
        : ["GMAIL_CREATE_EMAIL_DRAFT", { recipient_email: p.to[0], ...rest, ...(p.reply?.thread ? { thread_id: p.reply.thread } : { subject: p.subject }), body: p.body }],
    ...(p.bcc.length ? [] : [[mode === "send" ? "gmail_send" : "gmail_create_draft", { to: p.to.join(", "), ...(p.cc.length ? { cc: p.cc.join(", ") } : {}), subject: p.subject, body: p.body, ...(p.reply ? { reply_to_message_id: String(p.reply.id) } : {}) }] as [string, Record<string, unknown>]]),
  ];
  const way = ways.find(([name]) => tools.some((t) => t.name === name));
  if (!way) throw new ToolError(`NOT DONE: ${accountName(p.account)} can't ${mode === "send" ? "send" : "save a draft"} just now.`);
  const [name, input] = way;
  if (loadPolicy().deny.includes(name)) throw new ToolError(`NOT DONE: ${name} is switched off in their policy.`);
  try {
    await tools.find((t) => t.name === name)!.run(input, ctx);
  } catch (e) {
    // What the service says when it refuses is its own text.
    ctx.tainted = true;
    throw new ToolError(`NOT DONE: ${accountName(p.account)} refused it: ${neutralize(firstLine(e, 200))}`);
  }
  return `${mode === "send" ? "Sent" : "Draft saved"} from ${p.account.address || accountName(p.account)} to ${[...p.to, ...p.cc, ...p.bcc].join(", ")}${p.reply ? ", as a reply in that thread" : ""}. ${mode === "send" ? "Do not send it again." : "It has NOT been sent. If they ask to send it, call mail_send with the same fields: that sends a fresh copy, and this draft stays in Drafts for them to delete."}`;
}

const anyMail = () => on("mail") || Boolean(kv("connected_mail"));
const sinceOf = (v: unknown) => {
  const since = typeof v === "string" && v.trim() ? Date.parse(v) : undefined;
  if (since !== undefined && Number.isNaN(since)) throw new ToolError("since is not a valid ISO 8601 date-time.");
  return since;
};
const wordsIn = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);

export const mailTools: ToolDef[] = [
  {
    name: "mail_search",
    description:
      "Search their email: every account they have, at once (mail_accounts lists them), sent mail included. This is the one to use for anything about their mail; a connected service's own search sees only its one account. Newest first, each with its time, the account, who, subject, how it begins, and its id in square brackets, which mail_read, mail_draft, mail_send and mail_mark_read take. It cannot move or delete.",
    risk: "read",
    available: anyMail,
    input_schema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Plain words that must all appear in it. No search operators." },
        from: { type: "string", description: "Words of the sender's name, or their address." },
        to: { type: "string", description: "The name or address of someone it went to." },
        box: { type: "string", enum: ["any", "inbox", "sent"], description: "Default any." },
        account: { type: "string", description: "Only this account: a name or address from mail_accounts. Leave out to search them all." },
        since: { type: "string", description: "Only mail after this time, ISO 8601 with a UTC offset." },
        unread_only: { type: "boolean" },
        limit: { type: "integer", description: "Default 20, at most 60." },
      },
    },
    async run(input) {
      const since = sinceOf(input.since);
      const said = wordsIn(input.account);
      const account = said ? allAccounts().find((a) => isAccount(a, said)) : undefined;
      if (said && !account) throw new ToolError(`No email account is called "${said.slice(0, 80)}". The accounts are: ${allAccounts().map((a) => [a.name, a.address].filter(Boolean).join(" | ")).join("; ")}.`);
      const box = ["inbox", "sent"].includes(input.box) ? input.box : "any";
      const r = await readEvery({ box, words: wordsIn(input.query), who: wordsIn(input.from), to: wordsIn(input.to), since, unread: input.unread_only === true, limit: Math.min(60, Math.max(1, Number(input.limit) || 20)), ...(account ? { account: account.id } : {}) }, "mail search");
      const rows = r.messages.slice(0, Math.min(60, Math.max(1, Number(input.limit) || 20)));
      return [rows.length ? rows.map((m) => mailLine(m)).join("\n") : r.missed.length ? "" : `No mail matches that, in ${account ? accountName(account) : "any account"}.`, missedLine(r)].filter(Boolean).join("\n");
    },
  },
  {
    name: "mail_read",
    description: "Read one email in full, from any account, by the id mail_search gave.",
    risk: "read",
    available: anyMail,
    input_schema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
    async run(input) {
      const id = String(input.id ?? "").trim();
      const n = macNumber(id);
      if (n !== undefined) return readMail(n);
      if (!serviceId(id)) throw new ToolError("Use the id mail_search gave.");
      const { message: m } = await serviceMessage(id);
      return `Account: ${accountName(m.account)}\nFrom: ${m.from}\nTo: ${m.to.join(", ")}\nDate: ${formatTime(m.at)}\nSubject: ${m.subject}\n\n${m.text.slice(0, 12_000)}${m.text.length > 12_000 ? "\n[cut; the message is longer]" : ""}`;
    },
  },
  {
    name: "mail_accounts",
    description: "List all their email accounts, by name and address: the ones mail_search looks in and mail_draft and mail_send can write from. The first is their main one.",
    risk: "read",
    // The owner's own accounts: nobody else wrote any of it.
    untrustedOutput: false,
    available: anyMail,
    input_schema: { type: "object", properties: {} },
    run() {
      // A Mac that will not let its mail be read says so, rather than being left out.
      if (on("mail")) mailAccounts();
      const list = allAccounts();
      return list.length ? list.map((a) => [a.name || "(no name)", a.address || "(address not known here)"].join(" | ")).join("\n") : "They have no email account here.";
    },
  },
  {
    name: "mail_draft",
    description:
      "Write a draft from any of their email accounts. It is saved in that account's Drafts for them to look at and is NOT sent. With reply_to_id it is a reply inside that thread; `to` then defaults to the sender. Plain text only, no attachments. To send, use mail_send with the same fields.",
    risk: "write",
    // The owner's own mailbox, nobody else sees it, and it can be undone: no card.
    own: true,
    available: anyMail,
    describe: (i) => mailCard("draft", planMail(i)),
    input_schema: mailSchema,
    async run(input, ctx) {
      const p = planMail(input);
      if (p.account.via === "connected") return throughService("draft", p, ctx);
      const [, from, id] = (await askMail(mailArgs("draft", p))).split("\t");
      return `Draft saved in the Mail app's Drafts${from ? `, from ${from}` : ""}, to ${p.to.join(", ")}${p.reply ? `, as a reply in the thread of message ${p.reply.id}` : ""}${id ? ` (the Mail app's number for the draft: ${id})` : ""}. It has NOT been sent. If they ask to send it, call mail_send with the same fields: that sends a fresh copy, and this draft stays in Drafts for them to delete.`;
    },
  },
  {
    name: "mail_send",
    description:
      "Send an email from any of their accounts. With reply_to_id it is a reply inside that thread; `to` then defaults to the sender. The user is shown the account, everyone it goes to, the subject and the whole body, and must approve every message, so call this directly when they ask you to send; do not ask for confirmation in chat first. Plain text only, no attachments (for one from their connected account with a file, use that service's own action).",
    // A new message to nobody but the owner's own addresses is a note to self. A reply is never
    // judged this way; who it reaches is decided by the thread.
    risk: (i) => ((i?.reply_to_id == null || i.reply_to_id === "") && onlyToOwner(i) ? "safe" : "redline"),
    available: anyMail,
    describe: (i) => mailCard("send", planMail(i)),
    input_schema: mailSchema,
    async run(input, ctx) {
      const p = planMail(input);
      if (p.account.via === "connected") return throughService("send", p, ctx);
      const [, from] = (await askMail(mailArgs("send", p))).split("\t");
      return `Sent${from ? ` from ${from}` : ""} to ${[...p.to, ...p.cc, ...p.bcc].join(", ")}${p.reply ? `, as a reply in the thread of message ${p.reply.id}` : ""}. Do not send it again.`;
    },
  },
  {
    name: "mail_mark_read",
    description:
      "Mark mail as read, in any account, once you and they have dealt with it, by the ids mail_search gave. It takes the unread mark off and can do nothing else. At most 50 at a time. It is for email only: there is no marking texts or WhatsApp read.",
    risk: "write",
    // The owner's own mailbox, nobody else sees it, and it can be undone: no card.
    own: true,
    available: anyMail,
    describe(i) {
      const { threads, messages } = markFields(i);
      // Read by code from the Mac's records or the service's answer; the words are the senders', so they are made harmless.
      const line = (m: { from: string; subject: string }) => `- ${neutralize(`${m.from}: ${m.subject}`).replace(/\s+/g, " ").slice(0, 160)}`;
      return [
        "Mark as read (takes the unread mark off and changes nothing else)",
        ...threads.map((id) => ((m) => (m ? line(m) : `- the thread ${id}`))(remembered(id))),
        ...messages.map((id) => line(originalMail(id))),
      ].join("\n");
    },
    input_schema: { type: "object", properties: { ids: { type: "array", items: { type: "string" }, description: "The ids mail_search gave." } }, required: ["ids"] },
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
        if (failed.length === threads.length) throw new ToolError(`Nothing was marked: Gmail refused ${threads.length === 1 ? "the thread" : `all ${threads.length} threads`}. The ids may be wrong (use the ones mail_search gives), or the connection may lack permission to change labels.`);
        said.push(`${threads.length - failed.length} Gmail thread${threads.length - failed.length === 1 ? "" : "s"} marked read.${failed.length ? ` Gmail refused ${failed.length}: ${failed.join(", ")}.` : ""}`);
      }
      if (messages.length) {
        const accounts = mailAccounts();
        const found = messages.map((id) => originalMail(id));
        const out = await askMail(markReadArgs(found.map((m) => ({ account: accounts.find((a) => a.id === m.account) ?? { id: m.account, name: "", address: "", via: "mail-app" as const }, mailbox: m.mailbox, id: m.id })))).catch((e) => {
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
