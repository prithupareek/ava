import crypto from "node:crypto";
import assert from "node:assert/strict";
import { ChildProcess } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { WebSocket } from "ws";
import { copyExtension, tempDir, launchWithExtension, ruleMatches, standInChrome, testBrowser } from "./helpers";

// The assistant's only browser: its extension in a Chrome profile.
const dir = tempDir("assistant-ext-");
Object.assign(process.env, {
  // Never the owner's real keys, apps or connected services: tests reach nothing outside.
  COMPOSIO_API_KEY: "",
  MAC_APPS: "",
  MCP_CONFIG: path.join(dir, "mcp.json"),
  APPROVAL_GROUP_MS: "20",
  QUIET_HOURS: "off",
  // The owner's own switches must not leak into the tests.
  CLAUDE_MEMORY: "off",
  FILE_FOLDERS: "",
  CALL_RECAP: "off",
  OWNER_EMAIL: "",
  DATA_DIR: dir,
  EXTENSION_DIR: copyExtension(dir),
  EXTENSION_PORT: "39295",
  BROWSER_ALLOW_PRIVATE_HOSTS: "1", // the test sites are on this computer; switched off again for the last part
});

const { config } = await import("../src/config");
const policy = await import("../src/policy");
const { runTool } = await import("../src/tools");
const { browserTools } = await import("../src/tools/browser");
const { ext, extensionDir, refreshExtensionSettings, startExtensionBridge, stopExtensionBridge, waitForExtension } = await import("../src/tools/extension");
type TurnContext = import("../src/tools/types").TurnContext;

const cards: string[] = [];
const answers: Array<"approve" | "deny"> = [];
policy.setApprover((req) => {
  cards.push(req.text);
  const a = answers.shift() ?? "deny";
  setImmediate(() => policy.answerApproval(req.id, a));
});

let chrome: ChildProcess | undefined;
const servers: http.Server[] = [];
after(() => {
  chrome?.kill();
  stopExtensionBridge();
  servers.forEach((s) => (s.closeAllConnections(), s.close()));
});

test("with no extension connected, browsing says so plainly", async () => {
  const ctx: TurnContext = { channel: "system", unattended: true, turn: 0, agent: "web-worker", label: "test", tainted: true, workerId: 99 };
  startExtensionBridge();
  const r = await runTool(browserTools, "browser_open", { url: "http://127.0.0.1:39296/" }, ctx);
  assert.equal(r.is_error, true);
  assert.match(r.content as string, /extension is not connected[\s\S]*web_search and web_fetch/);
});

