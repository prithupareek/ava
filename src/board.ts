import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { config, formatTime } from "./config";
import { all, get, kv, run, setKv } from "./db";
import { StoreCall, pageStore, publishPage } from "./llm";
import { needsReply } from "./needs-reply";
import { notify } from "./notify";
import { audit } from "./policy";
import { humanizeToolName, spokenAction } from "./text";
import { OpenRow, OpenSection, openList, settle } from "./tools/open";
import { nextCronRun, plainWords } from "./tools/schedule";
import { ToolDef, ToolError, neutralize } from "./tools/types";

/**
 * The board: one page, on the owner's own claude.ai account, that shows everything open and
 * lets them act on it. The page itself (src/board-page.html) is fixed and holds no data. What
 * it shows is one document in the page's own store, written here by code from the records;
 * what the owner does on it (a tick, an edit, an answer) is written by the page into an
 * "inbox" in the same store, and picked up here.
 *
 * What comes back from the page is handled by code, by kind:
 *   - a tick, a removal, a snooze, an edit of a line, a new to-do: these touch only the
 *     assistant's own records, so code applies them directly, by the row's key, and nothing a
 *     page says can reach further than that;
 *   - a typed answer to a question: words for the assistant to read. They are handed to it as
 *     outside content, marked as typed on the board, so whatever they lead to goes through the
 *     same gate as anything else (a message to someone still gets its card).
 * Nothing on the board is ever an approval.
 */

import { fileURLToPath } from "node:url";
const PAGE = path.join(path.dirname(fileURLToPath(import.meta.url)), "board-page.html");
const dir = path.join(config.dataDir, "documents");

interface Stored {
  id: string;
  data: Record<string, unknown>;
  version: number;
}
/** The documents in what the store's tool answered: one JSON object per line, between its own markers. */
export function storedDocs(answer: string): Stored[] {
  const out: Stored[] = [];
  for (const line of answer.split("\n")) {
    if (!line.startsWith("{")) continue;
    try {
      const d = JSON.parse(line);
      if (typeof d?.id === "string" && d.data && typeof d.data === "object" && Number.isInteger(d.version)) out.push({ id: d.id, data: d.data, version: d.version });
    } catch {
      // not a document line
    }
  }
  return out;
}

/** The board's link: the one this assistant published, or one put in data/board.json when it was set up. */
export function boardUrl(): string | undefined {
  const saved = kv("board_url");
  if (saved) return saved;
  try {
    const url = JSON.parse(fs.readFileSync(path.join(config.dataDir, "board.json"), "utf8"))?.url;
    return typeof url === "string" && /^https:\/\/claude\.ai\/[\w/-]*artifact\/[\w-]+$/.test(url) ? url : undefined;
  } catch {
    return undefined;
  }
}

/** Publish the page if there is none yet, or again when the page's own code has changed. Returns its link. */
async function ensurePage(): Promise<string> {
  const print = crypto.createHash("sha256").update(fs.readFileSync(PAGE)).digest("hex").slice(0, 16);
  const url = boardUrl();
  if (url && (kv("board_page") ?? print) === print) {
    if (!kv("board_page")) setKv("board_page", print);
    if (!kv("board_url")) setKv("board_url", url);
    return url;
  }
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "board.html");
  fs.copyFileSync(PAGE, file);
  const published = await publishPage(file, url, { store: true });
  setKv("board_url", published);
  setKv("board_page", print);
  return published;
}

// ---- what the board shows --------------------------------------------------------------------

const DAY = 24 * 3600_000;
const one = (s: unknown, n = 160) => neutralize(String(s ?? "").replace(/\s+/g, " ").trim().slice(0, n));

/** What the assistant did in the last day without asking: its own record-keeping and changes to the owner's own things, each in a sentence written from the record. */
function doneUnasked(now: number): OpenRow[] {
  const rows = all("SELECT id, at, tool, input FROM audit WHERE at > ? AND outcome IN ('safe: ran', 'ran, no card needed') AND tool NOT IN ('hang_up', 'call_me', 'note_progress', 'log_feedback', 'send_document', 'get_skill', 'write_draft') ORDER BY id DESC LIMIT 40", now - DAY);
  return rows.map((r): OpenRow => {
    let input: unknown = {};
    try {
      input = JSON.parse(String(r.input));
    } catch {
      // cut short when it was written down
    }
    return { key: `did:${r.id}`, title: one(spokenAction(String(r.tool), input, humanizeToolName(String(r.tool))).replace(" Not all of it is said here.", ""), 200), when: formatTime(Number(r.at)), can: [] };
  });
}

