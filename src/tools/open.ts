import { formatTime, today } from "../config";
import { all, get, run } from "../db";
import { refreshPage } from "../documents";
import { notify } from "../notify";
import { pendingCards } from "../policy";
import { ago } from "./notes";
import { firedOneOff, plainWords } from "./schedule";
import { ToolDef, ToolError, neutralize, requireString } from "./types";

/**
 * What is open, as one list built by code, and the one way anything on it is closed.
 *
 * Four words are used for things kept for later, here and everywhere the owner sees them:
 *   - a reminder: a line shown to them at a time;
 *   - a routine: something the assistant carries out by itself on a schedule, or keeps checking;
 *   - waiting on: someone owes a reply;
 *   - a to-do: theirs, on a list, with no time attached.
 * Each has a key (reminder:57, routine:3, wait:9, item:412, alert:2, list:packing). The list is
 * read from the records each time, every line says how old it is and where it came from, and
 * what the owner has settled is kept and shown so it is not raised a second time.
 */

const DAY = 24 * 3600_000;
const STALE_DAYS = 5;
const STATUSES = ["done", "paid", "ignore", "not_mine", "cancelled", "keep_quiet"] as const;
const one = (s: unknown, n = 160) => neutralize(String(s ?? "").replace(/\s+/g, " ").trim().slice(0, n));

/** One line of the open list as the board shows it. */
export interface OpenRow {
  key: string;
  title: string;
  detail?: string;
  /** When it goes off, went off, or was set, as words. */
  when?: string;
  meta?: string;
  /** What can be done to it from the board. */
  can: Array<"done" | "snooze" | "edit" | "remove" | "answer" | "undo">;
  outside?: boolean;
}
export interface OpenSection {
  id: string;
  title: string;
  hint?: string;
  empty?: string;
  /** Placeholder for a box that adds a new line here, when the board can. */
  add?: string;
  rows: OpenRow[];
}

