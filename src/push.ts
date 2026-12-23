import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { config } from "./config";
import { all, run } from "./db";
import { ToolError } from "./tools/types";

/**
 * Notifications on the owner's own devices, by the standard every browser has for it (Web Push,
 * RFC 8291 and 8292). The phone's maker carries the message, sealed on this Mac with a key only
 * that device holds: it can see that something was sent, and not what. The key this Mac signs
 * with is made here, kept in the data folder and never leaves it.
 */
interface Subscription {
  endpoint: string;
  p256dh: string;
  auth: string;
}
/** The services browsers use. A page cannot make this Mac send to any other address. */
const CARRIERS = /^(?:[a-z0-9-]+\.)*(?:push\.apple\.com|fcm\.googleapis\.com|push\.services\.mozilla\.com|notify\.windows\.com)$/;
const b64u = (b: Buffer | ArrayBuffer) => Buffer.from(b as Buffer).toString("base64url");

const keyFile = path.join(config.dataDir, "push-key.pem");
let key: crypto.KeyObject | undefined;
function signingKey(): crypto.KeyObject {
  if (key) return key;
  if (!fs.existsSync(keyFile)) fs.writeFileSync(keyFile, crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
  return (key = crypto.createPrivateKey(fs.readFileSync(keyFile)));
}
/** The public half as a page gives it to the browser. */
export function pushKey(): string {
  const jwk = crypto.createPublicKey(signingKey()).export({ format: "jwk" });
  return b64u(Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x!, "base64url"), Buffer.from(jwk.y!, "base64url")]));
}

/** Seal a message for one device (RFC 8291, aes128gcm). `with_` fixes what is otherwise random, for a test against the standard's own example. */
export function seal(text: string, sub: Pick<Subscription, "p256dh" | "auth">, with_?: { privateKey: Buffer; salt: Buffer }): Buffer {
  const theirs = Buffer.from(sub.p256dh, "base64url");
  const mine = crypto.createECDH("prime256v1");
  if (with_) mine.setPrivateKey(with_.privateKey);
  else mine.generateKeys();
  const own = mine.getPublicKey();
  const salt = with_?.salt ?? crypto.randomBytes(16);
  const derive = (ikm: Buffer, s: Buffer, info: Buffer | string, n: number) => Buffer.from(crypto.hkdfSync("sha256", ikm, s, info, n));
  const ikm = derive(mine.computeSecret(theirs), Buffer.from(sub.auth, "base64url"), Buffer.concat([Buffer.from("WebPush: info\0"), theirs, own]), 32);
  const cipher = crypto.createCipheriv("aes-128-gcm", derive(ikm, salt, "Content-Encoding: aes128gcm\0", 16), derive(ikm, salt, "Content-Encoding: nonce\0", 12));
  const sealed = Buffer.concat([cipher.update(Buffer.concat([Buffer.from(text), Buffer.from([2])])), cipher.final(), cipher.getAuthTag()]);
  const size = Buffer.alloc(4);
  size.writeUInt32BE(4096);
  return Buffer.concat([salt, size, Buffer.from([own.length]), own, sealed]);
}
/** Who is sending, signed. The contact it asks for is a made-up one: nothing about the owner goes with it. */
function pass(endpoint: string): string {
  const part = (o: object) => b64u(Buffer.from(JSON.stringify(o)));
  const said = `${part({ typ: "JWT", alg: "ES256" })}.${part({ aud: new URL(endpoint).origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: "mailto:push@example.com" })}`;
  return `vapid t=${said}.${b64u(crypto.sign("sha256", Buffer.from(said), { key: signingKey(), dsaEncoding: "ieee-p1363" }))}, k=${pushKey()}`;
}

export function subscribe(v: unknown): void {
  const s = (v ?? {}) as { endpoint?: unknown; keys?: { p256dh?: unknown; auth?: unknown } };
  let host = "";
  try {
    const u = new URL(String(s.endpoint));
    if (u.protocol === "https:" && !u.port && !u.username) host = u.hostname;
  } catch {
    // not an address
  }
  const [p256dh, auth] = [String(s.keys?.p256dh ?? ""), String(s.keys?.auth ?? "")];
  if (!CARRIERS.test(host) || Buffer.from(p256dh, "base64url").length !== 65 || Buffer.from(auth, "base64url").length !== 16) throw new ToolError("This device's notifications could not be set up.");
  run("INSERT INTO push_devices (endpoint, p256dh, auth, at) VALUES (?, ?, ?, ?) ON CONFLICT(endpoint) DO UPDATE SET p256dh = excluded.p256dh, auth = excluded.auth", String(s.endpoint).slice(0, 1000), p256dh, auth, Date.now());
}
export const unsubscribe = (endpoint: unknown) => void run("DELETE FROM push_devices WHERE endpoint = ?", String(endpoint));
export const pushDevices = () => Number(all("SELECT COUNT(*) AS n FROM push_devices")[0].n);

export interface Notice {
  title: string;
  body: string;
  /** Notices with the same tag replace each other on the screen. */
  tag?: string;
  /** The number on the app's icon. */
  count?: number;
}
let post = (url: string, init: RequestInit) => fetch(url, init);
/** Tests stand in for the phone maker's service. */
export const setPushPost = (fn?: typeof post) => void (post = fn ?? ((url, init) => fetch(url, init)));
/** Ring every device that asked for it. Resolves to how many took it. One that is gone for good is forgotten. */
export async function push(n: Notice): Promise<number> {
  const text = JSON.stringify({ t: n.title.slice(0, 120), b: n.body.slice(0, 600), k: n.tag ?? "", n: n.count ?? 0 });
  const took = await Promise.all(
    all("SELECT endpoint, p256dh, auth FROM push_devices").map(async (d) => {
      try {
        const res = await post(String(d.endpoint), { method: "POST", headers: { TTL: "86400", Urgency: "high", "Content-Encoding": "aes128gcm", "Content-Type": "application/octet-stream", Authorization: pass(String(d.endpoint)) }, body: new Uint8Array(seal(text, d as unknown as Subscription)), signal: AbortSignal.timeout(20_000) });
        if (res.status === 404 || res.status === 410) unsubscribe(d.endpoint);
        else if (!res.ok) console.error(`[push] a device's service refused a notification: ${res.status} ${(await res.text().catch(() => "")).slice(0, 120)}`);
        return res.ok;
      } catch (e) {
        console.error("[push] could not send a notification:", (e as Error).message);
        return false;
      }
    }),
  );
  return took.filter(Boolean).length;
}