/** Everything the board shows, as the one document the page reads: the list first, exactly as the assistant is given it. */
export async function boardState(now = Date.now()): Promise<{ updated: string; updatedText: string; sections: OpenSection[] }> {
  const { sections } = await openList(now);
  const questions: OpenSection = {
    id: "questions",
    title: "Questions from your assistant",
    empty: "No questions waiting.",
    rows: all("SELECT id, text, asked_at, outside FROM questions WHERE answered_at IS NULL ORDER BY id LIMIT 30").map((q): OpenRow => ({ key: `question:${q.id}`, title: one(q.text, 300), when: `asked ${formatTime(Number(q.asked_at))}`, can: ["answer", "remove"], outside: Boolean(q.outside) })),
  };
  const did: OpenSection = { id: "did", title: "Done without asking, last 24 hours", hint: "Tell your assistant to undo any of these.", empty: "Nothing.", rows: doneUnasked(now) };
  const [mine, ...rest] = sections;
  return { updated: new Date(now).toISOString(), updatedText: formatTime(now), sections: [mine, questions, ...rest, did] };
}

/**
 * A mark of how the records stand, without reading anything outside this program: when it
 * changes, the board is out of date. Ages and other words that change by themselves are left out.
 */
async function recordsMark(now: number): Promise<string> {
  const { sections } = await openList(now, { replies: false });
  const lines = sections.flatMap((s) => s.rows.map((r) => `${r.key}|${r.title}|${/\d:\d\d/.test(r.when ?? "") ? r.when : ""}`));
  const asked = all("SELECT id FROM questions WHERE answered_at IS NULL").map((q) => q.id);
  return crypto.createHash("sha1").update(JSON.stringify([lines, asked])).digest("hex");
}

// ---- what the owner did on it ----------------------------------------------------------------

const ACTIONS = new Set(["done", "remove", "snooze", "edit", "answer", "add"]);
/** Nine tomorrow morning, or nine on the same weekday next week, on the owner's clock. */
const later = (when: string, now: number) => nextCronRun(when === "next week" ? `0 9 * * ${new Date(now + 7 * DAY).getDay()}` : "0 9 * * *", new Date(when === "next week" ? now + 6 * DAY : now)) ?? now + DAY;

/**
 * Apply one thing the owner did on the board. Only the assistant's own records can be touched
 * from here, and only by a key of a kind the action is for. Returns what was done, in a few
 * words; or, for a typed answer, the question and the answer for the assistant to read.
 */