test("through the extension: reads, acts, asks before buying, and stays off the local network", { skip: !testBrowser && "no browser available" }, async () => {
  const posts: string[] = [];
  const site = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      if (req.method === "POST") posts.push(`${req.url} ${body}`);
      res.setHeader("Content-Type", "text/html");
      if (req.url === "/details") return void res.end(`<title>Details</title><h2>Menu</h2><p>Wood-fired everything</p>`);
      // A page built the way airline sites are: custom components with private contents, wrappers
      // that have no box of their own, and things to click that are not marked up as buttons.
      if (req.url === "/components")
        return void res.end(`<title>Results</title><style>.wrap{display:contents}.card{cursor:pointer}.pane{height:120px;overflow-y:auto}</style>
          <div class="wrap"><fare-card><span>AS 8 Main $914</span></fare-card><x-btn>Seats</x-btn></div><x-btn>Buy now</x-btn>
          <div class="card" onclick="document.getElementById('out').textContent = 'Fares compared'"><span>Compare</span> <b>fares</b></div>
          <a onclick="document.getElementById('out').textContent = 'Details shown'" style="cursor:pointer">Details</a>
          <p id="out"></p>
          <script>
            customElements.define("x-btn", class extends HTMLElement { constructor() { super(); const r = this.attachShadow({ mode: "closed" }); r.innerHTML = "<button><slot></slot></button>"; r.querySelector("button").onclick = () => { document.getElementById("out").textContent = "Seat map: 12A free"; }; } });
            customElements.define("fare-card", class extends HTMLElement { constructor() { super(); this.attachShadow({ mode: "open" }).innerHTML = '<div style="display:contents"><h3>Fare</h3><slot></slot></div>'; } });
          </script>`);
      // A page whose real content lives in a frame from another site, as booking and seat-map widgets do.
      if (req.url === "/flight") return void res.end(`<title>Flight</title><h1>AS 8</h1><iframe src="http://127.0.0.1:39298/seats" width="600" height="300"></iframe><p>Fare rules apply</p><iframe src="http://127.0.0.1:39297/never" width="300" height="100"></iframe>`);
      res.end(`<title>Shop</title><div><div><h1>Reservation at Nopa</h1><p>Thursday <b>7:00 PM</b>, 2 people</p><a href="/details">Details</a></div></div>
        <iframe src="http://127.0.0.1:39297/never"></iframe>
        <form action="/buy" method="post"><input name="promo" placeholder="Promo code"><input type="password" name="pw" placeholder="Password" value="hunter2"><button>Complete reservation</button></form>`);
    });
  });
  // Like many real sites, the page embeds a frame that never finishes loading.
  const never = http.createServer(() => {});
  const widget = http.createServer((_req, res) => {
    res.setHeader("Content-Type", "text/html");
    res.end(`<button onclick="document.getElementById('map').textContent = 'Seat map: 12A free, 12B taken'">Seats</button><p id="map"></p><input placeholder="Seat">`);
  });
  servers.push(site, never, widget);
  await new Promise<void>((r) => widget.listen(39298, "127.0.0.1", r));
  await new Promise<void>((r) => site.listen(39296, "127.0.0.1", r));
  await new Promise<void>((r) => never.listen(39297, "127.0.0.1", r));

  // The assistant side writes the pairing secret into the extension's folder.
  assert.ok(JSON.parse(fs.readFileSync(path.join(extensionDir, "config.json"), "utf8")).token.length >= 32);

  // Only the extension, with the secret, is let in, and the secret itself is never sent by either side.
  const secret = JSON.parse(fs.readFileSync(path.join(extensionDir, "config.json"), "utf8")).token;
  const proof = (text: string, key = secret) => crypto.createHmac("sha256", key).update(text).digest("hex");
  /** Try to pair as an extension would. Resolves with what the server said, and whether it let us in. */
  const pair = (origin: string, hello: object, key?: string) =>
    new Promise<{ in: boolean; seen: any[] }>((resolve) => {
      const seen: any[] = [];
      const done = (ok: boolean) => resolve({ in: ok, seen });
      const ws = new WebSocket("ws://127.0.0.1:39295", { origin });
      ws.on("unexpected-response", () => done(false));
      ws.on("error", () => done(false));
      ws.on("open", () => ws.send(JSON.stringify(hello)));
      ws.on("close", () => done(false));
      ws.on("message", (raw) => {
        const msg = JSON.parse(String(raw));
        seen.push(msg);
        if (msg.type === "challenge" && key) ws.send(JSON.stringify({ type: "proof", proof: proof(`client:${msg.nonce}:${(hello as any).nonce}`, key) }));
        if (msg.type === "welcome") (done(true), ws.close());
      });
    });
  const nonce = "ab".repeat(32);
  assert.equal((await pair("https://evil.example", { type: "hello", nonce })).in, false); // a web page
  assert.equal((await pair("chrome-extension://other", { type: "hello", token: secret })).in, false); // the old way, even with the secret
  const wrong = await pair("chrome-extension://other", { type: "hello", nonce }, "0".repeat(64)); // the wrong secret
  assert.equal(wrong.in, false);
  // The server proves itself first, and nothing it sends contains the secret.
  assert.equal(wrong.seen[0].proof, proof(`server:${nonce}`));
  assert.ok(!JSON.stringify(wrong.seen).includes(secret));

  // "public.test" is made to resolve to this computer, to stand in for a public name pointed at a local address.
  chrome = launchWithExtension(path.join(dir, "profile"), extensionDir, ["--host-resolver-rules=MAP public.test 127.0.0.1"]);
  assert.ok(await waitForExtension(20_000), "the extension connected");

  const ctx: TurnContext = { channel: "system", unattended: true, turn: 0, agent: "web-worker", label: "test", tainted: true, workerId: 7 };
  const tool = async (name: string, input: object) => (await runTool(browserTools, name, input, ctx)) as { content: string; is_error?: boolean };
  const refOf = (text: string, label: string) => text.match(new RegExp(`${label}[^\\[\\n]*\\[ref=(\\w+)\\]`))![1];

  const started = Date.now();
  const page = (await tool("browser_open", { url: "http://127.0.0.1:39296/" })).content;
  assert.ok(Date.now() - started < 15_000, "a frame that never loads does not hold the page up");
  assert.match(page, /Page: Shop[\s\S]*- heading "Reservation at Nopa" \[level=1\]\n- text: Thursday 7:00 PM, 2 people\n- link "Details" \[ref=x\d+\]/);
  assert.match(page, /- textbox "Promo code" \[ref=x\d+\]\n- textbox "Password" \[ref=x\d+\]: \[hidden\]\n- button "Complete reservation" \[ref=x\d+\]/);
  assert.ok(!page.includes("hunter2"));
  const promo = refOf(page, 'textbox "Promo code"');
  const book = refOf(page, 'button "Complete reservation"');

  // Password fields are refused; nothing is typed.
  assert.match((await tool("browser_fill", { fields: [{ ref: refOf(page, 'textbox "Password"'), text: "letmein" }] })).content, /never types into those/);

  // Committing to a booking asks the owner, and "deny" means nothing is sent.
  answers.push("deny");
  assert.match((await tool("browser_click", { ref: book })).content, /owner declined/);
  assert.match(cards.at(-1)!, /Click "Complete reservation"[\s\S]*Page: Shop[\s\S]*127\.0\.0\.1:39296/);
  assert.equal(posts.length, 0);

  // Typing returns only what changed; finding returns just that part.
  const typed = (await tool("browser_fill", { fields: [{ ref: promo, text: "SAVE10" }] })).content;
  assert.match(typed, /Changed since the last listing[\s\S]*- textbox "Promo code" \[ref=x\d+\]: SAVE10/);
  assert.ok(!typed.includes("Reservation at Nopa"));
  assert.match((await tool("browser_find", { text: "7:00" })).content, /Parts of the page containing "7:00":\n- text: Thursday 7:00 PM, 2 people/);

  // A reference that is no longer on the page is not an error; the current page comes back.
  const stale = await tool("browser_click", { ref: "x9999" });
  assert.ok(!stale.is_error);
  assert.match(stale.content, /x9999 is not on the page any more[\s\S]*button "Complete reservation"/);

  // Approved: the click goes through, with what was typed.
  answers.push("approve");
  await tool("browser_click", { ref: book });
  assert.deepEqual(posts, ["/buy promo=SAVE10&pw=hunter2"]);

  // Following a link and going back.
  const again = (await tool("browser_open", { url: "http://127.0.0.1:39296/" })).content;
  assert.match((await tool("browser_click", { ref: refOf(again, 'link "Details"') })).content, /Page: Details[\s\S]*- heading "Menu" \[level=2\]\n- text: Wood-fired everything/);
  assert.match((await tool("browser_back", {})).content, /Page: Shop/);
  const shot = (await runTool(browserTools, "browser_screenshot", {}, ctx)).content as any[];
  assert.ok(shot[1].type === "image" && shot[1].source.data.length > 1000);

  // Custom components, closed contents, box-less wrappers and unmarked click targets are all read and usable.
  const results = (await tool("browser_open", { url: "http://127.0.0.1:39296/components" })).content;
  assert.match(results, /- heading "Fare" \[level=3\]\n- text: AS 8 Main \$914\n- button "Seats" \[ref=x\d+\]\n- button "Buy now" \[ref=x\d+\]\n- button "Compare fares" \[ref=x\d+\]\n- button "Details" \[ref=x\d+\]/);
  // A buy button whose label lives inside a component still needs the owner's tap (answered "deny" here).
  const cardsSoFar = cards.length;
  assert.match((await tool("browser_click", { ref: refOf(results, 'button "Buy now"') })).content, /owner declined/);
  assert.equal(cards.length, cardsSoFar + 1);
  assert.match(cards.at(-1)!, /Click "Buy now"\n/);
  assert.match((await tool("browser_click", { ref: refOf(results, 'button "Seats"') })).content, /- text: Seat map: 12A free/);
  assert.match((await tool("browser_click", { ref: refOf(results, 'button "Compare fares"') })).content, /- text: Fares compared/);
  assert.match((await tool("browser_click", { ref: refOf(results, 'button "Details"') })).content, /- text: Details shown/);

  // Content inside a frame from another site is read in place, and can be clicked and typed into.
  const flight = (await tool("browser_open", { url: "http://127.0.0.1:39296/flight" })).content;
  assert.match(flight, /- heading "AS 8" \[level=1\]\n- iframe \[frame=f\d+ http:\/\/127\.0\.0\.1:39298\]:\n  - button "Seats" \[ref=f\d+x\d+\]\n  - textbox "Seat" \[ref=f\d+x\d+\]\n- text: Fare rules apply/);
  assert.ok(!/iframe «/.test(flight), "frames with nothing readable leave no line");
  const seats = (await tool("browser_click", { ref: refOf(flight, 'button "Seats"') })).content;
  assert.match(seats, /Changed since the last listing[\s\S]*- iframe \[frame=f\d+ \S+\]:\n  - text: Seat map: 12A free, 12B taken/);
  const picked = (await tool("browser_fill", { fields: [{ ref: refOf(flight, 'textbox "Seat"'), text: "12A" }] })).content;
  assert.match(picked, /- textbox "Seat" \[ref=f\d+x\d+\]: 12A/);
  // A reference into a frame that does not exist is treated like any element that has gone.
  assert.match((await tool("browser_click", { ref: "f987x1" })).content, /f987x1 is not on the page any more/);

  // ---- with the local-network block on, as it always is outside tests ----
  config.browserAllowPrivateHosts = false;
  refreshExtensionSettings();
  await new Promise((r) => setTimeout(r, 300));

  // Refused by the assistant before anything is opened.
  for (const url of ["http://127.0.0.1:39296/", "http://localhost:39296/", "http://192.168.1.1/", "http://router/"]) {
    assert.match((await tool("browser_open", { url })).content, /Blocked: addresses on this computer or the local network/);
  }
  // Refused by the extension itself, even if the assistant asked.
  await assert.rejects(ext("open", { url: "http://127.0.0.1:39296/" }), /on this computer or the local network/);
  // A public-looking name that points at a local address: the tab is stopped and nothing on it is read.
  const sneaky = await tool("browser_open", { url: "http://public.test:39296/" });
  assert.equal(sneaky.is_error, true);
  assert.match(sneaky.content, /Blocked: the page went to http:\/\/public\.test:39296\/[\s\S]*nothing on it was read/);
  assert.ok(!sneaky.content.includes("Nopa"));
});

