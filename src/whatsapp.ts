import fs from "node:fs";
import path from "node:path";
import { config, formatTime } from "./config";
import { loadContacts, on, openReadOnly } from "./tools/mac";
import { whatsappStore } from "./tools/reach";

/**
 * The assistant's own picture of WhatsApp, read straight from the helper's message store.
 *
 * WhatsApp names one person two ways: by phone number (NNN@s.whatsapp.net) and by a hidden id
 * (NNN@lid), and the same conversation can sit under either. Read naively, one person is two
 * strangers, a saved contact is a row of digits, and a reply that arrives under the other id
 * is never seen. Here every id is tied to the person behind it, by code: the helper writes
 * down which phone number each hidden id belongs to (its `people` table), and the phone number
 * is looked up in the owner's Contacts. A name comes only from those two places. An id nobody
 * can put a name to is shown as an unknown number, never guessed at, and never left as bare
 * digits for a model to fill in.
 *
 * The store is opened read-only for one short query at a time, and only when the file has
 * changed, so the helper is never kept waiting to write.
 */

export interface WaMessage {
  id: string;
  /** The conversation this belongs to (see WaChat.key). */
  chat: string;
  /** Who wrote it, as a person key; "" for the owner. */
  from: string;
  text: string;
  at: number;
  mine: boolean;
  /** "image", "video", "audio" or "document", when something was attached. */
  media?: string;
  file?: string;
  /** The id the helper stores it under, for fetching what was attached. */
  jid: string;
}

export interface WaChat {
  /** One per person or group: "p:<phone>" when the phone number is known, else the id itself. */
  key: string;
  /** Every id this conversation is stored under. */
  jids: string[];
  group: boolean;
  /** For a group: the name the group gave itself. For a person: their name, by code (see nameOf). */
  name: string;
  messages: WaMessage[];
}

interface Index {
  stamp: string;
  chats: Map<string, WaChat>;
  /** id (with its ending) -> person key */
  person: Map<string, string>;
  /** person key -> what is known of them */
  known: Map<string, { phone?: string; name?: string; push?: string; ids: Set<string> }>;
  /** Messages whose words changed since they were first seen (an edit, a deletion), and when that was noticed. */
  changed: Array<{ chat: string; id: string; at: number }>;
}

let index: Index | undefined;
let words = new Map<string, string>();
let storeDir: string | undefined | null = null;
let forced: string | undefined;
/** For tests: read a store somewhere else. */
export const setWhatsAppStore = (dir: string | undefined) => {
  forced = dir;
  storeDir = null;
  index = undefined;
  words = new Map();
};
const dbFile = () => {
  if (forced) return path.join(forced, "messages.db");
  if (storeDir === null) storeDir = whatsappStore();
  return storeDir ? path.join(storeDir, "messages.db") : undefined;
};
/** The folder the helper keeps its store and what it has downloaded in. */
export const waFolder = () => (dbFile() ? path.dirname(dbFile()!) : undefined);
/** Whether there is a WhatsApp store to read at all. */
export const whatsappOn = () => {
  const f = dbFile();
  return Boolean(f && fs.existsSync(f));
};

const digits = (s: string) => s.replace(/\D/g, "");
const last = (s: string, n: number) => s.slice(-n);
const when = (v: unknown) => {
  // "2026-12-08 08:59:54-08:00": local wall time with its offset.
  const ms = Date.parse(String(v ?? "").replace(" ", "T"));
  return Number.isNaN(ms) ? 0 : ms;
};

/** The name for a person key: Contacts first, then the name WhatsApp's own address book holds, then what they call themselves, marked as such. */
function nameOf(ix: Pick<Index, "known">, key: string): string {
  const k = ix.known.get(key);
  const phone = k?.phone ?? (key.startsWith("p:") ? key.slice(2) : "");
  if (phone && on("contacts")) {
    try {
      const saved = loadContacts().byHandle.get(digits(phone).slice(-10));
      if (saved) return saved;
    } catch {
      // Contacts cannot be read: fall through to what WhatsApp itself knows.
    }
  }
  if (k?.name) return k.name;
  if (k?.push) return `${k.push} (the name they gave themselves; not in your contacts)`;
  return phone ? `an unknown number ending ${last(phone, 4)}` : `someone not in your contacts (WhatsApp id ending ${last(digits(key), 4)})`;
}

