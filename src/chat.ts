import fs from "node:fs";
import path from "node:path";
import { AsyncLocalStorage } from "node:async_hooks";
import type { Bot } from "grammy";
import { config } from "./config";
import { all, get, kv, run, setKv } from "./db";
import type { Doing } from "./doing";
import { CardView, cardView } from "./policy";
import { ToolError } from "./tools/types";

/**
 * The chat, kept on this Mac, so that it can be shown and used in more than one place. The
 * assistant goes on speaking to one chat bot. What passes through the bot is written down here
 * as it passes: every message, every change to one, its buttons, a tick left on it. And what
 * the owner does somewhere else (types, taps a button, records a voice note) is handed to the
 * same bot in the shape Telegram would have used, so it runs the very same code: the same
 * commands, the same rules for what is outside content, the same approval cards. Nothing is
 * written twice, so nothing can work in one place and not in the other.
 *
 * This record is for showing the chat to its owner. No model reads it.
 */
export interface ChatRow {
  id: number;
  /** The message's number in Telegram, which is what the bot's code knows it by. */
  tg: number;
  mine: boolean;
  kind: "text" | "photo" | "voice" | "file" | "location";
  text: string;
  /** Where the folded part of a card begins and ends, and other marks, as Telegram counts them. */
  marks: Array<{ type: string; offset: number; length: number }>;
  buttons: Array<Array<{ text: string; data?: string; url?: string }>>;
  file?: { name: string; mime: string; seconds?: number };
  /** An approval card, taken apart. */
  card?: CardView;
  replyTo?: number;
  /** What on the board it was said about. */
  about?: { k: string; t: string };
  /** Sent without a sound. */
  silent: boolean;
  /** What the other side left on it. */
  reaction: string;
  /** Where the owner wrote it. */
  via: "telegram" | "web";
  at: number;
  edited: boolean;
  /** Goes up with every change to any message: what a page asks for is everything after the last one it saw. */
  rev: number;
}

const DAY = 24 * 3600_000;
/** How long the shown chat is kept. What the assistant itself remembers is elsewhere, and is not touched by this. */
const KEEP_DAYS = 180;
const dir = path.join(config.dataDir, "chat");
const WEB = "web:";

type Event = { type: "changed" } | { type: "typing"; doing?: Doing } | { type: "idle" };
const listeners = new Set<(e: Event) => void>();
export const onChat = (fn: (e: Event) => void) => (listeners.add(fn), () => void listeners.delete(fn));
const tell = (e: Event) => {
  for (const fn of listeners) {
    try {
      fn(e);
    } catch (err) {
      console.error("[chat] a listener failed:", (err as Error).message);
    }
  }
};
const nextRev = () => Number(get("SELECT COALESCE(MAX(rev), 0) + 1 AS n FROM chat_log")!.n);

/** What it is doing for the owner just now. It goes with every sign that an answer is on its way, and none means that it is not. */
let current: Doing | undefined;
export function showDoing(d?: Doing) {
  current = d;
  tell(d ? { type: "typing", doing: d } : { type: "idle" });
}

const parse = <T,>(v: unknown, none: T): T => {
  try {
    return v ? (JSON.parse(String(v)) as T) : none;
  } catch {
    return none;
  }
};
const shape = (r: Record<string, any>): ChatRow => ({
  id: Number(r.id), tg: Number(r.tg), mine: Boolean(r.mine), kind: r.kind, text: String(r.text), marks: parse(r.marks, []), buttons: parse(r.buttons, []),
  ...(r.file_id ? { file: { name: String(r.file_name || "file"), mime: String(r.file_mime || ""), ...(r.seconds ? { seconds: Number(r.seconds) } : {}) } } : {}),
  ...(r.card ? { card: parse<CardView | undefined>(r.card, undefined) } : {}),
  ...(r.reply_to ? { replyTo: Number(r.reply_to) } : {}), ...(r.about ? { about: parse<ChatRow["about"]>(r.about, undefined) } : {}), silent: Boolean(r.silent), reaction: String(r.reaction), via: r.via, at: Number(r.at), edited: Boolean(r.edited), rev: Number(r.rev),
});