export function applyBoardAction(a: Record<string, unknown>, now = Date.now()): { done?: string; answer?: { question: string; words: string }; refused?: string } {
  const raw = String(a.key ?? "").trim().slice(0, 220);
  const key = raw.toLowerCase();
  const action = String(a.action ?? "");
  const value = plainWords(String(a.value ?? ""), 1000);
  if (!ACTIONS.has(action)) return { refused: `an action the board does not have (${one(action, 30)})` };
  const m = key.match(/^(reminder|routine|item|wait|alert|question|new|reply|texts|whatsapp|email):(.+)$/);
  if (!m) return { refused: `a line the board does not have (${one(key, 60)})` };
  const [, kind, rest] = m;
  const id = Number(rest);
  try {
    if (action === "add") {
      if (kind !== "new" || rest !== "todos" || !value) return { refused: "an addition that is not a to-do" };
      run("INSERT INTO list_items (list, text, created_at, outside, added_by, touched_at) VALUES ('to-do', ?, ?, 0, 'owner', ?)", value.slice(0, 240), now, now);
      return { done: `added "${one(value, 80)}" to your to-do list` };
    }
    if (kind === "question") {
      const q = get("SELECT text FROM questions WHERE id = ? AND answered_at IS NULL", id);
      if (!q) return { refused: "a question that is no longer open" };
      if (action === "remove") {
        run("UPDATE questions SET answered_at = ?, answer = '(dismissed on the board)' WHERE id = ?", now, id);
        return { done: `dropped the question "${one(q.text, 80)}"` };
      }
      if (action !== "answer" || !value) return { refused: "a question can only be answered or dropped" };
      run("UPDATE questions SET answered_at = ?, answer = ? WHERE id = ?", now, value, id);
      return { answer: { question: String(q.text), words: value } };
    }
    if (kind === "reply" || kind === "texts" || kind === "whatsapp" || kind === "email") {
      if (action !== "done") return { refused: "a conversation can only be ticked as needing no answer" };
      // Kept under the conversation's own key, as it was shown: it stays off the list until something newer arrives there.
      settle(kind === "reply" ? key : `reply:${key}`, "ignore", one(a.title, 120) || "a conversation", { now });
      return { done: `noted that ${one(a.title, 80)} needs no reply` };
    }
    if (action === "done" || action === "remove") {
      if (!["reminder", "routine", "item", "wait", "alert"].includes(kind) || !Number.isInteger(id)) return { refused: "a line that cannot be closed from the board" };
      const closed = settle(`${kind}:${id}`, action === "done" && kind !== "routine" && kind !== "alert" ? "done" : "cancelled", one(a.title, 200) || `${kind} ${id}`, { because: action === "done" ? "ticked on the board" : "removed on the board", now });
      return { done: closed.trim().replace(/\.$/, "") || `closed ${kind} ${id}` };
    }
    if (action === "snooze") {
      if ((kind !== "reminder" && kind !== "item") || !Number.isInteger(id) || !/^(tomorrow|next week)$/.test(value)) return { refused: "only a to-do can be put off, to tomorrow or next week" };
      if (kind === "item") {
        // A to-do is put off by giving it a time: the one it has is moved, or it gets its first.
        const item = get("SELECT text FROM list_items WHERE id = ? AND done = 0", id);
        if (!item) return { refused: "a to-do that is no longer open" };
        const at = later(value, now);
        const has = get("SELECT id FROM tasks WHERE item_id = ? AND cron IS NULL ORDER BY enabled DESC, id DESC LIMIT 1", id);
        const words = plainWords(String(item.text), 240);
        if (has) run("UPDATE tasks SET enabled = 1, attempts = 0, paused = 0, next_run = ? WHERE id = ?", at, has.id);
        else run("INSERT INTO tasks (name, prompt, cron, next_run, deliver, created_at, outside, plain, source, item_id) VALUES (?, ?, NULL, ?, 'telegram', ?, 0, 1, 'your board', ?)", words.slice(0, 80), words, at, now, id);
        return { done: `set "${one(item.text, 80)}" to come up ${formatTime(at)}` };
      }
      const row = get("SELECT name, cron FROM tasks WHERE id = ?", id);
      if (!row || row.cron) return { refused: "a reminder that is no longer there" };
      const at = later(value, now);
      run("UPDATE tasks SET enabled = 1, attempts = 0, paused = 0, next_run = ? WHERE id = ?", at, id);
      return { done: `moved "${one(row.name, 80)}" to ${formatTime(at)}` };
    }
    if (action === "edit") {
      if (!value) return { refused: "an edit with no words" };
      if (kind === "item" && Number.isInteger(id)) {
        if (!run("UPDATE list_items SET text = ?, touched_at = ? WHERE id = ? AND done = 0", value.slice(0, 240), now, id).changes) return { refused: "a to-do that is no longer open" };
        // Its time, when it has one, says the new words.
        run("UPDATE tasks SET prompt = ?, name = ? WHERE item_id = ? AND plain = 1 AND cron IS NULL", value.slice(0, 240), value.slice(0, 80), id);
        return { done: `changed a to-do to "${one(value, 80)}"` };
      }
      if (kind === "reminder" && Number.isInteger(id)) {
        // Only a plain reminder is a line of words; one that is carried out has instructions, which are not edited from a page.
        if (!run("UPDATE tasks SET prompt = ?, name = ? WHERE id = ? AND plain = 1 AND cron IS NULL", value.slice(0, 240), value.slice(0, 80), id).changes) return { refused: "a reminder whose words cannot be changed from the board" };
        return { done: `changed a reminder to "${one(value, 80)}"` };
      }
      return { refused: "a line whose words cannot be changed from the board" };
    }
  } catch (e) {
    return { refused: (e as Error).message.slice(0, 160) };
  }
  return { refused: "something the board cannot do" };
}