// ---- extension 0.9.0, where there is no browser ---------------------------------------------
// The background script is run as it is on disk, against stand-ins for Chrome (see helpers.ts).
// This shows what the script does. What Chrome does with its rules is not shown by any of it.

test("version 2, extension: its rules for local addresses, its own check and the assistant's check agree, address by address", async () => {
  const { isBlockedUrl } = await import("../src/tools/browser");
  const b = await standInChrome(extensionDir);
  const rules: Array<{ id: number; condition: { urlFilter?: string; regexFilter?: string } }> = b.inside("LOCAL_RULES");
  const byRule = (u: string) => rules.some((r) => ruleMatches(r.condition, u));
  const byExtension = (u: string) => !b.inside("hostAllowed")(u);
  const byAssistant = (u: string) => isBlockedUrl(u, false) !== null;
  const local = [
    // this computer, by every way of writing it
    "http://localhost/", "http://localhost./", "http://LOCALHOST:3000/x", "http://LocalHost./", "http://app.localhost/", "http://app.localhost.:8080/", "http://user:pw@localhost:99/x",
    "http://127.0.0.1:8080/api/send", "https://127.0.0.1./", "http://127.1/", "http://2130706433/", "http://0x7f.0.0.1/", "http://0177.0.0.1/", "http://0x7f000001/", "http://user@127.0.0.1/",
    "http://0.0.0.0:8000/", "http://0/", "http://[::1]:8080/", "http://[0:0:0:0:0:0:0:1]/", "http://[::]/", "http://[::ffff:127.0.0.1]/", "http://[::ffff:8.8.8.8]/",
    // the local network
    "http://169.254.169.254/latest/meta-data", "http://10.0.0.5", "http://172.16.0.1/", "http://172.31.255.255/", "http://192.168.1.1/", "http://100.64.0.1/", "http://100.127.9.9/",
    "http://[fd12:3456::1]/", "http://[fc00::1]/", "http://[fe80::1]/",
    "http://nas.local/", "http://nas.local./", "http://db.internal/", "http://box.lan/", "http://box.lan.:8443/", "http://router.home.arpa/", "http://printer/", "http://printer./", "http://printer:631/",
  ];
  const open = [
    "https://example.com/", "https://example.com./", "https://user@example.com/", "https://10.example.com/", "https://127.net/", "https://www.example.com/a?b=http://127.0.0.1", "https://www.example.com/localhost/", "https://example.com/#localhost",
    "https://example.com/x.local", "https://local.example.com/", "https://localhost.example.com/", "https://mylocalhost.com/", "https://lan.example.org/", "https://example.internal.com/", "https://arpa.example.com/",
    "https://172.15.0.1/", "https://172.32.0.1/", "https://100.63.1.1/", "https://100.128.0.1/", "https://8.8.8.8/", "https://11.0.0.1/", "https://[2001:4860:4860::8888]/", "https://[2606:4700::1111]:8443/",
  ];
  for (const u of local) assert.deepEqual({ u, byRule: byRule(u), byExtension: byExtension(u), byAssistant: byAssistant(u) }, { u, byRule: true, byExtension: true, byAssistant: true });
  for (const u of open) assert.deepEqual({ u, byRule: byRule(u), byExtension: byExtension(u), byAssistant: byAssistant(u) }, { u, byRule: false, byExtension: false, byAssistant: false });
  // Connections a page opens for itself are covered by the rules too.
  for (const u of ["ws://127.0.0.1:3791/", "wss://localhost./x", "ws://printer/"]) assert.ok(byRule(u), u);
  assert.ok(!byRule("wss://example.com/socket"));
  // Each rule is small, and none is the one long pattern Chrome might refuse.
  assert.ok(rules.every((r) => (r.condition.regexFilter ?? r.condition.urlFilter ?? "").length < 120));
});

