import { ChildProcess, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** A fresh folder for one test file, removed again when the test process ends. */
export function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  process.on("exit", () => {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // nothing a test can do about it
    }
  });
  return dir;
}

/**
 * A browser the tests can load the extension into. Branded Chrome no longer accepts extensions
 * from the command line, so this needs Chromium or Chrome for Testing; set BROWSER_EXECUTABLE
 * to its path. Without one, the browser tests are skipped.
 */
export const testBrowser = process.env.BROWSER_EXECUTABLE || (fs.existsSync("/opt/pw-browsers/chromium") ? "/opt/pw-browsers/chromium" : "");

/**
 * Each test file works with its own copy of the extension, so their pairing files do not collide.
 * The owner's real pairing file is never copied: the bridge under test writes its own.
 */
export function copyExtension(into: string): string {
  const dest = path.join(into, "extension");
  fs.cpSync(path.resolve("extension"), dest, { recursive: true, filter: (src) => path.basename(src) !== "config.json" });
  return dest;
}

/** Start an ordinary browser with the extension loaded: no debugging connection, no automation library. */
export function launchWithExtension(profileDir: string, extensionDir: string, extraArgs: string[] = []): ChildProcess {
  return spawn(
    testBrowser,
    [`--user-data-dir=${profileDir}`, "--headless=new", ...(process.getuid?.() === 0 ? ["--no-sandbox"] : []), `--disable-extensions-except=${extensionDir}`, `--load-extension=${extensionDir}`, ...extraArgs, "about:blank"],
    { stdio: "ignore" },
  );
}

// ---- the extension without a browser ---------------------------------------------------------
//
// Where there is no browser to load the extension into, its background script is still run:
// as it is on disk, against stand-ins for Chrome's own functions. That shows what the script
// does with what Chrome tells it. It cannot show what Chrome itself does.

/**
 * Whether one of the extension's blocking rules matches an address, by this file's reading of
 * Chrome's rules: an address is matched as Chrome writes it; "||name^" matches where a part of
 * the host begins, with something that is not part of a name after it.
 */
