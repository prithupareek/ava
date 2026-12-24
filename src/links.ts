import crypto from "node:crypto";
import dns from "node:dns";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { showAgain } from "./chat";
import { config } from "./config";
import { get, run } from "./db";
import { hideLinkSecrets } from "./policy";
import { entities, fromHtml, words } from "./rich";
import { isBlockedUrl, isPrivateIp } from "./tools/browser";
import { toJpeg } from "./tools/mac";

/**
 * What a link in the chat leads to, shown as a small card: a picture, a title, the site.
 *
 * Making one means asking the site for the page, and an address can carry words in it. So a
 * card is never made just because the assistant wrote a link: under the influence of a mail or
 * a page it could be led to write one that tells its owner something. A page is asked for only
 * - when the owner sent the link themself, or pressed "Show preview" on it;
 * - when it stands in the report of a web task, which knows nothing private and could have
 *   opened it itself (see workers.ts). It is asked for then, whatever is said in the chat later.
 * No model reads what is kept here.
 */
export interface LinkCard {
  url: string;
  /** The site the link itself names, never the name the page gives itself. */
  site: string;
  title: string;
  /** The picture's name here, or nothing. */
  picture: string;
  video: boolean;
  /** Not asked for yet: only the address is known. */
  bare: boolean;
}