/** The newest messages, oldest first; those before one already shown; or everything new or changed since a page last looked. */
export function chatRows(o: { before?: number; since?: number; limit?: number } = {}): ChatRow[] {
  const limit = Math.min(300, Math.max(1, o.limit ?? 60));
  if (o.since !== undefined) return all("SELECT * FROM chat_log WHERE rev > ? ORDER BY id LIMIT ?", o.since, 300).map(shape);
  return all("SELECT * FROM chat_log WHERE id < ? ORDER BY id DESC LIMIT ?", o.before ?? Number.MAX_SAFE_INTEGER, limit).map(shape).reverse();
}

/** Messages with these words in them, the newest of them, oldest first. */
export function chatSearch(q: string): ChatRow[] {
  const words = q.toLowerCase().split(/\s+/).filter(Boolean).slice(0, 6);
  if (!words.length) return [];
  return all(`SELECT * FROM chat_log WHERE ${words.map(() => "text LIKE ? ESCAPE '!'").join(" AND ")} ORDER BY id DESC LIMIT 60`, ...words.map((w) => `%${w.replace(/[!%_]/g, "!$&")}%`)).map(shape).reverse();
}

/**
 * Once: the last month of the conversation, from the assistant's own record of it, so that the
 * chat does not begin empty. Words only, what was said and answered; numbered before everything
 * that is kept as it happens.
 */
export function bringEarlier(now = Date.now()): number {
  if (kv("chat_earlier")) return 0;
  setKv("chat_earlier", String(now));
  const first = Number(get("SELECT MIN(at) AS at FROM chat_log WHERE id > 0")?.at ?? now);
  const rows: Array<{ mine: boolean; text: string; at: number }> = [];
  const wordsIn = (v: unknown) => (typeof v === "string" ? v : Array.isArray(v) ? v.filter((b) => b?.type === "text").map((b) => String(b.text)).join("\n") : "").trim();
  const turns = new Map<number, Array<Record<string, any>>>();
  for (const m of all("SELECT turn, role, content, created_at FROM messages WHERE created_at > ? AND created_at < ? ORDER BY id", now - 30 * DAY, first)) turns.set(Number(m.turn), [...(turns.get(Number(m.turn)) ?? []), m]);
  for (const turn of turns.values()) {
    const via = String(wordsIn(parse<unknown>(turn[0].content, turn[0].content))).match(/^\[[^\]|]*\| via (\w+)\]\n?([\s\S]*)$/);
    if (!via || !["telegram", "system"].includes(via[1])) continue;
    // Only what they typed is theirs; what the program told the assistant is not part of the chat.
    if (via[1] === "telegram" && via[2].trim() && !/^\[The user/.test(via[2])) rows.push({ mine: true, text: via[2].replace(/^\[Sent as a voice note[^\]]*\]\n/, "").trim(), at: Number(turn[0].created_at) });
    const said = turn.filter((m) => m.role === "assistant").map((m) => ({ text: wordsIn(parse<unknown>(m.content, m.content)), at: Number(m.created_at) })).filter((m) => m.text).at(-1);
    if (said && !/^NOTHING_TO_REPORT/.test(said.text) && !/^\[/.test(said.text)) rows.push({ mine: false, text: said.text.replace(/^URGENT:?\s*\n+/, ""), at: said.at });
  }
  rows.forEach((r, i) => run("INSERT INTO chat_log (id, tg, mine, kind, text, silent, via, at, rev) VALUES (?, ?, ?, 'text', ?, 1, 'telegram', ?, 0)", i - rows.length, 0, r.mine ? 1 : 0, r.text.slice(0, 8000), r.at));
  return rows.length;
}

