// One command for everything the assistant needs to be running:
//
//   npm start          the WhatsApp bridge, the tunnel that phone calls come in through, and the
//                      assistant itself, in this terminal. Ctrl+C stops all three.
//   npm run restart    from any terminal: restart the assistant only (after a change to its
//                      code or to .env). The tunnel and the bridge stay up, so the address
//                      phone calls arrive on does not change.
//
// Phone calls come in through Tailscale when this Mac has joined it (a fixed address), and
// otherwise through a Cloudflare tunnel, whose address is new every time it starts. Either
// way the address is handed to the assistant as PUBLIC_URL, which then points the phone number
// at it, so PUBLIC_URL in .env never has to be edited by hand. If the tunnel or the bridge stops it is
// started again, and the assistant is restarted when the tunnel's address changes.
//
// It also runs Tailscale, the private network the owner's phone uses to reach the page where
// they type a website's password (see src/phone.ts), when Tailscale is installed.
//
// Settings, all optional (in .env): TAILSCALE=off; TUNNEL=off to run no tunnel and use PUBLIC_URL as written
// (for a fixed address of your own); WHATSAPP_BRIDGE=off; WHATSAPP_BRIDGE_DIR for where the
// bridge lives, when it is not next to the server listed in mcp.json.
import { execFile, execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
process.chdir(root);

// Read, never loaded into this program's own environment: the tunnel and the bridge are
// started from here and have no business holding the assistant's keys.
let fileEnv = {};
try {
  fileEnv = dotenv.parse(fs.readFileSync(".env"));
} catch {
  // no .env yet
}
const setting = (k) => String(process.env[k] ?? fileEnv[k] ?? "").trim();
const off = (k) => /^(off|false|0|no)$/i.test(setting(k));

const dataDir = path.resolve(root, setting("DATA_DIR") || "data");
const pidFile = path.join(dataDir, "start.pid");
const port = Number(setting("PORT") || 3000);
const extensionPort = Number(setting("EXTENSION_PORT") || 3791);
const bridgePort = Number(setting("WHATSAPP_BRIDGE_PORT") || 8080);

const say = (line) => console.log(`[start] ${line}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const listening = (p) =>
  new Promise((resolve) => {
    const s = net.connect({ port: p, host: "127.0.0.1" });
    const done = (ok) => (s.destroy(), resolve(ok));
    s.setTimeout(1000, () => done(false));
    s.once("connect", () => done(true));
    s.once("error", () => done(false));
  });
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
/** A number left in the pid file by an earlier run may by now belong to some other program: only this one counts. */
const isSupervisor = (pid) => {
  try {
    return /supervisor\.mjs/.test(execFileSync("/bin/ps", ["-p", String(pid), "-o", "command="], { encoding: "utf8", timeout: 5000 }));
  } catch {
    return false;
  }
};
const running = () => {
  const pid = Number(fs.existsSync(pidFile) ? fs.readFileSync(pidFile, "utf8").trim() : 0);
  return pid && pid !== process.pid && alive(pid) && isSupervisor(pid) ? pid : 0;
};

// ---- npm run restart ---------------------------------------------------------------------

if (process.argv[2] === "restart") {
  const pid = running();
  if (!pid) {
    console.error("Nothing to restart: npm start is not running. Start everything with npm start.");
    process.exit(1);
  }
  // Not in the middle of something: a restart drops a reply being written, a call, and the buttons
  // of any card that is waiting. The assistant says what it is doing in a small file; this waits
  // until that is nothing, saying why, for a quarter of an hour at most. "--now" does not wait.
  if (!process.argv.includes("--now")) {
    const busy = () => {
      try {
        const s = JSON.parse(fs.readFileSync(path.join(dataDir, "busy.json"), "utf8"));
        return Date.now() - Number(s.at) < 10_000 && Array.isArray(s.why) ? s.why.map(String) : [];
      } catch {
        return []; // not running, or an older copy that does not say: nothing to wait for
      }
    };
    let said = "";
    for (const end = Date.now() + 15 * 60_000; ; await sleep(2000)) {
      const why = busy();
      if (!why.length) break;
      if (Date.now() > end) {
        console.error(`Not restarted: after 15 minutes it is still busy (${why.join("; ")}). Try again later, or restart regardless with: npm run restart -- --now`);
        process.exit(2);
      }
      if (why.join("; ") !== said) console.log(`Waiting to restart: ${(said = why.join("; "))}. (To restart regardless: npm run restart -- --now)`);
    }
  }
  process.kill(pid, "SIGUSR2");
  console.log("Restarting the assistant (the tunnel and the WhatsApp bridge stay up)...");
  // It is back once it is listening for its browser extension again.
  const until = async (want, ms) => {
    for (const end = Date.now() + ms; Date.now() < end; await sleep(300)) if ((await listening(extensionPort)) === want) return true;
    return false;
  };
  await until(false, 15_000);
  if (await until(true, 90_000)) console.log("It is back up.");
  else {
    console.error("It has not come back up after 90 seconds. Look at the terminal running npm start for the error.");
    process.exit(1);
  }
  process.exit(0);
}

// ---- npm start ---------------------------------------------------------------------------

if (running()) {
  console.error(`npm start is already running (process ${running()}). To restart the assistant after a change: npm run restart`);
  process.exit(1);
}
if (await listening(extensionPort)) {
  console.error(`The assistant is already running somewhere else (something is listening on port ${extensionPort}). Stop that copy first (Ctrl+C in its terminal), then run npm start again.`);
  process.exit(1);
}
fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
fs.writeFileSync(pidFile, String(process.pid), { mode: 0o600 });

let stopping = false;

/** A command as words, or (set by a test) as one line for the shell. */
const command = (override, words) => (setting(override) ? ["sh", ["-c", setting(override)]] : [words[0], words.slice(1)]);

/** Start a program in a group of its own, so that it can be stopped together with whatever it starts. */
function launch([cmd, args], o = {}) {
  const child = spawn(cmd, args, { cwd: o.cwd ?? root, env: o.env ?? process.env, detached: true, stdio: ["ignore", o.onLine ? "pipe" : "inherit", o.onLine ? "pipe" : "inherit"] });
  child.gone = new Promise((resolve) => {
    child.once("exit", (code, signal) => resolve(signal ?? code));
    child.once("error", (e) => resolve(e.message));
  });
  if (o.onLine) {
    for (const stream of [child.stdout, child.stderr]) {
      let rest = "";
      stream.on("data", (d) => {
        const lines = (rest + d).split(/\r?\n/);
        rest = lines.pop() ?? "";
        for (const l of lines) if (l.trim()) o.onLine(l);
      });
    }
  }
  return child;
}

/** Ask it to stop, and insist if it has not after a while. */
async function stop(child, graceMs = 8000) {
  if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
  const signal = (s) => {
    try {
      process.kill(-child.pid, s);
    } catch {
      // already gone
    }
  };
  signal("SIGTERM");
  const timer = setTimeout(() => signal("SIGKILL"), graceMs);
  await child.gone;
  clearTimeout(timer);
}

/** Keep one helper program running: started again when it stops, more slowly if it keeps stopping at once. */
function keepRunning(name, start) {
  const part = { child: undefined };
  let quick = 0;
  const go = () => {
    if (stopping) return;
    const began = Date.now();
    part.child = start();
    void part.child.gone.then(async (how) => {
      if (stopping) return;
      quick = Date.now() - began < 20_000 ? quick + 1 : 0;
      const wait = Math.min(60, 5 * 2 ** Math.min(quick, 4));
      say(`${name} stopped (${how}); starting it again in ${wait} seconds`);
      await sleep(wait * 1000);
      go();
    });
  };
  go();
  return part;
}

// ---- the assistant -----------------------------------------------------------------------

let ava;
let publicUrl = "";
let changing = false;
let again;
const crashes = [];

function startAva() {
  if (stopping) return;
  clearTimeout(again);
  const child = launch(command("START_AVA_CMD", ["bin/run", "src/index.ts"]), { env: publicUrl ? { ...process.env, PUBLIC_URL: publicUrl } : process.env });
  ava = child;
  void child.gone.then((how) => {
    if (ava !== child) return;
    ava = undefined;
    if (stopping || changing) return;
    const now = Date.now();
    crashes.push(now);
    while (crashes.length && now - crashes[0] > 60_000) crashes.shift();
    const wait = crashes.length >= 3 ? 30 : 2;
    say(`the assistant stopped (${how}); starting it again in ${wait} seconds`);
    again = setTimeout(startAva, wait * 1000);
  });
}

async function restartAva(why) {
  if (stopping || changing) return;
  changing = true;
  clearTimeout(again);
  say(`restarting the assistant: ${why}`);
  await stop(ava);
  changing = false;
  startAva();
}

// ---- Tailscale: the private network the owner's phone reaches the sign-in page through ---------
//
// A copy that belongs to the assistant alone: it runs as the owner with no administrator
// rights, keeps its files in data/tailscale, and does not touch the Mac's own networking. It
// does nothing until the owner has joined it to their Tailscale account (npm run phone-setup).

let tailscaled;
const tailscaledBin = setting("TAILSCALED_BIN") || "/usr/local/opt/tailscale/bin/tailscaled";
// With TAILSCALE_SOCKET set, the owner is using a Tailscale of their own (the app) and none is started here.
if (!off("TAILSCALE") && !setting("TAILSCALE_SOCKET") && (setting("START_TAILSCALE_CMD") || fs.existsSync(tailscaledBin))) {
  const home = path.join(dataDir, "tailscale");
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  tailscaled = keepRunning("Tailscale", () =>
    launch(command("START_TAILSCALE_CMD", [tailscaledBin, "--tun=userspace-networking", `--socket=${path.join(home, "tailscaled.sock")}`, `--statedir=${home}`, "--no-logs-no-support"]), {
      // It narrates everything it does. Only what stops it from working is worth a line here.
      onLine: (line) => /fatal|panic|address already in use|bind:/i.test(line) && console.log(`[tailscale] ${line.trim().slice(0, 300)}`),
    }),
  );
}

// What the assistant's Tailscale can be asked: its own socket by default, the owner's app when they set one.
const tailscaleSocket = setting("TAILSCALE_SOCKET") ? path.resolve(root, setting("TAILSCALE_SOCKET")) : path.join(dataDir, "tailscale", "tailscaled.sock");
const tailscaleBin = setting("TAILSCALE_BIN") || path.join(path.dirname(tailscaledBin), "tailscale");
const ts = (args, ms = 30_000) =>
  new Promise((resolve) => (setting("START_TAILSCALE_CMD") ? resolve({ ok: false, text: "" }) : execFile(tailscaleBin, ["--socket", tailscaleSocket, ...args], { timeout: ms }, (e, out, err) => resolve({ ok: !e, text: `${out ?? ""}${err ?? ""}`.trim() }))));

/** This Mac's name in the owner's Tailscale network, once Tailscale is up and joined; "" if it is not. */
async function tailscaleName(waitMs) {
  if (setting("START_TAILSCALE_CMD") || (!fs.existsSync(tailscaleBin) && tailscaleBin.includes("/"))) return "";
  for (const end = Date.now() + waitMs; ; await sleep(1000)) {
    const r = await ts(["status", "--json"], 5000);
    try {
      const st = JSON.parse(r.text);
      const name = String(st.Self?.DNSName ?? "").replace(/\.$/, "");
      if (st.BackendState === "Running" && name) return name;
      if (st.BackendState === "NeedsLogin") return "";
    } catch {
      // not answering yet
    }
    if (Date.now() >= end) return "";
  }
}

/**
 * Let phone calls in through Tailscale ("Funnel"): a fixed public address for this Mac whose
 * encryption ends on this Mac. Two doors, kept apart:
 *   port 443   public, to the assistant's call port, where every request is signature-checked
 *   port 8443  private to the owner's own devices, to the page where they type a password
 * The private one is set first and the public one is only ever pointed at the call port.
 * Returns the public address, or "" when Tailscale cannot do it (the reason is printed).
 */
async function callsThroughTailscale(name) {
  await ts(["serve", "reset"]);
  const page = await ts(["serve", "--bg", "--https=8443", `unix:${path.join(dataDir, "phone.sock")}`]);
  if (!page.ok) say(`the private sign-in page could not be published inside Tailscale: ${page.text.split("\n").filter(Boolean).slice(0, 3).join(" ")}`);
  const funnel = await ts(["funnel", "--bg", "--https=443", `http://127.0.0.1:${port}`]);
  if (!funnel.ok) {
    say("Tailscale would not open a public address for phone calls. What it said:");
    for (const line of funnel.text.split("\n").filter(Boolean).slice(0, 8)) console.log(`[tailscale] ${line}`);
    return "";
  }
  return `https://${name}`;
}

// ---- the address phone calls come in on ------------------------------------------------------
//
// TUNNEL in .env: "tailscale" (a fixed address through Tailscale Funnel), "cloudflare" (a
// Cloudflare quick tunnel, whose address is new every time), or "off" (PUBLIC_URL is used as
// written). Unset: Tailscale when this Mac has joined it, otherwise Cloudflare.

const wantsCalls = Boolean(setting("TWILIO_ACCOUNT_SID") && setting("TWILIO_PHONE_NUMBER"));
let firstAddress;
const addressKnown = new Promise((resolve) => (firstAddress = resolve));
let tunnel;
const how = setting("TUNNEL").toLowerCase();

function cloudflareTunnel() {
  tunnel = keepRunning("the tunnel", () =>
    launch(command("START_TUNNEL_CMD", ["cloudflared", "tunnel", "--url", `http://localhost:${port}`]), {
      onLine(line) {
        const url = line.match(/https:\/\/(?!api\.)[a-z0-9-]+\.trycloudflare\.com/)?.[0];
        if (url && url !== publicUrl) {
          const first = !publicUrl;
          publicUrl = url;
          say(`phone calls come in through ${url}`);
          if (first) firstAddress();
          else void restartAva("the tunnel has a new address");
        } else if (!url && /\bERR\b|\berror\b|failed|command not found|ENOENT/i.test(line)) console.log(`[tunnel] ${line.trim()}`);
      },
    }),
  );
}

// Tailscale remembers a public door from one run to the next. When calls are not coming in
// through it this time, it is shut, not left as it was.
const shutPublicDoor = () => void tailscaleName(20_000).then((name) => name && ts(["funnel", "--https=443", "off"], 10_000));

if (!wantsCalls) {
  say("phone calls are not set up, so no public address is opened");
  shutPublicDoor();
  firstAddress();
} else if (off("TUNNEL")) {
  say(`TUNNEL is off: using PUBLIC_URL from .env as it is (${setting("PUBLIC_URL") || "not set"})`);
  shutPublicDoor();
  firstAddress();
} else {
  const name = how === "cloudflare" || setting("START_TUNNEL_CMD") ? "" : await tailscaleName(how === "tailscale" ? 60_000 : 20_000);
  const address = name ? await callsThroughTailscale(name) : "";
  if (address) {
    publicUrl = address;
    say(`phone calls come in through Tailscale at ${address} (this address does not change)`);
    firstAddress();
  } else {
    if (how === "tailscale") say("TUNNEL=tailscale, but Tailscale is not up and joined (npm run phone-setup). Using a Cloudflare tunnel for now.");
    // The public door on Tailscale is shut when calls are not coming through it.
    if (name || how === "cloudflare") void ts(["funnel", "--https=443", "off"], 10_000);
    say("starting the tunnel");
    cloudflareTunnel();
  }
}

// ---- the WhatsApp bridge -----------------------------------------------------------------

function bridgeDir() {
  if (setting("WHATSAPP_BRIDGE_DIR")) return path.resolve(setting("WHATSAPP_BRIDGE_DIR").replace(/^~(?=\/|$)/, process.env.HOME ?? "~"));
  // By default: next to the WhatsApp server that mcp.json points at.
  try {
    const cfg = JSON.parse(fs.readFileSync(path.resolve(root, setting("MCP_CONFIG") || "mcp.json"), "utf8"));
    for (const server of Object.values(cfg.servers ?? cfg.mcpServers ?? {})) {
      const dir = (server.args ?? []).find((a) => typeof a === "string" && /whatsapp-mcp-server\/?$/.test(a));
      if (dir) return path.join(path.dirname(dir.replace(/\/$/, "")), "whatsapp-bridge");
    }
  } catch {
    // no mcp.json
  }
  return "";
}

/** The bridge's store holds the owner's messages and the linked-device session: readable by the owner's account only, whoever started the bridge. */
function closeStore(bridge) {
  const store = path.join(bridge, "store");
  const walk = (p, depth = 0) => {
    const st = fs.lstatSync(p);
    if (st.isSymbolicLink()) return;
    if (st.isDirectory()) {
      if (st.mode & 0o077) fs.chmodSync(p, 0o700);
      if (depth < 6) for (const name of fs.readdirSync(p)) walk(path.join(p, name), depth + 1);
    } else if (st.isFile() && st.mode & 0o077) fs.chmodSync(p, 0o600);
  };
  try {
    if (fs.existsSync(store)) walk(store);
  } catch (e) {
    say(`could not make the WhatsApp store private (${e.message}); to do it by hand: chmod -R go-rwx "${store}"`);
  }
}

let bridge;
const dir = bridgeDir();
if (dir && !setting("START_BRIDGE_CMD")) closeStore(dir);
if (off("WHATSAPP_BRIDGE") || !dir) {
  if (!off("WHATSAPP_BRIDGE")) say("no WhatsApp server is listed in mcp.json, so no bridge is started");
} else if (!setting("START_BRIDGE_CMD") && !fs.existsSync(path.join(dir, "main.go"))) {
  say(`the WhatsApp bridge was not found in ${dir}; set WHATSAPP_BRIDGE_DIR in .env to where it is`);
} else if (await listening(bridgePort)) {
  // A bridge this run did not start was not given this assistant's private folders, and may be
  // running older code than is on disk. It is left alone (stopping somebody else's program is
  // not this one's place), and the owner is told plainly, once.
  say(`a WhatsApp bridge is already running (port ${bridgePort}); leaving that one alone`);
  console.log(
    [
      "",
      "[start] ******************************************************************************",
      "[start] ATTENTION: the WhatsApp bridge that is running was NOT started by this npm start.",
      "[start] It predates these settings: it has not been told which folders are private, and it",
      "[start] may be running older code. To fix it: stop npm start (Ctrl+C), stop that bridge",
      `[start] (lsof -ti tcp:${bridgePort} | xargs kill), then run npm start again.`,
      "[start] ******************************************************************************",
      "",
    ].join("\n"),
  );
} else {
  say("starting the WhatsApp bridge");
  bridge = keepRunning("the WhatsApp bridge", () => launch(command("START_BRIDGE_CMD", ["go", "run", "main.go"]), { cwd: setting("START_BRIDGE_CMD") ? root : dir, env: { ...process.env, WHATSAPP_PRIVATE_DIRS: root, WHATSAPP_PRIVATE_EXCEPT: path.join(root, "data", "documents") }, onLine: (line) => console.log(`[whatsapp] ${line}`) }));
}

// ---- go ----------------------------------------------------------------------------------

async function shutDown() {
  if (stopping) return;
  stopping = true;
  clearTimeout(again);
  say("stopping everything");
  await Promise.all([stop(ava), stop(tunnel?.child, 3000), stop(bridge?.child, 5000), stop(tailscaled?.child, 5000)]);
  fs.rmSync(pidFile, { force: true });
  process.exit(0);
}
process.on("SIGINT", shutDown);
process.on("SIGTERM", shutDown);
process.on("SIGHUP", shutDown);
process.on("SIGUSR2", () => void restartAva("asked to (npm run restart)"));

if (tunnel) {
  const got = await Promise.race([addressKnown.then(() => true), sleep(40_000).then(() => false)]);
  if (!got) say("the tunnel has not given an address after 40 seconds. Starting the assistant anyway; phone calls will not reach it until the tunnel is up, and it is restarted when that happens.");
}
startAva();