test("version 2, extension: it says whether its block on local addresses is in place, and says so again when that changes", async () => {
  const b = await standInChrome(extensionDir);
  const count = b.inside("LOCAL_RULES").length;
  assert.ok(b.paired, "it proved itself before saying anything else");
  assert.equal(b.hello.version, "0.9.0");
  assert.deepEqual(b.sent.slice(2), [{ type: "status", localBlock: true, why: "" }], "said straight after the handshake, and not before it");
  // The rules are there from the start, every one, for every kind of request this Chrome knows.
  assert.equal(b.rules().length, count);
  assert.ok(b.rules().every((r) => r.action.type === "block" && r.condition.tabIds.length === 1 && r.condition.resourceTypes.includes("main_frame") && r.condition.resourceTypes.includes("websocket")));

  // A tab is opened empty, covered by the rules, and only then sent to the address.
  const { tabId } = await b.ask("open", { url: "https://example.com/" });
  assert.deepEqual(b.did, ["create about:blank", `go ${tabId} https://example.com/`]);
  assert.ok(b.rulesAtGo[0].length === count && b.rulesAtGo[0].every((r) => r.condition.tabIds.includes(tabId)), "the rules covered the tab before it went anywhere");
  await assert.rejects(b.ask("open", { url: "http://localhost./" }), /on this computer or the local network/);
  await assert.rejects(b.ask("navigate", { tabId, url: "http://printer./" }), /on this computer or the local network/);

  // Chrome stops taking one of the rules: the others stay, and the assistant is told which did not.
  b.refuse = (rule) => (/172/.test(rule.condition.regexFilter ?? "") ? "Rule with id 14 specified a more complex regex than allowed" : undefined);
  await b.ask("open", { url: "https://example.org/" });
  assert.equal(b.rules().length, count - 1);
  const off = b.statuses().at(-1);
  assert.equal(off.localBlock, false);
  assert.match(off.why, /Chrome did not take 1 of the \d+ rules \(numbers \d+\): Rule with id 14 specified a more complex regex than allowed/);
  // And when it takes them again, that is said too.
  b.refuse = () => undefined;
  await b.ask("open", { url: "https://example.net/" });
  assert.equal(b.statuses().at(-1).localBlock, true);
  assert.equal(b.statuses().length, 3, "told on each change, not on each tab");

  // A copy running with the permissions of the one before it (Chrome picked up the new file before reload was pressed).
  const old = await standInChrome(extensionDir, { version: "0.7.0", dnr: false });
  assert.equal(old.hello.version, "0.7.0", "the version is the one Chrome holds, not the one in the file");
  assert.equal(old.statuses().at(-1).localBlock, false);
  assert.match(old.statuses().at(-1).why, /not allowed to block requests until its reload button is pressed/);
  const there = await old.ask("open", { url: "https://example.com/" });
  assert.deepEqual(old.did, ["create about:blank", `go ${there.tabId} https://example.com/`], "it still opens pages as before");
  assert.deepEqual(await old.ask("where", { tabId: there.tabId }), { url: "https://example.com/", fenced: false });
});