interface New {
  tg: number;
  mine: boolean;
  kind?: ChatRow["kind"];
  text?: string;
  marks?: unknown;
  buttons?: unknown;
  file?: { id: string; name?: string; mime?: string; seconds?: number };
  replyTo?: number;
  card?: CardView;
  about?: ChatRow["about"];
  silent?: boolean;
  via?: "telegram" | "web";
}
function keep(m: New, now = Date.now()): number {
  const r = run(
    "INSERT INTO chat_log (tg, mine, kind, text, marks, buttons, file_id, file_name, file_mime, seconds, reply_to, card, about, silent, via, at, rev) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    m.tg, m.mine ? 1 : 0, m.kind ?? "text", m.text ?? "", m.marks ? JSON.stringify(m.marks) : null, m.buttons ? JSON.stringify(m.buttons) : null, m.file?.id ?? null, m.file?.name ?? null, m.file?.mime ?? null, m.file?.seconds ?? null, m.replyTo ?? null, m.card ? JSON.stringify(m.card) : null, m.about ? JSON.stringify(m.about) : null, m.silent ? 1 : 0, m.via ?? "telegram", now, nextRev(),
  );
  tell({ type: "changed" });
  return Number(r.lastInsertRowid);
}
function change(tg: number, set: Record<string, string | number | null>) {
  const cols = Object.keys(set);
  if (run(`UPDATE chat_log SET ${cols.map((c) => `${c} = ?`).join(", ")}, rev = ? WHERE tg = ?`, ...cols.map((c) => set[c]), nextRev(), tg).changes) tell({ type: "changed" });
}
/** Something that is shown with a message has changed (what a link in it leads to), so a page draws it again. */
export function showAgain(words: string) {
  if (run("UPDATE chat_log SET rev = ? WHERE id > (SELECT MAX(id) - 500 FROM chat_log) AND instr(text, ?) > 0", nextRev(), words).changes) tell({ type: "changed" });
}
const buttonsOf = (markup: any) => (markup?.inline_keyboard?.length ? markup.inline_keyboard.map((row: any[]) => row.map((b) => ({ text: String(b.text), ...(b.callback_data ? { data: String(b.callback_data) } : {}), ...(b.url ? { url: String(b.url) } : {}) }))) : undefined);

/** The parts of the approval card these buttons belong to. */
const cardOn = (markup: any): CardView | undefined => {
  const id = (markup?.inline_keyboard ?? []).flat().map((b: any) => String(b?.callback_data ?? "").match(/^ap:([\w-]+):/)?.[1]).find(Boolean);
  return id ? cardView(id) : undefined;
};
/** What a message holds, in whichever of Telegram's shapes it came. */
function holds(m: any): Pick<New, "kind" | "text" | "file"> {
  const text = String(m.text ?? m.caption ?? "");
  if (m.photo?.length) return { kind: "photo", text, file: { id: m.photo.at(-1).file_id, name: "photo.jpg", mime: "image/jpeg" } };
  const sound = m.voice ?? m.audio;
  if (sound) return { kind: "voice", text, file: { id: sound.file_id, name: sound.file_name ?? "voice note", mime: sound.mime_type ?? "audio/ogg", seconds: sound.duration } };
  if (m.document) return { kind: "file", text, file: { id: m.document.file_id, name: m.document.file_name, mime: m.document.mime_type } };
  if (m.location) return { kind: "location", text: text || "Shared where I am" };
  return { kind: "text", text };
}

let bot: Bot | undefined;
let ownerId = 0;
/** Set while the bot is only repeating, in Telegram, what the owner did somewhere else: that is not the assistant speaking. */
const repeating = new AsyncLocalStorage<true>();
/** Updates made here, which are on the record already. */
const madeHere = new Set<number>();
/** The small words a button press is answered with, by the press. */
const presses = new Map<string, string>();

/**
 * Begin keeping the chat. Called on a bot before its own code is put on it, so that what the
 * owner sends is written down first. Keeping the record can never stop a message: if it fails,
 * the chat goes on as if it were not there.
 */
