import { config } from "./config";
import { connectorTools } from "./connectors";
import { siteOf } from "./logins";
import { lookUp } from "./tools";
import { mailQueryInput, mailTool } from "./tools/brief";
import { on, textsSince } from "./tools/mac";

/**
 * Sign-in codes, read by code.
 *
 * When a site the owner has let a task sign in to sends a code by text or by email, the code is
 * found here and typed in, so the owner does not have to. No model takes part: the message is
 * read by this program, the code is pulled out by pattern, and it goes straight to the page.
 *
 * A code is taken only from a message that
 *   - arrived after this sign-in began, and
 *   - names the site it is for: a text has to carry the site's name ("Your Resy code is ...")
 *     or the standard "@site.com #123456" ending for this exact host, and an email has to come
 *     from an address at that site (the address itself, not the name shown beside it). Mail in
 *     Spam or Trash is never looked at.
 * That second rule is what stops a page from getting hold of some other service's code: a code
 * the bank texted is never typed into anything but the bank. When nothing fitting turns up in
 * a short while, the owner is asked to type the code on their phone instead.
 */

interface Incoming {
  /** Who it is from: a phone number or short code for a text, the sender's address for an email. */
  from: string;
  text: string;
  at: number;
  kind: "text" | "email";
}

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Whether a message says it is from, or for, this site. */
export function namesSite(m: Incoming, site: string, host: string): boolean {
  if (m.kind === "email") {
    // The address the mail came from: the part in <...> when a name is shown beside it. A name
    // can be anything, including something that looks like an address at the site.
    const from = m.from.toLowerCase();
    const address = from.includes("<") ? from.match(/<([^<>]*)>\s*$/)?.[1] : from.trim();
    const domain = address?.match(/^[^@\s]+@([a-z0-9.-]+)$/)?.[1];
    return Boolean(domain) && siteOf(domain!) === site;
  }
  const t = m.text.toLowerCase();
  // The standard ending for texted codes: "@example.com #123456". It binds a code to one exact host.
  if ([host, host.replace(/^www\./, "")].some((d) => new RegExp(`@${esc(d)}\\s+#`).test(t))) return true;
  // The site's own name as a word ("resy" for resy.com). Short names, and names that are words
  // every code message uses, say nothing about who sent it.
  const name = site.split(".")[0];
  return name.length >= 4 && !COMMON.test(name) && new RegExp(`(^|[^a-z0-9])${esc(name)}([^a-z0-9]|$)`).test(t);
}
const COMMON = /^(login|signin|code|codes|verify|secure|security|account|accounts|auth|pass|password|your|mail|email|text|phone|mobile|bank|online|app|apps|home|info|help|support|team|service|services|time|once|only|this|that|with|from|here|sign|access|enter|token|user|users|number)$/;

const ABOUT_A_CODE = /code|passcode|one[- ]time|otp|verif|log ?in|sign ?in|security|authenticat/i;

/** The code in a message, if it is a message about a code. */
export function codeIn(text: string): string | undefined {
  const bound = text.match(/@[\w.-]+\s+#([A-Za-z0-9]{4,10})\b/);
  if (bound) return bound[1];
  return spokenCode(text);
}

/** The code in an email: the "@site #code" ending is a thing of texts, and proves nothing in mail. */
const spokenCode = (text: string): string | undefined => {
  const about = text.search(ABOUT_A_CODE);
  if (about < 0) return undefined;
  // Letters and digits right after the word ("code: G7K2Q9").
  const mixed = text.match(/(?:code|passcode)(?:\s+is)?\s*[:\-]?\s+([A-Z0-9]{5,10})\b/);
  if (mixed && /\d/.test(mixed[1]) && /[A-Z]/.test(mixed[1])) return mixed[1];
  // Otherwise four to eight digits (sometimes written "123 456"), the run nearest the word.
  let best: { code: string; far: number } | undefined;
  for (const m of text.matchAll(/(?<![\d$€£.,:/-])(\d{3}[ -]\d{3}|\d{4,8})(?![\d:/]|[.,-]\d)/g)) {
    const far = Math.abs((m.index ?? 0) - about);
    if (!best || far < best.far) best = { code: m[1].replace(/\D/g, ""), far };
  }
  return best?.code;
};

async function recentMail(since: number): Promise<Incoming[]> {
  const tool = mailTool(await connectorTools());
  if (!tool) return [];
  const query = `-in:spam -in:trash -in:sent -in:drafts after:${Math.floor(since / 1000)}`;
  const out = await lookUp(tool, mailQueryInput(tool, query, 8), "sign-in code");
  const found: Incoming[] = [];
  if (tool.name === "gmail_search") {
    for (const block of out.split(/\n\n+/)) {
      const line = (k: string) => block.match(new RegExp(`^${k}: (.*)$`, "m"))?.[1] ?? "";
      if (line("from")) found.push({ from: line("from"), text: `${line("subject")}\n${line("snippet")}`, at: Date.parse(line("date")) || Date.now(), kind: "email" });
    }
    return found;
  }
  const walk = (v: unknown, depth = 0) => {
    if (!v || typeof v !== "object" || depth > 5) return;
    if (Array.isArray(v)) return void v.forEach((x) => walk(x, depth + 1));
    const o = v as Record<string, any>;
    if (typeof o.subject === "string" && (o.sender || o.from)) {
      const when = Number(o.messageTimestamp ?? o.internalDate) || Date.parse(String(o.messageTimestamp ?? o.date ?? "")) || Date.now();
      return void found.push({ from: String(o.sender ?? o.from), text: `${o.subject}\n${String(o.preview?.body ?? o.snippet ?? o.messageText ?? "").slice(0, 2000)}`, at: when, kind: "email" });
    }
    for (const x of Object.values(o)) walk(x, depth + 1);
  };
  const start = out.indexOf("{");
  if (start >= 0) walk(JSON.parse(out.slice(start, out.lastIndexOf("}") + 1)));
  return found;
}

async function arrived(since: number, withMail: boolean): Promise<Incoming[]> {
  const out: Incoming[] = [];
  if (on("messages")) {
    try {
      for (const t of textsSince(since, 15)) out.push({ from: t.who, text: t.text, at: t.at, kind: "text" });
    } catch {
      // texts cannot be read right now
    }
  }
  if (withMail) out.push(...(await recentMail(since).catch(() => [])));
  return out;
}

let source = arrived;
let patience = 30_000;
/** Tests stand in for the owner's texts and mail, and do not wait. */
export const setCodeSource = (fn: typeof arrived, waitMs = 0) => void ((source = fn), (patience = waitMs));

/**
 * Wait a short while for a code this site has sent, and return it. Undefined when the owner
 * has switched this off, or nothing that fits arrives in time.
 */
export async function awaitCode(o: { site: string; host: string; since: number; signal?: AbortSignal }): Promise<{ code: string; by: "text" | "email" } | undefined> {
  if (!config.autoCodes) return undefined;
  const end = Date.now() + patience;
  for (let round = 0; ; round++) {
    // Texts are looked at every couple of seconds; mail, which costs a request, less often.
    const got = (await source(o.since, round % 3 === 0)).filter((m) => m.at >= o.since && namesSite(m, o.site, o.host)).sort((a, b) => b.at - a.at);
    for (const m of got) {
      const code = m.kind === "email" ? spokenCode(m.text) : codeIn(m.text);
      if (code) return { code, by: m.kind };
    }
    if (o.signal?.aborted || Date.now() >= end) return undefined;
    await new Promise((r) => setTimeout(r, 2500));
  }
}
