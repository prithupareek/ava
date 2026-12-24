import { justWoke } from "./llm";
import { spawn } from "node:child_process";
import dns from "node:dns";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { config, formatTime, today, voiceEnabled } from "./config";
import { mailStopped } from "./accounts";
import { all, db, get } from "./db";
import { firstLine } from "./tools/types";
import { incident } from "./feedback";
import { notify } from "./notify";
import { EXTENSION_CURRENT, extensionBehind, extensionDownFor, extensionOutdated, extensionUnprotected, extensionVersion } from "./tools/extension";

/**
 * Keeping itself running, and saying so when something it depends on is not.
 *
 * Every few minutes each thing the assistant needs is looked at: room on the disk, the Claude
 * sign-in, the browser extension, the public address phone calls arrive on, the WhatsApp
 * bridge. A problem is texted to the owner once, in plain words with what to do about it, and
 * again only if it is still there half a day later. /status shows the same list on request.
 */

const PHONE_TRIES = 3;
const PHONE_RETRY_MS = 20_000;

/**
 * Whether this Mac has a connection at all: can it find a well-known name. Asked before anything
 * else is blamed, so a minute without wifi is not reported as a broken phone line.
 */
let online = () => (process.env.NODE_TEST_CONTEXT ? Promise.resolve(true) : dns.promises.lookup("apple.com").then(() => true, () => false));
/** Tests say whether there is a connection. */
export const setOnlineCheck = (fn: () => Promise<boolean>) => void (online = fn);
/** A gap in the connection shorter than this is not worth a message. */
const OFFLINE_WORTH_SAYING_MS = 5 * 60_000;

export interface Check {
  name: string;
  ok: boolean;
  /** One line: how it is, or what is wrong and what to do. */
  detail: string;
  /** Worth interrupting the owner for when it fails. */
  warn?: boolean;
}

const GB = 1024 ** 3;
const LOW_DISK_GB = 3;

/** The model layer reports the last time a run worked and the last sign-in failure. */
let lastModelOk = 0;
let lastAuthError = "";
/** Whether the model has answered since then. */
export const modelWorkedSince = (at: number) => lastModelOk > at;
export const modelWorked = (at = Date.now()) => void ((lastModelOk = at), (lastAuthError = ""));
export const modelAuthFailed = (message: string) => void (lastAuthError = message.split("\n")[0].slice(0, 200));

const reachable = (port: number, host = "127.0.0.1", ms = 1500) =>
  new Promise<boolean>((resolve) => {
    const s = net.connect({ port, host });
    const done = (ok: boolean) => (s.destroy(), resolve(ok));
    s.setTimeout(ms, () => done(false));
    s.once("connect", () => done(true));
    s.once("error", () => done(false));
  });

/** The WhatsApp bridge (a separate program the owner starts) listens here when it is running. */
const WHATSAPP_BRIDGE_PORT = Number(process.env.WHATSAPP_BRIDGE_PORT ?? 8080);
const usesWhatsApp = () => {
  try {
    return /whatsapp/i.test(fs.readFileSync(config.mcpConfigPath, "utf8"));
  } catch {
    return false;
  }
};

/** What `pmset -g batt` says, as whether the Mac is running on its battery and how full that is. */
export function parsePower(text: string): { onBattery: boolean; percent: number } | undefined {
  const percent = text.match(/InternalBattery[^\n]*?(\d{1,3})%/);
  if (!percent) return undefined; // no battery (a desktop), or words we do not know: nothing to say
  return { onBattery: /drawing from 'Battery Power'/i.test(text), percent: Number(percent[1]) };
}
const LOW_BATTERY = 20;
let powerReader = () =>
  new Promise<string>((resolve) => {
    if (process.platform !== "darwin" || process.env.NODE_TEST_CONTEXT) return resolve("");
    let out = "";
    const child = spawn("pmset", ["-g", "batt"], { stdio: ["ignore", "pipe", "ignore"] });
    const timer = setTimeout(() => child.kill(), 5000);
    child.stdout.on("data", (d) => (out += d));
    child.on("error", () => (clearTimeout(timer), resolve("")));
    child.on("close", () => (clearTimeout(timer), resolve(out)));
  });