test("version 2, extension: a tab is kept off the account sites it is told about, and so is a tab its page opens", async () => {
  const b = await standInChrome(extensionDir);
  const local = b.inside("LOCAL_RULES").length;
  const fenceOf = (rules: any[], tabId: number) => rules.find((r) => r.condition.requestDomains && r.condition.tabIds.includes(tabId));
  const { tabId } = await b.ask("open", { url: "https://news.test/", block: ["spotify.com", "bank.test"] });
  // In place before the tab went anywhere: main pages only, those sites only, this tab only.
  assert.deepEqual(fenceOf(b.rulesAtGo[0], tabId).condition, { requestDomains: ["bank.test", "spotify.com"], resourceTypes: ["main_frame"], tabIds: [tabId] });
  assert.equal(fenceOf(b.rulesAtGo[0], tabId).action.type, "block");
  // A second task, working in the owner's bank account, is not kept off its own site; the first still is.
  const mine = (await b.ask("open", { url: "https://bank.test/", block: ["spotify.com"] })).tabId;
  assert.deepEqual(fenceOf(b.rules(), mine).condition.requestDomains, ["spotify.com"]);
  assert.deepEqual(fenceOf(b.rules(), tabId).condition.requestDomains, ["bank.test", "spotify.com"]);
  // The list for a tab can be given again (the task was let through; the owner has a new account).
  assert.equal(await b.ask("fence", { tabId, block: ["bank.test"] }), true);
  assert.deepEqual(fenceOf(b.rules(), tabId).condition.requestDomains, ["bank.test"]);
  assert.equal(await b.ask("fence", { tabId: mine, block: [] }), true);
  assert.equal(fenceOf(b.rules(), mine), undefined);
  assert.equal(b.rules().length, local + 1);
  // Only plain site names are taken.
  for (const bad of [["Spotify.com"], ["*"], ["a b"], "spotify.com", [7]]) await assert.rejects(b.ask("fence", { tabId, block: bad }), /FENCE_NOT_SET/);

  // The tab is stopped at the door of one: the assistant is told where it tried to go, and that there is no page.
  await b.fire("webNavigation.onErrorOccurred", { tabId, frameId: 0, url: "https://login.bank.test/authorize?x=1", error: "net::ERR_BLOCKED_BY_CLIENT" });
  assert.deepEqual(await b.ask("where", { tabId }), { url: "https://login.bank.test/authorize?x=1", fenced: true });
  assert.deepEqual(await b.ask("lines", { tabId }), { lines: [], title: "", url: "https://login.bank.test/authorize?x=1", fenced: true });
  // Some other failure, or a blocked frame inside the page, is not that.
  await b.fire("webNavigation.onErrorOccurred", { tabId: mine, frameId: 0, url: "https://bank.test/x", error: "net::ERR_NAME_NOT_RESOLVED" });
  await b.fire("webNavigation.onErrorOccurred", { tabId: mine, frameId: 4, url: "https://spotify.com/embed", error: "net::ERR_BLOCKED_BY_CLIENT" });
  assert.deepEqual(await b.ask("where", { tabId: mine }), { url: "https://bank.test/", fenced: false });
  // Sent somewhere else, it is a tab like any other again.
  await b.ask("navigate", { tabId, url: "https://news.test/2" });
  assert.deepEqual(await b.ask("where", { tabId }), { url: "https://news.test/2", fenced: false });

  // A tab the page opens by itself, on an account site or a local address: closed at once.
  for (const url of ["https://open.spotify.com/", "https://bank.test/pay?to=x", "http://192.168.1.1/admin", "http://localhost./"]) {
    b.tabs.set(900, { id: 900, windowId: 1, url: "" });
    await b.ask("fence", { tabId, block: ["spotify.com", "bank.test"] });
    await b.fire("webNavigation.onCreatedNavigationTarget", { sourceTabId: tabId, tabId: 900, url });
    assert.ok(!b.tabs.has(900), `${url} was closed`);
  }
  // One opened anywhere else is left open, never becomes a tab the assistant can read, and is held to the same blocks.
  b.tabs.set(901, { id: 901, windowId: 1, url: "https://elsewhere.test/" });
  await b.fire("webNavigation.onCreatedNavigationTarget", { sourceTabId: tabId, tabId: 901, url: "https://elsewhere.test/" });
  assert.ok(b.tabs.has(901));
  await assert.rejects(b.ask("lines", { tabId: 901 }), /not a tab the assistant opened/);
  assert.deepEqual(fenceOf(b.rules(), tabId).condition.tabIds, [tabId, 901]);
  assert.ok(b.rules().filter((r) => !r.condition.requestDomains).every((r) => r.condition.tabIds.includes(901)));
  // It then heads for an account site: closed.
  await b.fire("webNavigation.onBeforeNavigate", { tabId: 901, frameId: 0, url: "https://accounts.spotify.com/login" });
  assert.ok(!b.tabs.has(901));
  // A tab that did not come from one of ours is none of its business.
  b.tabs.set(902, { id: 902, windowId: 2, url: "" });
  await b.fire("webNavigation.onCreatedNavigationTarget", { sourceTabId: 555, tabId: 902, url: "https://open.spotify.com/" });
  await b.fire("webNavigation.onBeforeNavigate", { tabId: 902, frameId: 0, url: "https://open.spotify.com/" });
  assert.ok(b.tabs.has(902));
  // A tab one of our pages opened does not outlive that page's tab.
  b.tabs.set(903, { id: 903, windowId: 1, url: "https://elsewhere.test/" });
  await b.fire("webNavigation.onCreatedNavigationTarget", { sourceTabId: tabId, tabId: 903, url: "https://elsewhere.test/" });
  await b.ask("close", { tabId });
  assert.ok(!b.tabs.has(903) && !b.tabs.has(tabId));
  assert.equal(fenceOf(b.rules(), tabId), undefined);

  // If Chrome will not take the fence, nothing is opened: the tab is closed before it goes anywhere.
  const c = await standInChrome(extensionDir);
  c.refuse = (rule) => (rule.condition.requestDomains ? "requestDomains is not supported" : undefined);
  await assert.rejects(c.ask("open", { url: "https://news.test/", block: ["spotify.com"] }), /FENCE_NOT_SET/);
  assert.deepEqual(c.did, ["create about:blank", "close 101"]);
  // With no account sites to keep off, there is nothing to put up and it opens.
  await c.ask("open", { url: "https://news.test/", block: [] });
  assert.equal(c.did.at(-1), "go 102 https://news.test/");
  assert.equal(c.statuses().at(-1).localBlock, true, "and the block on local addresses stayed in place throughout");
});

