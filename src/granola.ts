import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js";
import { config } from "./config";

/**
 * Granola (the meeting notepad) keeps notes for a limited time on a free account. This keeps the
 * assistant's own copy: every half hour, code (no model) asks Granola's own server for the notes
 * that are new or changed and writes one file per meeting into data/meetings. The assistant
 * reads that folder with the meeting_notes tool, so a note is still there after Granola has
 * dropped it.
 *
 * Sign-in is done once by the owner in their own browser (`npm run granola-setup`). What it
 * leaves is kept in data/granola-auth.json, readable only by this account on the Mac. It is
 * never given to a model and never logged.
 *
 * Only two of Granola's look-ups are ever called from here, both read-only. Its tools that
 * change anything are not offered to the assistant at all.
 */

export const GRANOLA_URL = "https://mcp.granola.ai/mcp";
export const GRANOLA_SETUP_PORT = 53683;
export const granolaRedirect = `http://127.0.0.1:${GRANOLA_SETUP_PORT}/callback`;
export const granolaAuthPath = path.join(config.dataDir, "granola-auth.json");
export const meetingsDir = () => path.join(config.dataDir, "meetings");
const indexPath = () => path.join(meetingsDir(), "index.json");
const PULL_EVERY = 30 * 60_000;

// ---- sign-in, kept in a private file -------------------------------------------------------

type Saved = { client?: any; tokens?: any; verifier?: string };
const readAuth = (): Saved => {
  try {
    return JSON.parse(fs.readFileSync(granolaAuthPath, "utf8"));
  } catch {
    return {};
  }
};
function writeAuth(s: Saved) {
  fs.mkdirSync(config.dataDir, { recursive: true });
  fs.writeFileSync(granolaAuthPath, JSON.stringify(s), { mode: 0o600 });
  fs.chmodSync(granolaAuthPath, 0o600);
}
export const granolaSignedIn = () => Boolean(readAuth().tokens);

/**
 * How the connection library keeps and renews the sign-in. `onSignIn` is what happens when
 * Granola wants the owner in front of a browser: the set-up script prints the address, and the
 * running assistant refuses, since it must never open a browser or hand anyone a sign-in link.
 */
