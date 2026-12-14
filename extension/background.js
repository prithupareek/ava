// Assistant bridge.
//
// Connects to the assistant running on this computer and carries out its requests in this
// browser profile. Three limits are enforced here, in the extension, whatever the assistant asks:
//   1. It only ever touches tabs that it opened itself.
//   2. Those tabs may not be on this computer or the local network (router pages, local
//      services). A request to such an address is blocked before it leaves, and a tab that ends
//      up at one is stopped at once.
//   3. The assistant names, tab by tab, the sites the owner has accounts on that the tab's task
//      has not been let into. The tab cannot be taken to those: the request is blocked before it
//      leaves, so the page never loads with the browser's cookies.
// A tab that one of our pages opens by itself is not ours: it is never read or acted on. It is
// held to limits 2 and 3 all the same, and closed if it is opened on an address they rule out.

let socket;
let paired; // the connection, once each side has proved itself to the other
let allowLocal = false; // tests only; read from the settings file the assistant writes

// Tab ids we opened (and what is remembered about each), kept across restarts of this background script.
//   kids:    tab a page of ours opened -> the tab of ours it came from
//   fence:   tab of ours -> the sites it may not be taken to
//   stopped: tab of ours -> the address it was stopped at the door of
const state = {
  async get() {
    return chrome.storage.session.get({ tabs: [], windowId: null, left: {}, status: {}, blockedFrames: [], kids: {}, fence: {}, stopped: {} });
  },
  /** Returns how the blocks stand, when the change touched what they cover. */
  async set(patch) {
    await chrome.storage.session.set(patch);
    if (patch.tabs || patch.kids || patch.fence) return syncBlocks();
  },
};

// ---- addresses that are off limits -------------------------------------------
//
// Addresses on this computer or the local network, as they appear in a URL. Requests to these
// from our tabs are blocked before they leave (a form posted to 127.0.0.1 has done its work by
// the time a response starts, which is when the checks further down can first see it). A public
// name pointed at a local address is not caught here; the response check below still stops it.
//
// Chrome matches these against the address as it writes it itself: lower case, and a number
// written any other way (127.1, 2130706433, 0x7f.0.0.1, 0177.0.0.1) already turned into
// 127.0.0.1. Many small rules rather than one long one: Chrome refuses a rule it finds too
// complicated, and a refused rule is no block at all. The assistant keeps the same list
// (isBlockedUrl in src/tools/browser.ts), and a test holds the two together.
const LOCAL_NAMES = ["localhost", "local", "internal", "lan", "home.arpa"];
const FROM = "^(https?|wss?)://([^/@]*@)?"; // the scheme, and a "user@" if there is one
const TO = "\\.?(:[0-9]+)?([/?#]|$)"; // a dot on the end of the name, a port, and then the name is over
const N = "\\.[0-9]+";
const LOCAL_RULES = [
  // The names, and anything under them, each with and without a dot on the end ("localhost.").
  ...LOCAL_NAMES.flatMap((name) => [{ urlFilter: `||${name}^` }, { urlFilter: `||${name}.^` }]),
  // A name of one word ("router"): those are looked up on the local network.
  { regexFilter: `${FROM}[^/:.@\\[]+${TO}` },
  // This computer, and the private ranges.
  { regexFilter: `${FROM}(0|10|127)${N}${N}${N}${TO}` },
  { regexFilter: `${FROM}(169\\.254|192\\.168)${N}${N}${TO}` },
  { regexFilter: `${FROM}172\\.(1[6-9]|2[0-9]|3[01])${N}${N}${TO}` },
  { regexFilter: `${FROM}100\\.(6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7])${N}${N}${TO}` },
  { regexFilter: `${FROM}\\[(::|f[cd]|fe[89a-f])[^\\]/]*\\]${TO}` },
].map((condition, i) => ({ id: i + 1, condition }));
const EVERY_KIND = ["main_frame", "sub_frame", "stylesheet", "script", "image", "font", "object", "xmlhttprequest", "ping", "csp_report", "media", "websocket", "webtransport", "webbundle", "other"];
/** Stands in for "our tabs" while there are none, so that the rules are always there to be checked. No tab has this number. */
const NO_TAB = 1999999999;
const FENCE_FROM = 1000;

/** How the blocks stand: whether the one on local addresses is in place (and why not), and which tabs have their fence. */
let blocks = { local: false, why: "not set yet", fenced: [] };
let told = "";
let syncing = Promise.resolve();

/** Put the blocks in line with the tabs we have, one change at a time, and tell the assistant if how they stand has changed. */
function syncBlocks() {
  const next = syncing.then(setBlocks, setBlocks).then((now) => {
    blocks = now;
    tellBlocks();
    return now;
  });
  syncing = next.catch(() => {});
  return next;
}

async function setBlocks() {
  const out = { local: false, why: "", fenced: [] };
  try {
    const dnr = chrome.declarativeNetRequest;
    // Chrome can start running this file before the owner has pressed reload, while it still
    // holds only the permissions of the copy before it.
    if (!dnr?.updateSessionRules || !dnr.getSessionRules) throw new Error("this copy of the extension is not allowed to block requests until its reload button is pressed");
    const s = await state.get();
    const kids = Object.keys(s.kids).map(Number);
    const ours = [...s.tabs, ...kids];
    const known = Object.values(dnr.ResourceType ?? {});
    const wanted = [];
    if (!allowLocal) {
      for (const r of LOCAL_RULES) wanted.push({ id: r.id, priority: 1, action: { type: "block" }, condition: { ...r.condition, isUrlFilterCaseSensitive: false, tabIds: ours.length ? ours : [NO_TAB], resourceTypes: known.length ? known : EVERY_KIND } });
    }
    const fences = [];
    for (const tabId of s.tabs) {
      if (!s.fence[tabId]?.length) continue;
      const id = FENCE_FROM + fences.length;
      fences.push([tabId, id]);
      wanted.push({ id, priority: 1, action: { type: "block" }, condition: { requestDomains: s.fence[tabId], resourceTypes: ["main_frame"], tabIds: [tabId, ...kids.filter((k) => s.kids[k] === tabId)] } });
    }
    const before = (await dnr.getSessionRules()).map((r) => r.id);
    let refusal = "";
    try {
      await dnr.updateSessionRules({ removeRuleIds: before, addRules: wanted });
    } catch (e) {
      // Chrome takes all of them or none. One rule it will not have must not cost the others:
      // they are put in one at a time, and what Chrome said is passed on.
      refusal = String(e?.message ?? e);
      await dnr.updateSessionRules({ removeRuleIds: before }).catch(() => {});
      for (const rule of wanted) await dnr.updateSessionRules({ addRules: [rule] }).catch(() => {});
    }
    // What is in place is read back, not assumed.
    const have = new Set((await dnr.getSessionRules()).map((r) => r.id));
    out.fenced = fences.filter(([, id]) => have.has(id)).map(([tabId]) => tabId);
    const missing = LOCAL_RULES.filter((r) => !have.has(r.id)).map((r) => r.id);
    if (allowLocal) out.why = "switched off by the assistant's own settings";
    else if (missing.length) out.why = `Chrome did not take ${missing.length} of the ${LOCAL_RULES.length} rules (numbers ${missing.join(", ")}): ${refusal || "no reason given"}`;
    else out.local = true;
  } catch (e) {
    out.why = String(e?.message ?? e);
  }
  if (!out.local && !allowLocal) console.warn("local-address block not in place:", out.why);
  return out;
}