/** A one-off reminder that has gone off and was neither marked done nor settled: still theirs to do, as far as the record knows. */
function wentOff(sinceMs: number, untilMs: number, now: number) {
  const settledKeys = new Set(all("SELECT key FROM settled WHERE key LIKE 'reminder:%' AND at > ?", now - 45 * DAY).map((s) => String(s.key)));
  return all("SELECT id, name, last_run, outside FROM tasks WHERE enabled = 0 AND cron IS NULL AND last_run IS NOT NULL AND last_run > ? AND last_run <= ? ORDER BY last_run DESC LIMIT 60", sinceMs, untilMs).filter(
    (t) => !settledKeys.has(`reminder:${t.id}`) && !/^\[(marked done|closed as done|removed by them)|^NOTHING_TO_REPORT\s*$/.test(String(get("SELECT result FROM task_runs WHERE task_id = ? ORDER BY id DESC LIMIT 1", t.id)?.result ?? "[removed by them]")),
  );
}

/** The open list as text for the assistant, as sections for the board, and whether any of it was written in a run that had read outside content. */
export function openItems(now = Date.now(), asking = true): { text: string; outside: boolean; sections: OpenSection[] } {
  let outside = false;
  const seen = (rows: Array<Record<string, any>>) => {
    if (rows.some((r) => r.outside)) outside = true;
    return rows;
  };
  const sections: string[] = [];
  const board: OpenSection[] = [];
  const section = (title: string, lines: string[]) => void (lines.length && sections.push(`${title}\n${lines.join("\n")}`));

  // ---- reminders
  const coming = seen(all("SELECT id, name, next_run, paused, created_at, outside, plain FROM tasks WHERE enabled = 1 AND cron IS NULL AND next_run IS NOT NULL AND next_run < ? ORDER BY next_run LIMIT 40", now + 7 * DAY));
  section(
    "Reminders set to go off in the next 7 days. The time is when the reminder goes off; it is NOT a deadline for the thing itself, so never say something is \"due\" then",
    coming.map((t) => `- reminder:${t.id} | ${t.next_run < now ? "was to go off" : "reminder goes off"} ${formatTime(t.next_run)}${t.paused ? " (paused)" : ""} | ${one(t.name)} | set ${ago(t.created_at, now)}${t.outside ? ", after reading mail or messages" : ""}`),
  );
  const recent = seen(wentOff(now - 3 * DAY, now, now));
  section(
    "Reminders that went off in the last 3 days and were not marked done. Whether they did the thing is not in the record: look (what they have sent, their calendar) before calling one open, and ask rather than assume",
    recent.map((t) => `- reminder:${t.id} | went off ${formatTime(t.last_run)}, Done not pressed | ${one(t.name)}`),
  );
  const older = seen(wentOff(now - 30 * DAY, now - 3 * DAY, now));
  section(
    "Older reminders that went off and were never marked done (4 to 30 days ago). NOT to be read out or raised: they are here only so that when they say one of these is finished, you can settle it by its key",
    older.map((t) => `- reminder:${t.id} | went off ${today(t.last_run)} | ${one(t.name, 80)}`),
  );
  board.push({
    id: "reminders",
    title: "Reminders",
    hint: "The time is when you are reminded, not a deadline.",
    empty: "No reminders in the next week.",
    rows: [
      ...coming.map((t): OpenRow => ({ key: `reminder:${t.id}`, title: one(t.name), when: `${t.next_run < now ? "was to go off" : "goes off"} ${formatTime(t.next_run)}${t.paused ? " (paused)" : ""}`, can: ["done", "snooze", ...(t.plain ? (["edit"] as const) : []), "remove"], outside: Boolean(t.outside) })),
      ...recent.map((t): OpenRow => ({ key: `reminder:${t.id}`, title: one(t.name), when: `went off ${formatTime(t.last_run)}`, meta: "not marked done", can: ["done", "snooze", "remove"], outside: Boolean(t.outside) })),
    ],
  });

  // ---- to-dos. A list for an event or trip that is over is not open at all. Items the assistant put on
  // a list nobody has ever ticked anything off, untouched for days, were most likely its own idea.
  const over = new Set(all("SELECT name FROM lists WHERE relevant_until IS NOT NULL AND relevant_until < ?", now).map((l) => String(l.name)));
  const state = new Map(all("SELECT list, SUM(done) AS ticked, MAX(COALESCE(touched_at, created_at)) AS changed FROM list_items GROUP BY list").map((l) => [String(l.list), { ticked: Number(l.ticked), changed: Number(l.changed) }]));
  const open: string[] = [];
  const todo: OpenRow[] = [];
  const stale = new Map<string, string[]>();
  for (const i of all("SELECT id, list, text, added_by, created_at, touched_at, outside FROM list_items WHERE done = 0 ORDER BY list, id LIMIT 200")) {
    if (over.has(i.list)) continue;
    seen([i]);
    const l = state.get(i.list)!;
    if (i.added_by !== "owner" && !l.ticked && now - l.changed > STALE_DAYS * DAY) {
      stale.set(i.list, [...(stale.get(i.list) ?? []), one(i.text, 60)]);
      continue;
    }
    open.push(`- item:${i.id} | on the "${one(i.list, 40)}" list | ${one(i.text)} | added by ${i.added_by === "owner" ? "them" : "you"} ${ago(i.created_at, now)}${i.touched_at && i.touched_at - i.created_at > 60_000 ? `, last touched ${ago(i.touched_at, now)}` : ""}`);
    todo.push({ key: `item:${i.id}`, title: one(i.text), meta: `${one(i.list, 40)} list · added ${i.added_by === "owner" ? "by you" : "by your assistant"} ${ago(i.created_at, now)}`, can: ["done", "edit", "remove"], outside: Boolean(i.outside) });
  }
  section("To-dos: on their lists, not ticked", open);
  board.push({ id: "todos", title: "To-dos", empty: "Nothing on your lists.", add: "Add a to-do", rows: todo });

  // ---- waiting on
  const waits = all("SELECT id, who, where_ AS place, about, quiet, no_nudge, until, created_at FROM watches WHERE enabled = 1 ORDER BY id LIMIT 30");
  const place = (w: Record<string, any>) => (w.place === "texts" ? "text" : one(w.place, 20));
  section(
    "Waiting on: people they are waiting to hear from",
    waits.map(
      (w) =>
        `- wait:${w.id} | ${one(w.who, 60)} by ${place(w)}${w.about ? ` | about: ${one(w.about, 120)}` : ""} | ${w.no_nudge ? "they said to keep waiting and NOT to nudge or ask about it again" : w.quiet ? "no reply yet to what was sent" : "they asked to be told when this person writes"}, ${ago(w.created_at, now)}`,
    ),
  );
  board.push({
    id: "waiting",
    title: "Waiting on others",
    empty: "You are not waiting on anyone.",
    rows: waits.map((w): OpenRow => ({ key: `wait:${w.id}`, title: `${one(w.who, 60)}, by ${place(w)}`, detail: w.about ? one(w.about, 140) : undefined, when: `since ${ago(w.created_at, now)}`, meta: w.no_nudge ? "you said not to nudge" : undefined, can: ["done", "remove"] })),
  });

  // ---- routines: what the assistant carries out or keeps checking by itself
  const routines = seen(all("SELECT id, name, cron, next_run, paused, outside FROM tasks WHERE enabled = 1 AND cron IS NOT NULL ORDER BY id LIMIT 40"));
  const alerts = seen(all("SELECT id, kind, what, every_minutes, until, outside FROM alerts WHERE enabled = 1 ORDER BY id LIMIT 40"));
  const alertWords = (a: Record<string, any>) => (a.kind === "digest" ? `a round-up every ${a.every_minutes >= 7 * 24 * 60 ? "week" : "day"}` : `checked every ${a.every_minutes} min until ${formatTime(a.until)}`);
  section("Routines: what you carry out or keep checking by yourself (not things for them to do; do not read these out as open)", [
    ...routines.map((t) => `- routine:${t.id} | ${one(t.name)} | repeats (${t.cron})${t.paused ? ", paused" : `, next ${formatTime(t.next_run)}`}`),
    ...alerts.map((a) => `- alert:${a.id} | ${alertWords(a)} | ${one(a.what, 140)}`),
  ]);
  board.push({
    id: "routines",
    title: "Routines",
    hint: "What your assistant does by itself on a schedule.",
    empty: "None beyond the built-in morning plan and evening summary.",
    rows: [
      ...routines.map((t): OpenRow => ({ key: `routine:${t.id}`, title: one(t.name), when: t.paused ? "paused" : `next ${formatTime(t.next_run)}`, can: ["remove"], outside: Boolean(t.outside) })),
      ...alerts.map((a): OpenRow => ({ key: `alert:${a.id}`, title: one(a.what, 140), when: alertWords(a), can: ["remove"], outside: Boolean(a.outside) })),
    ],
  });

  // ---- questions the assistant has put on the board
  const asked = seen(all("SELECT id, text, asked_at, outside FROM questions WHERE answered_at IS NULL ORDER BY id LIMIT 30"));
  section("Questions you have put on their board that they have not answered yet (when they answer one in conversation, settle it by its key with what they said)", asked.map((q) => `- question:${q.id} | asked ${ago(q.asked_at, now)} | ${one(q.text, 200)}`));

  // ---- cards and work under way
  const cards = pendingCards();
  section(
    "Waiting on their okay: approval cards they have not answered. Nothing on one has happened. Mention these when they ask what is open, and in the evening",
    cards.map((c) => `- card | raised ${ago(c.at, now)} | ${one(c.line, 160)}`),
  );
  board.push({ id: "cards", title: "Waiting for your okay", hint: "Answer these on the card in the chat.", empty: "No cards are waiting.", rows: cards.map((c): OpenRow => ({ key: `card:${c.id}`, title: one(c.line, 200), when: `raised ${ago(c.at, now)}`, can: [] })) });
  const running = all("SELECT id, title, created_at FROM workers WHERE status = 'running' ORDER BY id");
  section("Background tasks still running", running.map((w) => `- task:${w.id} | ${one(w.title, 80)} | started ${ago(w.created_at, now)}`));
  if (running.length) board.push({ id: "tasks", title: "Working on now", rows: running.map((w): OpenRow => ({ key: `task:${w.id}`, title: one(w.title, 80), when: `started ${ago(w.created_at, now)}`, can: [] })) });

  const text: string[] = [
    `What is open, from the records as of ${formatTime(now)}. The word before each bar is the item's key. To close anything here (they say it is finished, or you can see for yourself that it is: they sent it, the confirmation came), settle_item takes the key. The time on a reminder is when it goes off, not a deadline.\n\n${sections.join("\n\n") || "Nothing is open in the records."}`,
  ];

  if (stale.size) {
    const shown = new Map(all("SELECT name, stale_shown_at FROM lists WHERE stale_shown_at IS NOT NULL").map((l) => [String(l.name), Number(l.stale_shown_at)]));
    const lines = [...stale].map(([list, items]) => {
      const before = shown.get(list);
      // Counted as shown only when someone is there to be asked: a morning plan nobody answers must not use up the one question.
      if (!before && asking) run("INSERT INTO lists (name, stale_shown_at) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET stale_shown_at = excluded.stale_shown_at", list, now);
      return `- list:${one(list, 40)} | ${items.length} item${items.length === 1 ? "" : "s"} you added yourself, nothing ever ticked, last touched ${ago(state.get(list)!.changed, now)}: ${items.slice(0, 6).join("; ")}${items.length > 6 ? "; ..." : ""}${before ? ` | already shown to you ${ago(before, now)}: if you asked then, do not ask again` : ""}`;
    });
    text.push(`Probably stale (ask once, then settle). These are NOT open: do not read them out as things to do. Ask once whether the list is still wanted; if it is not, settle_item with the list's key.\n${lines.join("\n")}`);
  }

  const settled = seen(all("SELECT key, note, status, at, outside FROM settled WHERE at > ? ORDER BY id DESC LIMIT 40", now - 14 * DAY));
  if (settled.length) text.push(`Settled recently (do not raise these again)\n${settled.map((s) => `- ${String(s.status).replace("_", " ")}, ${today(s.at)}: ${one(s.note, 200)}${s.key ? ` (${one(s.key, 60)})` : ""}`).join("\n")}`);
  return { text: text.join("\n\n"), outside, sections: board };
}

/** The record's own name for what a key points at, for the tool's own sentence. */
function rowName(key: string): string {
  const [kind, id] = [key.slice(0, key.indexOf(":")), Number(key.slice(key.indexOf(":") + 1))];
  const row =
    kind === "reminder" || kind === "routine"
      ? get("SELECT name AS n FROM tasks WHERE id = ?", id)
      : kind === "item"
        ? get("SELECT text AS n FROM list_items WHERE id = ?", id)
        : kind === "wait"
          ? get("SELECT who AS n FROM watches WHERE id = ?", id)
          : kind === "alert"
            ? get("SELECT what AS n FROM alerts WHERE id = ?", id)
            : undefined;
  return row ? `, which is "${one(row.n, 100)}"` : kind === "list" ? "" : ", which matches nothing in the record";
}

const SMALL = new Set(["the", "and", "for", "with", "from", "that", "this", "about", "bill", "call", "email", "text", "reply", "send", "back", "done", "paid", "their", "your", "have", "has", "was", "will"]);
const wordsOf = (t: string) => new Set(t.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => w.length >= 4 && !SMALL.has(w)));
/** Open reminders and waits whose words overlap what was just settled without a key: most likely the same thing, still open in the record. */
function likelySame(what: string, now: number): string[] {
  const mine = wordsOf(what);
  if (!mine.size) return [];
  const shares = (t: unknown) => [...wordsOf(String(t ?? ""))].some((w) => mine.has(w));
  return [
    ...all("SELECT id, who, about, where_ AS place FROM watches WHERE enabled = 1 LIMIT 60").filter((w) => shares(`${w.who} ${w.about ?? ""}`)).map((w) => `wait:${w.id} (waiting on ${one(w.who, 40)})`),
    ...all("SELECT id, name FROM tasks WHERE enabled = 1 AND cron IS NULL LIMIT 80").filter((t) => shares(t.name)).map((t) => `reminder:${t.id} ("${one(t.name, 50)}")`),
    ...wentOff(now - 30 * DAY, now, now).filter((t) => shares(t.name)).map((t) => `reminder:${t.id} ("${one(t.name, 50)}", went off ${today(t.last_run)})`),
    ...all("SELECT id, text FROM list_items WHERE done = 0 LIMIT 200").filter((i) => shares(i.text)).map((i) => `item:${i.id} ("${one(i.text, 50)}")`),
  ].slice(0, 4);
}