export function ruleMatches(condition: { urlFilter?: string; regexFilter?: string }, raw: string): boolean {
  const url = new URL(raw).href;
  if (condition.regexFilter) return new RegExp(condition.regexFilter, "i").test(url);
  const pattern = /^\|\|([a-z0-9.-]+)\^$/.exec(condition.urlFilter ?? "")?.[1];
  if (!pattern) throw new Error(`a pattern this check cannot read: ${JSON.stringify(condition)}`);
  const start = /^[a-z][a-z0-9+.-]*:\/\/(?:[^/?#@]*@)?/.exec(url)![0].length;
  const host = /^(\[[^\]]*\]|[^/:?#]*)/.exec(url.slice(start))![0];
  for (let i = 0; i < host.length; i++) {
    if (i > 0 && host[i - 1] !== ".") continue;
    const rest = url.slice(start + i);
    if (rest.startsWith(pattern) && (rest.length === pattern.length || !/[a-z0-9_.%-]/i.test(rest[pattern.length]))) return true;
  }
  return false;
}

/** The extension's background script, running against stand-ins for Chrome. `dnr: false` is a copy whose permissions predate request blocking. */
export async function standInChrome(extensionDir: string, o: { version?: string; dnr?: boolean; allowLocal?: boolean } = {}) {
  const vm = await import("node:vm");
  const crypto = await import("node:crypto");
  const token = "t".repeat(64);
  const store: Record<string, unknown> = {};
  const listeners: Record<string, Array<(...a: any[]) => unknown>> = {};
  const on = (name: string) => ({ addListener: (fn: (...a: any[]) => unknown) => void (listeners[name] ??= []).push(fn) });
  const rules = new Map<number, any>();
  const tabs = new Map<number, { id: number; windowId: number; url: string }>();
  const windows = new Set<number>();
  let nextTab = 100;
  const c = {
    /** What was done, in order: "create about:blank", "go 101 https://…", "close 101", "capture", "back 101", "forward 101". */
    did: [] as string[],
    /** The rules in place at the moment each tab was sent to an address. */
    rulesAtGo: [] as any[][],
    waits: [] as number[],
    warnings: [] as string[],
    /** Say why Chrome will not take a rule, to have it refused. */
    refuse: (_rule: any): string | undefined => undefined,
    /** What the next captures give: a picture, or a failure. */
    captures: [] as Array<string | Error>,
    frames: [] as Array<{ frameId: number; parentFrameId: number; url: string }>,
    /** What a function run inside a frame of the page gives back. */
    inPage: (_frameId: number, _name: string): unknown => false,
    /** Where a tab ends up when sent to an address. */
    land: (url: string) => url,
    rules: () => [...rules.values()],
    tabs,
    fire: async (name: string, ...args: unknown[]) => {
      for (const fn of listeners[name] ?? []) await fn(...args);
    },
    sent: [] as any[],
  };
  const tab = (id: number) => {
    const t = tabs.get(id);
    if (!t) throw new Error(`No tab with id: ${id}.`);
    return t;
  };
  const chrome: any = {
    runtime: { getURL: (f: string) => `chrome-extension://stand-in/${f}`, getManifest: () => ({ version: o.version ?? JSON.parse(fs.readFileSync(path.join(extensionDir, "manifest.json"), "utf8")).version }), onStartup: on("runtime.onStartup"), onInstalled: on("runtime.onInstalled") },
    alarms: { create() {}, onAlarm: on("alarms.onAlarm") },
    storage: { session: { get: async (defaults: object) => structuredClone({ ...defaults, ...store }), set: async (patch: object) => void Object.assign(store, structuredClone(patch)) } },
    tabs: {
      create: async ({ windowId, url }: any) => {
        const t = { id: ++nextTab, windowId: windowId ?? 1, url };
        tabs.set(t.id, t);
        c.did.push(`create ${url}`);
        return { ...t };
      },
      get: async (id: number) => ({ ...tab(id) }),
      update: async (id: number, change: any) => {
        if (change.url) {
          c.did.push(`go ${id} ${change.url}`);
          c.rulesAtGo.push(structuredClone(c.rules()));
          tab(id).url = c.land(change.url);
        }
        return { ...tab(id) };
      },
      remove: async (id: number) => {
        if (!tabs.delete(id)) throw new Error(`No tab with id: ${id}.`);
        c.did.push(`close ${id}`);
        await c.fire("tabs.onRemoved", id);
      },
      goBack: async (id: number) => void c.did.push(`back ${id}`),
      goForward: async (id: number) => void c.did.push(`forward ${id}`),
      captureVisibleTab: async () => {
        c.did.push("capture");
        const next = c.captures.shift() ?? "data:image/jpeg;base64,AAAA";
        if (next instanceof Error) throw next;
        return next;
      },
      onUpdated: on("tabs.onUpdated"),
      onRemoved: on("tabs.onRemoved"),
    },
    windows: {
      get: async (id: number) => {
        if (!windows.has(id)) throw new Error("No window with that id.");
        return { id };
      },
      create: async ({ url }: any) => {
        windows.add(1);
        return { id: 1, tabs: [await chrome.tabs.create({ windowId: 1, url })] };
      },
      update: async () => ({}),
    },
    webNavigation: { getAllFrames: async () => c.frames, onErrorOccurred: on("webNavigation.onErrorOccurred"), onCreatedNavigationTarget: on("webNavigation.onCreatedNavigationTarget"), onBeforeNavigate: on("webNavigation.onBeforeNavigate") },
    webRequest: { onResponseStarted: on("webRequest.onResponseStarted") },
    scripting: { executeScript: async ({ target, func }: any) => [{ result: c.inPage(target.frameIds[0], func.name) }] },
  };
  if (o.dnr !== false) {
    chrome.declarativeNetRequest = {
      ResourceType: { MAIN_FRAME: "main_frame", SUB_FRAME: "sub_frame", SCRIPT: "script", XMLHTTPREQUEST: "xmlhttprequest", WEBSOCKET: "websocket", OTHER: "other" },
      getSessionRules: async () => structuredClone(c.rules()),
      // All of them or none, as in Chrome.
      updateSessionRules: async ({ removeRuleIds = [], addRules = [] }: any) => {
        for (const rule of addRules) {
          const why = c.refuse(rule);
          if (why) throw new Error(why);
        }
        for (const id of removeRuleIds) rules.delete(id);
        for (const rule of addRules) rules.set(rule.id, structuredClone(rule));
      },
    };
  }
  let socket: any;
  class Socket {
    readyState = 1;
    onopen?: () => void;
    onclose?: () => void;
    onmessage?: (e: { data: string }) => Promise<void>;
    constructor(readonly url: string) {
      socket = this;
    }
    send(data: string) {
      c.sent.push(JSON.parse(data));
    }
    close() {
      this.readyState = 3;
    }
  }
  const context = vm.createContext({
    chrome,
    WebSocket: Socket,
    fetch: async () => ({ json: async () => ({ port: 1, token, allowLocal: o.allowLocal === true }) }),
    // Pauses are noted, not waited out.
    setTimeout: (fn: () => void, ms: number) => (c.waits.push(ms), setTimeout(fn, 0)),
    console: { ...console, warn: (...a: unknown[]) => void c.warnings.push(a.join(" ")) },
    crypto: globalThis.crypto,
    TextEncoder,
    URL,
  });
  vm.runInContext(fs.readFileSync(path.join(extensionDir, "background.js"), "utf8"), context, { filename: "background.js" });
  const inside = (expression: string) => vm.runInContext(expression, context);
  // Pair, as the assistant would.
  for (let i = 0; i < 200 && !socket; i++) await new Promise((r) => setTimeout(r, 5));
  socket.onopen();
  const hello = c.sent[0];
  const nonce = "cd".repeat(32);
  const proof = (text: string) => crypto.createHmac("sha256", token).update(text).digest("hex");
  await socket.onmessage({ data: JSON.stringify({ type: "challenge", nonce, proof: proof(`server:${hello.nonce}`) }) });
  const paired = c.sent[1]?.type === "proof" && c.sent[1].proof === proof(`client:${nonce}:${hello.nonce}`);
  let nextId = 1;
  /** Ask it to do something, as the assistant would over the connection. */
  const ask = async (method: string, params: object = {}) => {
    const id = nextId++;
    await socket.onmessage({ data: JSON.stringify({ id, method, params }) });
    const reply = c.sent.find((m) => m.id === id);
    if (reply?.error) throw new Error(reply.error);
    return reply?.result;
  };
  const say = (msg: object) => socket.onmessage({ data: JSON.stringify(msg) });
  return Object.assign(c, { hello, paired, ask, say, inside, statuses: () => c.sent.filter((m) => m.type === "status") });
}