/** The assistant is told how the block on local addresses stands: on connecting, and whenever it changes. It will not browse without it. */
function tellBlocks() {
  const say = JSON.stringify({ type: "status", localBlock: blocks.local, why: String(blocks.why).slice(0, 300) });
  if (paired?.readyState !== 1 || say === told) return;
  told = say;
  paired.send(say);
}

function isLocalAddress(ip) {
  const v = String(ip).replace(/^\[|\]$/g, "").toLowerCase();
  if (/^\d+\.\d+\.\d+\.\d+$/.test(v)) return /^(0\.|10\.|127\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/.test(v);
  if (v.includes(":")) return /^(::|fc|fd|fe[89a-f])/.test(v);
  return false;
}

/** Any ordinary web address, except ones on this computer or the local network. */
function hostAllowed(url) {
  let u;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") return false;
  if (allowLocal) return true;
  // A name may be written with a dot on the end ("localhost."); it is the same name.
  const host = u.hostname.toLowerCase().replace(/\.+$/, "");
  if (!host || LOCAL_NAMES.some((name) => host === name || host.endsWith(`.${name}`))) return false;
  if (!host.includes(".") && !host.includes(":")) return false; // bare names resolve on the local network
  return !isLocalAddress(host);
}

/** The sites a tab may not be taken to, as the assistant gave them: plain site names and nothing else. */
function fenceList(list) {
  if (!Array.isArray(list) || list.length > 2000 || list.some((h) => typeof h !== "string" || h.length > 253 || !/^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/.test(h))) throw new Error("FENCE_NOT_SET");
  return [...new Set(list)].sort();
}

/** Whether an address is on one of the sites a tab of ours may not be taken to. */
function fencedFor(s, tabId, url) {
  let host;
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    return false;
  }
  return (s.fence[tabId] ?? []).some((site) => host === site || host.endsWith(`.${site}`));
}

// ---- connection to the assistant -------------------------------------------

const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
/** A keyed fingerprint of some text, made with the pairing secret. Shows the secret is known without ever sending it. */
async function proofOf(secret, text) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return hex(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(text)));
}

async function connect() {
  if (socket && socket.readyState <= 1) return;
  let cfg;
  try {
    cfg = await (await fetch(chrome.runtime.getURL("config.json"), { cache: "no-store" })).json();
  } catch {
    return; // the assistant has not written its settings yet
  }
  const ws = new WebSocket(`ws://127.0.0.1:${cfg.port}`);
  socket = ws;
  // Whatever is listening on that port has to prove it is the assistant before anything it
  // says is acted on. The pairing secret never crosses the connection: each side sends the
  // other a random number and gets back a fingerprint of it that only the secret can make.
  // Another program that got hold of the port learns nothing and can ask for nothing.
  let trusted = false;
  const nonce = hex(crypto.getRandomValues(new Uint8Array(32)));
  ws.onopen = () => ws.send(JSON.stringify({ type: "hello", nonce, version: chrome.runtime.getManifest().version }));
  ws.onclose = () => {
    if (socket === ws) socket = undefined;
    if (paired === ws) paired = undefined;
    // Try again shortly, without waiting for the half-minute alarm.
    setTimeout(connect, 2000);
  };
  ws.onmessage = async (event) => {
    let msg;
    try {
      msg = JSON.parse(event.data);
    } catch {
      return;
    }
    if (!trusted) {
      if (msg.type !== "challenge" || typeof msg.nonce !== "string" || typeof msg.proof !== "string") return ws.close();
      if (msg.proof !== (await proofOf(cfg.token, `server:${nonce}`))) return ws.close();
      trusted = true;
      // Set by the assistant's own settings file, never by what comes over the connection.
      allowLocal = cfg.allowLocal === true;
      ws.send(JSON.stringify({ type: "proof", proof: await proofOf(cfg.token, `client:${msg.nonce}:${nonce}`) }));
      // From here the assistant listens to more than the handshake: it is told how the blocks stand.
      paired = ws;
      told = "";
      await syncBlocks();
      return;
    }
    // The assistant may switch the local-network block back on over the connection, never off.
    if (msg.type === "welcome") {
      if (msg.allowLocal === false && allowLocal) {
        allowLocal = false;
        await syncBlocks();
      }
      return;
    }
    // Answering keeps traffic going both ways, which is what keeps this background script awake.
    if (msg.type === "ping") return void (ws.readyState === 1 && ws.send(JSON.stringify({ type: "pong" })));
    let reply;
    try {
      reply = { id: msg.id, result: await handle(msg.method, msg.params ?? {}) };
    } catch (e) {
      reply = { id: msg.id, error: String(e?.message ?? e) };
    }
    if (ws.readyState === 1) ws.send(JSON.stringify(reply));
  };
}

