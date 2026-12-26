import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { cardTitle } from "./board";
import { ChatRow, FromOwner, chatFile, chatRows, chatSearch, onChat, ownerReacts, ownerSays, ownerTaps } from "./chat";
import { config, today } from "./config";
import { kv, setKv } from "./db";
import { cardFromPage, cardsUnder, isPage, isPicture, linkPicture, linksIn, makeCard, pageText, pageWords, readPage, withoutLinkLines } from "./links";
import { push, pushDevices, pushKey, subscribe, unsubscribe } from "./push";
import { Rich, fromText } from "./rich";
import { canCallInApp } from "./tools/calls";
import { toJpeg } from "./tools/mac";
import { ToolError } from "./tools/types";

/**
 * The chat on the board. It shows the record of the one conversation (see chat.ts) and hands
 * what the owner does here to the same code Telegram's messages go through. Everything here is
 * reached only after board.ts has made sure of who is asking.
 */
const label = (ms: number) => new Intl.DateTimeFormat("en-US", { timeZone: config.timezone, hour: "numeric", minute: "2-digit" }).format(ms);
/** The commands, as the app offers them. They run by themselves, without the model. */
export const COMMANDS: Array<[string, string]> = [
  ["today", "What was done for you today"], ["status", "Whether everything is working"], ["tasks", "Background tasks and schedules"], ["new", "Start a fresh conversation"], ["memory", "What is remembered about you"], ["notes", "Your saved notes"], ["skills", "Saved ways of doing things"],
  ["usage", "How much has been used today"], ["log", "The last actions taken"], ["policy", "What may be done without asking"], ["services", "Connected services"], ["connect", "Connect a service: /connect name"], ["logins", "Sites that can be signed in to"], ["bug", "Report something wrong: /bug what"], ["idea", "Ask for something new: /idea what"], ["feedback", "Open bugs and ideas"], ["home", "Your home page"], ["knowledge", "What is known about you, as a page"],
];

function shape(r: ChatRow) {
  // The part of a card that is folded away is kept apart from what is said on it.
  const fold = r.marks.find((m) => m.type === "expandable_blockquote");
  const main = fold ? r.text.slice(0, fold.offset).trimEnd() : r.text;
  // What was written above a card since it was raised: how it ended, and any words of the assistant's own about it.
  const at = r.card ? r.text.indexOf(r.card.head) : -1;
  const above = at > 0 ? r.text.slice(0, at).replace(/\u2014{3}[^\n]*\u2014{3}/g, "").trim().split(/\n{2,}/) : [];
  const ended = r.card && !r.buttons.length ? (above.shift() ?? "Answered") : "";
  const card = r.card && at >= 0 ? {
    head: r.card.head, facts: r.card.facts, notes: r.card.notes, words: r.card.words ? fromText(r.card.words) : null, items: r.card.items.map((x) => ({ head: x.head.replace(/:$/, ""), words: x.words ? fromText(x.words) : null })), why: r.card.why,
    more: r.card.more.split("\n").filter((l) => l.trim()).map((l) => l.match(/^\s*([A-Z][^:\n]{0,28}): (.+)$/)?.slice(1, 3) ?? ["", l]), ended: ended.slice(0, 400), lead: above.length ? fromText(above.join("\n\n")) : null,
  } : null;
  // What waits for an answer is shown exactly as it is, with nothing beside it.
  const links = r.kind === "text" && !r.card && !r.buttons.length ? cardsUnder(main, r.mine) : [];
  const said = links.length ? withoutLinkLines(main, links.map((l) => l.url)) : main;
  return {
    id: r.id, mine: r.mine, kind: r.kind, card, b: fromText(said) as Rich[], ...(links.length ? { links, txt: main } : {}), more: fold ? fromText(r.text.slice(fold.offset, fold.offset + fold.length).replace(/^Details\n/, "")) : null,
    btns: r.buttons.map((row) => row.map((x) => ({ t: x.text, d: x.data ?? "", u: x.url ?? "" }))), file: r.file ? { name: r.file.name, secs: r.file.seconds ?? 0, pdf: r.file.mime === "application/pdf" } : null,
    re: r.replyTo ?? 0, about: r.about ?? null, tg: r.tg, on: r.reaction, at: label(r.at), day: today(r.at), rev: r.rev, quiet: r.silent,
  };
}