let syncing: Promise<BoardSync> | undefined;
export interface BoardSync {
  url: string;
  done: string[];
  refused: string[];
  answers: Array<{ question: string; words: string }>;
}

/**
 * Bring the board and the records level: pick up what the owner did on the page, apply it, then
 * write the board afresh from the records. One at a time. `handAnswers` is how typed answers
 * reach the assistant (as outside content); without it they are only returned.
 */
export function syncBoard(handAnswers?: (answers: BoardSync["answers"]) => Promise<unknown>): Promise<BoardSync> {
  if (syncing) return syncing;
  syncing = (async (): Promise<BoardSync> => {
    const url = await ensurePage();
    const call = (c: Omit<StoreCall, "url">) => pageStore({ ...c, url } as StoreCall);
    const inbox = storedDocs(await call({ action: "list", collection: "inbox", query: { limit: 100 } })).filter((d) => /^[A-Za-z0-9_-]{1,64}$/.test(d.id));
    const now = Date.now();
    const out: BoardSync = { url, done: [], refused: [], answers: [] };
    // Oldest first, as they were done.
    inbox.sort((x, y) => String(x.data.at ?? "").localeCompare(String(y.data.at ?? "")));
    for (const d of inbox) {
      const r = applyBoardAction(d.data, now);
      if (r.done) out.done.push(r.done);
      if (r.refused) out.refused.push(r.refused);
      if (r.answer) out.answers.push(r.answer);
      audit({ label: "board" }, "board_action", { action: String(d.data.action ?? "").slice(0, 20), key: String(d.data.key ?? "").slice(0, 80) }, r.refused ? `refused: ${r.refused}`.slice(0, 200) : "applied, from the owner's board");
    }
    const state = await boardState(now);
    const known = Number(kv("board_state_version") ?? 0) || storedDocs(await call({ action: "get", collection: "board", doc_id: "state" }))[0]?.version;
    const write = (version?: number) =>
      call({ action: "batch", writes: [{ op: "set", collection: "board", doc_id: "state", data: state as unknown as Record<string, unknown>, ...(version ? { if_version: version } : {}) }, ...inbox.slice(0, 45).map((d) => ({ op: "delete" as const, collection: "inbox", doc_id: d.id, if_version: d.version }))] });
    let answer: string;
    try {
      answer = await write(known);
    } catch {
      // The board's document moved on without this program knowing (it was restarted, say): read where it stands and write once more.
      answer = await write(storedDocs(await call({ action: "get", collection: "board", doc_id: "state" }))[0]?.version);
    }
    const version = Number(answer.match(/set "board"\/"state" \(version (\d+)\)/)?.[1] ?? 0);
    if (version) setKv("board_state_version", String(version));
    else run("DELETE FROM kv WHERE key = 'board_state_version'");
    setKv("board_synced", String(now));
    console.log(`[board] synced: ${inbox.length} thing(s) picked up, ${out.refused.length} refused, ${out.answers.length} answer(s)`);
    if (out.answers.length && handAnswers) await handAnswers(out.answers).catch((e) => console.error("[board] could not hand over the answers:", (e as Error).message));
    return out;
  })().finally(() => void (syncing = undefined));
  return syncing;
}

let handOver: Parameters<typeof syncBoard>[0];
/** The main assistant registers how typed answers from the board reach it. */
export const setBoardAnswers = (fn: typeof handOver) => void (handOver = fn);

let marked: { records?: string; replies?: string; repliesAt: number } = { repliesAt: 0 };
const REPLIES_EVERY = 10 * 60_000;

/**
 * Called every minute. Once the board exists it is brought level in the daytime whenever the
 * records behind it have changed (so within about a minute of anything being added, moved or
 * closed), whenever who is waiting on them has changed (looked at every ten minutes), and
 * otherwise every so often, to pick up what was ticked on the page.
 */