chrome.runtime.onStartup.addListener(connect);
chrome.runtime.onInstalled.addListener(connect);
chrome.alarms.create("reconnect", { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener(connect);
connect();

/** Stop one of our tabs and remember why, so the assistant is told on its next request. */
async function stopTab(tabId, url) {
  const s = await state.get();
  if (!s.tabs.includes(tabId)) return;
  s.left[tabId] = url;
  await state.set({ left: s.left });
  chrome.tabs.update(tabId, { url: "about:blank" }).catch(() => {});
}

// A tab of ours that navigates to a local address by name or number is stopped immediately.
chrome.tabs.onUpdated.addListener(async (tabId, change) => {
  if (!change.url || change.url === "about:blank" || hostAllowed(change.url)) return;
  await stopTab(tabId, change.url);
});

// A public-looking name can be pointed at a local address. The browser reports the address
// each page actually came from, so that is checked too, before anything on the page is read.
chrome.webRequest.onResponseStarted.addListener(
  async (details) => {
    if (details.tabId < 0) return;
    const s = await state.get();
    if (!s.tabs.includes(details.tabId)) return;
    const local = !allowLocal && details.ip && isLocalAddress(details.ip);
    if (details.type === "main_frame") {
      s.status[details.tabId] = details.statusCode;
      // A new page: frames blocked on the previous one no longer exist.
      s.blockedFrames = s.blockedFrames.filter((k) => !k.startsWith(`${details.tabId}:`));
      delete s.stopped[details.tabId];
      await state.set({ status: s.status, blockedFrames: s.blockedFrames, stopped: s.stopped });
      if (local) await stopTab(details.tabId, details.url);
    } else if (local) {
      // An embedded frame served from the local network is never read or acted on.
      await state.set({ blockedFrames: [...s.blockedFrames, `${details.tabId}:${details.frameId}`] });
    }
  },
  { urls: ["<all_urls>"], types: ["main_frame", "sub_frame"] },
);

// A navigation of ours that a block stopped. One stopped at the door of an account site is
// remembered, so the assistant is told where the tab tried to go instead of finding an error page.
chrome.webNavigation.onErrorOccurred?.addListener(async (details) => {
  if (details.frameId !== 0 || !/BLOCKED_BY_CLIENT/.test(String(details.error ?? ""))) return;
  const s = await state.get();
  if (!s.tabs.includes(details.tabId)) return;
  if (!hostAllowed(details.url)) return void (await stopTab(details.tabId, details.url));
  if (!fencedFor(s, details.tabId, details.url)) return;
  s.stopped[details.tabId] = details.url;
  await state.set({ stopped: s.stopped });
});

// A tab that a page of ours opens by itself (a pop-up, a link that opens a new tab). It is not
// ours and is never read. It is held to the same blocks as the tab it came from, and closed
// outright when it is opened on an address those blocks rule out: its number is not known
// until it exists, so its very first request can be on its way before a block covers it.
const ruledOut = (s, parent, url) => /^https?:/i.test(String(url ?? "")) && (!hostAllowed(url) || fencedFor(s, parent, url));
chrome.webNavigation.onCreatedNavigationTarget?.addListener(async (details) => {
  const s = await state.get();
  const parent = s.tabs.includes(details.sourceTabId) ? details.sourceTabId : s.kids[details.sourceTabId];
  if (parent == null) return;
  if (ruledOut(s, parent, details.url)) return void chrome.tabs.remove(details.tabId).catch(() => {});
  s.kids[details.tabId] = parent;
  await state.set({ kids: s.kids });
});
chrome.webNavigation.onBeforeNavigate?.addListener(async (details) => {
  if (details.frameId !== 0) return;
  const s = await state.get();
  const parent = s.kids[details.tabId];
  if (parent != null && ruledOut(s, parent, details.url)) chrome.tabs.remove(details.tabId).catch(() => {});
});

chrome.tabs.onRemoved.addListener(async (tabId) => {
  const s = await state.get();
  if (s.kids[tabId] != null) {
    delete s.kids[tabId];
    return void (await state.set({ kids: s.kids }));
  }
  if (!s.tabs.includes(tabId)) return;
  for (const known of [s.left, s.status, s.fence, s.stopped]) delete known[tabId];
  // A tab one of our pages opened does not outlive that page's tab.
  for (const kid of Object.keys(s.kids)) {
    if (s.kids[kid] !== tabId) continue;
    delete s.kids[kid];
    chrome.tabs.remove(Number(kid)).catch(() => {});
  }
  await state.set({ tabs: s.tabs.filter((t) => t !== tabId), left: s.left, status: s.status, fence: s.fence, stopped: s.stopped, kids: s.kids });
});

// ---- requests ---------------------------------------------------------------

/** One of our own tabs, at an allowed address. Anything else is refused. */
async function ourTab(tabId) {
  const s = await state.get();
  if (!s.tabs.includes(tabId)) throw new Error("not a tab the assistant opened");
  if (s.left[tabId]) {
    const where = s.left[tabId];
    delete s.left[tabId];
    await state.set({ left: s.left });
    throw new Error(`LOCAL_ADDRESS ${where}`);
  }
  const tab = await chrome.tabs.get(tabId);
  if (tab.url && tab.url !== "about:blank" && !hostAllowed(tab.url)) throw new Error(`LOCAL_ADDRESS ${tab.url}`);
  return tab;
}

/**
 * Run a function inside one frame of a tab. It runs straight away: waiting for the frame to
 * "finish loading" would wait forever on pages where some ad or tracker never arrives.
 */
function run(tabId, func, args = [], frameId = 0, timeoutMs = 8000) {
  const work = chrome.scripting.executeScript({ target: { tabId, frameIds: [frameId] }, func, args, world: "ISOLATED", injectImmediately: true }).then((r) => r[0]?.result);
  return Promise.race([work, new Promise((_, reject) => setTimeout(() => reject(new Error("the page did not answer in time")), timeoutMs))]);
}

/** Embedded frames of a tab that may be read: on the open web, and not served from the local network. */
async function readableFrames(tabId) {
  const s = await state.get();
  const frames = (await chrome.webNavigation.getAllFrames({ tabId }).catch(() => null)) ?? [];
  return frames.filter((f) => f.frameId !== 0 && hostAllowed(f.url) && !s.blockedFrames.includes(`${tabId}:${f.frameId}`));
}

/** A reference names an element and the frame it is in: "x12" on the page itself, "f7x12" inside frame 7. */
async function locate(tabId, ref) {
  const m = /^(?:f(\d+))?(x\d+)$/.exec(String(ref ?? ""));
  if (!m) throw new Error("that is not an element reference from the page listing");
  const frameId = m[1] ? Number(m[1]) : 0;
  if (frameId !== 0 && !(await readableFrames(tabId)).some((f) => f.frameId === frameId)) return { stale: true };
  return { frameId, id: m[2] };
}

// The frame last acted in, per tab, so that a following key press goes to the same place.
const lastFrame = new Map();

/** The whole page: its own outline, with the outline of each embedded frame nested where the frame sits. */
async function readAll(tab) {
  const main = await run(tab.id, pageLines, [""]);
  const frames = (await readableFrames(tab.id)).slice(0, 30);
  const reads = new Map();
  await Promise.all(
    frames.map(async (f) => {
      // Each frame gets its own short deadline, so one that never answers holds nothing up.
      const r = await run(tab.id, pageLines, [`f${f.frameId}`], f.frameId, 2500).catch(() => null);
      if (r?.lines?.length) reads.set(f.frameId, r);
    }),
  );
  const assemble = (lines, frameId) => {
    const kids = frames.filter((f) => f.parentFrameId === frameId && reads.has(f.frameId));
    const used = new Set();
    const out = [];
    const nest = (kid, indent) => {
      used.add(kid.frameId);
      // Whose frame it is goes on its first line, so the assistant can leave out the ones it may not read.
      let from = "";
      try {
        from = new URL(reads.get(kid.frameId).url || kid.url).origin;
      } catch {}
      out.push(`${indent}- iframe [frame=f${kid.frameId} ${from}]:`);
      for (const l of assemble(reads.get(kid.frameId).lines, kid.frameId)) out.push(`${indent}  ${l}`);
    };
    for (const line of lines) {
      const marker = /^(\s*)- iframe «(.*)»$/.exec(line);
      if (!marker) {
        out.push(line);
        continue;
      }
      // Put the frame's content where the frame sits. A frame with nothing readable leaves no line.
      const kid = kids.find((k) => !used.has(k.frameId) && (k.url === marker[2] || reads.get(k.frameId).url === marker[2]));
      if (kid) nest(kid, marker[1]);
    }
    for (const kid of kids) if (!used.has(kid.frameId)) nest(kid, ""); // could not be placed: listed at the end
    return out;
  };
  return { lines: assemble(main.lines, 0), title: main.title, url: main.url, status: (await state.get()).status[tab.id], stats: { ...main.stats, frames: reads.size } };
}

async function handle(method, p) {
  if (method === "open") {
    if (!hostAllowed(p.url)) throw new Error("that address is on this computer or the local network, or is not a web address");
    // The sites this tab may not be taken to, when the assistant names any.
    const fence = p.block === undefined ? null : fenceList(p.block);
    const s = await state.get();
    let tab;
    const win = s.windowId != null ? await chrome.windows.get(s.windowId).catch(() => null) : null;
    // The tab starts out empty and is sent to the address only once the blocks cover it, so
    // that not even its first request, or a redirect from it, can get past them.
    if (win) {
      tab = await chrome.tabs.create({ windowId: win.id, url: "about:blank", active: true });
    } else {
      // The assistant works in a window of its own, opened behind whatever the owner is doing.
      const created = await chrome.windows.create({ url: "about:blank", focused: false, width: 1280, height: 900 });
      tab = created.tabs[0];
      s.windowId = created.id;
    }
    const now = await state.set({ tabs: [...s.tabs, tab.id], windowId: s.windowId, ...(fence ? { fence: { ...s.fence, [tab.id]: fence } } : {}) });
    try {
      // Asked to keep this tab off some sites, and the block for that is not in place: nothing is opened.
      if (fence?.length && !now.fenced.includes(tab.id)) throw new Error("FENCE_NOT_SET");
      await chrome.tabs.update(tab.id, { url: p.url });
    } catch (e) {
      await chrome.tabs.remove(tab.id).catch(() => {});
      throw e;
    }
    // Wait until the site has answered and the page has started.
    for (let i = 0; i < 75; i++) {
      const t = await chrome.tabs.get(tab.id).catch(() => null);
      if (!t) throw new Error("the tab was closed");
      if (t.url && t.url !== "about:blank" && !t.pendingUrl) break;
      await new Promise((r) => setTimeout(r, 200));
    }
    return { tabId: tab.id };
  }

  const tab = await ourTab(p.tabId);
  // Set when the tab was stopped at the door of an account site: there is no page to read, only where it tried to go.
  const stopped = (await state.get()).stopped[tab.id];
  const moveOn = async () => {
    if (!stopped) return;
    const s = await state.get();
    delete s.stopped[tab.id];
    await state.set({ stopped: s.stopped });
  };
  switch (method) {
    case "lines":
      if (stopped) return { lines: [], title: "", url: stopped, fenced: true };
      return readAll(tab);
    case "fence": {
      // The assistant says again which sites this tab may not be taken to (the task has been let into one, or the owner has a new account).
      const fence = fenceList(p.block);
      const s = await state.get();
      const now = await state.set({ fence: { ...s.fence, [tab.id]: fence } });
      if (fence.length && !now.fenced.includes(tab.id)) throw new Error("FENCE_NOT_SET");
      return true;
    }
    case "frames": {
      // Every embedded frame of the page and whose it is, whether or not anything in it can be
      // read: what a picture of the page would show. One that does not answer is taken to be showing.
      const all = (await chrome.webNavigation.getAllFrames({ tabId: tab.id }).catch(() => null)) ?? [];
      const shown = all.filter((f) => f.frameId !== 0 && /^https?:/i.test(f.url ?? ""));
      return Promise.all(
        shown.slice(0, 200).map(async (f) => {
          let origin = "";
          try {
            origin = new URL(f.url).origin;
          } catch {}
          return { origin, shown: await run(tab.id, () => window.innerWidth >= 30 && window.innerHeight >= 30, [], f.frameId, 1500).catch(() => true) };
        }),
      );
    }
    case "describe": {
      // With no reference: the focused element, in the frame last acted in.
      // A failure here is passed on, not turned into "nothing is focused": the caller must not
      // take a page that would not answer for a page with nothing to ask about.
      if (p.ref == null) return run(tab.id, pageDescribe, [null], lastFrame.get(tab.id) ?? 0);
      const at = await locate(tab.id, p.ref);
      if (at.stale) return at;
      return run(tab.id, pageDescribe, [at.id], at.frameId);
    }
    case "act": {
      if (p.ref == null) return run(tab.id, pageAct, [p.kind, null, p.value ?? null], p.kind === "key" ? (lastFrame.get(tab.id) ?? 0) : 0);
      const at = await locate(tab.id, p.ref);
      if (at.stale) return at;
      lastFrame.set(tab.id, at.frameId);
      return run(tab.id, pageAct, [p.kind, at.id, p.value ?? null, p.origin ?? null, p.secret ?? null], at.frameId);
    }
    case "back":
      await moveOn();
      await chrome.tabs.goBack(tab.id).catch(() => {});
      // Every tab of ours starts on an empty page. Going back onto that is going nowhere, so it is undone.
      await new Promise((r) => setTimeout(r, 250));
      if ((await chrome.tabs.get(tab.id).catch(() => null))?.url === "about:blank") await chrome.tabs.goForward(tab.id).catch(() => {});
      return true;
    case "navigate":
      if (!hostAllowed(p.url)) throw new Error("that address is on this computer or the local network, or is not a web address");
      await moveOn();
      await chrome.tabs.update(tab.id, { url: p.url });
      return true;
    case "where":
      // Where the tab is now (or was stopped at the door of), without reading the page.
      return { url: stopped ?? tab.url ?? "", fenced: Boolean(stopped) };
    case "shot": {
      // No picture while a password or code the assistant typed is still sitting in a field:
      // a "show password" switch would put it in the picture.
      const frames = [0, ...(await readableFrames(tab.id)).map((f) => f.frameId)];
      const held = await Promise.all(frames.map((f) => run(tab.id, pageHoldsSecret, [], f, 2500).catch(() => false)));
      if (held.some(Boolean)) throw new Error("SECRET_VISIBLE");
      await chrome.tabs.update(tab.id, { active: true });
      await new Promise((r) => setTimeout(r, 150));
      const take = () => chrome.tabs.captureVisibleTab(tab.windowId, { format: "jpeg", quality: 50 });
      // Chrome allows two captures a second, and answers a third with "too many", which says
      // nothing about what went wrong. So: two tries at most, well apart, and when both fail it
      // is the first failure that is reported.
      let first;
      try {
        return await take();
      } catch (e) {
        first = e;
      }
      // A window that is minimised is not being drawn, and cannot be pictured: bring it back
      // from the Dock. (One that is merely covered is brought forward by the assistant, which
      // then asks once more.)
      await chrome.windows.update(tab.windowId, { state: "normal" }).catch(() => {});
      await new Promise((r) => setTimeout(r, 650));
      try {
        return await take();
      } catch {
        throw first;
      }
    }
    case "viewport":
      return run(tab.id, () => ({ width: window.innerWidth, height: window.innerHeight, scale: window.devicePixelRatio || 1 }));
    case "pointInfo":
      return run(tab.id, pagePoint, [p.x, p.y, false, null]);
    case "pointClick":
      return run(tab.id, pagePoint, [p.x, p.y, true, p.expect ?? null]);
    case "focus":
      await chrome.tabs.update(tab.id, { active: true });
      await chrome.windows.update(tab.windowId, { focused: true });
      return true;
    case "close":
      await chrome.tabs.remove(tab.id).catch(() => {});
      return true;
    default:
      throw new Error(`unknown request: ${method}`);
  }
}

// ---- code that runs inside the page ------------------------------------------
// Each function below is sent to the page as-is, so it cannot use anything defined outside it.

/** The page as an indented outline, with a reference on everything that can be acted on. */
function pageLines(prefix) {
  // Not yet a document, or an invisible frame (trackers, pixels): nothing to read.
  if (!document.body || (window !== window.top && (window.innerWidth < 30 || window.innerHeight < 30))) return { lines: [], title: document.title, url: location.href };
  const S = (window.__assistant ||= { refs: new Map(), ids: new WeakMap(), next: 1 });
  for (const [id, el] of S.refs) if (!el.isConnected) S.refs.delete(id);
  const refFor = (el) => {
    let id = S.ids.get(el);
    if (!id) {
      id = "x" + S.next++;
      S.ids.set(el, id);
    }
    S.refs.set(id, el);
    return id;
  };
  const clean = (s, max = 120) => (s ?? "").replace(/\s+/g, " ").trim().slice(0, max);
  const SECRET = /password|passcode|card.?(number|no\b|num)|cvv|cvc|csc|security.?code|ssn|social.?security|routing|account.?number|\bpin\b/i;
  const ACTION = new Set(["link", "button", "textbox", "searchbox", "combobox", "listbox", "option", "checkbox", "radio", "switch", "tab", "menuitem", "menuitemcheckbox", "menuitemradio", "slider", "spinbutton", "treeitem"]);
  const GROUP = { LI: "listitem", TR: "row", DIALOG: "dialog", ARTICLE: "article" };
  const STRUCTURED = "a[href],button,input,select,textarea,summary,[role],[tabindex],[contenteditable],[onclick],h1,h2,h3,h4,h5,h6,li,tr,dialog,article,iframe,img[alt],slot";
  const SKIP = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "HEAD", "META", "LINK", "SVG", "CANVAS", "IFRAME", "OBJECT", "EMBED"]);
  const stats = { elements: 0, components: 0, hiddenRoots: 0 };

  // Many sites are built from custom components that keep their contents in a private subtree
  // (a "shadow root"), sometimes a closed one. The page is read the way it is displayed: each
  // component's private subtree, with the content the page slots into it.
  const shadowOf = (el) => {
    if (el.shadowRoot) return el.shadowRoot;
    try {
      const closed = chrome.dom?.openOrClosedShadowRoot?.(el);
      if (closed) stats.hiddenRoots++;
      return closed ?? null;
    } catch {
      return null;
    }
  };
  const childrenOf = (node) => {
    if (node.nodeType === Node.ELEMENT_NODE) {
      if (node.tagName === "SLOT") {
        const assigned = node.assignedNodes({ flatten: true });
        return assigned.length ? assigned : node.childNodes;
      }
      const root = shadowOf(node);
      if (root) return root.childNodes;
    }
    return node.childNodes;
  };

  const visible = (el) => {
    if (el.getAttribute("aria-hidden") === "true" || el.hidden) return false;
    const st = getComputedStyle(el);
    if (st.display === "none" || st.visibility === "hidden") return false;
    // "display: contents" elements (slots, and many component wrappers) have no box of their own
    // but their children are shown.
    if (st.display === "contents") return true;
    return el.getClientRects().length > 0;
  };

  /** Displayed text of a node, through components and slots. */
  const textOf = (node, max = 300) => {
    let out = "";
    const visit = (n) => {
      if (out.length > max) return;
      if (n.nodeType === Node.TEXT_NODE) return void (out += n.nodeValue);
      if (n.nodeType !== Node.ELEMENT_NODE && n.nodeType !== Node.DOCUMENT_FRAGMENT_NODE) return;
      if (n.nodeType === Node.ELEMENT_NODE) {
        if (SKIP.has(n.tagName.toUpperCase()) || !visible(n)) return;
        if (n.tagName === "IMG") return void (out += n.alt ? ` ${n.alt} ` : "");
        if (n.tagName === "BR") return void (out += " ");
      }
      for (const c of childrenOf(n)) visit(c);
      if (n.nodeType === Node.ELEMENT_NODE && !getComputedStyle(n).display.startsWith("inline")) out += " ";
    };
    visit(node);
    return clean(out, max);
  };

  // An element is "rich" if a component sits somewhere inside it; such an element cannot be
  // treated as plain text. Marked once per subtree rather than searched for at every level.
  const rich = new WeakSet();
  const marked = new WeakSet();
  const markRich = (root) => {
    if (marked.has(root)) return;
    marked.add(root);
    for (const el of root.querySelectorAll("*")) {
      stats.elements++;
      if (!el.tagName.includes("-")) continue;
      stats.components++;
      for (let a = el; a && !rich.has(a); a = a.parentElement) rich.add(a);
    }
  };

  const roleOf = (el) => {
    const explicit = (el.getAttribute("role") || "").split(" ")[0];
    if (explicit) return explicit;
    switch (el.tagName) {
      case "A":
        return el.hasAttribute("href") ? "link" : "";
      case "BUTTON":
      case "SUMMARY":
        return "button";
      case "TEXTAREA":
        return "textbox";
      case "SELECT":
        return "combobox";
      case "INPUT": {
        const t = (el.type || "text").toLowerCase();
        if (t === "hidden") return "";
        if (t === "button" || t === "submit" || t === "reset" || t === "image") return "button";
        if (t === "checkbox" || t === "radio") return t;
        if (t === "range") return "slider";
        if (t === "search") return "searchbox";
        return "textbox";
      }
    }
    if (el.isContentEditable && el.parentElement && !el.parentElement.isContentEditable) return "textbox";
    return "";
  };
  const nameOf = (el) => {
    const root = el.getRootNode();
    const labelled = (el.getAttribute("aria-labelledby") || "").split(" ").map((id) => id && textOf(root.getElementById?.(id) ?? document.getElementById(id) ?? document.createTextNode(""))).filter(Boolean).join(" ");
    const typed = el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT";
    return clean(
      el.getAttribute("aria-label") ||
        labelled ||
        (el.labels && Array.from(el.labels).map((l) => textOf(l)).join(" ")) ||
        el.getAttribute("placeholder") ||
        el.getAttribute("alt") ||
        (typed ? (/^(button|submit|reset)$/.test(el.type) && el.value) || el.getAttribute("title") || el.getAttribute("name") : textOf(el, 120) || el.getAttribute("title")),
    );
  };
  /** Something a person would click that is not marked up as a link or button. */
  const clickTarget = (el) => {
    if (getComputedStyle(el).cursor !== "pointer") return false;
    const parent = el.parentElement ?? el.getRootNode().host;
    if (parent && parent.nodeType === Node.ELEMENT_NODE && getComputedStyle(parent).cursor === "pointer") return false; // the outermost one stands for the whole region
    // A clickable card that contains real controls is a container, not a button.
    return !rich.has(el) && !shadowOf(el) && !el.querySelector("a[href],button,input,select,textarea,[role=button],[role=link]");
  };

  const out = [];
  const emit = (depth, text) => out.length < 1500 && out.push("  ".repeat(depth) + text);
  const walk = (node, depth) => {
    if (node === document.body) markRich(document);
    const own = node.nodeType === Node.ELEMENT_NODE ? shadowOf(node) : null;
    if (own) markRich(own);
    let text = "";
    const flush = () => {
      const t = clean(text, 600);
      if (t) emit(depth, `- text: ${t}`);
      text = "";
    };
    for (const child of childrenOf(node)) {
      if (child.nodeType === Node.TEXT_NODE) {
        text += " " + child.nodeValue;
        continue;
      }
      if (child.nodeType !== Node.ELEMENT_NODE) continue;
      const el = child;
      if (SKIP.has(el.tagName.toUpperCase())) {
        if (el.tagName === "IFRAME" && visible(el)) {
          flush();
          emit(depth, `- iframe «${el.src}»`); // replaced by the frame's own content, read separately
        }
        continue;
      }
      if (!visible(el)) continue;
      const role = roleOf(el);
      if (ACTION.has(role) || (!role && clickTarget(el))) {
        flush();
        const name = nameOf(el);
        const id = refFor(el);
        // Remembered so the approval check judges the same label that was shown here.
        (S.names ||= new Map()).set(id, name);
        let line = `- ${role || "button"} "${name}" [ref=${prefix}${id}]`;
        if (el.disabled || el.getAttribute("aria-disabled") === "true") line += " [disabled]";
        if (role === "checkbox" || role === "radio" || role === "switch") line += el.checked || el.getAttribute("aria-checked") === "true" ? " [checked]" : "";
        if (el.getAttribute("aria-selected") === "true" || el.getAttribute("aria-pressed") === "true") line += " [selected]";
        if (el.getAttribute("aria-expanded")) line += el.getAttribute("aria-expanded") === "true" ? " [expanded]" : "";
        if (el.tagName === "SELECT") line += `: ${clean(el.selectedOptions[0]?.text, 80)}`;
        else if (role === "textbox" || role === "searchbox" || role === "spinbutton") {
          const typedValue = String(el.value ?? "");
          const secret = S.secrets?.has(el) || (S.secretValues ?? []).some((v) => typedValue.includes(v)) || el.type === "password" || /^cc-|password|one-time-code/.test(el.getAttribute("autocomplete") || "") || SECRET.test([el.name, el.id, el.placeholder, el.getAttribute("aria-label")].join(" "));
          const value = el.value ?? (el.isContentEditable ? el.innerText : "");
          if (value) line += `: ${secret ? "[hidden]" : clean(value, 80)}`;
        }
        emit(depth, line);
        if (role === "link" && el.getAttribute("href")) emit(depth + 1, `- /url: ${el.getAttribute("href").slice(0, 110)}`);
        continue;
      }
      if (/^H[1-6]$/.test(el.tagName) || role === "heading") {
        flush();
        emit(depth, `- heading "${textOf(el, 120)}" [level=${el.getAttribute("aria-level") || el.tagName[1] || 2}]`);
        continue;
      }
      if (el.tagName === "IMG") {
        const alt = clean(el.alt);
        if (alt) text += ` [image: ${alt}] `;
        continue;
      }
      const group = GROUP[el.tagName] || (["listitem", "row", "dialog", "article", "alert", "alertdialog"].includes(role) ? role : "");
      if (group) {
        flush();
        const before = out.length;
        emit(depth, `- ${group}:`);
        walk(el, depth + 1);
        if (out.length === before + 1) out.pop(); // nothing inside worth showing
        continue;
      }
      // An ordinary element. If nothing inside it can be acted on, keep its text together as one piece.
      const inline = getComputedStyle(el).display.startsWith("inline");
      if (!shadowOf(el) && !rich.has(el) && el.tagName !== "SLOT" && !el.querySelector(STRUCTURED)) {
        if (inline) text += " " + textOf(el, 600);
        else {
          flush();
          text = textOf(el, 600);
          flush();
        }
        continue;
      }
      // Otherwise it is only a wrapper: its contents are listed at the same level.
      flush();
      walk(el, depth);
    }
    flush();
  };
  walk(document.body, 0);
  return { lines: out, title: document.title, url: location.href, stats };
}