export function granolaProvider(onSignIn: (url: URL) => void): OAuthClientProvider & { expectedState: string } {
  const expectedState = crypto.randomBytes(16).toString("hex");
  return {
    expectedState,
    redirectUrl: granolaRedirect,
    clientMetadata: { client_name: "Personal assistant", redirect_uris: [granolaRedirect], grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none" },
    state: () => expectedState,
    clientInformation: () => readAuth().client,
    saveClientInformation: (client) => writeAuth({ ...readAuth(), client }),
    tokens: () => readAuth().tokens,
    saveTokens: (tokens) => writeAuth({ ...readAuth(), tokens }),
    redirectToAuthorization: (url) => onSignIn(url),
    saveCodeVerifier: (verifier) => writeAuth({ ...readAuth(), verifier }),
    codeVerifier: () => readAuth().verifier ?? "",
  };
}

class SignInNeeded extends Error {}

/** One of Granola's look-ups, by name. Swapped for a stand-in in tests. */
export type GranolaCall = (tool: string, args: Record<string, unknown>) => Promise<string>;

async function withGranola<T>(work: (call: GranolaCall) => Promise<T>): Promise<T> {
  if (!granolaSignedIn()) throw new SignInNeeded();
  const provider = granolaProvider(() => {
    throw new SignInNeeded();
  });
  const transport = new StreamableHTTPClientTransport(new URL(GRANOLA_URL), { authProvider: provider });
  const client = new Client({ name: "personal-assistant", version: "0.2.0" });
  try {
    await client.connect(transport);
  } catch (e) {
    // The library reports a sign-in it could not renew in more than one way; all of them mean the same here.
    if (e instanceof SignInNeeded || /unauthorized|invalid_grant|invalid_token/i.test(`${(e as Error).name} ${(e as Error).message}`)) throw new SignInNeeded();
    throw e;
  }
  try {
    return await work(async (tool, args) => {
      const res = await client.callTool({ name: tool, arguments: args }, undefined, { timeout: 120_000 });
      const text = (Array.isArray(res.content) ? res.content : []).map((p: any) => (p.type === "text" ? p.text : "")).join("\n");
      if (res.isError) throw new Error(`${tool} failed: ${text.slice(0, 300)}`);
      return text;
    });
  } finally {
    await client.close().catch(() => {});
  }
}

// ---- the saved copies ----------------------------------------------------------------------

type Index = {
  pulledAt?: number;
  since?: string;
  lapsed?: boolean;
  /** Meetings a listing named that could not be read, and how many pulls running. */
  misses?: Record<string, number>;
  /** `shared`: the note belongs to someone else, who shared it with the owner. */
  meetings: Record<string, { file: string; updated: string; handed?: boolean; shared?: boolean }>;
};
const readIndex = (): Index => {
  try {
    return { meetings: {}, ...JSON.parse(fs.readFileSync(indexPath(), "utf8")) };
  } catch {
    return { meetings: {} };
  }
};
/** The folder of saved notes, private to this account whenever it was made. */
function privateDir() {
  fs.mkdirSync(meetingsDir(), { recursive: true, mode: 0o700 });
  try {
    if (fs.statSync(meetingsDir()).mode & 0o077) fs.chmodSync(meetingsDir(), 0o700);
  } catch {
    // nothing to tighten
  }
}
function writeIndex(i: Index) {
  privateDir();
  fs.writeFileSync(indexPath(), JSON.stringify(i), { mode: 0o600 });
}

const unescape = (s: string) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;|&#39;/g, "'").replace(/&amp;/g, "&");
const attr = (tag: string, name: string) => unescape(tag.match(new RegExp(`\\s${name}="([^"]*)"`))?.[1] ?? "");
const inner = (block: string, name: string) => unescape(block.match(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`))?.[1] ?? "").trim();

/** The meetings a listing names, with when each was last changed. Meetings still to come are left out. */
export function listedMeetings(text: string): { meetings: Array<{ id: string; updated: string }>; next?: string } {
  const meetings = [...text.matchAll(/<meeting\s[^>]*>/g)].map((m) => ({ id: attr(m[0], "id"), updated: attr(m[0], "updated_at") })).filter((m) => m.id);
  const page = text.match(/<pagination\s[^>]*>/)?.[0] ?? "";
  return { meetings, next: attr(page, "next_cursor") || undefined };
}

/** One meeting as Granola returns it, turned into the file that is kept. */
const MAX_NOTE = 1_000_000;
export function meetingFile(block: string): { id: string; updated: string; name: string; body: string; empty: boolean; shared: boolean } | undefined {
  const open = block.match(/<meeting\s[^>]*>/)?.[0];
  if (!open) return undefined;
  const id = attr(open, "id");
  if (!/^[A-Za-z0-9_-]{4,80}$/.test(id)) return undefined;
  // A title is one line, whatever a calendar invitation put in it: a line break there could write a second "When" line and pass an old meeting off as today's.
  const title = attr(open, "title").replace(/\s+/g, " ").trim().slice(0, 300) || "Untitled meeting";
  const at = (attr(open, "meeting_at") || attr(open, "created_at")).trim().split(/\s/)[0];
  // Their own notes come only with a meeting that is theirs: "not_included" is how Granola marks a note someone else owns and has shared.
  const shared = /<private_notes\s[^>]*status="not_included"/.test(block);
  const notes = inner(block, "private_notes");
  const summary = inner(block, "summary");
  const people = inner(block, "known_participants");
  const day = /^\d{4}-\d{2}-\d{2}/.test(at) ? at.slice(0, 10) : "undated";
  const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "meeting";
  const whole = [`# ${title}`, "", `- When: ${at || "not known"}`, `- Granola id: ${id}`, ...(shared ? ["- Whose note: someone else's, shared with them. Its next steps are not theirs unless it says so by name."] : []), ...(people ? [`- People: ${people.replace(/\s*\n\s*/g, "; ")}`] : []), "", ...(notes ? ["## Their own notes", "", notes, ""] : []), ...(summary ? ["## Summary", "", summary, ""] : [])].join("\n");
  const body = whole.length > MAX_NOTE ? `${whole.slice(0, MAX_NOTE)}\n\n[This note was longer than is kept here; the rest was left out.]\n` : whole;
  return { id, updated: attr(open, "updated_at"), name: `${day}_${slug}_${id}.md`, body, empty: !notes && !summary, shared };
}

/**
 * Bring the saved copies up to date. Asks for what changed since the last pull (with an hour's
 * overlap), reads those meetings ten at a time, and writes each to its file. A copy is never
 * removed because Granola no longer has the meeting, and never replaced by an empty one: that is
 * what an expired note looks like.
 */
export async function pullGranola(call: GranolaCall, now = Date.now()): Promise<{ saved: number; seen: number }> {
  const index = readIndex();
  const startedAt = new Date(now - 60 * 60_000).toISOString();
  const filters = { updated_after: index.since ?? "2015-01-01T00:00:00Z", limit: 100, max_participants: 0 };
  const changed: string[] = [];
  let seen = 0;
  let cursor: string | undefined;
  // Whether the whole of what changed was listed: when it was not, the mark of how far the pull has got stays where it is.
  let listedAll = false;
  for (let page = 0; page < 50; page++) {
    const listed = listedMeetings(await call("search_meetings", cursor ? { ...filters, cursor } : filters));
    for (const m of listed.meetings) {
      seen++;
      if (index.meetings[m.id]?.updated !== m.updated && !changed.includes(m.id)) changed.push(m.id);
    }
    if (!listed.next || listed.next === cursor) {
      listedAll = true;
      break;
    }
    cursor = listed.next;
  }
  // Which of them are the owner's own: asked a second time without the notes other people have
  // shared. A meeting only the first listing names belongs to someone else. If Granola will not
  // answer this, each meeting's own mark (see meetingFile) is all there is to go on.
  let own: Set<string> | undefined;
  if (changed.length) {
    try {
      const mine = new Set<string>();
      let at: string | undefined;
      for (let page = 0; page < 50; page++) {
        const listed = listedMeetings(await call("search_meetings", { ...filters, include_shared: false, ...(at ? { cursor: at } : {}) }));
        for (const m of listed.meetings) mine.add(m.id);
        if (!listed.next || listed.next === at) {
          own = mine;
          break;
        }
        at = listed.next;
      }
    } catch {
      own = undefined;
    }
  }
  let saved = 0;
  const missed: string[] = [];
  privateDir();
  while (changed.length) {
    const batch = changed.slice(0, 10);
    const text = await call("get_meetings", { meeting_ids: batch, attachments: "none" });
    const blocks = [...text.matchAll(/<meeting\s[^>]*>[\s\S]*?<\/meeting>/g)].map((m) => meetingFile(m[0])).filter((f): f is NonNullable<typeof f> => Boolean(f));
    // The answer has to be what was asked for and nothing else: a meeting nobody asked for, or
    // the same one twice, means the answer is not to be trusted, and none of it is saved.
    const ids = blocks.map((f) => f.id);
    if (ids.some((id) => !batch.includes(id)) || new Set(ids).size !== ids.length) throw new Error("Granola's answer did not match the meetings asked for, so none of it was saved");
    const got = blocks;
    // Granola leaves the oldest out of an answer that would be too long; those are asked for again.
    // If it returned none of them, the first is given up on for this round so the loop always ends.
    if (!got.length) missed.push(batch[0]);
    for (const id of got.length ? got.map((f) => f.id) : [batch[0]]) if (changed.includes(id)) changed.splice(changed.indexOf(id), 1);
    for (const f of got) {
      const shared = f.shared || (own !== undefined && !own.has(f.id));
      const before = index.meetings[f.id];
      if (f.empty && before && fs.existsSync(path.join(meetingsDir(), before.file))) {
        index.meetings[f.id] = { ...before, updated: f.updated };
        continue;
      }
      if (before && before.file !== f.name) fs.rmSync(path.join(meetingsDir(), path.basename(before.file)), { force: true });
      // The line saying whose note it is goes in whichever way it was found out.
      const body = shared && !f.shared ? f.body.replace(/^(- Granola id: .*)$/m, "$1\n- Whose note: someone else's, shared with them. Its next steps are not theirs unless it says so by name.") : f.body;
      fs.writeFileSync(path.join(meetingsDir(), f.name), body, { mode: 0o600 });
      index.meetings[f.id] = { file: f.name, updated: f.updated, handed: before?.handed, ...(shared ? { shared: true } : {}) };
      saved++;
    }
    writeIndex(index);
  }
  // How far the pull has got moves on only when everything listed was read. A meeting that could
  // not be read is asked for again at the next pull, three pulls running at most: one that never
  // comes back must not hold everything after it in place for good.
  const misses: Record<string, number> = {};
  for (const id of missed) misses[id] = (index.misses?.[id] ?? 0) + 1;
  const hold = !listedAll || Object.values(misses).some((n) => n < 3);
  writeIndex({ ...index, pulledAt: now, since: hold ? index.since : startedAt, lapsed: false, misses });
  return { saved, seen };
}

const SETTLED_FOR = 25 * 60_000;
const FRESH_FOR = 36 * 3600_000;
/**
 * Meetings for the assistant's regular look at what has come in: held in the last day and a
 * half, saved, not changed since the pull before last (Granola goes on revising a summary for a
 * while after a meeting ends), and not handed over before. Each comes as its title line and its
 * next steps, or the start of its notes when it has no such heading.
 */
export function meetingsToHandOver(now = Date.now()): Array<{ id: string; lines: string[] }> {
  const index = readIndex();
  const out: Array<{ id: string; lines: string[] }> = [];
  for (const [id, m] of Object.entries(index.meetings)) {
    // A note someone else shared is kept and can be read when asked for, but its text is theirs: it is not handed to the regular look, so its next steps never become reminders unasked.
    if (m.handed || m.shared) continue;
    const file = path.join(meetingsDir(), path.basename(m.file));
    let text: string;
    try {
      if (now - fs.statSync(file).mtimeMs < SETTLED_FOR) continue;
      text = fs.readFileSync(file, "utf8");
    } catch {
      continue;
    }
    const held = Date.parse(text.match(/^- When: (\S+)/m)?.[1] ?? "");
    if (Number.isNaN(held) || now - held > FRESH_FOR || held > now) continue;
    const steps = text.match(/^#{2,4} (?:Next Steps|Action Items)\s*\n([\s\S]*?)(?=^#{1,4} |(?![\s\S]))/im)?.[1]?.trim();
    const body = steps ? `Next steps:\n${steps}` : text.split(/^## /m).slice(1).join("").trim();
    out.push({ id, lines: [`Meeting "${text.match(/^# (.*)$/m)?.[1] ?? "untitled"}", held ${text.match(/^- When: (\S+)/m)?.[1]} (read it in full with meeting_notes, name ${m.file.replace(/\.md$/, "")})`, ...body.slice(0, 2500).split("\n")] });
  }
  return out.slice(0, 5);
}
/** Mark meetings as handed to the assistant (or, after a wake that failed, as still to hand over). */
export function meetingsHandedOver(ids: string[], handed = true) {
  if (!ids.length) return;
  const index = readIndex();
  for (const id of ids) if (index.meetings[id]) index.meetings[id].handed = handed;
  writeIndex(index);
}

/** Every saved meeting note, newest first: Granola's and any copied in by hand under a sub-folder. */
export function savedMeetings(): Array<{ file: string; name: string }> {
  const out: Array<{ file: string; name: string }> = [];
  const walk = (dir: string, depth: number) => {
    let names: string[] = [];
    try {
      names = fs.readdirSync(dir);
    } catch {
      return;
    }
    for (const n of names) {
      const file = path.join(dir, n);
      const st = fs.lstatSync(file);
      if (st.isDirectory() && depth < 1) walk(file, depth + 1);
      else if (st.isFile() && /\.md$/i.test(n) && !/^readme\.md$/i.test(n) && st.size < 2_000_000) out.push({ file, name: n.replace(/\.md$/i, "") });
    }
  };
  walk(meetingsDir(), 0);
  // A meeting copied in by hand and also saved from Granola is one meeting: the Granola copy is the one listed.
  const own = (m: { file: string }) => path.dirname(m.file) === meetingsDir();
  // Granola's files are named day_title_id, and the title holds no underscore: the id is everything after the second one.
  const fromGranola = out.filter(own).map((m) => titleOf(m.name.split("_").slice(0, 2).join(" ")));
  return out.filter((m) => own(m) || !fromGranola.some((g) => g.day && g.day === titleOf(m.name).day && alike(g.words, titleOf(m.name).words))).sort((a, b) => b.name.localeCompare(a.name));
}

/** A note's day and the words of its title, from its file name, for telling two copies of one meeting. */
const titleOf = (name: string) => ({ day: name.match(/\d{4}-\d{2}-\d{2}/)?.[0] ?? "", words: new Set(name.toLowerCase().replace(/\d{4}-\d{2}-\d{2}/, " ").split(/[^a-z0-9]+/).filter((w) => w.length > 1)) });
const alike = (a: Set<string>, b: Set<string>) => {
  if (!a.size || !b.size) return false;
  const both = [...a].filter((w) => b.has(w)).length;
  return both / Math.min(a.size, b.size) >= 0.75 && both / Math.max(a.size, b.size) >= 0.5;
};

/** The half-hourly pull. Looks every minute, so a first sign-in is picked up without a restart. */
export function startGranola(tell: (message: string) => void) {
  let busy = false;
  const tick = async () => {
    if (busy || !granolaSignedIn()) return;
    const index = readIndex();
    if (index.lapsed || Date.now() - (index.pulledAt ?? 0) < PULL_EVERY) return;
    busy = true;
    try {
      const r = await withGranola((call) => pullGranola(call));
      console.log(`[granola] looked at ${r.seen} changed meeting${r.seen === 1 ? "" : "s"}, saved ${r.saved}`);
    } catch (e) {
      if (e instanceof SignInNeeded) {
        // Said once, then quiet until the owner has signed in again (which clears the mark).
        writeIndex({ ...readIndex(), lapsed: true });
        console.error("[granola] the sign-in has run out. Run: npm run granola-setup");
        tell("Granola's sign-in has run out, so meeting notes are not being saved. On the Mac, run: npm run granola-setup");
      } else {
        // Try again at the next half hour, not every minute.
        writeIndex({ ...readIndex(), pulledAt: Date.now() });
        console.error(`[granola] could not pull meeting notes: ${(e as Error).message.slice(0, 200)}`);
      }
    } finally {
      busy = false;
    }
  };
  console.log(granolaSignedIn() ? "[granola] saving meeting notes every 30 minutes" : "[granola] off: run `npm run granola-setup` to save meeting notes");
  setInterval(() => void tick(), 60_000).unref();
  setTimeout(() => void tick(), 20_000).unref();
}

/** After a fresh sign-in: clear the "run out" mark and make the next look pull straight away. */
export function granolaSignedInAgain() {
  const index = readIndex();
  writeIndex({ ...index, lapsed: false, pulledAt: 0 });
}