function load(): Index | undefined {
  const file = dbFile();
  if (!file || !fs.existsSync(file)) return undefined;
  const stat = fs.statSync(file);
  const stamp = `${stat.mtimeMs}:${stat.size}`;
  if (index && index.stamp === stamp) return index;
  let db;
  try {
    db = openReadOnly(file);
  } catch {
    // Mid-write, or not readable just now: what was read last still stands.
    return index;
  }
  let chatRows: any[] = [];
  let rows: any[] = [];
  let people: any[] = [];
  try {
    chatRows = db.prepare("SELECT jid, name FROM chats").all();
    rows = db.prepare("SELECT id, chat_jid, sender, content, timestamp, is_from_me, media_type, filename FROM messages").all();
    try {
      people = db.prepare("SELECT id, phone, name, push_name FROM people").all();
    } catch {
      // A helper from before it kept this table: phone-number ids still resolve, hidden ids do not.
    }
  } catch {
    return index;
  } finally {
    db.close();
  }

  const person = new Map<string, string>();
  const known: Index["known"] = new Map();
  const note = (id: string, phone?: string, name?: string, push?: string) => {
    const key = phone ? `p:${digits(phone)}` : id;
    person.set(id, key);
    const k = known.get(key) ?? { ids: new Set<string>() };
    k.ids.add(id);
    if (phone) k.phone = digits(phone);
    if (name && !/^[\d+\s]+$/.test(name)) k.name ??= name.replace(/\s+/g, " ").trim().slice(0, 80);
    if (push) k.push ??= push.replace(/\s+/g, " ").trim().slice(0, 60);
    known.set(key, k);
    return key;
  };
  for (const p of people) note(String(p.id), p.phone ? String(p.phone) : undefined, p.name ? String(p.name) : undefined, p.push_name ? String(p.push_name) : undefined);
  /** Any id as the helper may have written it (with its ending, or bare digits) -> person key. */
  const keyFor = (raw: string): string => {
    const id = raw.trim();
    if (!id) return "";
    if (id.includes("@")) {
      const hit = person.get(id);
      if (hit) return hit;
      return id.endsWith("@s.whatsapp.net") ? note(id, id.split("@")[0]) : note(id);
    }
    // Bare digits: a hidden id when the helper knows one by that number, else a phone number it knows, else unknown which.
    return person.get(`${id}@lid`) ?? person.get(`${id}@s.whatsapp.net`) ?? note(`${id}@lid`);
  };

  const chats = new Map<string, WaChat>();
  const chatKey = new Map<string, string>();
  for (const c of chatRows) {
    const jid = String(c.jid);
    if (jid.endsWith("@broadcast") || jid.endsWith("@newsletter")) continue;
    const group = jid.endsWith("@g.us");
    const key = group ? jid : keyFor(jid);
    chatKey.set(jid, key);
    const chat = chats.get(key) ?? { key, jids: [], group, name: "", messages: [] };
    chat.jids.push(jid);
    if (group && !chat.name) chat.name = String(c.name ?? "").replace(/\s+/g, " ").trim().slice(0, 80) || "a group with no name";
    chats.set(key, chat);
  }
  const seen = new Map<string, string>();
  const changed = index?.changed.filter((c) => Date.now() - c.at < 7 * 24 * 3600_000) ?? [];
  for (const r of rows) {
    const jid = String(r.chat_jid);
    const key = chatKey.get(jid);
    const chat = key ? chats.get(key) : undefined;
    if (!chat) continue;
    const mine = Boolean(r.is_from_me);
    const text = String(r.content ?? "");
    const id = String(r.id);
    chat.messages.push({ id, chat: chat.key, jid, from: mine ? "" : chat.group ? keyFor(String(r.sender ?? "")) : chat.key, text, at: when(r.timestamp), mine, ...(r.media_type ? { media: String(r.media_type), file: String(r.filename ?? "") } : {}) });
    const mark = `${jid}|${id}`;
    seen.set(mark, text);
    // Its words are not what they were when it was last read: an edit or a deletion.
    if (words.size && words.has(mark) && words.get(mark) !== text) changed.push({ chat: chat.key, id, at: Date.now() });
  }
  words = seen;
  for (const chat of chats.values()) {
    chat.messages.sort((a, b) => a.at - b.at);
    if (!chat.group) chat.name = nameOf({ known }, chat.key);
  }
  return (index = { stamp, chats, person, known, changed });
}