export function keepChat(b: Bot, owner: number) {
  bot = b;
  ownerId = owner;
  const safely = (what: string, fn: () => void) => {
    try {
      fn();
    } catch (e) {
      console.error(`[chat] could not keep ${what}:`, (e as Error).message);
    }
  };
  safely("the record tidy", () => {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const old = Date.now() - KEEP_DAYS * DAY;
    run("DELETE FROM chat_log WHERE at < ?", old);
    run("DELETE FROM links WHERE at < ?", old);
    for (const f of fs.readdirSync(dir)) if (fs.statSync(path.join(dir, f)).mtimeMs < old) fs.rmSync(path.join(dir, f), { force: true });
  });

  b.api.config.use(async (prev, method, payload, signal) => {
    const p = payload as Record<string, any>;
    // A file the owner sent from elsewhere never was in Telegram: it is on this Mac.
    if (method === "getFile" && String(p.file_id).startsWith(WEB)) return { ok: true, result: { file_id: p.file_id, file_unique_id: p.file_id, file_path: p.file_id } } as any;
    // A button pressed elsewhere is answered elsewhere.
    if (method === "answerCallbackQuery" && String(p.callback_query_id).startsWith(WEB)) return presses.set(String(p.callback_query_id), String(p.text ?? "")), { ok: true, result: true } as any;
    // When their own app rings, Telegram can be told not to: the message still arrives there. How loud it was meant to be is kept.
    const loud = !p.disable_notification;
    if (loud && /^send(?:Message|Photo|Document|Voice)$/.test(method) && Number(p.chat_id) === owner && kv("telegram_quiet") === "yes" && get("SELECT 1 FROM push_devices LIMIT 1")) payload = { ...p, disable_notification: true } as typeof payload;
    const out = await prev(method, payload, signal);
    if (!out.ok || Number(p.chat_id) !== owner || repeating.getStore()) return out;
    safely(method, () => {
      const m = out.result as any;
      if (method === "sendMessage" || method === "sendPhoto" || method === "sendDocument" || method === "sendVoice") keep({ tg: Number(m.message_id), mine: false, ...holds({ text: p.text, caption: p.caption, photo: m.photo, document: m.document, voice: m.voice }), marks: p.entities, buttons: buttonsOf(p.reply_markup), card: cardOn(p.reply_markup), replyTo: p.reply_parameters?.message_id, silent: !loud });
      else if (method === "editMessageText") change(Number(p.message_id), { text: String(p.text), marks: p.entities ? JSON.stringify(p.entities) : null, buttons: buttonsOf(p.reply_markup) ? JSON.stringify(buttonsOf(p.reply_markup)) : null, edited: 1 });
      else if (method === "editMessageReplyMarkup") change(Number(p.message_id), { buttons: buttonsOf(p.reply_markup) ? JSON.stringify(buttonsOf(p.reply_markup)) : null });
      else if (method === "setMessageReaction") change(Number(p.message_id), { reaction: String(p.reaction?.[0]?.emoji ?? "") });
      else if (method === "sendChatAction") tell({ type: "typing", ...(current ? { doing: current } : {}) });
    });
    return out;
  });

  b.use(async (ctx, next) => {
    const m = ctx.message;
    if (m && ctx.from?.id === owner && ctx.chat?.type === "private" && !madeHere.delete(m.message_id)) safely("a message of theirs", () => void keep({ tg: m.message_id, mine: true, ...holds(m), replyTo: m.reply_to_message?.message_id }));
    await next();
  });
}

/** The bytes of a file the bot was told about, wherever it is kept. Undefined when it cannot be had. */
export async function fileBytes(filePath: string | undefined): Promise<Buffer | undefined> {
  if (!filePath) return undefined;
  if (filePath.startsWith(WEB)) return fs.existsSync(kept(filePath)) ? fs.readFileSync(kept(filePath)) : undefined;
  const res = await fetch(`https://api.telegram.org/file/bot${config.telegramToken}/${filePath}`);
  return res.ok ? Buffer.from(await res.arrayBuffer()) : undefined;
}
/** Where a file is kept here. The name is made by this program and is only letters, digits and dashes. */
const kept = (id: string) => path.join(dir, id.replace(/[^a-zA-Z0-9-]/g, "_").slice(0, 200));
/** The picture, recording or file in one message, fetched from Telegram the first time it is looked at and kept. */
export async function chatFile(id: number): Promise<{ bytes: Buffer; name: string; mime: string } | undefined> {
  const r = get("SELECT file_id, file_name, file_mime FROM chat_log WHERE id = ?", id);
  if (!r?.file_id || !bot) return undefined;
  const file = kept(String(r.file_id));
  if (!fs.existsSync(file)) {
    const bytes = await fileBytes((await bot.api.getFile(String(r.file_id))).file_path);
    if (!bytes) return undefined;
    fs.writeFileSync(file, bytes, { mode: 0o600 });
  }
  return { bytes: fs.readFileSync(file), name: String(r.file_name || "file"), mime: String(r.file_mime || "application/octet-stream") };
}