/** How many things each run nobody is watching has closed. */
const closedIn = new WeakMap<object, number>();

/**
 * Close one thing by its key, or record something that is not a row anywhere. The one path for
 * the assistant, the Done button and the board. Returns what was closed, in words.
 */
export function settle(key: string, status: (typeof STATUSES)[number], what: string, o: { outside?: boolean; because?: string; now?: number } = {}): string {
  const now = o.now ?? Date.now();
  const note = o.because ? `${what}: ${o.because}` : what;
  let closed = "";
  if (key) {
    const m = key.match(/^(reminder|routine|item|wait|alert|question|list):(.+)$/);
    if (!m) throw new ToolError('A key looks like reminder:57, routine:3, item:412, wait:9, alert:2, question:4 or list:packing, as open_items gives them. For something that is not on that list, leave "key" out.');
    const id = Number(m[2]);
    if (status === "keep_quiet" && m[1] !== "wait") throw new ToolError('"keep_quiet" is only for a wait: it stays open and nobody is asked about it again.');
    if (m[1] === "reminder" || m[1] === "routine") {
      const row = get("SELECT name, cron, enabled FROM tasks WHERE id = ?", id);
      if (!row) throw new ToolError(`There is no ${m[1]} ${m[2]}.`);
      if (row.cron && status !== "cancelled") throw new ToolError('That repeats. To stop it for good, settle it with status "cancelled"; to pause it, use update_task.');
      if (row.enabled) run("UPDATE tasks SET enabled = 0, nags_left = 0 WHERE id = ?", id);
      // One that already went off is closed too: the line below is what takes it off the open list.
      else if (!row.cron && !firedOneOff(id, true)) throw new ToolError(`Reminder ${m[2]} is long finished; there is nothing left to close.`);
      run("INSERT INTO task_runs (task_id, at, result) VALUES (?, ?, ?)", id, now, status === "cancelled" ? "[removed by them]" : `[closed as done: ${status}, ${note}]`.slice(0, 600));
      closed = row.cron ? ` The routine "${one(row.name, 80)}" is stopped.` : ` The reminder "${one(row.name, 80)}" is closed${status === "cancelled" ? " and will not go off" : ""}.`;
    } else if (m[1] === "item") {
      const row = get("SELECT list, text, done FROM list_items WHERE id = ?", id);
      if (!row) throw new ToolError(`There is no list item ${m[2]}.`);
      if (status === "cancelled") run("DELETE FROM list_items WHERE id = ?", id);
      else if (!row.done) run("UPDATE list_items SET done = 1, touched_at = ? WHERE id = ?", now, id);
      refreshPage(`list:${row.list}`);
      closed = status === "cancelled" ? ` "${one(row.text, 80)}" is taken off the ${one(row.list, 40)} list.` : ` "${one(row.text, 80)}" is ticked on the ${one(row.list, 40)} list.`;
    } else if (m[1] === "wait") {
      const row = get("SELECT who FROM watches WHERE id = ?", id);
      if (!row) throw new ToolError(`There is no wait ${m[2]}.`);
      if (status === "keep_quiet") {
        run("UPDATE watches SET no_nudge = 1 WHERE id = ?", id);
        return `Still waiting on ${one(row.who, 60)}, and it will not be raised again: when the wait runs out it ends without a word. Tell them in a word.`;
      }
      run("UPDATE watches SET enabled = 0 WHERE id = ?", id);
      closed = ` No longer waiting on ${one(row.who, 60)}.`;
    } else if (m[1] === "question") {
      const row = get("SELECT text FROM questions WHERE id = ?", id);
      if (!row) throw new ToolError(`There is no question ${m[2]}.`);
      run("UPDATE questions SET answered_at = COALESCE(answered_at, ?), answer = COALESCE(answer, ?) WHERE id = ?", now, what.slice(0, 400), id);
      closed = ` Your question "${one(row.text, 80)}" is off their board.`;
    } else if (m[1] === "alert") {
      const row = get("SELECT what FROM alerts WHERE id = ?", id);
      if (!row) throw new ToolError(`There is no alert ${m[2]}.`);
      run("UPDATE alerts SET enabled = 0 WHERE id = ?", id);
      closed = ` Stopped: ${one(row.what, 80)}.`;
    } else {
      const list = m[2].trim();
      if (!get("SELECT 1 AS x FROM list_items WHERE list = ? LIMIT 1", list)) throw new ToolError(`There is no list called "${list}".`);
      // The list and its items are kept as they are; it just stops counting as open.
      run("INSERT INTO lists (name, relevant_until) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET relevant_until = excluded.relevant_until", list, now - 1);
      closed = ` The ${one(list, 40)} list no longer counts as open (its items are kept; adding to it brings it back).`;
    }
  }
  run("INSERT INTO settled (key, note, status, at, outside) VALUES (?, ?, ?, ?, ?)", key || null, note.slice(0, 240), status, now, o.outside ? 1 : 0);
  return closed;
}