/** Facts about one element (or the focused one), used to decide whether an action needs the owner's approval. */
/**
 * What is at a point of the visible page (in page pixels), and optionally a click there. For
 * things that are drawn rather than built from buttons: a chess board, a map, a game.
 */
function pagePoint(x, y, click, expect) {
  let el = document.elementFromPoint(x, y);
  while (el && el.shadowRoot && el.shadowRoot.elementFromPoint(x, y) && el.shadowRoot.elementFromPoint(x, y) !== el) el = el.shadowRoot.elementFromPoint(x, y);
  if (!el) return { error: "nothing is at that point; it may be outside the visible page" };
  // The nearest thing a person would call a control, for the name shown when asking approval.
  const control = el.closest("button, a, [role=button], input[type=submit], input[type=button], summary, label") || el;
  // The name a person would read on it: its own label, the elements it says label it, its text,
  // the alternative text of a picture inside it.
  const byId = (control.getAttribute("aria-labelledby") || "").split(/\s+/).filter(Boolean).map((id) => (document.getElementById(id) || {}).innerText || "").join(" ");
  const alt = [...control.querySelectorAll("img[alt], svg[aria-label], [title]")].map((n) => n.getAttribute("alt") || n.getAttribute("aria-label") || n.getAttribute("title") || "").join(" ");
  const buttonLike = control.tagName === "BUTTON" || /^(button|submit|reset|image)$/i.test(control.getAttribute("type") || "");
  const label = [control.getAttribute("aria-label"), byId, buttonLike ? control.value : "", control.innerText, control.getAttribute("title"), alt, control.getAttribute("name")].filter(Boolean).join(" ").replace(/\s+/g, " ").trim().slice(0, 160);
  // A control that submits a form, whatever it is called.
  const submits = Boolean(control.closest("form") && control.matches("button:not([type=button]):not([type=reset]), input[type=submit], input[type=image]"));
  const form = el.closest("form");
  const info = {
    label,
    submits,
    tag: el.tagName.toLowerCase(),
    button: control.tagName === "BUTTON" || control.getAttribute("role") === "button" || /^(button|submit|reset|image)$/i.test(control.getAttribute("type") || ""),
    type: (control.getAttribute("type") || "").toLowerCase(),
    autocomplete: "",
    hints: "",
    formSubmit: form ? [...form.querySelectorAll("button, input[type=submit]")].map((b) => (b.innerText || b.value || "").trim()).join(" | ").slice(0, 200) : "",
    formButtons: form ? [...form.querySelectorAll("button, input[type=submit], input[type=image], [role=button]")].map((b) => (b.getAttribute("aria-label") || b.innerText || b.value || "").replace(/\s+/g, " ").trim()).filter(Boolean).slice(0, 30).map((t) => t.slice(0, 80)) : [],
    inForm: Boolean(form),
    origin: location.origin,
    formHasPayment: Boolean(form && form.querySelector("input[autocomplete^=cc-], input[name*=card i], iframe[name*=card i], iframe[title*=card i], iframe[title*=payment i], iframe[src*=stripe i]")),
  };
  if (!click) return info;
  // What is under the point now must be what was looked at a moment ago, when the click was approved.
  if (expect != null && expect !== label) return { error: "the page changed under that point; take a new screenshot and try again" };
  const at = { bubbles: true, cancelable: true, composed: true, clientX: x, clientY: y, button: 0, view: window };
  el.dispatchEvent(new PointerEvent("pointerover", { ...at, pointerType: "mouse" }));
  el.dispatchEvent(new PointerEvent("pointerdown", { ...at, pointerType: "mouse", buttons: 1 }));
  el.dispatchEvent(new MouseEvent("mousedown", { ...at, buttons: 1 }));
  el.dispatchEvent(new PointerEvent("pointerup", { ...at, pointerType: "mouse" }));
  el.dispatchEvent(new MouseEvent("mouseup", at));
  el.dispatchEvent(new MouseEvent("click", at));
  return info;
}