const short = (t: string, n: number) => (t.length > n ? `${t.slice(0, n - 1).trimEnd()}…` : t);
const said = (ix: Index, m: WaMessage, group: boolean, max = 600) => {
  const what = [m.media ? `[${m.media === "document" && m.file ? `document: ${path.basename(m.file).replace(/[^\w.\- ]+/g, "_").slice(0, 60)}` : m.media}, message id ${m.id}]` : "", short(m.text.replace(/\s+/g, " ").trim(), max)].filter(Boolean).join(" ");
  return `[${formatTime(m.at)}] ${m.mine ? "You" : group ? nameOf(ix, m.from) : "Them"}: ${what || "(nothing readable)"}`;
};
const title = (c: WaChat) => (c.group ? `Group "${c.name}"` : c.name);
/** Where a message to this conversation goes: the id its newest message came under. */
export const waAddress = (c: WaChat) => c.messages.at(-1)?.jid ?? c.jids[0];

/** Conversations that match what was asked for: a person's or group's name (every word of it), or an id or phone number. */
export function waFind(query: string): WaChat[] {
  const ix = load();
  if (!ix) return [];
  const q = query.trim().toLowerCase();
  if (!q) return [];
  const byId = [...ix.chats.values()].filter((c) => c.key === q || c.jids.some((j) => j.toLowerCase() === q) || (digits(q).length >= 7 && !c.group && digits(c.key).endsWith(digits(q).slice(-10))));
  if (byId.length) return byId;
  const parts = q.split(/\s+/).filter(Boolean);
  const hits = [...ix.chats.values()].filter((c) => {
    const name = c.name.toLowerCase().split(" (the name they gave")[0];
    const nameWords = name.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
    // Whole words only: "Dan" is not "Daniel", and never a name inside another word.
    return parts.every((w) => nameWords.includes(w));
  });
  const exact = hits.filter((c) => c.name.toLowerCase() === q);
  return (exact.length ? exact : hits).sort((a, b) => (b.messages.at(-1)?.at ?? 0) - (a.messages.at(-1)?.at ?? 0));
}

/** The conversation a WhatsApp address (as a send or a watch names it) belongs to. */
export function waChatFor(address: string): WaChat | undefined {
  const ix = load();
  if (!ix) return undefined;
  const a = address.trim();
  const direct = [...ix.chats.values()].find((c) => c.jids.includes(a));
  if (direct) return direct;
  const key = a.includes("@") ? ix.person.get(a) : (ix.person.get(`${a}@s.whatsapp.net`) ?? ix.person.get(`${a}@lid`) ?? (digits(a).length >= 7 ? `p:${digits(a)}` : undefined));
  return key ? ix.chats.get(key) : undefined;
}

/** Who a WhatsApp address is, for a card: the person's name by code, or that it is a group. Undefined when there is no store to ask. */
export function waWho(address: string): string | undefined {
  const ix = load();
  if (!ix) return undefined;
  const chat = waChatFor(address);
  if (chat) return chat.group ? `the group "${chat.name}"` : chat.name;
  const d = digits(address.split("@")[0]);
  if (!d) return undefined;
  return nameOf(ix, address.endsWith("@lid") ? (ix.person.get(address) ?? address) : `p:${d}`);
}

/** The last messages of one conversation, oldest first, for the owner to read on the board. */
export function waMessages(chat: WaChat, limit = 12): Array<{ who: string; at: number; mine: boolean; text: string; words: string; id: string; jid: string; media?: string; file?: string }> {
  const ix = load();
  if (!ix) return [];
  return chat.messages.slice(-limit).map((m) => ({ who: m.mine ? "You" : chat.group ? nameOf(ix, m.from) : chat.name, at: m.at, mine: m.mine, text: m.text || (m.media ? `[${m.media}]` : ""), words: m.text, id: m.id, jid: m.jid, media: m.media, file: m.file }));
}

