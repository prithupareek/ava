import { execFile } from "node:child_process";
import fs from "node:fs";
import { formatTime } from "./config";
import { connectedServices } from "./connectors";
import { kv, setKv } from "./db";
import { leftOut } from "./calendars";
import { notify } from "./notify";
import { calendarNames, on } from "./tools/mac";
import { indexFile, mailAccounts } from "./tools/mail";
import { whatsappOn } from "./whatsapp";

/**
 * Every account the assistant can see, found by looking and not from a list somebody has to
 * keep: the mail and calendar accounts signed in on this Mac, the message apps, and the
 * connected services. One added in the Mac's settings is followed from then on and mentioned
 * once. One that has stopped bringing anything in is said to have stopped, so that silence is
 * never taken for "no mail".
 */
export interface Account {
  name: string;
  /** How it is read, or what is wrong. */
  detail: string;
  ok: boolean;
}

let mailOpen: { at: number; is: boolean } | undefined;
let look = () => new Promise<boolean>((ok) => execFile("/usr/bin/pgrep", ["-x", "Mail"], (e) => ok(!e)));
let launch = () => new Promise<boolean>((ok) => execFile("/usr/bin/open", ["-g", "-j", "-a", "Mail"], { timeout: 20_000 }, (e) => ok(!e)));
/** Tests stand in for the Mail app. */
export const setMailApp = (o?: { running: () => Promise<boolean>; open: () => Promise<boolean> }) => {
  mailOpen = undefined;
  if (o) [look, launch] = [o.running, o.open];
};
async function mailRunning(now = Date.now()): Promise<boolean> {
  if (!mailOpen || now - mailOpen.at > 30_000) mailOpen = { at: now, is: await look() };
  return mailOpen.is;
}
/** When the Mail app last wrote anything down: nothing has come in through it since. */
function mailLastWrote(): number {
  const f = indexFile();
  return Math.max(...[f, `${f}-wal`].map((x) => (fs.existsSync(x) ? fs.statSync(x).mtimeMs : 0)));
}

export const mailKeptOpen = () => kv("keep_mail_open") === "yes";
/** The owner said to keep the Mail app open in the background, or to stop. */
export async function keepMailOpen(yes: boolean): Promise<void> {
  setKv("keep_mail_open", yes ? "yes" : "no");
  if (yes) await tendMail();
}
/** Open it again, hidden and without coming to the front, when they have asked for that and it is not running. */
async function tendMail(now = Date.now()): Promise<void> {
  if (!on("mail") || !mailKeptOpen() || (await mailRunning(now))) return;
  console.log(`[accounts] the Mail app was not running; opening it in the background: ${(await launch()) ? "done" : "it would not open"}`);
  mailOpen = undefined;
}

/** The accounts that only come in while the Mail app is open, when it is not. */
export async function mailStopped(now = Date.now()): Promise<{ names: string[]; since: number } | undefined> {
  if (!on("mail") || (await mailRunning(now))) return undefined;
  const connected = (kv("connected_mail") ?? "").toLowerCase();
  const names = mailAccounts().filter((a) => a.address.toLowerCase() !== connected).map((a) => a.name || a.address);
  // Closed a moment ago is not worth a word: it may be on its way back.
  const since = mailLastWrote();
  return names.length && now - since > 20 * 60_000 ? { names, since } : undefined;
}

export async function accountsSeen(now = Date.now()): Promise<Account[]> {
  const out: Account[] = [];
  const services = connectedServices();
  const connected = (kv("connected_mail") ?? "").toLowerCase();
  let macs: ReturnType<typeof mailAccounts> = [];
  try {
    macs = on("mail") ? mailAccounts() : [];
  } catch {
    out.push({ name: "Mail on this Mac", detail: "can't be read just now", ok: false });
  }
  const open = macs.length ? await mailRunning(now) : true;
  if (connected && !macs.some((a) => a.address.toLowerCase() === connected)) out.push({ name: connected, detail: "mail, read directly", ok: true });
  for (const a of macs) {
    const direct = a.address.toLowerCase() === connected;
    out.push({ name: [a.name, a.address].filter(Boolean).join(", "), detail: direct ? "mail, read directly" : open ? "mail, through the Mail app" : `mail has stopped: the Mail app is closed, and nothing has come in since ${formatTime(mailLastWrote())}`, ok: direct || open });
  }
  if (on("messages")) out.push({ name: "Messages", detail: "iMessage and texts", ok: true });
  if (whatsappOn()) out.push({ name: "WhatsApp", detail: "chats and groups", ok: true });
  try {
    const cals = on("calendar") ? calendarNames().length : 0;
    const skip = leftOut();
    if (cals || services.includes("googlecalendar")) out.push({ name: "Calendars", detail: `${cals ? `all ${cals} on this Mac` : ""}${services.includes("googlecalendar") ? `${cals ? ", and " : ""}Google` : ""}${skip.length ? `. Left out: ${skip.join(", ")}` : ""}`, ok: true });
  } catch {
    out.push({ name: "Calendars", detail: "can't be read just now", ok: false });
  }
  const rest = services.filter((s) => !/^(gmail|googlecalendar|whatsapp)$/.test(s));
  if (rest.length) out.push({ name: "Connected services", detail: rest.map((s) => (s === "googledrive" ? "Google Drive" : `${s[0].toUpperCase()}${s.slice(1)}`)).join(", "), ok: true });
  return out;
}

/** Every few minutes: the Mail app is kept open if they asked for that, and an account that is new on this Mac is mentioned, once. */
export async function accountsTick(now = Date.now()): Promise<void> {
  await tendMail(now);
  if (!on("mail")) return;
  const here = mailAccounts();
  const before = kv("accounts_known");
  const known = new Set<string>(before ? JSON.parse(before) : []);
  const fresh = here.filter((a) => !known.has(a.id));
  if (!fresh.length) return;
  setKv("accounts_known", JSON.stringify([...known, ...fresh.map((a) => a.id)]));
  // The first look only takes stock.
  if (before) await notify(`${fresh.map((a) => a.name || a.address).join(" and ")} ${fresh.length === 1 ? "is a new mail account" : "are new mail accounts"} on your Mac. I'm following ${fresh.length === 1 ? "it" : "them"} from now on; there is nothing to set up.`, { quiet: true });
}