// ---- ringing -----------------------------------------------------------------------------------------

/** When a page with the chat on it was last being looked at: nobody is rung about what is in front of them. */
let lookedAt = 0;
export const looking = (now = Date.now()) => void (lookedAt = now);
let unread = 0;
let ringing = false;
/** A message with sound that arrives while the chat is not open rings the devices that asked for it. */
export function startRinging() {
  if (ringing) return;
  ringing = true;
  let last = Number(chatRows({ limit: 1 })[0]?.id ?? 0);
  onChat((e) => {
    if (e.type !== "changed") return;
    const fresh = chatRows({ limit: 20 }).filter((r) => r.id > last);
    if (!fresh.length) return;
    last = fresh.at(-1)!.id;
    if (Date.now() - lookedAt < 12_000) return void (unread = 0);
    const loud = fresh.filter((r) => !r.mine && !r.silent);
    if (!loud.length || !pushDevices()) return;
    unread += loud.length;
    for (const r of loud.slice(-3)) {
      const asks = r.buttons.flat().some((b) => /^ap:/.test(b.data ?? ""));
      const text = (`${r.kind === "voice" ? "Voice note: " : ""}${r.text}` || (r.kind === "photo" ? "Sent a picture" : r.file ? `Sent ${r.file.name}` : "")).replace(/\s+/g, " ");
      void push({ title: asks ? `${config.assistantName} needs your okay` : config.assistantName, body: text, tag: `chat-${r.id}`, count: unread });
    }
  });
}

// ---- requests ------------------------------------------------------------------------------------------

type Json = (v: unknown) => void;
const COMMON = { "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer", "Cross-Origin-Resource-Policy": "same-origin", "X-Frame-Options": "DENY", "Content-Security-Policy": "default-src 'none'; sandbox" };

/** Sound as every phone can play it, whatever it was recorded in. */
const asSound = (bytes: Buffer) =>
  new Promise<Buffer>((resolve, reject) => {
    // The container keeps its index at the end while it is written, so it is written to a file.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "chat-sound-"));
    const out = path.join(dir, "sound.m4a");
    const done = (fn: () => void) => (fn(), fs.rmSync(dir, { recursive: true, force: true }));
    const ff = spawn("ffmpeg", ["-hide_banner", "-loglevel", "error", "-i", "pipe:0", "-vn", "-ac", "1", "-c:a", "aac", "-b:a", "64k", "-movflags", "+faststart", out], { stdio: ["pipe", "ignore", "ignore"] });
    ff.on("error", (e) => done(() => reject(e)));
    ff.on("close", (code) => done(() => (code === 0 ? resolve(fs.readFileSync(out)) : reject(new Error("the recording could not be read")))));
    ff.stdin.on("error", () => {});
    ff.stdin.end(bytes);
  });
const ready = new Map<number, { type: string; bytes: Buffer }>();
async function fileFor(id: number): Promise<{ type: string; bytes: Buffer; name: string; kind: string } | undefined> {
  const f = await chatFile(id);
  if (!f) return undefined;
  const kind = /^image\//.test(f.mime) ? "photo" : /^audio\/|ogg/.test(f.mime) ? "voice" : "file";
  if (kind === "file") return { type: f.mime === "application/pdf" ? "application/pdf" : "application/octet-stream", bytes: f.bytes, name: f.name, kind };
  let made = ready.get(id);
  if (!made) {
    if (kind === "voice") made = { type: "audio/mp4", bytes: await asSound(f.bytes) };
    else {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "chat-picture-"));
      try {
        fs.writeFileSync(path.join(dir, "p"), f.bytes, { mode: 0o600 });
        made = { type: "image/jpeg", bytes: await toJpeg(path.join(dir, "p")) };
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
    ready.set(id, made);
    if (ready.size > 40) ready.delete(ready.keys().next().value!);
  }
  return { ...made, name: f.name, kind };
}