/** The last messages of one conversation, oldest first, as lines for the assistant to read. */
export function waRead(chat: WaChat, o: { limit?: number; before?: number; after?: number } = {}): string {
  const ix = load();
  if (!ix) return "";
  const pool = chat.messages.filter((m) => (!o.before || m.at < o.before) && (!o.after || m.at > o.after));
  const shown = pool.slice(-(o.limit ?? 30));
  const lines = shown.map((m) => said(ix, m, chat.group));
  return `${title(chat)}${pool.length > shown.length ? ` (the last ${shown.length} of ${pool.length} messages)` : ""}. To write here, the recipient is ${waAddress(chat)}\n${lines.join("\n") || "(no messages)"}`;
}

/** Everything that arrived or went out since a time, conversation by conversation, newest conversation first. */
export function waSince(since: number, o: { perChat?: number; maxChars?: number } = {}): string {
  const ix = load();
  if (!ix) return "";
  const active = [...ix.chats.values()].filter((c) => (c.messages.at(-1)?.at ?? 0) > since).sort((a, b) => b.messages.at(-1)!.at - a.messages.at(-1)!.at);
  const blocks: string[] = [];
  let used = 0;
  for (const c of active) {
    const fresh = c.messages.filter((m) => m.at > since);
    // A little of what came just before, so a reply reads in its place.
    const before = c.messages.filter((m) => m.at <= since).slice(-3);
    const shown = fresh.slice(-(o.perChat ?? 12));
    const block = [`${title(c)}${fresh.length > shown.length ? ` (${fresh.length} new, the last ${shown.length} shown)` : ""}`, ...(before.length ? ["  earlier:", ...before.map((m) => `  ${said(ix, m, c.group, 200)}`), "  new:"] : []), ...shown.map((m) => `  ${said(ix, m, c.group, 400)}`)].join("\n");
    if (used + block.length > (o.maxChars ?? 9000)) {
      blocks.push(`(and ${active.length - blocks.length} more conversations with new messages, not shown)`);
      break;
    }
    used += block.length;
    blocks.push(block);
  }
  const edits = ix.changed.filter((c) => c.at > since);
  if (edits.length) blocks.push(`${edits.length} earlier ${edits.length === 1 ? "message was" : "messages were"} edited or deleted since then, in: ${[...new Set(edits.map((e) => (ix.chats.get(e.chat) ? title(ix.chats.get(e.chat)!) : "a conversation")))].slice(0, 6).join("; ")}.`);
  return blocks.join("\n\n");
}

/** Messages whose words contain a phrase, or that a given person wrote, newest first. */
export function waSearch(o: { text?: string; from?: string; after?: number; limit?: number }): string {
  const ix = load();
  if (!ix) return "";
  const phrase = o.text?.trim().toLowerCase();
  const who = o.from ? new Set(waFind(o.from).filter((c) => !c.group).map((c) => c.key)) : undefined;
  if (o.from && !who!.size) return `Nobody called "${o.from}" has written on WhatsApp, as far as the names in your contacts go.`;
  const hits: Array<{ c: WaChat; m: WaMessage }> = [];
  for (const c of ix.chats.values())
    for (const m of c.messages) {
      if (o.after && m.at <= o.after) continue;
      if (who && (m.mine || !who.has(m.from))) continue;
      if (phrase && !m.text.toLowerCase().includes(phrase)) continue;
      hits.push({ c, m });
    }
  hits.sort((a, b) => b.m.at - a.m.at);
  const shown = hits.slice(0, o.limit ?? 20);
  return shown.length ? `${hits.length > shown.length ? `${hits.length} messages match; the newest ${shown.length}:\n` : ""}${shown.map(({ c, m }) => `${title(c)} ${said(ix, m, c.group, 300)}`).join("\n")}` : "No WhatsApp message matches.";
}

