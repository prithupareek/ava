import { config, today } from "./config";
import { all, get, run } from "./db";

/**
 * A to-do, in full. One record in list_items: its words, the day it is due, the project it is
 * for, its steps, notes, and what happened on it. Its reminder is a schedule entry (tasks) that
 * points at it.
 *
 * The due day is when it has to be done; the reminder is when they are told about it. They are
 * separate. The reminder is set as so many days before the due day, so moving the due day moves
 * the reminder; putting off a reminder never moves the due day.
 *
 * Almost every to-do has a due day. One nobody gave is a guess, says what it rests on
 * (due_why), and is shown as a guess until they confirm or change it.
 *
 * Everything here is plain record-keeping. Nothing in this file reads a message or reaches anyone.
 */

const DAY = 24 * 3600_000;
/** Lists whose lines are to-dos. Any other list ("packing", "groceries") is a checklist: one line on the board, not one per item. */
export const TODO_LISTS = /^(to-?dos?|tasks?|things to do)$/i;
export const TODO = "to-do";
/** The name a list is kept under: every name for a to-do list is the one list. */
export const listName = (said: string) => (TODO_LISTS.test(said.trim()) ? TODO : said.trim().toLowerCase());
export const isTodo = (row: { list?: unknown; project_id?: unknown; due?: unknown }) => TODO_LISTS.test(String(row.list ?? "")) || row.project_id != null || Boolean(row.due);

export const isDay = (s: unknown): s is string => typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(`${s}T12:00:00Z`)) && new Date(`${s}T12:00:00Z`).toISOString().startsWith(s);
export const dayPlus = (day: string, n: number) => new Date(Date.parse(`${day}T12:00:00Z`) + n * DAY).toISOString().slice(0, 10);
/** Whole days from one day to another. */
export const daysTo = (day: string, from: string) => Math.round((Date.parse(`${day}T12:00:00Z`) - Date.parse(`${from}T12:00:00Z`)) / DAY);