/** Tests say what the power reading is. */
export const setPowerReader = (fn: () => Promise<string>) => void (powerReader = fn);

export async function checks(): Promise<Check[]> {
  const out: Check[] = [];

  // A Mac left unplugged sleeps when its battery runs out, and everything stops with it.
  const power = parsePower(await powerReader().catch(() => ""));
  if (power) {
    const low = power.onBattery && power.percent <= LOW_BATTERY;
    out.push({ name: "Power", ok: !low, warn: true, detail: low ? `This Mac is unplugged and its battery is at ${power.percent}%. When it runs out the Mac sleeps and I stop: no reminders, no calls, no replies until it is plugged in again.` : power.onBattery ? `on battery, ${power.percent}%` : `plugged in, ${power.percent}%` });
  }

  try {
    const st = fs.statfsSync(config.dataDir);
    const free = (Number(st.bavail) * Number(st.bsize)) / GB;
    out.push({ name: "Disk space", ok: free >= LOW_DISK_GB, warn: true, detail: free >= LOW_DISK_GB ? `${free.toFixed(0)} GB free` : `Only ${free.toFixed(1)} GB free on this Mac. When it runs out I stop working entirely (I can't even stay signed in). Free some space soon.` });
  } catch {
    // no statfs on this platform: nothing to say
  }

  out.push(
    lastAuthError
      ? { name: "Claude sign-in", ok: false, warn: true, detail: `My Claude sign-in on this Mac isn't working (${lastAuthError}). In a terminal, run \`claude\` and sign in again.` }
      : { name: "Claude sign-in", ok: true, detail: lastModelOk ? `working (last reply ${formatTime(lastModelOk)})` : "not used yet since starting" },
  );

  const down = extensionDownFor();
  out.push(
    down === 0 && extensionOutdated()
      ? { name: "Browser", ok: false, warn: true, detail: "Chrome is running an older copy of my extension, so some web steps (clicking on game boards and maps, screenshots) won't work. In the Chrome profile I use, open chrome://extensions and press the reload button on \"Assistant bridge\"." }
      : down === 0 && extensionUnprotected()
      ? { name: "Browser", ok: false, warn: true, detail: "The browser's block on local addresses did not install, so browsing is off until the extension is reloaded or fixed. In the Chrome profile I use, open chrome://extensions and press the reload button on \"Assistant bridge\". If this comes back after that, the extension itself needs fixing: the reason is in my log, on the line that starts \"[browser] the extension's block on local addresses did NOT install\"." }
      : down === 0 && extensionBehind()
      ? { name: "Browser", ok: false, warn: true, detail: `Chrome is running an older copy of my extension (${extensionVersion() || "unknown"}; the one on this Mac is ${EXTENSION_CURRENT}). Browsing still works as before, but the newer protections are off until it is reloaded. In the Chrome profile I use, open chrome://extensions and press the reload button on "Assistant bridge".` }
      : down === 0
      ? { name: "Browser", ok: true, detail: "the Chrome extension is connected" }
      : { name: "Browser", ok: false, warn: down !== Infinity && down > 15 * 60_000, detail: down === Infinity ? "The Chrome extension has not connected since I started. Open the Chrome profile it is installed in if you want web tasks." : `The Chrome extension has been disconnected for ${Math.round(down / 60_000)} min, so I can't do web tasks. Open the Chrome profile it is installed in.` },
  );

  // With no connection at all, nothing that goes out over it can be judged: the one thing wrong
  // is the connection, and it is said as that. Never interrupted for here; see look().
  let connected = await online().catch(() => true);
  // A Mac that has just woken has no network for a moment: the phone line is not judged until it has settled.
  if (voiceEnabled() && connected && !justWoke()) {
    let ok = false;
    let why = "";
    // One slow answer is not an outage: the round trip out to the internet and back varies, and a
    // Mac that has just woken has no network for a few seconds. Three tries, spread over a minute.
    for (let attempt = 0; attempt < PHONE_TRIES && !ok && connected; attempt++) {
      if (attempt) await new Promise((r) => setTimeout(r, PHONE_RETRY_MS));
      try {
        const r = await fetch(`${config.publicUrl}/health`, { signal: AbortSignal.timeout(12_000) });
        ok = r.ok && (await r.text()).trim() === "ok";
        if (!ok) why = `it answered ${r.status}`;
      } catch (e) {
        why = firstLine(e);
        // The connection may have gone while this was being tried.
        connected = await online().catch(() => true);
      }
    }
    if (connected) out.push({ name: "Phone line", ok, warn: true, detail: ok ? `calls reach me at ${config.publicUrl}` : `Phone calls may not be reaching me: ${PHONE_TRIES} tries at my public address (${config.publicUrl}) over about a minute all failed (${why}). If the Mac was asleep or its lid was closed, calls cannot get through until it is awake, and this clears by itself. Otherwise npm start on the Mac normally brings the address back; if calls still fail, stop npm start and run it again.` });
  }

  out.push({ name: "Internet", ok: connected, detail: connected ? "connected" : "This Mac has no internet right now, so nothing can reach me and I can reach nothing: no messages, no calls, no web tasks. It clears by itself when the connection is back." });

  if (usesWhatsApp()) {
    const ok = await reachable(WHATSAPP_BRIDGE_PORT);
    out.push({ name: "WhatsApp", ok, warn: true, detail: ok ? "the bridge is running" : "The WhatsApp bridge isn't running, so I can't read or send WhatsApp messages. npm start on the Mac starts it and brings it back if it stops; if it stays down, look at the lines marked [whatsapp] in that terminal (it may need its QR code scanned again)." });
  }

  const mail = await mailStopped().catch(() => undefined);
  if (mail) out.push({ name: "Mail app", ok: false, warn: true, detail: `Mail is closed on your Mac, so nothing from ${mail.names.join(", ")} has reached me since ${formatTime(mail.since)}. Open your board, tap my name at the bottom and then "Keep Mail open", and I'll see to it from now on; or open Mail yourself.` });

  // Each task has its own time budget; waiting on the owner's answer can add up to half an hour.
  const stuck = all("SELECT id, title FROM workers WHERE status = 'running' AND created_at + (COALESCE(minutes, ?) + 45) * 60000 < ?", config.workerMinutes, Date.now());
  if (stuck.length) out.push({ name: "Background tasks", ok: false, detail: `${stuck.length} task(s) have been running longer than they should: ${stuck.map((w) => w.title).join("; ")}` });

  return out;
}

