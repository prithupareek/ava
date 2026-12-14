import { execFile, spawn } from "node:child_process";
import net from "node:net";
import { all, get, run } from "./db";

/**
 * Logins to websites: which sites the assistant can sign in to as the owner, and the passwords
 * for them.
 *
 * A password is typed by the owner once, on their phone (see phone.ts), and from then on lives
 * in the Mac's keychain. It is read back only by code, at the moment it is typed into the page
 * of the exact site it was saved for. No model is ever given one, and none is ever written to
 * the database, the conversation or a log. The database holds only which sites there are and
 * the username for each.
 *
 * A site with a saved login is "fenced": the browser stays signed in to it, so a web task may
 * go there only as a task about that account and nothing else (see tools/browser.ts).
 */

// ---- what counts as one site ---------------------------------------------------------------

// Places where anybody can have a name of their own under a shared ending (a page host, a
// storage bucket, a company's own corner of a service). There, and on the few companies whose
// one name covers a search engine, a translator and everyone's own pages, a site is one exact
// host name and nothing wider. Everywhere else the site is the name the owner would recognise
// (example.com), so that a login at accounts.example.com fences www.example.com too.
//
// Getting this too narrow only makes a task ask to be let in again. Getting it too wide would
// let a task that is inside one account read somebody else's pages, so when in doubt: narrow.
const EXACT =
  /(^|\.)(github\.io|githubusercontent\.com|gitlab\.io|herokuapp\.com|vercel\.app|netlify\.app|pages\.dev|workers\.dev|web\.app|firebaseapp\.com|appspot\.com|googleusercontent\.com|azurewebsites\.net|windows\.net|cloudfront\.net|amazonaws\.com|blogspot\.[a-z.]+|wordpress\.com|myshopify\.com|onrender\.com|fly\.dev|glitch\.me|repl\.co|replit\.app|notion\.site|webflow\.io|wixsite\.com|squarespace\.com|substack\.com|tumblr\.com|medium\.com|ngrok\.io|ngrok-free\.app|trycloudflare\.com|ts\.net|atlassian\.net|zendesk\.com|sharepoint\.com|freshdesk\.com|salesforce\.com|force\.com|my\.site\.com|google\.[a-z.]{2,6}|youtube\.com|microsoft\.com|live\.com|office\.com|microsoftonline\.com|yahoo\.com|bing\.com|duckduckgo\.com|archive\.org)$/;
// example.co.uk, example.com.au, example.gob.mx: a short general word before a two-letter country.
const TWO_PART = /\.(co|com|org|net|gov|gob|go|ac|edu|or|ne|me|ltd|plc|sch|nom|id|mil|info|biz|asn|res|nhs|police|gv|gouv)\.[a-z]{2}$/;

/** The site an address belongs to: "accounts.example.com" and "www.example.com" are both example.com. */
export function siteOf(urlOrHost: string): string {
  let host = urlOrHost;
  try {
    host = new URL(urlOrHost).hostname;
  } catch {
    // already a host name
  }
  host = host.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (!host || net.isIP(host)) return host;
  // A name written in another alphabet is kept whole: look-alikes are not grouped with anything.
  if (EXACT.test(host) || /(^|\.)xn--/.test(host)) return host.replace(/^www\./, "");
  const parts = host.split(".");
  return parts.slice(TWO_PART.test(host) ? -3 : -2).join(".");
}

/** Where a login may be typed: an exact https address, nothing looser. */
const ORIGIN = /^https:\/\/[a-z0-9]([a-z0-9.-]*[a-z0-9])?(:\d{1,5})?$/;
export const validOrigin = (origin: string) => ORIGIN.test(origin);

// ---- where passwords are kept ----------------------------------------------------------------

interface Vault {
  get(origin: string): Promise<string | undefined>;
  set(origin: string, password: string): Promise<void>;
  remove(origin: string): Promise<void>;
}

const SERVICE = "assistant-website-login";
const SECURITY = "/usr/bin/security";

/**
 * The Mac's keychain, through macOS's own `security` tool. A password is handed to that tool
 * on its input, never as part of a command line (which other programs can see), and is stored
 * encoded so that any character survives the trip.
 */
