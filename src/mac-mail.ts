import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { MailAccount, MailMessage, MailQuery, plainAddress } from "./mailbox";
import { fromHtml, words } from "./rich";
import { on, openReadOnly } from "./tools/mac";
import { boxOf, decodeWords, indexFile, mailAccounts, mailRoot } from "./tools/mail";
import { ToolError } from "./tools/types";

/**
 * Mail from the accounts signed in on this Mac. The Mail app keeps them all in one index, so an
 * account the owner adds in the Mac's own settings is read from then on with nothing to set up
 * here. This file only knows how that index and its files are laid out: what comes out is the
 * same as from any other account (mailbox.ts), and which mail matters is not decided here.
 */

const one = (v: unknown) => String(v ?? "").replace(/\s+/g, " ").trim();
/** Letters without their case or accents, so "Renee" finds "Ren\u00e9e" as it does in any mail service. */
const fold = (v: unknown) => String(v ?? "").normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
const like = (v: string) => `%${fold(v).replace(/[%_\\]/g, "\\$&")}%`;

/** Mail in these accounts that fits, newest first. */
export async function macMessages(q: MailQuery, accounts: MailAccount[]): Promise<MailMessage[]> {
  const db = openReadOnly(indexFile());
  const out: MailMessage[] = [];
  const numbers = new Map<string, number>();
  try {
    db.function("fold", { deterministic: true }, fold);
    const has = (table: string) => Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table));
    const columns = new Set((db.prepare("PRAGMA table_info(messages)").all() as any[]).map((c) => String(c.name)));
    // A Google account keeps everything in one mailbox, and says with a label what is in the inbox and what was sent.
    const box = (name: string) => `(mb.url LIKE '%/${name}'${has("labels") ? ` OR m.ROWID IN (SELECT l.message_id FROM labels l JOIN mailboxes lb ON lb.ROWID = l.mailbox_id WHERE lb.url LIKE '%/${name}')` : ""})`;
    const own = accounts.map((a) => a.address.toLowerCase()).filter(Boolean);
    const mine = `(${box("Sent%")}${own.length ? ` OR lower(a.address) IN (${own.map((a) => `'${a.replace(/'/g, "''")}'`).join(", ")})` : ""})`;
    const sentTo = (test: string) => (has("recipients") ? `EXISTS (SELECT 1 FROM recipients r JOIN addresses ra ON ra.ROWID = r.address WHERE r.message = m.ROWID AND ${test})` : "0");
    const where = ["m.deleted = 0", `(${accounts.map(() => "mb.url LIKE ?").join(" OR ")})`];
    const params: Array<string | number> = accounts.map((a) => `%://${a.id}/%`);
    const and = (sql: string, ...values: Array<string | number>) => (where.push(sql), params.push(...values));
    for (const not of ["Drafts", "Junk", "Spam", "Outbox", "SendLater", ...(q.box === "anywhere" ? [] : ["Trash", "Deleted"])]) where.push(`mb.url NOT LIKE '%/${not}%'`);
    if (q.box === "inbox") where.push(box("INBOX"));
    if (q.box === "sent") where.push(mine);
    if (q.box === "received") where.push(`NOT ${mine}`);
    if (q.since) and("m.date_received >= ?", Math.floor(q.since / 1000));
    if (q.unread) where.push("m.read = 0");
    const everything = "fold(COALESCE(s.subject, '') || ' ' || COALESCE(a.address, '') || ' ' || COALESCE(a.comment, '') || ' ' || COALESCE(su.summary, ''))";
    const person = "fold(COALESCE(comment, '') || ' ' || COALESCE(address, ''))";
    for (const w of (q.words ?? "").split(/\s+/).filter(Boolean).slice(0, 8)) and(`(${everything} LIKE ? ESCAPE '\\' OR ${sentTo(`${person.replace(/comment|address/g, "ra.$&")} LIKE ? ESCAPE '\\'`)})`, like(w), ...(has("recipients") ? [like(w)] : []));
    for (const w of (q.who ?? "").split(/\s+/).filter(Boolean).slice(0, 6)) and(`${person.replace(/comment|address/g, "a.$&")} LIKE ? ESCAPE '\\'`, like(w));
    if (q.from) {
      const each = q.from.filter((f) => f.trim());
      and(each.length ? `(${each.map((f) => (plainAddress(f) ? "lower(a.address) = ?" : `${person.replace(/comment|address/g, "a.$&")} LIKE ? ESCAPE '\\'`)).join(" OR ")})` : "0", ...each.map((f) => (plainAddress(f) ? f.toLowerCase() : like(f))));
    }
    if (q.to) and(sentTo(`${person.replace(/comment|address/g, "ra.$&")} LIKE ? ESCAPE '\\'`), ...(has("recipients") ? [like(q.to)] : []));
    // The index says of some mail that it came from a list. The rest is told by the message itself, below.
    if (q.people && columns.has("list_id_hash")) where.push(`(m.list_id_hash IS NULL OR m.list_id_hash = 0 OR ${mine})`);
    const rows = db
      .prepare(
        `SELECT m.ROWID AS id, ${columns.has("conversation_id") ? "m.conversation_id" : "0"} AS conversation, m.date_received AS at, m.read AS read, m.subject_prefix AS prefix, s.subject AS subject, a.address AS address, a.comment AS name, su.summary AS summary, mb.url AS url, ${mine} AS mine
         FROM messages m LEFT JOIN addresses a ON a.ROWID = m.sender LEFT JOIN subjects s ON s.ROWID = m.subject LEFT JOIN summaries su ON su.ROWID = m.summary JOIN mailboxes mb ON mb.ROWID = m.mailbox
         WHERE ${where.join(" AND ")} ORDER BY m.date_received DESC LIMIT ?`,
      )
      .all(...params, q.limit * 3) as any[];
    const people = has("recipients") ? db.prepare("SELECT a.address AS address, a.comment AS name FROM recipients r JOIN addresses a ON a.ROWID = r.address WHERE r.message = ? ORDER BY r.type, r.position LIMIT 60") : undefined;
    const written = (name: unknown, address: unknown) => [one(name), one(address) && `<${one(address)}>`].filter(Boolean).join(" ");
    // The same message is often in several of an account's mailboxes.
    const seen = new Set<string>();
    for (const r of rows) {
      const account = accounts.find((a) => a.id === boxOf(r.url).account);
      const same = `${account?.id}|${r.at}|${r.subject}|${r.address}`;
      if (!account || seen.has(same)) continue;
      seen.add(same);
      const id = `mac-${r.id}`;
      numbers.set(id, Number(r.id));
      out.push({
        id, thread: Number(r.conversation) ? `mac-c${r.conversation}-${account.id.slice(0, 8)}` : `mac-m${r.id}`, account, at: Number(r.at) * 1000,
        from: written(r.name, r.address) || "unknown", to: ((people?.all(Number(r.id)) ?? []) as any[]).filter((p) => p.address).map((p) => written(p.name, p.address)),
        subject: one(`${one(r.prefix)} ${one(r.subject)}`) || "(no subject)", preview: one(r.summary).slice(0, 240), text: String(r.summary ?? ""), unread: !Number(r.read), mine: Boolean(r.mine),
      });
    }
  } finally {
    db.close();
  }
  const many = q.people ? await sentToMany(out.filter((m) => !m.mine).map((m) => numbers.get(m.id)!)) : undefined;
  const kept = out.filter((m) => m.mine || !many?.has(numbers.get(m.id)!)).slice(0, q.limit);
  // The index holds the words of what came in, but often not of what the owner sent: those are read from the message.
  const bare = kept.filter((m) => !m.text.trim());
  const said = await wordsIn(bare.map((m) => numbers.get(m.id)!));
  for (const m of bare) ((m.text = said.get(numbers.get(m.id)!) ?? ""), (m.preview = one(m.text).slice(0, 240)));
  return kept;
}

