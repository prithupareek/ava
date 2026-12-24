import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { kv } from "./db";
import { on, openReadOnly } from "./tools/mac";
import { MailAccount, boxOf, decodeWords, indexFile, mailAccounts, mailRoot } from "./tools/mail";
import { ToolError } from "./tools/types";

/**
 * Mail from every account signed in on this Mac, as conversations. The Mail app keeps them all
 * in one index, so an account the owner adds in the Mac's own settings is followed from then on
 * with nothing to set up here. One that the connected mail service already reads (the same
 * address) is left to it, so nothing is seen twice.
 */

/** The accounts followed through the Mail app: all of them but the one the connected service is signed in to. */
export function followedAccounts(): MailAccount[] {
  if (!on("mail")) return [];
  const connected = (kv("connected_mail") ?? "").toLowerCase();
  return mailAccounts().filter((a) => !connected || a.address.toLowerCase() !== connected);
}

export interface MacThread {
  account: MailAccount;
  conversation: number;
  /** Its newest message that is not the owner's, and how many came since they last wrote. */
  id: number;
  at: number;
  from: string;
  subject: string;
  preview: string;
  count: number;
  /** Whether the owner has written in it before. */
  wroteIn: boolean;
}

const hasLabels = (db: ReturnType<typeof openReadOnly>) => Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'labels'").get());
const one = (v: unknown) => String(v ?? "").replace(/\s+/g, " ").trim();
const subjectOf = (r: any) => one(`${one(r.prefix)} ${one(r.subject)}`) || "(no subject)";
/** Every conversation in these accounts, its messages newest first, each marked with whether it is the owner's. `pick` is given them while the index is open. */
function threadsIn<T>(days: number, now: number, accounts: MailAccount[], pick: (list: any[], account: MailAccount, db: ReturnType<typeof openReadOnly>) => T | undefined): T[] {
  if (!accounts.length) return [];
  const db = openReadOnly(indexFile());
  try {
    // A Google account keeps everything in one mailbox and says what is in the inbox with a label.
    const labelled = hasLabels(db) ? "OR m.ROWID IN (SELECT l.message_id FROM labels l JOIN mailboxes lb ON lb.ROWID = l.mailbox_id WHERE lb.url LIKE '%/INBOX')" : "";
    const rows = db
      .prepare(
        `SELECT m.ROWID AS id, m.conversation_id AS conversation, m.date_received AS at, m.subject_prefix AS prefix, s.subject AS subject, a.address AS address, a.comment AS name, su.summary AS summary, mb.url AS url,
                (mb.url LIKE '%/INBOX' ${labelled}) AS inbox
         FROM messages m LEFT JOIN addresses a ON a.ROWID = m.sender LEFT JOIN subjects s ON s.ROWID = m.subject LEFT JOIN summaries su ON su.ROWID = m.summary JOIN mailboxes mb ON mb.ROWID = m.mailbox
         WHERE m.deleted = 0 AND m.date_received >= ? AND mb.url NOT LIKE '%Drafts%' AND mb.url NOT LIKE '%Trash%' AND mb.url NOT LIKE '%Junk%' AND mb.url NOT LIKE '%Spam%' AND mb.url NOT LIKE '%Deleted%'
         ORDER BY m.date_received DESC LIMIT 6000`,
      )
      .all(Math.floor((now - days * 24 * 3600_000) / 1000)) as any[];
    const own = new Set(accounts.map((a) => a.address.toLowerCase()).filter(Boolean));
    const threads = new Map<string, any[]>();
    for (const r of rows) {
      const account = boxOf(r.url).account;
      if (!accounts.some((a) => a.id === account)) continue;
      const key = Number(r.conversation) ? `${account}|${r.conversation}` : `${account}|m${r.id}`;
      threads.set(key, [...(threads.get(key) ?? []), { ...r, account, mine: own.has(String(r.address ?? "").toLowerCase()) || /\/[^/]*Sent[^/]*$/i.test(String(r.url)) }]);
    }
    return [...threads.values()].flatMap((list) => pick(list, accounts.find((a) => a.id === list[0].account)!, db) ?? []);
  } finally {
    db.close();
  }
}

/** Conversations in an inbox where the last word is not the owner's. */
export const macWaiting = (days: number, now = Date.now(), accounts = followedAccounts()): MacThread[] =>
  threadsIn(days, now, accounts, (list, account) => {
    if (list[0].mine) return undefined;
    const since = list.findIndex((r) => r.mine);
    const theirs = (since < 0 ? list : list.slice(0, since)).filter((r) => r.inbox);
    const r = theirs[0];
    return r && { account: account, conversation: Number(r.conversation), id: Number(r.id), at: Number(r.at) * 1000, from: [one(r.name), one(r.address) && `<${one(r.address)}>`].filter(Boolean).join(" ") || "unknown", subject: subjectOf(r), preview: one(r.summary).slice(0, 600), count: theirs.length, wroteIn: since >= 0 };
  });