const keychain: Vault = {
  get: (origin) =>
    new Promise((resolve, reject) => {
      execFile(SECURITY, ["find-generic-password", "-s", SERVICE, "-a", origin, "-w"], { timeout: 15_000 }, (err, stdout) => {
        if (err) return (err as any).code === 44 ? resolve(undefined) : reject(new Error("the Mac's keychain could not be read"));
        const stored = String(stdout).trim();
        resolve(stored ? Buffer.from(stored, "base64url").toString("utf8") : undefined);
      });
    }),
  set: (origin, password) =>
    new Promise((resolve, reject) => {
      const child = spawn(SECURITY, ["-i"], { stdio: ["pipe", "ignore", "ignore"] });
      const timer = setTimeout(() => child.kill(), 15_000);
      child.on("error", () => reject(new Error("the Mac's keychain could not be written to")));
      child.on("close", async () => {
        clearTimeout(timer);
        // The tool does not say whether it worked, so look.
        const now = await keychain.get(origin).catch(() => undefined);
        now === password ? resolve() : reject(new Error("the password could not be saved in the Mac's keychain"));
      });
      // Every part of this line is plain letters, digits and punctuation with no spaces or quotes.
      child.stdin.end(`add-generic-password -U -s ${SERVICE} -a ${origin} -l ${SERVICE}:${origin.replace(/^https:\/\//, "")} -w ${Buffer.from(password, "utf8").toString("base64url")}\n`);
    }),
  remove: (origin) => new Promise((resolve) => execFile(SECURITY, ["delete-generic-password", "-s", SERVICE, "-a", origin], { timeout: 15_000 }, () => resolve())),
};

let vault: Vault = keychain;
/** Tests keep passwords in memory, and never touch a real keychain. */
export const setVault = (v: Vault) => void (vault = v);

// ---- the logins ------------------------------------------------------------------------------

export interface Login {
  origin: string;
  site: string;
  username: string;
  last_used: number | null;
}

export const listLogins = (): Login[] => all("SELECT origin, site, username, last_used FROM logins ORDER BY site, origin") as Login[];
export const savedLogin = (origin: string): Login | undefined => get("SELECT origin, site, username, last_used FROM logins WHERE origin = ?", origin) as Login | undefined;

/** The site, if this address belongs to one the assistant holds a login for. */
export function fencedSite(url: string): string | undefined {
  const site = siteOf(url);
  return site && get("SELECT 1 AS x FROM logins WHERE site = ?", site) ? site : undefined;
}

/** Whether the owner had already signed in on this site before a given moment (a task's start, say). */
export const knownBefore = (site: string, at: number): boolean => Boolean(get("SELECT 1 AS x FROM logins WHERE site = ? AND created_at < ?", site, at));

export async function saveLogin(origin: string, username: string, password: string): Promise<void> {
  if (!validOrigin(origin)) throw new Error("a login can only be kept for an https site");
  if (!password || password.length > 256 || username.length > 320) throw new Error("that is not a usable username and password");
  await vault.set(origin, password);
  const now = Date.now();
  run("INSERT INTO logins (origin, site, username, created_at, last_used) VALUES (?, ?, ?, ?, ?) ON CONFLICT(origin) DO UPDATE SET username = excluded.username, last_used = excluded.last_used", origin, siteOf(origin), username, now, now);
}

/**
 * Remember who the owner signs in as on a site that has no password (a phone number or email,
 * then a code each time). Nothing goes in the keychain; a password already kept is left alone.
 */
export function saveUsername(origin: string, username: string): void {
  if (!validOrigin(origin) || !username || username.length > 320) throw new Error("that is not a usable sign-in");
  const now = Date.now();
  run("INSERT INTO logins (origin, site, username, created_at, last_used) VALUES (?, ?, ?, ?, ?) ON CONFLICT(origin) DO UPDATE SET username = excluded.username, last_used = excluded.last_used", origin, siteOf(origin), username, now, now);
}

/** The password for one exact address, or undefined when there is none (it may have been removed in Keychain Access). */
export const passwordFor = (origin: string): Promise<string | undefined> => (validOrigin(origin) && savedLogin(origin) ? vault.get(origin) : Promise.resolve(undefined));

export const usedLogin = (origin: string) => void run("UPDATE logins SET last_used = ? WHERE origin = ?", Date.now(), origin);

/** Forget the logins for a site (or one address of it). Returns what was removed. */
export async function forgetLogin(which: string): Promise<string[]> {
  const w = which.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, "");
  if (!w) return [];
  const rows = listLogins().filter((l) => l.site === w || l.origin === `https://${w}` || siteOf(w) === l.site);
  for (const l of rows) {
    await vault.remove(l.origin);
    run("DELETE FROM logins WHERE origin = ?", l.origin);
  }
  return rows.map((l) => l.origin.replace(/^https:\/\//, ""));
}

/** For the assistant to know about itself: which sites it can sign in to. Never more than names. */
export function loginsLine(): string {
  const sites = [...new Set(listLogins().map((l) => l.site))];
  return sites.length ? `on. You hold their login for: ${sites.join(", ")}` : "none saved yet";
}