export async function statusReport(): Promise<string> {
  const list = await checks();
  const up = Math.round(process.uptime() / 60);
  const lines = list.map((c) => `${c.ok ? "OK " : "!! "} ${c.name}: ${c.detail}`);
  const tasks = Number(get("SELECT COUNT(*) AS n FROM tasks WHERE enabled = 1")?.n ?? 0);
  const running = Number(get("SELECT COUNT(*) AS n FROM workers WHERE status = 'running'")?.n ?? 0);
  const watches = Number(get("SELECT COUNT(*) AS n FROM watches WHERE enabled = 1")?.n ?? 0);
  lines.push("", `Up ${up >= 120 ? `${Math.round(up / 60)} hours` : `${up} min`} (${process.arch}). ${tasks} scheduled, ${running} background task${running === 1 ? "" : "s"} running, ${watches} watch${watches === 1 ? "" : "es"}.`);
  return lines.join("\n");
}

const WARN_AGAIN_MS = 12 * 3600_000;
/** Each problem being warned about: when it was first seen this time round, and whether the owner actually got the warning. */
const warned = new Map<string, { at: number; told: boolean }>();
/** When the Mac was first seen without a connection, while it still has none. */
let offlineSince = 0;
let lookAgain: NodeJS.Timeout | undefined;

/**
 * One round of checks, and a message about anything newly wrong. A warning that could not be
 * delivered is not handed to anything to send later, when it may no longer be true: the next
 * round looks again and says it then if it still holds. "Sorted" is said only for a problem the
 * owner was actually told about.
 */
