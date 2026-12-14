import fs from "node:fs";
import path from "node:path";
import util from "node:util";
import { config } from "./config";

/**
 * Keeps a copy of everything the assistant prints, in data/logs/<date>.log, so that what
 * happened on a call or in a task can be looked at afterwards. The detail of phone calls
 * (what was heard, how long each step took) always goes to the file, and to the terminal only
 * when VOICE_DEBUG is set. Files older than two weeks are removed. The logs hold what was said
 * on calls, so they stay in data/, which is private to this computer and never committed.
 */

const dir = path.join(config.dataDir, "logs");
const KEEP_DAYS = 14;
let on = false;

/**
 * Secrets never reach the log file or the terminal. An error from a failed request can carry the
 * address it was sent to, and Telegram's address has the bot's token in it; so every line is
 * cleaned of anything shaped like a bot token, of bearer tokens and of the secrets this program
 * was itself started with, whoever wrote the line.
 */
const SECRET_KEYS = /TOKEN|SECRET|API_KEY|PASSWORD|AUTH/;
const ownSecrets = () => Object.entries(process.env).filter(([k, v]) => SECRET_KEYS.test(k) && v && v.trim().length >= 12).map(([, v]) => v!.trim());
let secrets: string[] | undefined;
/** The owner's own number and addresses, which a start-up line or an error can repeat: the log does not need them. */
let contacts: Array<[RegExp, string]> | undefined;
const literal = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
function ownContacts(): Array<[RegExp, string]> {
  const out: Array<[RegExp, string]> = [];
  for (const mail of (process.env.OWNER_EMAIL ?? "").split(",").map((e) => e.trim()).filter((e) => e.includes("@"))) out.push([new RegExp(literal(mail), "gi"), "[their email]"]);
  for (const key of ["OWNER_PHONE_NUMBER", "TWILIO_PHONE_NUMBER"]) {
    const digits = (process.env[key] ?? "").replace(/\D/g, "");
    // The number however it is written: with or without the country code, with spaces, dots, dashes or brackets between the digits.
    if (digits.length >= 10) out.push([new RegExp(`\\+?(?:${literal(digits.slice(0, -10))}[\\s.-]?)?\\(?${digits.slice(-10).split("").map(literal).join("[\\s().-]{0,2}")}`, "g"), key === "OWNER_PHONE_NUMBER" ? "[their number]" : "[the assistant's number]"]);
  }
  return out;
}
export function scrub(text: string): string {
  secrets ??= ownSecrets();
  contacts ??= ownContacts();
  let out = text
    // A bot token whole, or cut short by whatever quoted it when it follows "bot", with its colon written plainly or as it is in a web address.
    .replace(/\b(bot)?\d{6,12}(?::|%3A)[A-Za-z0-9_-]{30,}/gi, (_m, bot) => `${bot ?? ""}[token]`)
    .replace(/\bbot\d{6,12}(?::|%3A)[A-Za-z0-9_-]{4,}/gi, "bot[token]")
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{12,}/gi, "$1 [token]");
  for (const s of secrets) {
    if (out.includes(s)) out = out.split(s).join("[secret]");
    // The same secret as a web address carries it, and one cut short by an error message: its opening is enough to know it by.
    const enc = encodeURIComponent(s);
    if (enc !== s && out.includes(enc)) out = out.split(enc).join("[secret]");
    if (s.length >= 20 && out.includes(s.slice(0, 12))) out = out.replace(new RegExp(`${literal(s.slice(0, 12))}[A-Za-z0-9._~+/=%-]*`, "g"), "[secret]");
  }
  // The PIN for calling in, where a line is about keys pressed or digits heard.
  const pin = (process.env.VOICE_PIN ?? "").trim();
  if (/^\d{4,8}$/.test(pin) && /pin|dtmf|digit|keyed|keypad|pressed/i.test(out)) out = out.replace(new RegExp(`(?<!\\d)${pin.split("").join("[\\s,-]{0,2}")}(?!\\d)`, "g"), "[pin]");
  for (const [re, as] of contacts) out = out.replace(re, as);
  return out;
}
/** Tests change the environment after this file is loaded. */
export const forgetSecrets = () => void ((secrets = undefined), (contacts = undefined));

const stamp = () => new Date().toLocaleString("sv-SE", { timeZone: config.timezone });
function write(level: string, args: unknown[]) {
  if (!on) return;
  try {
    fs.appendFileSync(path.join(dir, `${stamp().slice(0, 10)}.log`), `${stamp().slice(11)} ${level}${scrub(util.format(...args))}\n`, { mode: 0o600 });
  } catch {
    // a full disk must not take the assistant down
  }
}

// A log is named for its day, so three days from its start is at least two full days after the last thing in it.
const SPEECH_DAYS = 3;
/** The lines that can hold a caller's words: the detail kept about each thing heard on a call. */
const SPEECH_LINE = /\[voice debug\]/;
/** Take the words of a call out of an old log, leaving that the line was there. Done once per file. */
function forgetSpeech(file: string) {
  try {
    const text = fs.readFileSync(file, "utf8");
    if (!SPEECH_LINE.test(text)) return;
    fs.writeFileSync(file, text.split("\n").map((l) => (SPEECH_LINE.test(l) ? `${l.slice(0, 8)} [what was heard on a call, removed after two days]` : l)).join("\n"), { mode: 0o600 });
  } catch {
    // an old log that cannot be rewritten is removed by age in the end
  }
}

/** Start copying the terminal output to the day's log file. */
export function startLog() {
  try {
    fs.mkdirSync(dir, { recursive: true });
    for (const f of fs.readdirSync(dir)) {
      if (!/^\d{4}-\d{2}-\d{2}\.log$/.test(f)) continue;
      const file = path.join(dir, f);
      const age = Date.now() - Date.parse(f.slice(0, 10));
      if (age > KEEP_DAYS * 86_400_000) {
        fs.rmSync(file);
        continue;
      }
      // Only the owner may read a log, whatever it was created as.
      fs.chmodSync(file, 0o600);
      // What was heard on a call is kept word for word for two days, to find out why something was misheard, and then taken out.
      if (age > SPEECH_DAYS * 86_400_000) forgetSpeech(file);
    }
  } catch {
    return;
  }
  // What launchd keeps of the terminal (when the assistant starts at login) is not dated, so it
  // is never removed by age: it is kept private, and emptied once it has grown large.
  try {
    const kept = path.join(dir, "launchd.log");
    fs.chmodSync(kept, 0o600);
    if (fs.statSync(kept).size > 5_000_000) fs.truncateSync(kept, 0);
  } catch {
    // there is none when the assistant is started by hand
  }
  on = true;
  for (const [name, level] of [["log", ""], ["warn", "WARN "], ["error", "ERROR "]] as const) {
    const original = console[name].bind(console);
    console[name] = (...args: unknown[]) => {
      write(level, args);
      // The terminal is scrolled back through and copied from, so it gets the same cleaning.
      original(scrub(util.format(...args)));
    };
  }
  write("", ["---- started ----"]);
}

/** Detail that is always kept in the log file, and shown in the terminal only when asked for. */
export function trace(line: string) {
  if (process.env.VOICE_DEBUG) console.log(scrub(line));
  else write("", [line]);
}
