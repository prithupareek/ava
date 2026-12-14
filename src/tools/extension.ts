import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { WebSocket, WebSocketServer } from "ws";
import { config } from "../config";

/**
 * The bridge to the assistant's extension in Chrome.
 *
 * The extension is the assistant's only browser. It is installed in a Chrome profile the owner
 * set aside for it, opens tabs in a window of its own, and reads and acts on them from inside
 * the browser. This module is the assistant's end of that connection.
 */

/** Where the extension's files are. Tests point this at a copy. */
export const extensionDir = config.extensionDir;

// ---- pairing -----------------------------------------------------------------
// The extension and the assistant share a secret, written into the extension's own folder,
// which only programs on this computer running as the owner can read. Neither side ever sends
// it. Each sends the other a random number and must get back a fingerprint of it that only
// the secret can make, so each knows the other is real before anything is asked or done, and
// a program that merely got hold of the port learns nothing it could use later.

function pairingToken(): string {
  // A new file name since 0.6.0: the secret used before then was sent in the clear on connecting.
  const file = path.join(config.dataDir, "extension-key.txt");
  try {
    const t = fs.readFileSync(file, "utf8").trim();
    if (t.length >= 32) return t;
  } catch {
    // first run
  }
  const t = crypto.randomBytes(32).toString("hex");
  fs.mkdirSync(config.dataDir, { recursive: true });
  fs.writeFileSync(file, t, { mode: 0o600 });
  fs.chmodSync(file, 0o600);
  fs.rmSync(path.join(config.dataDir, "extension-token.txt"), { force: true });
  return t;
}

const proofOf = (secret: string, text: string) => crypto.createHmac("sha256", secret).update(text).digest("hex");
const same = (a: string, b: string) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));

// ---- connection ----------------------------------------------------------------

let server: WebSocketServer | undefined;
let conn: WebSocket | undefined;
let nextId = 1;
const waiting = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();

export const extensionConnected = () => conn?.readyState === WebSocket.OPEN;
/** The version the connected extension reported, and the one this code was written for. */
let version = "";
let loggedVersion: string | undefined;
export const EXTENSION_VERSION = "0.7.0";
/** The copy in the `extension` folder. What it added (it reports its block on local addresses, keeps tabs off account sites, lists a page's frames) is used only with a copy at least this new. */
export const EXTENSION_CURRENT = "0.9.0";
const older = (a: string, b: string) => a.localeCompare(b, undefined, { numeric: true }) < 0;
/** True when Chrome is still running a copy of the extension too old to work with (it needs its reload button pressed). */
export const extensionOutdated = () => (extensionConnected() ? Boolean(version) && older(version, EXTENSION_VERSION) : staleCopySeen);
/** The connected copy is the one on disk, or newer. */
export const extensionCurrent = () => extensionConnected() && Boolean(version) && !older(version, EXTENSION_CURRENT);
/** The connected copy still works but is not the one on disk: what the newer one adds waits on its reload button. */
export const extensionBehind = () => extensionConnected() && !extensionOutdated() && !extensionCurrent();
export const extensionVersion = () => version;

// A current copy says whether its block on local addresses is in place: on connecting, and
// whenever that changes. Chrome can refuse the rules, and then nothing else in the extension
// would stop a request to this computer before it left. So while a current copy has not said
// the block is in place, nothing is opened and nothing on a page is done.
let localBlock: { on: boolean; why: string } | undefined;
const unprotected = () => extensionCurrent() && !config.browserAllowPrivateHosts && localBlock?.on !== true;
/** For the health check: a current copy is connected and has said its block is not in place (or has said nothing). */
export const extensionUnprotected = unprotected;
/** Whether browsing has to be refused. A copy that has only just connected is given a moment to say how its block stands. */
export async function localBlockMissing(waitMs = 3000): Promise<boolean> {
  const deadline = Date.now() + waitMs;
  while (extensionCurrent() && localBlock === undefined && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
  return unprotected();
}
/** A copy from before 0.6.0 tried to connect the old way and was turned away. It cannot connect until it is reloaded. */
let staleCopySeen = false;
let everConnected = false;
let downSince = 0;
let downTimer: NodeJS.Timeout | undefined;
/** How long the extension has been away, in ms (0 when connected, Infinity when it never has been). */
export const extensionDownFor = () => (extensionConnected() ? 0 : everConnected ? Date.now() - downSince : Infinity);

export async function waitForExtension(ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (!extensionConnected() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 200));
  return extensionConnected();
}

/** The last thing the log was told about the extension's block on local addresses. */
let loggedBlock: string | undefined;