/** The moment it is a given time on a given day where the owner is, or in another zone. */
export function momentOn(day: string, time: string, timeZone = config.timezone): number {
  const wanted = Date.parse(`${day}T${time}:00Z`);
  const shown = (ms: number) => {
    const p = Object.fromEntries(new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(ms).map((x) => [x.type, x.value]));
    return Date.parse(`${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:00Z`);
  };
  let at = wanted - (shown(wanted) - wanted);
  at -= shown(at) - wanted;
  return at;
}
/** The time of day a moment falls on, where the owner is: "09:00". */
export const timeOf = (ms: number, timeZone = config.timezone) => new Intl.DateTimeFormat("en-GB", { timeZone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(ms);

export type Lane = "today" | "week" | "soon" | "low";
export const LANES: Array<{ id: Lane; name: string }> = [
  { id: "today", name: "Today" },
  { id: "week", name: "This week" },
  { id: "soon", name: "Soon" },
  { id: "low", name: "Low / FYI" },
];
/** Where a to-do belongs, by its due day: late or due today, in the next 7 days, in the next 30, or later and undated. Pulling one up never pushes another down. */
export function laneOf(t: { due?: string | null; pulled?: string | null }, now = Date.now()): Lane {
  const day = today(now);
  if (t.pulled && daysTo(t.pulled, day) <= 0) return "today";
  if (!t.due) return "low";
  const n = daysTo(t.due, day);
  return n <= 0 ? "today" : n <= 7 ? "week" : n <= 30 ? "soon" : "low";
}

// ---- reminders ---------------------------------------------------------------------------------

/** Said of a reminder that was not asked for one by one: it comes with the due day. */
export const DUE_SOURCE = "its due date";
export const reminderOf = (item: number) => get("SELECT * FROM tasks WHERE item_id = ? AND cron IS NULL ORDER BY enabled DESC, id DESC LIMIT 1", item);

/** Set the reminder where the due day and the days before it say. One whose moment has passed is not set, except on the due day itself, when it still comes if its time is ahead. */
export function placeReminder(item: number, now = Date.now()): number | undefined {
  const t = get("SELECT text, due, remind_days, remind_time, outside, done, about FROM list_items WHERE id = ?", item);
  if (!t) return undefined;
  const had = reminderOf(item);
  let at: number | undefined;
  if (!t.done && t.due && t.remind_days != null) {
    at = momentOn(dayPlus(String(t.due), -Number(t.remind_days)), String(t.remind_time));
    if (at <= now) at = momentOn(String(t.due), String(t.remind_time));
    if (at <= now) at = undefined;
  }
  if (at === undefined) {
    if (had?.enabled) run("UPDATE tasks SET enabled = 0, nags_left = 0 WHERE id = ?", had.id);
    return undefined;
  }
  const words = String(t.text).slice(0, 240);
  // One that is finished with and was instructions to carry out, not a line of words, is not set going again: a plain one takes its place.
  if (had && (had.plain || had.enabled)) run("UPDATE tasks SET enabled = 1, paused = 0, attempts = 0, next_run = ? WHERE id = ?", at, had.id);
  else run("INSERT INTO tasks (name, prompt, cron, next_run, deliver, created_at, outside, plain, source, item_id, about) VALUES (?, ?, NULL, ?, 'telegram', ?, ?, 1, ?, ?, ?)", words.slice(0, 80), words, at, now, t.outside, DUE_SOURCE, item, t.about ?? null);
  return at;
}

// ---- making and changing -------------------------------------------------------------------------

export interface TodoFields {
  text?: string;
  due?: string | null;
  /** What a guessed due day rests on. Empty: the day is theirs, not a guess. */
  why?: string;
  project?: number | null;
  notes?: string;
  /** Days before the due day; null for no reminder. */
  remindDays?: number | null;
  remindTime?: string;
  fyi?: boolean;
  pulled?: string | null;
}

const NO_DATE = "No date was given, so this is two weeks out.";

export function createTodo(text: string, f: TodoFields & { steps?: string[]; outside?: boolean; by?: "owner" | "assistant"; about?: string; from?: string; now?: number; undated?: boolean } = {}): number {
  const now = f.now ?? Date.now();
  let due = isDay(f.due) ? f.due : null;
  let why = due ? (f.why ?? "") : "";
  if (!due && !f.fyi && !f.undated) [due, why] = [dayPlus(today(now), 14), NO_DATE];
  const id = Number(
    run(
      "INSERT INTO list_items (list, text, created_at, touched_at, outside, added_by, about, due, due_why, project_id, notes, remind_days, remind_time, fyi, pulled) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      TODO, text.replace(/\s+/g, " ").trim().slice(0, 240), now, now, f.outside ? 1 : 0, f.by ?? "assistant", f.about || null, due, why || null, f.project ?? null, (f.notes ?? "").slice(0, 4000), f.remindDays === undefined ? 1 : f.remindDays, f.remindTime ?? "09:00", f.fyi ? 1 : 0, f.pulled ?? null,
    ).lastInsertRowid,
  );
  for (const s of (f.steps ?? []).slice(0, 30)) addStep(id, s);
  if (f.from) logOn(id, "Added", f.from, Boolean(f.outside), now);
  placeReminder(id, now);
  return id;
}

/** Change some fields of an open to-do. Returns false when there is no such open to-do. */
export function changeTodo(id: number, f: TodoFields, now = Date.now()): boolean {
  const t = get("SELECT * FROM list_items WHERE id = ? AND done = 0", id);
  if (!t) return false;
  const set: Record<string, unknown> = {};
  if (f.text !== undefined && f.text.trim()) set.text = f.text.replace(/\s+/g, " ").trim().slice(0, 240);
  if (f.due !== undefined) Object.assign(set, { due: isDay(f.due) ? f.due : null, due_why: isDay(f.due) && f.why ? f.why.slice(0, 200) : null, pulled: null }, isDay(f.due) ? { fyi: 0 } : {});
  if (f.project !== undefined) set.project_id = f.project;
  if (f.notes !== undefined) set.notes = f.notes.slice(0, 4000);
  if (f.remindDays !== undefined) set.remind_days = f.remindDays;
  if (f.remindTime !== undefined && /^([01]\d|2[0-3]):[0-5]\d$/.test(f.remindTime)) set.remind_time = f.remindTime;
  if (f.fyi !== undefined) set.fyi = f.fyi ? 1 : 0;
  if (f.pulled !== undefined) set.pulled = f.pulled;
  // Whatever is given a day, a project or steps is a to-do from then on, whichever list it was written on.
  if (!TODO_LISTS.test(String(t.list)) && (set.due || set.project_id)) set.list = TODO;
  const keys = Object.keys(set);
  if (!keys.length) return true;
  run(`UPDATE list_items SET ${keys.map((k) => `${k} = ?`).join(", ")}, touched_at = ? WHERE id = ?`, ...keys.map((k) => set[k] as any), now, id);
  if (set.text) run("UPDATE tasks SET prompt = ?, name = ? WHERE item_id = ? AND plain = 1 AND cron IS NULL", set.text as string, String(set.text).slice(0, 80), id);
  if (f.due !== undefined || f.remindDays !== undefined || f.remindTime !== undefined) placeReminder(id, now);
  return true;
}

export const stepsOf = (item: number) => all("SELECT id, text, done FROM item_steps WHERE item_id = ? ORDER BY id", item).map((s) => ({ id: Number(s.id), text: String(s.text), done: Boolean(s.done) }));
export function addStep(item: number, text: string): number | undefined {
  const words = text.replace(/\s+/g, " ").trim().slice(0, 200);
  if (!words || stepsOf(item).length >= 30) return undefined;
  return Number(run("INSERT INTO item_steps (item_id, text) VALUES (?, ?)", item, words).lastInsertRowid);
}
export const logOn = (item: number, entry: string, source: string, outside = false, now = Date.now()) => void run("INSERT INTO item_log (item_id, at, entry, source, outside) VALUES (?, ?, ?, ?, ?)", item, now, entry.replace(/\s+/g, " ").trim().slice(0, 300), source.replace(/\s+/g, " ").trim().slice(0, 80), outside ? 1 : 0);
export const logOf = (item: number, limit = 20) => all("SELECT at, entry, source, outside FROM item_log WHERE item_id = ? ORDER BY at DESC, id DESC LIMIT ?", item, limit);

/** Two to-dos that are one thing: what the first holds goes to the second, and the first is gone. The earlier due day is kept. */
export function joinTodos(from: number, into: number, now = Date.now()): boolean {
  const a = get("SELECT * FROM list_items WHERE id = ? AND done = 0", from);
  const b = get("SELECT * FROM list_items WHERE id = ? AND done = 0", into);
  if (!a || !b || from === into) return false;
  run("UPDATE item_steps SET item_id = ? WHERE item_id = ?", into, from);
  run("UPDATE item_log SET item_id = ? WHERE item_id = ?", into, from);
  logOn(into, `Joined with "${String(a.text).slice(0, 160)}"`, "", Boolean(a.outside), now);
  const earlier = a.due && (!b.due || String(a.due) < String(b.due));
  run(
    "UPDATE list_items SET due = ?, due_why = ?, notes = ?, project_id = ?, about = ?, outside = ?, touched_at = ? WHERE id = ?",
    earlier ? a.due : b.due, earlier ? a.due_why : b.due_why, [b.notes, a.notes].filter(Boolean).join("\n").slice(0, 4000), b.project_id ?? a.project_id, b.about ?? a.about, a.outside || b.outside ? 1 : 0, now, into,
  );
  for (const t of all("SELECT id FROM tasks WHERE item_id = ?", from)) run("UPDATE tasks SET enabled = 0, nags_left = 0, item_id = NULL, last_run = NULL WHERE id = ?", t.id);
  // Work handed over goes with it, unless the other has its own.
  if (!get("SELECT 1 AS x FROM jobs WHERE item_id = ? AND status != 'stopped'", into)) run("UPDATE jobs SET item_id = ? WHERE item_id = ?", into, from);
  run("DELETE FROM list_items WHERE id = ?", from);
  placeReminder(into, now);
  return true;
}

/** Put a closed to-do back as it was. */
export function reopenTodo(id: number, now = Date.now()): boolean {
  if (!run("UPDATE list_items SET done = 0, touched_at = ? WHERE id = ? AND done != 0", now, id).changes) return false;
  run("DELETE FROM settled WHERE id IN (SELECT id FROM settled WHERE key = ? OR key IN (SELECT 'reminder:' || id FROM tasks WHERE item_id = ?) ORDER BY id DESC LIMIT 1)", `item:${id}`, id);
  placeReminder(id, now);
  return true;
}

/** What a day rests on when all that is known is when a reminder was to come. */
export const REMINDER_DAY = "Your reminder was set for that day.";

// ---- reminders kept by themselves become to-dos ----------------------------------------------------

/**
 * A reminder with no to-do behind it (one set to ring their phone, or from before there was one
 * record) gets one, due on the day it comes up, so that everything theirs to do is the same kind
 * of thing. Its own schedule entry is kept as it is.
 */
export function adoptReminder(task: Record<string, any>, words: string, now = Date.now(), by: "owner" | "assistant" = "assistant"): number {
  const at = Number(task.next_run ?? task.last_run ?? now);
  const id = Number(
    run(
      "INSERT INTO list_items (list, text, created_at, touched_at, outside, added_by, about, due, due_why, remind_days, remind_time) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)",
      TODO, words.replace(/\s+/g, " ").trim().slice(0, 240), Number(task.created_at ?? now), now, task.outside ? 1 : 0, by, task.about ?? null, today(at), REMINDER_DAY, timeOf(at),
    ).lastInsertRowid,
  );
  run("UPDATE tasks SET item_id = ? WHERE id = ?", id, task.id);
  if (task.source) logOn(id, "Added", String(task.source), Boolean(task.outside), Number(task.created_at ?? now));
  return id;
}

// ---- projects ------------------------------------------------------------------------------------

export interface Project {
  id: number;
  name: string;
  goal: string;
  notes: string;
  target?: string;
  people: string[];
  aliases: string[];
  outside: boolean;
}
export const activeProjects = (): Project[] =>
  all("SELECT * FROM projects WHERE status = 'active' ORDER BY id").map((p) => ({ id: Number(p.id), name: String(p.name), goal: String(p.goal), notes: String(p.notes), target: isDay(p.target) ? p.target : undefined, people: String(p.people).split(",").map((x) => x.trim()).filter(Boolean), aliases: String(p.aliases).split(",").map((x) => x.trim().toLowerCase()).filter(Boolean), outside: Boolean(p.outside) }));

/** The active project somebody means by a few words: its number, its name, the first word of its name, or another name it goes by. */
export function projectNamed(said: unknown): Project | undefined {
  const w = String(said ?? "").trim().toLowerCase();
  if (!w) return undefined;
  const list = activeProjects();
  return list.find((p) => String(p.id) === w || p.name.toLowerCase() === w || p.aliases.includes(w)) ?? list.find((p) => p.name.toLowerCase().split(/\s+/)[0] === w.split(/\s+/)[0] && w.split(/\s+/)[0].length >= 3);
}

/** The next to-do of a project, in a few words: by its due day, one with no day last. Empty when it has none open. */
export function nextInProject(id: number): string {
  const t = get("SELECT text, due FROM list_items WHERE project_id = ? AND done = 0 ORDER BY due IS NULL, due, id LIMIT 1", id);
  return t ? `${String(t.text).slice(0, 160)}${t.due ? ` (due ${t.due})` : ""}` : "";
}

export function createProject(o: { name: string; goal?: string; target?: string; aliases?: string; outside?: boolean; now?: number }): number {
  const now = o.now ?? Date.now();
  const id = Number(run("INSERT INTO projects (name, goal, status, created_at, updated_at, outside, target, aliases) VALUES (?, ?, 'active', ?, ?, ?, ?, ?)", o.name.trim().slice(0, 80), (o.goal ?? "").trim().slice(0, 400), now, now, o.outside ? 1 : 0, isDay(o.target) ? o.target : null, o.aliases ?? "").lastInsertRowid);
  run("INSERT INTO project_log (project_id, at, entry) VALUES (?, ?, 'Project started')", id, now);
  return id;
}

/** A project is over. Its open to-dos stay on the board, in no project. */
export function finishProject(id: number, now = Date.now()): number {
  run("UPDATE projects SET status = 'done', updated_at = ? WHERE id = ?", now, id);
  return Number(run("UPDATE list_items SET project_id = NULL WHERE project_id = ? AND done = 0", id).changes);
}

// ---- once ------------------------------------------------------------------------------------------

/**
 * Once, when to-dos became full records: everything on a to-do list is one list, and a list that
 * carries a project's name becomes that project's to-dos. Days nobody gave are left empty, to be
 * asked about. Returns what was done, for the log.
 */
export function moveToTodosOnce(now = Date.now()): string {
  if (get("SELECT 1 AS x FROM kv WHERE key = 'todos_in_full'")) return "";
  run("INSERT INTO kv (key, value) VALUES ('todos_in_full', ?)", String(now));
  let moved = 0;
  let filed = 0;
  for (const l of all("SELECT DISTINCT list FROM list_items WHERE done = 0")) {
    const name = String(l.list);
    const p = TODO_LISTS.test(name) ? undefined : projectNamed(name);
    if (p) filed += Number(run("UPDATE list_items SET project_id = ?, list = ? WHERE list = ? AND done = 0", p.id, TODO, name).changes);
    else if (TODO_LISTS.test(name) && name !== TODO) moved += Number(run("UPDATE list_items SET list = ? WHERE list = ? AND done = 0", TODO, name).changes);
  }
  // Those with no reminder yet get the usual one once they have a day.
  run("UPDATE list_items SET remind_days = 1 WHERE done = 0 AND list = ? AND remind_days IS NULL AND id NOT IN (SELECT item_id FROM tasks WHERE item_id IS NOT NULL AND enabled = 1)", TODO);
  return `${moved} to-do(s) brought onto one list, ${filed} filed under their project`;
}

// ---- undo --------------------------------------------------------------------------------------------

type Kept = { items: Record<string, any>[]; steps: Record<string, any>[]; logs: Record<string, any>[]; tasks: Record<string, any>[]; projects: Record<string, any>[]; ids: number[]; projectIds: number[]; settled: number; judged: Record<string, any>[]; ideas: Record<string, any>[] };
const COLUMNS = { list_items: "items", item_steps: "steps", item_log: "logs", tasks: "tasks", projects: "projects", reply_judged: "judged", project_ideas: "ideas" } as const;
const newest = (table: string) => Number(get(`SELECT COALESCE(MAX(id), 0) AS n FROM ${table}`)?.n ?? 0);

/** How these to-dos and projects stand before something is done to them, so that it can be undone. */
export function keep(ids: number[], projectIds: number[] = []): Kept {
  const of = (sql: string, list: number[]) => list.flatMap((id) => all(sql, id));
  return {
    ids, projectIds,
    items: of("SELECT * FROM list_items WHERE id = ?", ids),
    steps: of("SELECT * FROM item_steps WHERE item_id = ?", ids),
    logs: of("SELECT * FROM item_log WHERE item_id = ?", ids),
    tasks: of("SELECT * FROM tasks WHERE item_id = ?", ids),
    projects: of("SELECT * FROM projects WHERE id = ?", projectIds),
    judged: all("SELECT * FROM reply_judged WHERE by_owner = 1"),
    ideas: all("SELECT * FROM project_ideas"),
    settled: newest("settled"),
  };
}

/** Put them back as they stood, and take away what was made since by the same action. `made` says which new to-dos and projects that action made. */
export function restore(k: Kept, made: { items: number[]; projects: number[]; settled: number[] }): void {
  const touched = [...k.ids, ...made.items];
  for (const id of touched) {
    run("DELETE FROM list_items WHERE id = ?", id);
    run("DELETE FROM item_steps WHERE item_id = ?", id);
    run("DELETE FROM item_log WHERE item_id = ?", id);
    run("DELETE FROM tasks WHERE item_id = ? AND cron IS NULL", id);
  }
  for (const id of [...k.projectIds, ...made.projects]) run("DELETE FROM projects WHERE id = ?", id);
  for (const id of made.projects) run("DELETE FROM project_log WHERE project_id = ?", id);
  for (const id of made.settled) run("DELETE FROM settled WHERE id = ?", id);
  run("DELETE FROM reply_judged WHERE by_owner = 1");
  run("DELETE FROM project_ideas");
  for (const [table, key] of Object.entries(COLUMNS)) for (const row of k[key]) {
    const cols = Object.keys(row);
    run(`INSERT OR REPLACE INTO ${table} (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`, ...cols.map((c) => row[c]));
  }
}
