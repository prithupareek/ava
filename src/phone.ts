import crypto from "node:crypto";
import { execFile } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { config } from "./config";
import { notify } from "./notify";

/**
 * A page only the owner's own phone can open, for typing what must never pass through a chat
 * or a model: a website's password, or a code a website has sent them.
 *
 * It is not on the public internet. The Mac and the phone are joined by Tailscale, a private
 * network of the owner's own devices, and this page is published only inside it
 * (`tailscale serve`), at an https address nothing outside that network can reach. Traffic is
 * encrypted from the phone to this Mac. The tunnel that phone calls come in through has no
 * part in it.
 *
 * Three things must all hold for anything typed here to be accepted:
 *   1. The request came through Tailscale on this Mac. The page listens on a private socket in
 *      the data folder, not on a network port, so nothing else can reach it at all: not
 *      another computer, and not a web page open in the assistant's own browser.
 *   2. Tailscale says the request is from the owner's own Tailscale account.
 *   3. It carries a link the assistant made a moment ago, which works once and expires.
 */

const socketPath = path.join(config.dataDir, "phone.sock");
// Inside Tailscale the page is on a port of its own. Port 443 of the same name may be the
// public door phone calls come in through, and that door is never pointed at this page.
const PRIVATE_PORT = 8443;
const LINK_MINUTES = 15;

type PhoneAnswer = { username?: string; password?: string; code?: string } | "declined" | "timeout";

interface Waiting {
  kind: "login" | "code";
  /** A sign-in with no password: only who to sign in as (a phone number or an email). */
  passwordless?: boolean;
  host: string;
  what: string;
  username?: string;
  expires: number;
  done: (a: PhoneAnswer) => void;
}
const waiting = new Map<string, Waiting>();

// ---- Tailscale -------------------------------------------------------------------------------

const tailscale = (args: string[], ms = 10_000) =>
  new Promise<string>((resolve, reject) => execFile(config.tailscaleBin, ["--socket", config.tailscaleSocket, ...args], { timeout: ms, maxBuffer: 4 << 20 }, (e, out, err) => (e ? reject(new Error(String(err || e.message).trim().split("\n")[0])) : resolve(String(out)))));

let serving: Promise<unknown> = Promise.resolve();
/**
 * Publish a private socket inside the owner's network, on a port of its own. Tailscale refuses
 * two changes at once, so they are made one after another, and one that is refused is tried again.
 */
export function serveInside(port: number, socket: string): Promise<string> {
  const once = () => tailscale(["serve", "--bg", `--https=${port}`, `unix:${socket}`], 20_000);
  const job = serving.then(() => once().catch(() => new Promise((r) => setTimeout(r, 1500)).then(once)));
  serving = job.catch(() => {});
  return job;
}

type PhoneStatus = { base: string; login: string } | { problem: string };

const SETUP = "Signing in from their phone is not set up on the Mac yet: someone has to run `npm run phone-setup` there once.";

async function tailscaleStatus(): Promise<PhoneStatus> {
  let s: any;
  try {
    s = JSON.parse(await tailscale(["status", "--json"]));
  } catch {
    return { problem: SETUP };
  }
  if (s.BackendState !== "Running") return { problem: `${SETUP} (Tailscale on the Mac is not signed in.)` };
  const name = String(s.Self?.DNSName ?? "").replace(/\.$/, "");
  const login = String(s.User?.[String(s.Self?.UserID)]?.LoginName ?? "").toLowerCase();
  if (!name || !login) return { problem: `${SETUP} (Tailscale did not say what this Mac is called or whose it is.)` };
  return { base: `https://${name}:${PRIVATE_PORT}`, login };
}

let cached: { at: number; status: PhoneStatus } | undefined;
let statusOf = async (): Promise<PhoneStatus> => {
  if (cached && Date.now() - cached.at < 30_000 && "base" in cached.status) return cached.status;
  cached = { at: Date.now(), status: await tailscaleStatus() };
  return cached.status;
};
/** Tests stand in for Tailscale. */
export const setPhoneStatus = (fn: typeof statusOf) => void (statusOf = fn);
export const phoneStatus = () => statusOf();

// ---- asking -----------------------------------------------------------------------------------

/**
 * Ask the owner to type something on their phone and wait for it. They are sent a link in the
 * chat; what they type comes back here and goes nowhere else.
 */