/** What a page may ask of the chat with a plain request. Resolves to whether this was one. */
export async function chatGet(req: http.IncomingMessage, url: URL, res: http.ServerResponse, json: Json): Promise<boolean> {
  const n = (k: string) => (url.searchParams.has(k) ? Number(url.searchParams.get(k)) || 0 : undefined);
  if (url.pathname === "/chat") {
    const rows = url.searchParams.has("q") ? chatSearch(String(url.searchParams.get("q"))) : chatRows({ since: n("since"), before: n("before"), limit: 60 });
    json({ rows: rows.map(shape), commands: COMMANDS, name: config.assistantName, day: today() });
    return true;
  }
  if (url.pathname === "/chat/file") {
    const f = await fileFor(n("id") ?? 0).catch((e) => void console.warn(`[chat] could not show a file: ${(e as Error).message.slice(0, 120)}`));
    if (!f) return res.writeHead(404, COMMON).end(), true;
    const head: Record<string, string | number> = { ...COMMON, "Content-Type": f.type, "Cache-Control": "private, max-age=86400", "Accept-Ranges": "bytes" };
    // Somebody's file is handed over to be kept, never opened as a page of this site.
    if (f.kind === "file") head["Content-Disposition"] = `attachment; filename*=UTF-8''${encodeURIComponent(f.name.replace(/[\u0000-\u001f/\\]/g, "_"))}`;
    // A phone asks for sound in pieces, and plays none of it from a server that will not.
    const range = String(req.headers.range ?? "").match(/^bytes=(\d*)-(\d*)$/);
    if (range && (range[1] || range[2])) {
      const size = f.bytes.length;
      const from = range[1] ? Number(range[1]) : Math.max(0, size - Number(range[2]));
      const to = range[1] && range[2] ? Math.min(size - 1, Number(range[2])) : size - 1;
      if (from > to || from >= size) return res.writeHead(416, { ...COMMON, "Content-Range": `bytes */${size}` }).end(), true;
      res.writeHead(206, { ...head, "Content-Range": `bytes ${from}-${to}/${size}`, "Content-Length": to - from + 1 }).end(f.bytes.subarray(from, to + 1));
    } else res.writeHead(200, { ...head, "Content-Length": f.bytes.length }).end(f.bytes);
    return true;
  }
  if (url.pathname === "/chat/link") {
    const jpeg = linkPicture(String(url.searchParams.get("i") ?? ""));
    if (!jpeg) return res.writeHead(404, COMMON).end(), true;
    return res.writeHead(200, { ...COMMON, "Content-Type": "image/jpeg", "Cache-Control": "private, max-age=86400" }).end(jpeg), true;
  }
  if (url.pathname === "/push/key") return json({ key: pushKey() }), true;
  return false;
}

/** Something sent as it is: a picture, a recording, a file. The page has already been checked. */
export async function chatUpload(url: URL, bytes: Buffer): Promise<{ id: number }> {
  const q = (k: string, max = 200) => String(url.searchParams.get(k) ?? "").slice(0, max);
  const kind = q("kind");
  const m: FromOwner | undefined =
    kind === "photo" ? { kind, bytes, caption: q("caption", 4000) } : kind === "voice" ? { kind, bytes, mime: /^audio\/[\w.+-]+$/.test(q("type")) ? q("type") : "audio/mp4", seconds: Math.max(0, Math.min(3600, Number(q("secs")) || 0)), about: about(q("about", 230)) } : kind === "file" ? { kind, bytes, name: q("name") || "file", mime: q("type") || "application/octet-stream", caption: q("caption", 4000) } : undefined;
  if (!m) throw new ToolError("That can't be sent.");
  return { id: await ownerSays(m) };
}