// ---- what the owner does somewhere other than Telegram ---------------------------------------------

export type FromOwner =
  | { kind: "text"; text: string; replyTo?: number; /** Passed on from another app: somebody else's words, not the owner's. */ passedOn?: boolean; /** What the page shared says, for the assistant to read. The chat shows only the text. */ page?: string; about?: ChatRow["about"] }
  | { kind: "photo"; bytes: Buffer; caption?: string }
  | { kind: "voice"; bytes: Buffer; mime: string; seconds: number; about?: ChatRow["about"] }
  | { kind: "file"; bytes: Buffer; name: string; mime: string; caption?: string }
  | { kind: "location"; latitude: number; longitude: number };

const MAX_FILE = 20_000_000;
let made = 0;
const person = () => ({ chat: { id: ownerId, type: "private" as const, first_name: "Owner" }, from: { id: ownerId, is_bot: false, first_name: "Owner" }, date: Math.floor(Date.now() / 1000) });
const ready = (): Bot => {
  if (!bot || !ownerId) throw new ToolError("The chat is not running.");
  return bot;
};

/**
 * The owner wrote or sent something in another place. It is repeated in Telegram, marked as
 * theirs, so the chat there stays whole, and then handled exactly as if it had come from there.
 * Only code that has made sure it is the owner may call this.
 */