export async function askOnPhone(o: { kind: "login" | "code"; host: string; what: string; username?: string; passwordless?: boolean; signal?: AbortSignal }): Promise<PhoneAnswer | { problem: string }> {
  const status = await statusOf();
  if ("problem" in status) return status;
  const token = crypto.randomBytes(24).toString("base64url");
  const answer = new Promise<PhoneAnswer>((resolve) => {
    const finish = (a: PhoneAnswer) => {
      if (!waiting.delete(token)) return;
      clearTimeout(timer);
      resolve(a);
    };
    const timer = setTimeout(() => finish("timeout"), LINK_MINUTES * 60_000);
    timer.unref?.();
    o.signal?.addEventListener("abort", () => finish("timeout"), { once: true });
    waiting.set(token, { kind: o.kind, passwordless: o.passwordless, host: o.host, what: o.what, username: o.username, expires: Date.now() + LINK_MINUTES * 60_000, done: finish });
  });
  await notify(
    `${o.kind === "code" ? `${o.host} is asking for a code.` : o.passwordless ? `To sign in to ${o.host} I need the phone number or email you sign in with there.` : `To sign in to ${o.host} I need your password.`} Open this on your phone (Tailscale has to be on) and type it there, not here:\n${status.base}/s/${token}\nIt works once, for ${LINK_MINUTES} minutes. Anything you type in this chat instead would not be used.`,
    { loud: true },
  );
  return answer;
}

// ---- the page ---------------------------------------------------------------------------------

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

const STYLE = `*{box-sizing:border-box}body{margin:0;background:#fbfaf8;color:#1d1c1a;font:17px/1.5 system-ui,-apple-system,sans-serif}@media (prefers-color-scheme: dark){body{background:#171614;color:#ebe8e2}input{background:#22201d;color:#ebe8e2;border-color:#45413a}.site{background:#22201d}}main{max-width:26rem;margin:0 auto;padding:32px 16px}h1{font-size:1.25rem;margin:0 0 16px}.site{font:600 1.15rem ui-monospace,Menlo,monospace;background:#f1eee8;border-radius:8px;padding:12px;margin:0 0 8px;overflow-wrap:anywhere}p{margin:0 0 16px}.small{font-size:.85rem;opacity:.7}label{display:block;font-size:.85rem;margin:16px 0 6px}input{width:100%;font:inherit;padding:12px;border:1px solid #cfcabf;border-radius:8px}button{width:100%;font:inherit;font-weight:600;padding:14px;margin-top:20px;border:0;border-radius:8px;background:#9a4a2b;color:#fff}button.no{background:none;color:inherit;border:1px solid #cfcabf;font-weight:400}`;

const page = (title: string, body: string) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="no-referrer"><title>${esc(title)}</title><style>${STYLE}</style></head><body><main>${body}</main></body></html>`;

function form(w: Waiting): string {
  const fields =
    w.kind === "login"
      ? `<label for="u">${w.passwordless ? "Phone number or email you sign in with" : "Username or email"}</label><input id="u" name="username" autocomplete="off" autocapitalize="none" autocorrect="off" spellcheck="false" value="${esc(w.username ?? "")}" required>${w.passwordless ? "" : `<label for="p">Password</label><input id="p" name="password" type="password" autocomplete="off" required>`}`
      : `<label for="c">The code</label><input id="c" name="code" inputmode="numeric" autocomplete="one-time-code" autocapitalize="none" autocorrect="off" required>`;
  return page(
    `${config.assistantName}: ${w.kind === "login" ? "sign in" : "code"}`,
    `<h1>${esc(config.assistantName)} ${w.kind === "login" ? "wants to sign in to" : "needs the code for"}</h1><p class="site">${esc(w.host)}</p><p class="small">Check this is the site you expect. What you type is typed into that site only${w.kind === "code" ? "" : w.passwordless ? ". This site has no password: it will send you a code next, and you will get another link to type it" : ", and the password is then kept in your Mac's keychain so you are not asked again"}.</p><p>For: ${esc(w.what.slice(0, 200))}</p><form method="post" autocomplete="off">${fields}<button type="submit" name="go" value="yes">${w.kind === "login" ? "Sign in" : "Enter code"}</button><button class="no" type="submit" name="go" value="no" formnovalidate>Don't</button></form>`,
  );
}