test("version 2, extension: a picture is tried twice at most, well apart, and the first failure is the one reported; every frame of a page is named", async () => {
  const b = await standInChrome(extensionDir);
  const { tabId } = await b.ask("open", { url: "https://example.com/" });
  // Both tries fail: two captures and no third, more than 600 ms apart, and the first reason comes back.
  b.did.length = 0;
  b.waits.length = 0;
  b.captures = [new Error("Failed to capture tab: image readback failed"), new Error("This request exceeds the MAX_CAPTURE_VISIBLE_TAB_CALLS_PER_SECOND quota.")];
  await assert.rejects(b.ask("shot", { tabId }), /image readback failed/);
  assert.equal(b.did.filter((d) => d === "capture").length, 2);
  // (2500 is how long a frame is given to say whether it holds a secret, not a pause.)
  assert.deepEqual(b.waits.filter((ms) => ms !== 2500), [150, 650], "one short pause before the first try, and over 600 ms before the second: under a second in all");
  // The first fails and the second works: the picture.
  b.captures = [new Error("Failed to capture tab")];
  assert.match(await b.ask("shot", { tabId }), /^data:image\/jpeg/);
  // A field still holding something secret: no capture at all.
  b.did.length = 0;
  b.inPage = (_frame, name) => name === "pageHoldsSecret";
  await assert.rejects(b.ask("shot", { tabId }), /SECRET_VISIBLE/);
  assert.deepEqual(b.did, []);

  // Every frame is named with whose it is: one with nothing readable in it, one that never answers (taken to be showing), one too small to see.
  b.frames = [
    { frameId: 0, parentFrameId: -1, url: "https://example.com/" },
    { frameId: 4, parentFrameId: 0, url: "https://accounts.spotify.com/widget?x=1" },
    { frameId: 5, parentFrameId: 0, url: "https://ads.test/pixel" },
    { frameId: 6, parentFrameId: 4, url: "https://slow.test/" },
    { frameId: 7, parentFrameId: 0, url: "about:blank" },
  ];
  b.inPage = (frame) => {
    if (frame === 6) throw new Error("the frame did not answer");
    return frame === 4;
  };
  assert.deepEqual(await b.ask("frames", { tabId }), [
    { origin: "https://accounts.spotify.com", shown: true },
    { origin: "https://ads.test", shown: false },
    { origin: "https://slow.test", shown: true },
  ]);

  // Going back from the first page would land on the empty page every tab starts on: it is undone.
  b.did.length = 0;
  b.tabs.get(tabId)!.url = "about:blank";
  await b.ask("back", { tabId });
  assert.deepEqual(b.did, [`back ${tabId}`, `forward ${tabId}`]);
  b.did.length = 0;
  b.tabs.get(tabId)!.url = "https://example.com/earlier";
  await b.ask("back", { tabId });
  assert.deepEqual(b.did, [`back ${tabId}`]);
});