/** Conversations where the owner had the last word, and who that went to. */
export const macUnreplied = (days: number, now = Date.now(), accounts = followedAccounts()): Array<{ account: MailAccount; conversation: number; id: number; at: number; to: string[]; subject: string; preview: string }> =>
  threadsIn(days, now, accounts, (list, account, db) => {
    const r = list[0];
    if (!r.mine) return undefined;
    const own = new Set(accounts.map((a) => a.address.toLowerCase()));
    let to: string[] = [];
    try {
      to = (db.prepare("SELECT a.address AS address, a.comment AS name FROM recipients r JOIN addresses a ON a.ROWID = r.address WHERE r.message = ? ORDER BY r.type, r.position").all(BigInt(r.id)) as any[]).filter((p) => p.address && !own.has(String(p.address).toLowerCase())).map((p) => [one(p.name), `<${one(p.address)}>`].filter(Boolean).join(" "));
    } catch {
      // An index that does not say who a mail went to: the other side of the conversation is who wrote in it.
    }
    const other = list.find((x) => !x.mine);
    if (!to.length && other) to = [[one(other.name), `<${one(other.address)}>`].filter(Boolean).join(" ")];
    return to.length ? { account, conversation: Number(r.conversation), id: Number(r.id), at: Number(r.at) * 1000, to, subject: subjectOf(r), preview: one(r.summary).slice(0, 500) } : undefined;
  });

/** What a conversation's key on the list stands for now: its account, and the newest message in it that is not the owner's. */
export function macConversation(key: string): { account: MailAccount; id: number } {
  const m = key.match(/^(?:c(\d+)-([0-9a-z]{4,8})|m(\d+))$/i);
  const db = openReadOnly(indexFile());
  try {
    const rows = m ? (db.prepare(`SELECT m.ROWID AS id, a.address AS address, mb.url AS url FROM messages m LEFT JOIN addresses a ON a.ROWID = m.sender JOIN mailboxes mb ON mb.ROWID = m.mailbox WHERE m.deleted = 0 AND ${m[1] ? "m.conversation_id = ?" : "m.ROWID = ?"} AND mb.url NOT LIKE '%Sent%' ORDER BY m.date_received DESC LIMIT 200`).all(Number(m[1] ?? m[3])) as any[]) : [];
    const accounts = mailAccounts();
    for (const r of rows) {
      const box = boxOf(r.url);
      if (m![2] && !box.account.toLowerCase().startsWith(m![2].toLowerCase())) continue;
      const account = accounts.find((a) => a.id === box.account);
      if (account && String(r.address ?? "").toLowerCase() !== account.address.toLowerCase()) return { account, id: Number(r.id) };
    }
    throw new ToolError("That message is no longer in the Mail app.");
  } finally {
    db.close();
  }
}

/** The messages of one conversation in one account, oldest first, by their numbers in the index. */
export function macThread(account: string, id: number, limit = 12): Array<{ id: number; at: number }> {
  const db = openReadOnly(indexFile());
  try {
    const c = Number((db.prepare("SELECT conversation_id AS c FROM messages WHERE ROWID = ?").get(id) as any)?.c ?? 0);
    const rows = db.prepare(`SELECT m.ROWID AS id, m.date_received AS at, CAST(m.message_id AS TEXT) AS same, mb.url AS url FROM messages m JOIN mailboxes mb ON mb.ROWID = m.mailbox WHERE m.deleted = 0 AND ${c ? "m.conversation_id = ?" : "m.ROWID = ?"} AND mb.url NOT LIKE '%Drafts%' AND mb.url NOT LIKE '%Trash%' AND mb.url NOT LIKE '%Deleted%' ORDER BY m.date_received DESC LIMIT 200`).all(c || id) as any[];
    const seen = new Set<string>();
    return rows.filter((r) => boxOf(r.url).account === account && !seen.has(String(r.same || r.id)) && seen.add(String(r.same || r.id))).slice(0, limit).map((r) => ({ id: Number(r.id), at: Number(r.at) * 1000 })).reverse();
  } finally {
    db.close();
  }
}

// ---- a message as it is kept on this Mac ------------------------------------------------------------

/** The files these messages are kept in. Several are looked for at once: the folder is large. */
async function filesOf(ids: number[]): Promise<Map<number, string>> {
  const names = ids.flatMap((id) => ["-name", `${id}.emlx`, "-o", "-name", `${id}.partial.emlx`, "-o"]).slice(0, -1);
  const out = names.length ? await new Promise<string>((ok) => execFile("find", [mailRoot(), ...names], { timeout: 20_000, maxBuffer: 1 << 20 }, (_e, said) => ok(String(said ?? "")))) : "";
  const found = new Map<number, string>();
  for (const f of out.split("\n").filter(Boolean)) {
    const id = Number(path.basename(f).split(".")[0]);
    if (!found.has(id) || !f.includes(".partial.")) found.set(id, f);
  }
  return found;
}
/** An .emlx file is a byte count on its first line, the message, then a list of the Mail app's own notes. */
function messageIn(file: string): string {
  const raw = fs.readFileSync(file).toString("latin1");
  const first = raw.indexOf("\n");
  const count = Number(raw.slice(0, first).trim());
  return Number.isFinite(count) && count > 0 ? raw.slice(first + 1, first + 1 + count) : raw.slice(first + 1);
}