const HEADERS = {
  "Content-Type": "text/html; charset=utf-8",
  "Cache-Control": "no-store",
  "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
};

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let body = "";
    req.on("data", (c) => {
      body += c;
      if (body.length > 8000) req.destroy();
    });
    req.on("end", () => resolve(body));
    req.on("error", reject);
    req.on("close", () => reject(new Error("closed")));
  });
}

async function handle(req: http.IncomingMessage, res: http.ServerResponse) {
  const send = (code: number, title: string, text: string) => res.writeHead(code, HEADERS).end(page(title, `<h1>${esc(title)}</h1><p>${esc(text)}</p>`));
  // Tailscale puts the account a request came from in this header, and strips any copy of it
  // that the sender wrote themselves. A request without it did not come from a person on the
  // owner's private network (it would be missing, for one, if this were ever made public).
  const status = await statusOf();
  const from = String(req.headers["tailscale-user-login"] ?? "").toLowerCase();
  if ("problem" in status || !from || from !== status.login) return void res.writeHead(403, { "Content-Type": "text/plain" }).end("Not allowed.");

  const url = new URL(req.url ?? "/", "http://x");
  if (url.pathname === "/" && req.method === "GET") return send(200, `${config.assistantName} can see your phone`, "This is the private page for signing in. When a sign-in needs you, the link arrives in the chat.");
  const token = url.pathname.match(/^\/s\/([\w-]{20,64})$/)?.[1];
  const w = token ? waiting.get(token) : undefined;
  if (!token || !w || w.expires < Date.now()) return send(404, "This link is no longer good", "It has been used, or it ran out. If the sign-in is still wanted, a new link will arrive in the chat.");
  if (req.method === "GET") return void res.writeHead(200, HEADERS).end(form(w));
  if (req.method !== "POST") return send(405, "Not allowed", "");

  const body = new URLSearchParams(await readBody(req));
  if (body.get("go") !== "yes") {
    w.done("declined");
    return send(200, "Okay, not signing in", "Nothing was typed anywhere. You can close this.");
  }
  // Never trimmed or changed: a password is used exactly as typed. A code loses its spaces.
  const answer = w.kind === "login" ? { username: (body.get("username") ?? "").trim(), password: w.passwordless ? "" : (body.get("password") ?? "") } : { code: (body.get("code") ?? "").replace(/\s+/g, "") };
  if (w.kind === "login" ? !answer.username || (!w.passwordless && !answer.password) || answer.password!.length > 256 || answer.username!.length > 320 : !/^[\w-]{3,64}$/.test(answer.code ?? "")) {
    return void res.writeHead(400, HEADERS).end(form(w));
  }
  w.done(answer);
  send(200, "Got it", w.kind === "login" ? `Signing in to ${w.host} now. You can close this.` : "Entering the code now. You can close this.");
}

// ---- starting ---------------------------------------------------------------------------------

let server: http.Server | undefined;

export function startPhone(socket = socketPath): http.Server {
  if (server) return server;
  fs.rmSync(socket, { force: true });
  server = http.createServer((req, res) => {
    handle(req, res).catch(() => {
      // Nothing about the request is logged: it may hold a password.
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
  });
  // Created closed to everyone but the owner from its first moment, not tightened afterwards.
  const umask = process.umask(0o077);
  server.on("error", () => process.umask(umask));
  server.listen(socket, () => {
    process.umask(umask);
    fs.chmodSync(socket, 0o600);
    // Publish it inside the owner's private network. This only repeats what the setup did, so a
    // changed socket path or a cleared Tailscale setting does not need the setup run again.
    if (socket !== socketPath || !fs.existsSync(config.tailscaleSocket)) return;
    void statusOf().then((s) => {
      if ("problem" in s) return console.log("[phone] signing in from the phone is off: run `npm run phone-setup` to set it up");
      serveInside(PRIVATE_PORT, socket)
        .then(() => console.log(`[phone] the sign-in page is at ${s.base}, reachable only from ${s.login}'s own devices`))
        .catch((e) => console.error(`[phone] could not publish the sign-in page inside Tailscale: ${(e as Error).message}. Run \`npm run phone-setup\`.`));
    });
  });
  server.on("error", (e) => console.error("[phone] the sign-in page could not start:", e.message));
  return server;
}

export function stopPhone() {
  for (const w of [...waiting.values()]) w.done("timeout");
  server?.close();
  server = undefined;
}