export interface Unanswered {
  key: string;
  who: string;
  group: boolean;
  at: number;
  preview: string;
  /** How many of theirs have come since the owner last wrote there. */
  count: number;
}

/**
 * Conversations where the last word is not the owner's. For a person: any chat whose newest
 * message is theirs. For a group, which mostly does not wait on any one member: only when
 * something written since the owner last spoke there addresses them by name or asks a question
 * straight after a message of theirs.
 */
export function waUnanswered(days = 14, now = Date.now()): Unanswered[] {
  const ix = load();
  if (!ix) return [];
  const since = now - days * 24 * 3600_000;
  const me = config.ownerFirstName ? new RegExp(`(^|[^\\p{L}])${config.ownerFirstName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}([^\\p{L}]|$)`, "iu") : undefined;
  const out: Unanswered[] = [];
  for (const c of ix.chats.values()) {
    const lastOne = c.messages.at(-1);
    if (!lastOne || lastOne.mine || lastOne.at < since) continue;
    const lastMine = c.messages.findLastIndex((m) => m.mine);
    const theirs = c.messages.slice(lastMine + 1).filter((m) => m.at >= since);
    if (!theirs.length) continue;
    const real = theirs.filter((m) => m.text !== "(this message was deleted)");
    if (!real.length) continue;
    if (c.group) {
      const addressed = real.filter((m, i) => (me && me.test(m.text)) || (i === 0 && lastMine >= 0 && /\?\s*$/.test(m.text) && m.at - c.messages[lastMine].at < 6 * 3600_000));
      if (!addressed.length) continue;
      const m = addressed.at(-1)!;
      out.push({ key: c.key, who: `${nameOf(ix, m.from)} in the group "${c.name}"`, group: true, at: m.at, preview: short(m.text.replace(/\s+/g, " "), 100), count: addressed.length });
    } else {
      const m = real.at(-1)!;
      out.push({ key: c.key, who: c.name, group: false, at: m.at, preview: short((m.text || (m.media ? `[${m.media}]` : "")).replace(/\s+/g, " "), 100), count: real.length });
    }
  }
  return out.sort((a, b) => b.at - a.at);
}

/** Conversations where the owner had the last word, and what they wrote since the other side last did. */
export function waUnreplied(days = 14, now = Date.now()): Array<{ key: string; who: string; group: boolean; at: number; said: string; count: number }> {
  const since = now - days * 24 * 3600_000;
  const own = config.ownerPhone?.replace(/\D/g, "");
  return [...(load()?.chats.values() ?? [])].flatMap((c) => {
    const last = c.messages.at(-1);
    if (!last?.mine || last.at < since || (own && !c.group && c.jids.some((j) => j.startsWith(`${own}@`)))) return [];
    const run = c.messages.slice(c.messages.findLastIndex((m) => !m.mine) + 1).filter((m) => m.at >= since).slice(-4);
    const said = run.map((m) => short((m.text || (m.media ? `[${m.media}]` : "")).replace(/\s+/g, " "), 400)).filter(Boolean).join(" / ");
    return said ? [{ key: c.key, who: c.group ? `the group "${c.name}"` : c.name, group: c.group, at: last.at, said: said.slice(-700), count: run.length }] : [];
  }).sort((a, b) => b.at - a.at);
}

/** What someone has written since a time, in whichever of their ids it arrived under. For a wait on a reply. */
export function waRepliesSince(address: string, since: number): { who: string; lines: string[] } | undefined {
  const ix = load();
  const chat = waChatFor(address);
  if (!ix || !chat) return undefined;
  const got = chat.messages.filter((m) => !m.mine && m.at > since);
  return { who: title(chat), lines: got.map((m) => said(ix, m, chat.group, 400)) };
}

/** A message with something attached, found by its id, so the file can be fetched from the right place. */
export function waAttachment(messageId: string): { jid: string; file: string; media: string } | undefined {
  const ix = load();
  if (!ix) return undefined;
  for (const c of ix.chats.values()) {
    const m = c.messages.find((x) => x.id === messageId && x.media);
    if (m) return { jid: m.jid, file: m.file ?? "", media: m.media! };
  }
  return undefined;
}