const wordsOf = new Map<number, string>();
/** What these messages say, from the messages themselves, without what is quoted under it. It does not change, so each is read once. */
async function wordsIn(ids: number[]): Promise<Map<number, string>> {
  const fresh = ids.filter((id) => !wordsOf.has(id));
  if (wordsOf.size > 3000) wordsOf.clear();
  for (const [id, file] of fresh.length ? await filesOf(fresh) : []) {
    const tree = mimeTree(messageIn(file));
    const text = (plainOf(tree) || fromHtml(htmlIn(tree)).map((n) => words([n])).join("\n")).trim().slice(0, 4000);
    // One that is still being fetched is looked at again next time.
    if (text || !file.includes(".partial.")) wordsOf.set(id, text);
  }
  return new Map(ids.map((id) => [id, wordsOf.get(id) ?? ""]));
}

/** The key of the conversation a message is in, by its number. */
export function macThreadOf(id: number): string | undefined {
  if (!on("mail")) return undefined;
  const db = openReadOnly(indexFile());
  try {
    const r = db.prepare("SELECT m.conversation_id AS c, mb.url AS url FROM messages m JOIN mailboxes mb ON mb.ROWID = m.mailbox WHERE m.ROWID = ?").get(id) as any;
    return r && (Number(r.c) ? `mac-c${r.c}-${boxOf(r.url).account.slice(0, 8)}` : `mac-m${id}`);
  } finally {
    db.close();
  }
}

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

const htmlIn = (p: Part): string => (p.mimeType === "text/html" && !p.filename && p.body.data ? Buffer.from(p.body.data, "base64url").toString("utf8") : (p.parts ?? []).map(htmlIn).find(Boolean) ?? "");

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

/** What each message said of itself: that does not change, so it is read once. */
const toMany = new Map<number, boolean>();
/** Of these messages, the ones sent to many at once: a newsletter, a list, a machine. Told from what the message says of itself. */
export async function sentToMany(ids: number[]): Promise<Set<number>> {
  const fresh = ids.filter((id) => !toMany.has(id));
  if (toMany.size > 20_000) toMany.clear();
  for (let i = 0; i < fresh.length; i += 100) {
    for (const [id, file] of await filesOf(fresh.slice(i, i + 100))) {
      const raw = messageIn(file);
      const head = raw.slice(0, Math.max(0, raw.search(/\r?\n\r?\n/)));
      toMany.set(id, /^(?:list-unsubscribe|list-id|precedence:\s*(?:bulk|list|junk)|auto-submitted:\s*auto|x-auto-response-suppress|feedback-id)\b/im.test(head));
    }
  }
  return new Set(ids.filter((id) => toMany.get(id)));
}