export async function ownerSays(m: FromOwner): Promise<number> {
  const b = ready();
  if ("bytes" in m && (!m.bytes.length || m.bytes.length > MAX_FILE)) throw new ToolError(m.bytes.length ? "That file is too large: 20 MB at most." : "That file is empty.");
  if (m.kind === "photo" && !(m.bytes[0] === 0xff && m.bytes[1] === 0xd8)) throw new ToolError("That picture is not in a form I can read.");
  if (m.kind === "location" && !(Math.abs(m.latitude) <= 90 && Math.abs(m.longitude) <= 180)) throw new ToolError("That is not a place.");
  const text = m.kind === "text" ? m.text.trim().slice(0, 20_000) : "caption" in m ? (m.caption ?? "").trim().slice(0, 4000) : "";
  if (m.kind === "text" && !text) throw new ToolError("There is nothing written.");
  let id = "";
  if ("bytes" in m) {
    id = `${WEB}${Date.now().toString(36)}-${++made}`;
    fs.writeFileSync(kept(id), m.bytes, { mode: 0o600 });
  }
  const { InputFile } = await import("grammy");
  const mark = "You, in the app";
  // If Telegram cannot be reached just now, what they said is still heard; it only has no copy there.
  const copy = await repeating
    .run(true, async () => {
      const quiet = { disable_notification: true };
      if (m.kind === "text") return b.api.sendMessage(ownerId, `${mark}: ${text}`.slice(0, 4096), { ...quiet, ...(m.replyTo ? { reply_parameters: { message_id: m.replyTo, allow_sending_without_reply: true } } : {}) });
      const caption = text ? `${mark}: ${text}`.slice(0, 1000) : mark;
      if (m.kind === "photo") return b.api.sendPhoto(ownerId, new InputFile(m.bytes, "photo.jpg"), { ...quiet, caption });
      if (m.kind === "voice") return b.api.sendMessage(ownerId, `${mark}: a voice note, ${Math.round(m.seconds)} seconds`, quiet);
      if (m.kind === "file") return b.api.sendDocument(ownerId, new InputFile(m.bytes, m.name), { ...quiet, caption });
      return b.api.sendMessage(ownerId, `${mark}: shared where you are`, quiet);
    })
    .catch((e) => (console.error("[chat] could not repeat it in Telegram:", (e as Error).message), undefined));
  const tg = copy?.message_id ?? -(Date.now() * 10 + (++made % 10));
  const answered = m.kind === "text" && m.replyTo ? String(get("SELECT text FROM chat_log WHERE tg = ? AND tg != 0 LIMIT 1", m.replyTo)?.text ?? "") : "";
  const file_ = { file_id: id, file_unique_id: id };
  const body =
    m.kind === "text" ? { text, ...(m.passedOn ? { forward_origin: { type: "hidden_user", sender_user_name: "another app", date: person().date } } : {}), ...(answered ? { reply_to_message: { message_id: m.replyTo, ...person(), text: answered } } : {}), ...(!m.passedOn && /^\/[a-z]\w*/i.test(text) ? { entities: [{ type: "bot_command", offset: 0, length: text.match(/^\/\w+/)![0].length }] } : {}) }
    : m.kind === "photo" ? { photo: [{ ...file_, width: 0, height: 0 }], ...(text ? { caption: text } : {}) }
    : m.kind === "voice" ? { voice: { ...file_, duration: Math.round(m.seconds), mime_type: m.mime } }
    : m.kind === "file" ? { document: { ...file_, file_name: m.name.replace(/[\u0000-\u001f/\\<>"]/g, " ").trim().slice(0, 120) || "file", mime_type: m.mime, file_size: m.bytes.length }, ...(text ? { caption: text } : {}) }
    : { location: { latitude: m.latitude, longitude: m.longitude } };
  // Which card on the board it is about. Only this code can say so: nothing Telegram sends has it.
  const about = (m.kind === "text" && !m.passedOn && !text.startsWith("/")) || m.kind === "voice" ? m.about : undefined;
  const row = keep({ tg, mine: true, via: "web", ...(about ? { about } : {}), ...holds(body), ...(m.kind === "text" && m.replyTo ? { replyTo: m.replyTo } : {}) });
  madeHere.add(tg);
  // A link shared by itself is the owner's own choice, like one they paste, and is said apart from what its page says.
  const link = m.kind === "text" && m.passedOn && /^https?:\/\/\S+$/i.test(text) ? { shared_link: text } : {};
  const read = m.kind === "text" && m.page ? { text: `${text}\n\nWhat that page says:\n${m.page}` } : {};
  await b.handleUpdate({ update_id: 0, message: { message_id: tg, ...person(), ...body, ...read, ...link, ...(about ? { about_card: about.k } : {}) } } as any);
  return row;
}

/** The owner pressed a button on a message, somewhere else. Only a button that is on it now can be pressed. Resolves to the few words it is answered with. */
export async function ownerTaps(id: number, data: string): Promise<string> {
  const b = ready();
  const r = get("SELECT * FROM chat_log WHERE id = ? AND mine = 0", id);
  const row = r && shape(r);
  if (!row || !row.buttons.flat().some((x) => x.data === data)) throw new ToolError("That button is no longer there.");
  const press = `${WEB}${++made}`;
  const { chat, from, date } = person();
  await b.handleUpdate({ update_id: 0, callback_query: { id: press, from, chat_instance: "web", data, message: { message_id: row.tg, chat, date, text: row.text, reply_markup: { inline_keyboard: row.buttons.map((line) => line.map((x) => ({ text: x.text, ...(x.data ? { callback_data: x.data } : {}), ...(x.url ? { url: x.url } : {}) }))) } } } } as any);
  const said = presses.get(press) ?? "";
  presses.delete(press);
  return said;
}

/** The owner left a reaction on something the assistant said, somewhere else. */
export async function ownerReacts(id: number, emoji: string): Promise<void> {
  const b = ready();
  const r = get("SELECT tg, reaction FROM chat_log WHERE id = ? AND mine = 0", id);
  if (!r || !["👍", "👎", "❤️", "😂", "🎉"].includes(emoji)) throw new ToolError("That can't be left there.");
  change(Number(r.tg), { reaction: emoji });
  const { chat, from, date } = person();
  await b.handleUpdate({ update_id: 0, message_reaction: { chat, user: from, message_id: Number(r.tg), date, old_reaction: [], new_reaction: [{ type: "emoji", emoji }] } } as any);
}