export async function boardTick(now = Date.now()): Promise<void> {
  if (!config.boardSyncMinutes || !boardUrl()) return;
  const hour = Number(new Intl.DateTimeFormat("en-GB", { timeZone: config.timezone, hour: "2-digit", hour12: false }).format(now));
  if (hour < 7 || hour >= 23) return;
  const records = await recordsMark(now).catch(() => marked.records);
  let replies = marked.replies;
  if (now - marked.repliesAt >= REPLIES_EVERY) {
    replies = await needsReply(14, now).then((r) => r.rows.map((w) => `${w.key}|${w.at}`).join("\n")).catch(() => marked.replies);
    marked.repliesAt = now;
  }
  // The first look after a start only takes the mark: the timer decides whether the board is due.
  const changed = (marked.records !== undefined && records !== marked.records) || (marked.replies !== undefined && replies !== marked.replies);
  marked = { ...marked, records, replies };
  if (!changed && now - Number(kv("board_synced") ?? 0) < config.boardSyncMinutes * 60_000) return;
  setKv("board_synced", String(now));
  await syncBoard(handOver).catch((e) => console.error("[board] could not sync:", (e as Error).message));
  // What the sync itself applied from the page is not a change to sync again for.
  marked.records = await recordsMark(Date.now()).catch(() => marked.records);
}
/** Tests start each case with nothing remembered. */
export const forgetBoardMarks = () => void (marked = { repliesAt: 0 });

export const boardTools: ToolDef[] = [
  {
    name: "board",
    description:
      'Their board: one page showing everything open (who is waiting on them, reminders, to-dos, who they are waiting on, your questions for them, cards not yet answered, what you did without asking), where they can tick things off, put them off, edit them, add a to-do and type answers to your questions. action "send": bring it up to date and text them its link; use it when they ask to see what is open, for "the board", or for a summary of everything. action "read": pick up what they have done on it right now and apply it; use it when they say they have updated, ticked or answered things on the board. Ticks and edits are applied by the system; typed answers come back to you to read.',
    risk: "safe",
    input_schema: { type: "object", properties: { action: { type: "string", enum: ["send", "read"] } }, required: ["action"] },
    async run(input, ctx) {
      if (input.action !== "send" && input.action !== "read") throw new ToolError('"action" must be "send" or "read".');
      let r: BoardSync;
      try {
        r = await syncBoard();
      } catch (e) {
        throw new ToolError(`The board could not be reached: ${(e as Error).message}. Tell them, and answer from open_items in a few lines instead.`);
      }
      if (input.action === "send") await notify(`Your board\n${r.url}`);
      // What they typed on a page is words to read, like any other outside text.
      if (r.answers.length) ctx.outputIsOutside = true;
      return [
        input.action === "send" ? "The board is up to date and its link was texted to them. Do not repeat the link; reply with one short line." : "The board has been read and brought up to date.",
        r.done.length ? `Applied from the board: ${r.done.join("; ")}.` : input.action === "read" ? "Nothing new had been ticked or changed on it." : "",
        r.refused.length ? `Not applied: ${r.refused.join("; ")}.` : "",
        ...r.answers.map((a) => `They answered a question of yours on the board.\nYour question: ${neutralize(a.question)}\nTheir answer, typed on the board: ${neutralize(a.words)}`),
      ]
        .filter(Boolean)
        .join("\n");
    },
  },
  {
    name: "ask_later",
    description:
      "Put a question you have for them on their board, to be answered when they get to it: something you need from them that is not urgent (which of two options, whether a list is still wanted, a detail only they know). One question per call, written so it stands on its own. Use this, not a message, when you have several questions or it can wait; they answer on the board and the answer comes back to you. For anything that cannot wait, ask in your reply as usual.",
    risk: "safe",
    input_schema: { type: "object", properties: { question: { type: "string" } }, required: ["question"] },
    run(input, ctx) {
      const text = plainWords(String(input.question ?? ""), 400);
      if (!text) throw new ToolError('"question" is required.');
      if (Number(get("SELECT COUNT(*) AS n FROM questions WHERE answered_at IS NULL")?.n ?? 0) >= 30) throw new ToolError("Thirty questions are already waiting on their board. Ask the most important one in your reply instead.");
      const r = run("INSERT INTO questions (text, asked_at, outside) VALUES (?, ?, ?)", text, Date.now(), ctx.tainted || ctx.afterOutside ? 1 : 0);
      return `Question [${r.lastInsertRowid}] is on their board. When they answer there, it comes back to you. Mention in a few words that it is on the board.`;
    },
  },
];