function pageDescribe(ref) {
  const S = window.__assistant;
  const el = ref ? S?.refs.get(ref) : document.activeElement && document.activeElement !== document.body ? document.activeElement : null;
  if (!el) return ref ? { stale: true } : null;
  if (!el.isConnected) return { stale: true };
  const form = el.form ?? el.closest("form");
  const buttons = form ? Array.from(form.querySelectorAll("button,input[type=submit],input[type=image],[role=button]")) : [];
  const name = (b) => (b.getAttribute("aria-label") || b.innerText || b.value || b.getAttribute("title") || b.getAttribute("alt") || "").replace(/\s+/g, " ").trim();
  const submit = buttons.map((b) => b.innerText || b.value || "");
  const control = el.closest("button, [role=button], input[type=submit], input[type=image]") || el;
  return {
    // Whether pressing this sends its form, whatever it is called.
    submits: Boolean(form && control.matches("button:not([type=button]):not([type=reset]), input[type=submit], input[type=image]")),
    inForm: Boolean(form),
    // Each button of the form by itself, so one long row of them cannot hide a "Send" among the rest.
    formButtons: buttons.map(name).filter(Boolean).slice(0, 30).map((t) => t.slice(0, 80)),
    multiline: el.tagName === "TEXTAREA" || el.isContentEditable === true,
    // For telling a sign-in form and a code box from anything else.
    formHasPassword: Boolean((form ?? el.getRootNode()).querySelector?.("input[type=password]")),
    inputmode: (el.getAttribute("inputmode") || "").toLowerCase(),
    maxLength: typeof el.maxLength === "number" ? el.maxLength : -1,
    tag: el.tagName.toLowerCase(),
    button: control.tagName === "BUTTON" || control.getAttribute("role") === "button" || /^(button|submit|reset|image)$/i.test(control.getAttribute("type") || ""),
    // The frame this element lives in: a form embedded from another site reports that site.
    origin: location.origin,
    // The label as listed (which sees through components) together with what the element itself reports.
    label: (() => {
      // What a field holds is not its name (and may be a secret); a button's value is its name.
      const named = el.tagName === "BUTTON" || /^(button|submit|reset|image)$/i.test(el.type || "") ? el.value : "";
      const own = (el.getAttribute("aria-label") || el.innerText || named || el.getAttribute("title") || "").replace(/\s+/g, " ").trim();
      const listed = (ref && S?.names?.get(ref)) || "";
      return (!listed || own.includes(listed) ? own : own ? `${listed} ${own}` : listed).slice(0, 200);
    })(),
    type: (el.type || "").toLowerCase(),
    autocomplete: (el.getAttribute("autocomplete") || "").toLowerCase(),
    hints: [el.getAttribute("name"), el.id, el.getAttribute("placeholder"), el.getAttribute("aria-label")].join(" "),
    formSubmit: submit.join(" | ").slice(0, 300),
    formHasPayment: Boolean(form?.querySelector('input[autocomplete^="cc-"], input[name*=card i], iframe[name*=card i], iframe[title*=card i], iframe[title*=payment i], iframe[src*=stripe i]')),
  };
}