/**
 * Something handed over from another app's share menu, by a Shortcut on the owner's phone. What
 * it is, is told from the thing itself. Words shared are somebody else's, and count as that.
 */
export async function chatShare(bytes: Buffer): Promise<string> {
  if (isPicture(bytes)) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "chat-share-"));
    try {
      fs.writeFileSync(path.join(dir, "p"), bytes, { mode: 0o600 });
      await ownerSays({ kind: "photo", bytes: await toJpeg(path.join(dir, "p")) });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    return "The picture is with";
  }
  if (bytes.subarray(0, 5).toString() === "%PDF-") return await ownerSays({ kind: "file", bytes, name: "shared.pdf", mime: "application/pdf" }), "The PDF is with";
  // Given a link, the phone fetches the page and sends its source. What was shared is the link.
  if (isPage(bytes)) {
    const html = pageText(bytes);
    const page = readPage(html);
    if (!page.url && !page.title) throw new ToolError("That page has no address in it. Copy its link and paste it in the chat.");
    // The picture is fetched after: the phone is not kept waiting for it.
    if (page.url) void cardFromPage(page.url, page).catch((e) => console.warn(`[chat] no card for a shared page: ${(e as Error).message.slice(0, 120)}`));
    await ownerSays({ kind: "text", text: page.url || page.title, passedOn: true, page: pageWords(page, html) });
    return "The link is with";
  }
  const text = bytes.toString("utf8");
  if (!text.trim() || text.includes("\u0000") || text.includes("\ufffd")) throw new ToolError("That kind of thing can't be shared here: pictures, PDFs, links and text can.");
  await ownerSays({ kind: "text", text: text.slice(0, 20_000), passedOn: true });
  return "That is with";
}

/** The card on the board that something is said about, called what the board calls it. None when it is no longer there. */
const about = (k: unknown) => ((t) => (t ? { k: String(k), t } : undefined))(typeof k === "string" && k.length <= 230 ? cardTitle(k) : undefined);

/** What the owner did in the chat, by name. Undefined when it is not one of these. */
export async function chatAction(a: Record<string, unknown>): Promise<Record<string, unknown> | undefined> {
  switch (a.a) {
    case "chat_say": {
      const card = a.about ? about(a.about) : undefined;
      return { id: await ownerSays({ kind: "text", text: String(a.text ?? ""), ...(Number(a.re) ? { replyTo: Number(a.re) } : {}), ...(card ? { about: card } : {}) }), ...(a.about && !card ? { gone: true } : {}) };
    }
    case "chat_tap":
      return { said: await ownerTaps(Number(a.id), String(a.d ?? "")) };
    case "chat_react":
      await ownerReacts(Number(a.id), String(a.e ?? ""));
      return {};
    case "chat_preview": {
      const url = String(a.u ?? "");
      if (!chatRows({ before: Number(a.id) + 1, limit: 1 }).some((r) => r.id === Number(a.id) && linksIn(r.text).includes(url))) throw new ToolError("That link is no longer there.");
      if (!(await makeCard(url))) throw new ToolError("That page has no preview to show.");
      return {};
    }
    case "chat_place":
      return { id: await ownerSays({ kind: "location", latitude: Number(a.lat), longitude: Number(a.lon) }) };
    case "chat_looking":
      looking();
      unread = 0;
      return {};
    case "push_on":
      subscribe(a.sub);
      return {};
    case "push_off":
      unsubscribe(a.endpoint);
      return {};
    case "push_test":
      if (!(await push({ title: config.assistantName, body: "This is what a notification from me looks like.", tag: "test" }))) throw new ToolError("It could not be sent. Turn notifications off and on again on this device.");
      return {};
    case "telegram_quiet":
      setKv("telegram_quiet", a.on === true ? "yes" : "no");
      return {};
    default:
      return undefined;
  }
}
export const chatSettings = () => ({ devices: pushDevices(), call: canCallInApp(), telegramQuiet: kv("telegram_quiet") === "yes" });