export async function look(now = Date.now()) {
  const list = await checks().catch(() => [] as Check[]);
  const net = list.find((c) => c.name === "Internet");
  if (net && !net.ok) {
    if (!offlineSince) console.log("[health] this Mac has no internet at the moment");
    offlineSince ||= now;
    // Looked at again every minute, so how long it lasted is known when it comes back.
    clearTimeout(lookAgain);
    lookAgain = setTimeout(() => void look(), 60_000);
    lookAgain.unref();
  } else if (net && offlineSince) {
    const minutes = Math.round((now - offlineSince) / 60_000);
    const long = now - offlineSince > OFFLINE_WORTH_SAYING_MS;
    offlineSince = 0;
    clearTimeout(lookAgain);
    console.log(`[health] this Mac had no internet for ${long ? `about ${minutes} minutes` : "a moment"}; it is back`);
    if (long) {
      incident("health", `Internet: no connection for about ${minutes} minutes`);
      await notify(`This Mac had no internet for about ${minutes} minutes, so in that time nothing could reach me and I could do nothing: messages, calls and reminders due then may be late or missing. It is back now.`, { retry: false });
    }
  }
  for (const c of list) {
    const had = warned.get(c.name);
    if (c.ok) {
      warned.delete(c.name);
      if (had?.told && c.warn) await notify(`Sorted: ${c.name.toLowerCase()} is working again.`);
      continue;
    }
    if (!c.warn) continue;
    if (had && (had.told || offlineSince) && now - had.at < WARN_AGAIN_MS) continue;
    if (!had || now - had.at >= WARN_AGAIN_MS) incident("health", `${c.name}: ${c.detail}`);
    const entry = { at: had && now - had.at < WARN_AGAIN_MS ? had.at : now, told: false };
    warned.set(c.name, entry);
    // With no connection the message cannot go, so it is not tried.
    entry.told = offlineSince ? false : await notify(c.detail, { retry: false });
  }
}

// ---- backups ---------------------------------------------------------------------------

/** One copy of the database a day, the last seven kept. Everything the assistant knows is in it. */
export function backup(): string | undefined {
  const dir = path.join(config.dataDir, "backups");
  const day = today();
  const file = path.join(dir, `assistant-${day}.db`);
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (fs.existsSync(file)) return undefined;
    db.exec(`VACUUM INTO '${file.replace(/'/g, "''")}'`);
    fs.chmodSync(file, 0o600);
    for (const old of fs.readdirSync(dir).filter((f) => /^assistant-\d{4}-\d\d-\d\d\.db$/.test(f)).sort().slice(0, -7)) fs.unlinkSync(path.join(dir, old));
    return file;
  } catch (e) {
    console.error("[backup] failed:", (e as Error).message);
    incident("backup failed", (e as Error).message);
    return undefined;
  }
}

// ---- staying awake ---------------------------------------------------------------------

/** While the assistant runs, the Mac does not go to sleep on its own (the screen still can). */
function stayAwake() {
  if (process.platform !== "darwin" || process.env.KEEP_AWAKE === "off") return;
  try {
    const child = spawn("caffeinate", ["-i", "-w", String(process.pid)], { stdio: "ignore", detached: false });
    child.on("error", () => {});
    child.unref();
  } catch {
    // no caffeinate: the Mac's own sleep settings apply
  }
}

export function startHealth() {
  stayAwake();
  const made = backup();
  if (made) console.log(`[backup] saved ${path.basename(made)}`);
  // The first look waits until everything has had time to connect.
  setTimeout(() => void look(), 3 * 60_000).unref();
  setInterval(() => void look(), 10 * 60_000).unref();
  setInterval(() => backup(), 3600_000).unref();
  console.log(`[health] watching disk space, sign-in, browser${voiceEnabled() ? ", phone line" : ""}${usesWhatsApp() ? ", WhatsApp" : ""}; host ${os.hostname().split(".")[0]}`);
}