export const openTools: ToolDef[] = [
  {
    name: "open_items",
    description:
      "What is open right now, as one list built from the records: reminders (coming up, and gone off without being marked done), to-dos on their lists, people they are waiting to hear from, routines you run by yourself, approval cards they have not answered, and background tasks still running. Each line has a key, its age and where it came from. It also shows what was settled recently and what is probably stale, neither of which is open. Use it whenever they ask what is open, left, next or outstanding, and before any summary of the day; this is the only listing of reminders, routines, waits and alerts there is. It does not look at new mail or messages: needs_reply says who is waiting on them, and catch_up what is new.",
    risk: "safe",
    input_schema: { type: "object", properties: {} },
    run(_input, ctx) {
      const { text, outside } = openItems(Date.now(), !ctx.unattended);
      // Wording saved in a run that had read mail or messages is outside content when it is read back.
      if (outside) ctx.outputIsOutside = true;
      return text;
    },
  },
  {
    name: "settle_item",
    description:
      'The one way to close anything kept for later, so it is never raised again. With `key` from open_items the row itself is closed: reminder:57 (still to come, or already gone off), item:412, wait:9, routine:3, alert:2, or list:packing for a whole list. Status says how it ended: "done", "paid", "not_mine", "ignore" (they do not care), "cancelled" (not done and no longer wanted: a reminder will not go off, a routine or alert stops, an item is taken off its list), or "keep_quiet" for a wait they want left open without being asked about again. With no key, for a thing that is not a row anywhere ("the electricity bill is paid"), it is written down so you do not bring it up again; if the answer names a key that may be the same thing, settle that key too when it is. Use it the moment they tell you something is finished, and also when you can see for yourself that it is (they sent it, the confirmation arrived): then say what you saw in `because`, and when nobody is in conversation with you they are told in one quiet line and can have it put back.',
    risk: "safe",
    // What the key really points at is read from the record and said, so the sentence cannot name one thing and close another.
    describe: (i) => `Record as ${String(i.status ?? "").replace("_", " ")}${i.key ? ` (${i.key}${rowName(String(i.key))})` : ""}: ${i.what}`,
    input_schema: {
      type: "object",
      properties: {
        key: { type: "string", description: "The item's key from open_items. Leave out when it is not a row anywhere." },
        what: { type: "string", description: 'What it is, in a few plain words: "Electricity bill, November".' },
        status: { type: "string", enum: [...STATUSES] },
        because: { type: "string", description: 'When you are closing it on what you saw, not on their word: what you saw and when, in a few words ("you texted Anya your feedback at 7:52 pm").' },
      },
      required: ["what", "status"],
    },
    async run(input, ctx) {
      const what = requireString(input, "what").replace(/\s+/g, " ").slice(0, 240);
      const status = String(input.status ?? "") as (typeof STATUSES)[number];
      if (!(STATUSES as readonly string[]).includes(status)) throw new ToolError(`"status" must be one of: ${STATUSES.join(", ")}.`);
      const key = typeof input.key === "string" ? input.key.trim().toLowerCase() : "";
      const because = typeof input.because === "string" ? plainWords(input.because, 240) : "";
      // A run nobody is watching, or one that has read what someone else wrote, closes a few
      // things at most, and code says so each time: nothing that arrives can sweep the board, or close anything unseen.
      const watched = !ctx.unattended && !ctx.tainted;
      if (!watched && key) {
        const n = closedIn.get(ctx) ?? 0;
        if (n >= 4) throw new ToolError("Four things have been closed in this run already. Leave the rest open and say which they are.");
        closedIn.set(ctx, n + 1);
      }
      const now = Date.now();
      const closed = settle(key, status, what, { outside: ctx.tainted || ctx.afterOutside, because, now });
      if (status === "keep_quiet") return closed;
      const same = key ? [] : likelySame(what, now);
      // Said by code, not left to the reply: a closing made with someone else's text in view, or with nobody watching, is never unseen.
      if (!watched && key) {
        console.log(`[settled] ${key}: ${status}`);
        await notify(`${closed.trim() || `Recorded as ${status.replace("_", " ")}: ${what}.`}${because ? ` ${because[0].toUpperCase()}${because.slice(1)}.` : ""}\nIf that's wrong, tell me and I'll put it back.`, { quiet: true });
        return `Recorded as ${status.replace("_", " ")}: ${what}.${closed} They have been told${because ? ", with your reason" : ""}; do not say it again.`;
      }
      return `Recorded as ${status.replace("_", " ")}: ${what}.${closed} It will not be raised again. Tell them in a word.${same.length ? ` Still open in the record, and possibly the same thing: ${same.join("; ")}. If one of these is what they meant, settle it by that key as well.` : ""}`;
    },
  },
];