interface Part {
  mimeType: string;
  filename: string;
  headers: Array<{ name: string; value: string }>;
  body: { data?: string };
  parts?: Part[];
}
/** A message taken apart, in the shape the connected mail service gives one in, so that both are read by the same code. */
export function mimeTree(raw: string, depth = 0): Part {
  const split = raw.search(/\r?\n\r?\n/);
  const head = (split < 0 ? raw : raw.slice(0, split)).replace(/\r?\n[ \t]+/g, " ");
  const body = split < 0 ? "" : raw.slice(split).replace(/^\r?\n\r?\n/, "");
  // Bytes above ASCII in a header are UTF-8 as often as not.
  const text = (v: string) => decodeWords(/[\x80-\xff]/.test(v) ? Buffer.from(v, "latin1").toString("utf8") : v).trim();
  const headers = head.split(/\r?\n/).flatMap((l) => {
    const m = l.match(/^([!-9;-~]+):\s*(.*)$/);
    return m ? [{ name: m[1], value: text(m[2]) }] : [];
  });
  const h = (name: string) => headers.find((x) => x.name.toLowerCase() === name)?.value ?? "";
  const type = h("content-type");
  const mimeType = (type.split(";")[0].trim() || "text/plain").toLowerCase();
  const filename = (h("content-disposition").match(/filename\*?="?(?:utf-8'[^']*')?([^";]+)"?/i)?.[1] ?? type.match(/name\*?="?(?:utf-8'[^']*')?([^";]+)"?/i)?.[1] ?? "").trim();
  const boundary = type.match(/boundary="([^"]+)"/i)?.[1] ?? type.match(/boundary=([^;\s]+)/i)?.[1];
  const part: Part = { mimeType, filename: /%[0-9a-f]{2}/i.test(filename) ? safely(filename) : filename, headers, body: {} };
  if (mimeType.startsWith("multipart/") && boundary && depth < 8) {
    part.parts = body.split(`--${boundary}`).slice(1).filter((p) => !p.startsWith("--")).slice(0, 60).map((p) => mimeTree(p.replace(/^[ \t]*\r?\n/, ""), depth + 1));
    return part;
  }
  const encoding = h("content-transfer-encoding").toLowerCase();
  let bytes = encoding.includes("base64") ? Buffer.from(body.replace(/[^A-Za-z0-9+/=]/g, ""), "base64") : encoding.includes("quoted-printable") ? Buffer.from(body.replace(/=[ \t]*\r?\n/g, "").replace(/=([0-9a-f]{2})/gi, (_m, x) => String.fromCharCode(parseInt(x, 16))), "latin1") : Buffer.from(body, "latin1");
  const charset = type.match(/charset="?([^";\s]+)/i)?.[1];
  if (mimeType.startsWith("text/") && charset && !/^utf-?8$/i.test(charset)) {
    try {
      bytes = Buffer.from(new TextDecoder(charset).decode(bytes), "utf8");
    } catch {
      // A character set nobody knows: shown as it came.
    }
  }
  if (bytes.length) part.body.data = bytes.toString("base64url");
  return part;
}
const safely = (s: string) => {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
};
const plainOf = (p: Part): string => (p.mimeType === "text/plain" && !p.filename && p.body.data ? Buffer.from(p.body.data, "base64url").toString("utf8") : (p.parts ?? []).map(plainOf).find(Boolean) ?? "");

/** A conversation kept by the Mail app, as the connected mail service would have answered for one of its own. */
export async function macThreadJson(account: MailAccount, id: number): Promise<string> {
  const list = macThread(account.id, id);
  const files = await filesOf(list.map((m) => m.id));
  const messages = list.flatMap((m) => {
    const file = files.get(m.id);
    if (!file) return [];
    const payload = mimeTree(messageIn(file));
    const h = (name: string) => payload.headers.find((x) => x.name.toLowerCase() === name)?.value ?? "";
    return [{ messageId: String(m.id), threadId: String(id), sender: h("from"), to: h("to"), subject: h("subject"), messageText: plainOf(payload), messageTimestamp: m.at, labelIds: h("from").toLowerCase().includes(account.address.toLowerCase()) && account.address ? ["SENT"] : [], payload }];
  });
  if (!messages.length) throw new ToolError("The Mail app has only the heading of that message, not its words.");
  return JSON.stringify({ messages });
}

/** Of these messages, the ones sent to many at once: a newsletter, a list, a machine. Told from what the message says of itself. */
export async function sentToMany(ids: number[]): Promise<Set<number>> {
  const many = new Set<number>();
  for (const [id, file] of await filesOf(ids.slice(0, 80))) {
    const raw = messageIn(file);
    const head = raw.slice(0, Math.max(0, raw.search(/\r?\n\r?\n/)));
    if (/^(?:list-unsubscribe|list-id|precedence:\s*(?:bulk|list|junk)|auto-submitted:\s*auto|x-auto-response-suppress|feedback-id)\b/im.test(head)) many.add(id);
  }
  return many;
}