/** Whether a field on this page still holds something secret that the assistant typed into it. */
function pageHoldsSecret() {
  const S = window.__assistant;
  for (const el of S?.secrets ?? []) if (el.isConnected && (el.value || (el.isContentEditable && el.textContent))) return true;
  const values = S?.secretValues ?? [];
  if (values.length) for (const el of document.querySelectorAll("input, textarea")) if (values.some((v) => String(el.value ?? "").includes(v))) return true;
  return false;
}

/** Carry out one action on the page. */
function pageAct(kind, ref, value, origin, secret) {
  const S = window.__assistant;
  const el = ref ? S?.refs.get(ref) : document.activeElement || document.body;
  if (ref && (!el || !el.isConnected)) return { stale: true };
  const fire = (target, type, Ctor = Event, init = {}) => target.dispatchEvent(new Ctor(type, { bubbles: true, cancelable: true, composed: true, ...init }));

  if (kind === "click") {
    el.scrollIntoView({ block: "center" });
    const r = el.getBoundingClientRect();
    const at = { clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, button: 0 };
    // Custom widgets listen for the press, not only the click.
    fire(el, "pointerdown", PointerEvent, at);
    fire(el, "mousedown", MouseEvent, at);
    if (typeof el.focus === "function") el.focus();
    fire(el, "pointerup", PointerEvent, at);
    fire(el, "mouseup", MouseEvent, at);
    el.click();
    return { ok: true };
  }
  if (kind === "fill") {
    // A login is typed only on the exact site it belongs to. Checked here, in the page, at the
    // moment of typing, so nothing that happened since the assistant looked can change where it goes.
    if (origin && (location.origin !== origin || location.protocol !== "https:")) return { error: "this field is not on the site the sign-in is for" };
    if (secret === "password" && el.type !== "password") return { error: "this is not a password field" };
    if (secret) {
      // The form must send what is typed back to this same site.
      const sendsTo = el.form?.getAttribute("action");
      if (sendsTo) {
        let other = true;
        try {
          other = new URL(sendsTo, location.href).origin !== location.origin;
        } catch {}
        if (other) return { error: "this form sends what is typed to another site" };
      }
      S.secrets ||= new Set();
      S.secrets.add(el);
      // Remembered by what it is as well as where it went: a page can move it to another box.
      if (String(value).length >= 4) (S.secretValues ||= []).push(String(value));
      // A code typed one character to a box: every box beside it is part of the code.
      if (secret === "code") for (const box of (el.form ?? el.parentElement?.parentElement?.parentElement ?? el.parentElement ?? document).querySelectorAll("input, textarea")) S.secrets.add(box);
    }
    el.scrollIntoView({ block: "center" });
    el.focus();
    if (el.isContentEditable) el.textContent = value;
    else {
      // Set the value the way the browser does on typing, so frameworks notice the change.
      const proto = el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : el.tagName === "SELECT" ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(proto, "value").set.call(el, value);
    }
    fire(el, "input", InputEvent, { data: value, inputType: "insertText" });
    fire(el, "change");
    return { ok: true };
  }
  if (kind === "select") {
    const wanted = String(value).trim().toLowerCase();
    const option = Array.from(el.options ?? []).find((o) => o.text.trim().toLowerCase() === wanted) ?? Array.from(el.options ?? []).find((o) => o.text.trim().toLowerCase().includes(wanted));
    if (!option) return { error: "no such option" };
    el.value = option.value;
    fire(el, "input");
    fire(el, "change");
    return { ok: true };
  }
  if (kind === "key") {
    const init = { key: value, code: value };
    fire(el, "keydown", KeyboardEvent, init);
    if (value === "Enter") {
      const form = el.form ?? el.closest?.("form");
      if (/^(BUTTON|A|SUMMARY)$/.test(el.tagName) || el.getAttribute?.("role") === "button") el.click();
      else if (form) form.requestSubmit ? form.requestSubmit() : form.submit();
    }
    fire(el, "keyup", KeyboardEvent, init);
    return { ok: true };
  }
  if (kind === "scroll") {
    if (ref) {
      el.scrollIntoView({ block: "center" });
      return { ok: true };
    }
    const dy = (value === "up" ? -0.9 : 0.9) * window.innerHeight;
    const before = window.scrollY;
    window.scrollBy(0, dy);
    if (window.scrollY !== before) return { ok: true };
    // The page itself does not scroll: scroll the panel under the middle of the screen instead.
    let at = document.elementFromPoint(window.innerWidth / 2, window.innerHeight / 2);
    while (at?.shadowRoot?.elementFromPoint(window.innerWidth / 2, window.innerHeight / 2) && at.shadowRoot.elementFromPoint(window.innerWidth / 2, window.innerHeight / 2) !== at) {
      at = at.shadowRoot.elementFromPoint(window.innerWidth / 2, window.innerHeight / 2);
    }
    for (let a = at; a; a = a.parentElement ?? a.getRootNode().host) {
      if (a.scrollHeight > a.clientHeight + 20 && /(auto|scroll)/.test(getComputedStyle(a).overflowY)) {
        a.scrollBy(0, dy);
        break;
      }
    }
    return { ok: true };
  }
  return { error: "unknown action" };
}