export function startExtensionBridge(): WebSocketServer {
  if (server) return server;
  const token = pairingToken();
  const settings = path.join(extensionDir, "config.json");
  fs.writeFileSync(settings, JSON.stringify({ port: config.extensionPort, token, allowLocal: config.browserAllowPrivateHosts }), { mode: 0o600 });
  fs.chmodSync(settings, 0o600);

  server = new WebSocketServer({
    host: "127.0.0.1", // this computer only
    port: config.extensionPort,
    // Web pages can also try to connect to a local port. Only a browser extension is let in,
    // and then only with the pairing secret.
    verifyClient: ({ origin }: { origin?: string }) => typeof origin === "string" && origin.startsWith("chrome-extension://"),
  });
  server.on("connection", (ws) => {
    let paired = false;
    let theirs = "";
    let ours = "";
    const deadline = setTimeout(() => !paired && ws.close(), 5000);
    ws.on("message", (raw) => {
      let msg: any;
      try {
        msg = JSON.parse(String(raw));
      } catch {
        return;
      }
      if (!paired) {
        if (msg?.type === "hello") {
          if (typeof msg.nonce !== "string" || !/^[0-9a-f]{32,128}$/.test(msg.nonce)) {
            // The copy of the extension Chrome is running predates this handshake.
            if (!staleCopySeen) console.warn('[browser] Chrome is running an old copy of the extension, which can no longer connect. Press reload on "Assistant bridge" at chrome://extensions.');
            staleCopySeen = true;
            return ws.close();
          }
          theirs = msg.nonce;
          ours = crypto.randomBytes(32).toString("hex");
          version = String(msg.version ?? "");
          return ws.send(JSON.stringify({ type: "challenge", nonce: ours, proof: proofOf(token, `server:${theirs}`) }));
        }
        if (msg?.type !== "proof" || !ours || !same(String(msg.proof ?? ""), proofOf(token, `client:${ours}:${theirs}`))) return ws.close();
        staleCopySeen = false;
        paired = true;
        clearTimeout(deadline);
        conn?.close(); // one browser at a time; the newest wins
        conn = ws;
        localBlock = undefined; // this connection has not said yet
        welcome(ws);
        // Short drops are routine and say nothing; only a real return from being away, or a different copy, is logged.
        if (!everConnected || downSince === 0 || Date.now() - downSince > 60_000 || version !== loggedVersion) {
          console.log(`[browser] the Chrome extension is connected (version ${version || "unknown"})${extensionBehind() ? `. That is an older copy than the one on disk (${EXTENSION_CURRENT}): it still works, but what the newer one adds is off until reload is pressed on "Assistant bridge" at chrome://extensions` : ""}`);
        }
        loggedVersion = version;
        clearTimeout(downTimer);
        everConnected = true;
        downSince = 0;
        return;
      }
      if (ws !== conn) return;
      if (msg?.type === "status") {
        // The reason is Chrome's own wording. It goes to the log only, never to a model.
        const now = { on: msg.localBlock === true, why: String(msg.why ?? "").replace(/\s+/g, " ").slice(0, 300) };
        if (!extensionCurrent() || config.browserAllowPrivateHosts) return void (localBlock = now);
        // Said when it changes, not at every reconnection: a link that drops and comes back twenty times says the same thing once.
        const state = `${now.on}:${now.why}`;
        if (state !== loggedBlock) {
          loggedBlock = state;
          console.log(now.on ? "[browser] the extension's block on local addresses is on" : `[browser] the extension's block on local addresses did NOT install (${now.why || "no reason given"}). Browsing is off until the extension is reloaded or fixed`);
        }
        return void (localBlock = now);
      }
      const pending = waiting.get(msg?.id);
      if (!pending) return;
      waiting.delete(msg.id);
      clearTimeout(pending.timer);
      if (msg.error) pending.reject(new Error(String(msg.error)));
      else pending.resolve(msg.result);
    });
    ws.on("close", () => {
      clearTimeout(deadline);
      if (conn === ws) {
        conn = undefined;
        downSince = Date.now();
        clearTimeout(downTimer);
        downTimer = setTimeout(() => console.log("[browser] the Chrome extension has been disconnected for a minute; web browsing is unavailable until that Chrome profile is open again"), 60_000);
        downTimer.unref();
      }
    });
    ws.on("error", () => {});
  });
  // Regular traffic keeps the extension's background script awake.
  setInterval(() => extensionConnected() && conn!.send(JSON.stringify({ type: "ping" })), 20_000).unref();
  return server;
}

// The extension takes "allow local addresses" only from its settings file; over the connection it can only be switched back off.
const welcome = (ws: WebSocket) => ws.send(JSON.stringify({ type: "welcome", allowLocal: config.browserAllowPrivateHosts }));
/** Send the extension its settings again (tests change them mid-run). */
export const refreshExtensionSettings = () => void (extensionConnected() && welcome(conn!));

export function stopExtensionBridge() {
  conn?.close();
  server?.close();
  server = undefined;
}

/** Ask the extension to do something and wait for its answer. */
export async function ext<T = any>(method: string, params: Record<string, unknown> = {}, timeoutMs = 15_000): Promise<T> {
  // Chrome puts the extension's background script to sleep now and then, and it reconnects
  // within half a minute. A step that lands in that gap waits for it rather than failing.
  if (!extensionConnected() && everConnected) await waitForExtension(40_000);
  return new Promise((resolve, reject) => {
    if (!extensionConnected()) return reject(new Error("the extension is not connected"));
    const id = nextId++;
    const timer = setTimeout(() => {
      waiting.delete(id);
      reject(new Error("the extension did not answer in time"));
    }, timeoutMs);
    waiting.set(id, { resolve, reject, timer });
    conn!.send(JSON.stringify({ id, method, params }));
  });
}