const LINK = /https?:\/\/[^\s<>"]+[^\s<>".,!?;:')\]}]/gi;
const MAX_PAGE = 3_000_000;
const MAX_PICTURE = 12_000_000;
const dir = path.join(config.dataDir, "chat");
const nameFor = (url: string) => crypto.createHash("sha256").update(url).digest("hex").slice(0, 24);
const fileOf = (name: string) => path.join(dir, `link-${name}.jpg`);
export const siteOfLink = (url: string) => new URL(url).hostname.replace(/^www\./, "");

/** The links in some words, each once, in order. */
export function linksIn(text: string): string[] {
  const found = (text.match(LINK) ?? []).flatMap((raw) => {
    try {
      return [new URL(raw).href];
    } catch {
      return [];
    }
  });
  return [...new Set(found)].filter((u) => u.length <= 2000);
}

/** The words without the links that stand on a line of their own and have a card under them. */
export const withoutLinkLines = (text: string, shown: string[]) =>
  text.split("\n").filter((l) => !/^\s*https?:\/\/\S+\s*$/i.test(l) || !shown.includes(linksIn(l)[0])).join("\n").replace(/\n{3,}/g, "\n\n").trim();

// ---- reading a page's own description of itself ----------------------------------------------

/** The attributes of the first tags of one name. A page is a stranger's: this goes through it once, whatever it holds. */
function tags(html: string, name: string, most = 400): Array<Record<string, string>> {
  const out: Array<Record<string, string>> = [];
  const low = html.toLowerCase();
  for (let at = low.indexOf(`<${name}`); at >= 0 && out.length < most; at = low.indexOf(`<${name}`, at + 1)) {
    if (!/[\s/]/.test(low[at + name.length + 1] ?? "")) continue;
    let end = at + name.length + 1;
    let quote = "";
    for (const stop = Math.min(html.length, at + 12_000); end < stop; end++) {
      const c = html[end];
      if (quote) quote = c === quote ? "" : quote;
      else if (c === '"' || c === "'") quote = c;
      else if (c === ">") break;
    }
    const attrs: Record<string, string> = {};
    for (const m of html.slice(at + name.length + 1, end).matchAll(/([a-z][a-z:_-]{0,30})\s{0,5}=\s{0,5}(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/gi)) attrs[m[1].toLowerCase()] ??= entities(m[2] ?? m[3] ?? m[4] ?? "");
    out.push(attrs);
  }
  return out;
}
const oneLine = (s: string, max: number) => s.replace(/[\u0000-\u001f\u007f​-‏‪-‮⁦-⁩]+/g, " ").replace(/\s+/g, " ").trim().slice(0, max);

export interface About {
  /** The page's address, as it gives it. */
  url: string;
  title: string;
  about: string;
  picture: string;
  video: boolean;
}
export function readPage(html: string, from = ""): About {
  const meta = new Map<string, string>();
  for (const t of tags(html, "meta")) {
    const k = (t.property ?? t.name ?? "").toLowerCase();
    if (k && t.content && !meta.has(k)) meta.set(k, t.content);
  }
  const first = (...names: string[]) => names.map((n) => meta.get(n)?.trim()).find(Boolean) ?? "";
  const address = (raw: string) => {
    try {
      const u = new URL(raw, from || undefined);
      return isBlockedUrl(u.href, false) ? "" : u.href;
    } catch {
      return "";
    }
  };
  const at = html.search(/<title[\s>]/i);
  const title = at >= 0 ? entities(html.slice(html.indexOf(">", at) + 1, at + 3000).split(/<\/title/i)[0]) : "";
  const canonical = tags(html, "link").find((t) => /\bcanonical\b/i.test(t.rel ?? ""))?.href ?? "";
  return {
    url: address(canonical || "") || address(first("og:url")),
    title: oneLine(first("og:title", "twitter:title") || title, 300),
    about: oneLine(first("og:description", "twitter:description", "description"), 2000),
    picture: address(first("og:image:secure_url", "og:image", "og:image:url", "twitter:image", "twitter:image:src")),
    video: /^video/i.test(first("og:type")) || /\/(?:reels?|shorts)\//i.test(canonical || first("og:url")) || Boolean(first("og:video", "og:video:url", "og:video:secure_url")),
  };
}

/** Whether something is a web page's own source, and that source as text, in whatever letters it was written. */
export const isPage = (bytes: Buffer) => /^(?:﻿|ï»¿)?\s*(?:<\?xml[^>]{0,200}>\s*)?(?:<!--[^]{0,2000}?-->\s*)?<(?:!doctype html|html[\s>])/i.test(bytes.subarray(0, 3000).toString("latin1"));
export function pageText(bytes: Buffer, type = ""): string {
  const named = (type + bytes.subarray(0, 4000).toString("latin1")).match(/charset\s*=\s*["']?([\w-]{2,20})/i)?.[1];
  try {
    return new TextDecoder(named || "utf-8").decode(bytes.subarray(0, MAX_PAGE));
  } catch {
    return bytes.subarray(0, MAX_PAGE).toString("utf8");
  }
}
/** What a page says, for the assistant to read: its own description, then its words. */
export const pageWords = (p: About, html: string) =>
  [p.title, p.about, fromHtml(html).map((n) => words([n]).trim()).filter(Boolean).join("\n").slice(0, 8000)].filter(Boolean).join("\n\n");

// ---- asking a site -----------------------------------------------------------------------------

/** A public name can be pointed at this computer or the home network: the address really used is the one looked at. */
export const publicOnly: typeof dns.lookup = ((host: string, o: dns.LookupAllOptions, done: (e: Error | null, a?: any, f?: number) => void) =>
  dns.lookup(host, { ...o, all: true }, (e, found) => {
    if (e) return done(e);
    if (!found.length || found.some((a) => isPrivateIp(a.address))) return done(new Error("not a public address"));
    return o.all ? done(null, found) : done(null, found[0].address, found[0].family);
  })) as any;

interface Answer {
  status: number;
  type: string;
  to?: string;
  bytes: Buffer;
}
/** One request, with nothing in it that says who is asking: no cookies, no name, no page it came from. A page is read as far as it is useful, a picture whole or not at all. */
let ask = (url: string, accept: string, max: number, whole: boolean): Promise<Answer> =>
  new Promise((resolve, reject) => {
    const req = (url.startsWith("https:") ? https : http).get(url, { lookup: publicOnly, headers: { "User-Agent": "LinkPreview/1.0", Accept: accept, "Accept-Language": "en", "Accept-Encoding": "gzip, br" }, signal: AbortSignal.timeout(12_000) }, (res) => {
      const base = { status: res.statusCode ?? 0, type: String(res.headers["content-type"] ?? ""), to: res.headers.location };
      const got: Buffer[] = [];
      let n = 0;
      const over = () => (resolve({ ...base, bytes: Buffer.concat(got) }), res.destroy());
      if (base.status !== 200) return over();
      const packed = res.headers["content-encoding"];
      const body = packed === "gzip" ? res.pipe(zlib.createGunzip()) : packed === "br" ? res.pipe(zlib.createBrotliDecompress()) : res;
      body.on("data", (c: Buffer) => {
        n += c.length;
        if (n > max) return void (whole ? (reject(new Error("too large")), res.destroy()) : over());
        got.push(c);
      });
      body.on("end", over);
      body.on("error", reject);
      res.on("error", reject);
    });
    req.on("error", reject);
  });
const asReal = ask;
/** For tests. */
export const setLinkAsk = (fn?: typeof ask) => void (ask = fn ?? asReal);

/** An address, followed to where it leads. Every step is looked at like the first. */
async function fetchFrom(url: string, accept: string, max: number, whole: boolean): Promise<Answer & { url: string }> {
  for (let hop = 0; hop < 6; hop++) {
    const why = isBlockedUrl(url, false) ?? (new URL(url).port || new URL(url).username ? "not an ordinary address" : null);
    if (why) throw new Error(why);
    const a = await ask(url, accept, max, whole);
    if (a.status >= 300 && a.status < 400 && a.to) url = new URL(a.to, url).href;
    else return { ...a, url };
  }
  throw new Error("too many redirects");
}

/** Pictures only, told by what they are: made again here as a JPEG, so what the site sent is never passed on. */
export function isPicture(b: Buffer): boolean {
  const at = (from: number, to: number) => b.subarray(from, to).toString("latin1");
  return (b[0] === 0xff && b[1] === 0xd8) || at(1, 4) === "PNG" || at(0, 4) === "GIF8" || at(8, 12) === "WEBP" || /^ftyp(?:heic|heix|mif1|msf1|avif)/.test(at(4, 12));
}
async function savePicture(url: string, name: string): Promise<boolean> {
  const a = await fetchFrom(url, "image/*", MAX_PICTURE, true);
  if (a.status !== 200 || !isPicture(a.bytes)) return false;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "link-picture-"));
  try {
    fs.writeFileSync(path.join(tmp, "p"), a.bytes, { mode: 0o600 });
    const jpeg = await toJpeg(path.join(tmp, "p"));
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(fileOf(name), jpeg, { mode: 0o600 });
    return true;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

// ---- cards --------------------------------------------------------------------------------------

/** A link that is itself a key (a sign-in, a confirmation) may work only once, and is left for the owner to open. */
const mayAsk = (url: string) => !isBlockedUrl(url, false) && hideLinkSecrets(url) === url;

async function keepCard(url: string, p: About | undefined): Promise<boolean> {
  const name = nameFor(url);
  const save = (picture: boolean) => run("INSERT OR REPLACE INTO links (url, title, picture, video, at) VALUES (?, ?, ?, ?, ?)", url, p?.title ?? "", picture ? name : "", p?.video ? 1 : 0, Date.now());
  save(false);
  // Its words are shown at once; the picture follows.
  if (p?.title) showAgain(url);
  if (p?.picture && (await savePicture(p.picture, name).catch((e) => (console.warn(`[links] no picture from ${siteOfLink(url)}: ${(e as Error).message.slice(0, 100)}`), false)))) {
    save(true);
    showAgain(url);
  }
  return Boolean(p?.title);
}

const making = new Map<string, Promise<boolean>>();
let turn: Promise<unknown>[] = [];
/** Ask the site and keep what it says. Only for a link that may be asked for: see the top of this file. Resolves to whether there is something to show. */
export function makeCard(url: string): Promise<boolean> {
  const now = making.get(url);
  if (now) return now;
  if (!mayAsk(url)) return Promise.resolve(false);
  // A few at a time: opening an old part of the chat can want many.
  const before = turn.length >= 4 ? turn[turn.length - 4] : undefined;
  const made = (async () => {
    await before;
    const a = await fetchFrom(url, "text/html,application/xhtml+xml,image/*;q=0.8", MAX_PAGE, false).catch((e) => void console.warn(`[links] ${siteOfLink(url)} could not be asked: ${(e as Error).message.slice(0, 100)}`));
    if (a?.status === 200 && isPicture(a.bytes)) return keepCard(url, { url, title: decodeURIComponent(new URL(url).pathname.split("/").pop() || "Picture").slice(0, 100), about: "", picture: url, video: false });
    return keepCard(url, a?.status === 200 && /html/i.test(a.type) ? readPage(pageText(a.bytes, a.type), a.url) : undefined);
  })()
    .catch((e) => (console.warn(`[links] no card: ${(e as Error).message.slice(0, 100)}`), false))
    .finally(() => (making.delete(url), (turn = turn.filter((p) => p !== made))));
  making.set(url, made);
  turn.push(made);
  return made;
}
/** A page handed over whole, from the owner's phone: it is not asked for again. */
export const cardFromPage = (url: string, p: About) => keepCard(url, p);
/** The links in a web task's report. */
export function cardsForReport(text: string, may: (url: string) => boolean): Promise<unknown> {
  return Promise.all(linksIn(text).filter((u) => may(u) && !get("SELECT 1 FROM links WHERE url = ?", u)).slice(0, 6).map(makeCard));
}

/** The cards under a message. One the owner sent is asked for the first time it is looked at. */
export function cardsUnder(text: string, mine: boolean): Array<LinkCard & { ask: boolean }> {
  return linksIn(text).slice(0, 8).map((url) => {
    // A site that gave nothing is asked again after a day, not each time.
    const r = get("SELECT title, picture, video FROM links WHERE url = ? AND (title != '' OR at > ?)", url, Date.now() - 86_400_000);
    if (!r && mine) void makeCard(url);
    return { url, site: siteOfLink(url), title: String(r?.title ?? ""), picture: String(r?.picture ?? ""), video: Boolean(r?.video), bare: !r?.title, ask: !r && !mine && mayAsk(url) };
  });
}
export const linkPicture = (name: string): Buffer | undefined => (/^[0-9a-f]{24}$/.test(name) && fs.existsSync(fileOf(name)) ? fs.readFileSync(fileOf(name)) : undefined);
