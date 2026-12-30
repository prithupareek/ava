import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { config } from "./config";

// Owner-only: this folder holds the conversation history, memory, sign-in tokens and browser profile.
fs.mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });

export const db = new DatabaseSync(path.join(config.dataDir, "assistant.db"));

db.exec(`
  PRAGMA journal_mode = WAL;

  CREATE TABLE IF NOT EXISTS memories (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    category TEXT NOT NULL DEFAULT 'general',
    content TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );

  -- What an automatic memory tidy-up replaced, kept so that it can be put back.
  CREATE TABLE IF NOT EXISTS memories_archive (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    batch INTEGER NOT NULL,        -- when the tidy-up ran
    memory_id INTEGER NOT NULL,    -- the entry's id in memories
    category TEXT NOT NULL,
    content TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    replaced_by INTEGER            -- the merged entry that took its place, if any
  );

  -- Conversation history. One row per API message; content is the JSON content array.
  CREATE TABLE IF NOT EXISTS messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    turn INTEGER NOT NULL,
    role TEXT NOT NULL,
    content TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS tasks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    prompt TEXT NOT NULL,
    cron TEXT,               -- recurring tasks; NULL for one-off
    next_run INTEGER,        -- epoch ms
    deliver TEXT NOT NULL DEFAULT 'telegram',  -- 'telegram' | 'voice' | 'call'
    enabled INTEGER NOT NULL DEFAULT 1,
    last_run INTEGER,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS notes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    title TEXT NOT NULL,
    body TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );

  -- Small facts the assistant's own code keeps between runs (when the last catch-up was, and so on).
  CREATE TABLE IF NOT EXISTS kv (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  -- The owner's personal details for filling in forms. Given to a site only with their OK.
  CREATE TABLE IF NOT EXISTS profile (
    field TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  );

  -- Websites the assistant can sign in to as the owner. The password is not here: it is in the
  -- Mac's keychain. A site listed here is one the browser stays signed in to.
  CREATE TABLE IF NOT EXISTS logins (
    origin TEXT PRIMARY KEY,       -- the exact https address the login is typed into
    site TEXT NOT NULL,
    username TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    last_used INTEGER
  );

  -- Things another of the owner's Claude apps passed in, waiting to be put to the assistant.
  CREATE TABLE IF NOT EXISTS shared_inbox (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    kind TEXT NOT NULL,            -- 'fact'
    content TEXT NOT NULL,
    source TEXT NOT NULL,
    at INTEGER NOT NULL,
    taken INTEGER NOT NULL DEFAULT 0
  );

  -- Purchases the owner approved on websites, for the monthly cap and for /today.
  CREATE TABLE IF NOT EXISTS spend (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    at INTEGER NOT NULL,
    amount REAL NOT NULL,
    what TEXT NOT NULL,
    url TEXT NOT NULL
  );

  -- Goals that run for weeks, with their state and a log of what has happened.
  CREATE TABLE IF NOT EXISTS projects (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    goal TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active',
    notes TEXT NOT NULL DEFAULT '',
    next_step TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    outside INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS project_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id INTEGER NOT NULL,
    at INTEGER NOT NULL,
    entry TEXT NOT NULL
  );

  -- Who is who in the owner's life.
  CREATE TABLE IF NOT EXISTS people (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL UNIQUE COLLATE NOCASE,
    relation TEXT NOT NULL DEFAULT '',
    aliases TEXT NOT NULL DEFAULT '',
    reach TEXT NOT NULL DEFAULT '',
    birthday TEXT NOT NULL DEFAULT '',
    notes TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    outside INTEGER NOT NULL DEFAULT 0
  );

  -- Conditions checked now and then by a background task ("when a table opens up"), and
  -- regular round-ups on a topic.
  CREATE TABLE IF NOT EXISTS alerts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    kind TEXT NOT NULL,            -- 'alert' | 'digest'
    what TEXT NOT NULL,
    how TEXT NOT NULL DEFAULT 'web',
    every_minutes INTEGER NOT NULL,
    next_check INTEGER NOT NULL,
    last_check INTEGER,
    until INTEGER NOT NULL,
    keep INTEGER NOT NULL DEFAULT 0,
    enabled INTEGER NOT NULL DEFAULT 1,
    task_id INTEGER,
    last_result TEXT,
    hits INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
  );

  -- "Tell me when X replies": checked by code, with no model run until something arrives.
  CREATE TABLE IF NOT EXISTS events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    source TEXT NOT NULL,
    what TEXT NOT NULL,
    payload TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL,
    at INTEGER NOT NULL,
    ended_at INTEGER,
    UNIQUE (source, what)
  );
  CREATE TABLE IF NOT EXISTS questions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    text TEXT NOT NULL,
    asked_at INTEGER NOT NULL,
    answered_at INTEGER,
    answer TEXT,
    outside INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS watches (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    who TEXT NOT NULL,
    where_ TEXT NOT NULL,          -- 'texts' | 'email' | 'whatsapp'
    address TEXT,
    about TEXT,
    since INTEGER NOT NULL,        -- only messages after this count
    until INTEGER NOT NULL,
    keep INTEGER NOT NULL DEFAULT 0,
    enabled INTEGER NOT NULL DEFAULT 1,
    checked_at INTEGER,
    failures INTEGER NOT NULL DEFAULT 0,
    hits INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
  );

  -- Bugs and wishes the owner asked to have written down for whoever maintains the assistant.
  CREATE TABLE IF NOT EXISTS feedback (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    kind TEXT NOT NULL,            -- 'bug' | 'idea'
    text TEXT NOT NULL,
    said TEXT,                     -- the owner's own words, when the turn had them
    channel TEXT,
    turn INTEGER,
    outside INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'open',
    created_at INTEGER NOT NULL
  );

  -- Things that went wrong which nobody reported.
  CREATE TABLE IF NOT EXISTS incidents (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    at INTEGER NOT NULL,
    kind TEXT NOT NULL,
    detail TEXT NOT NULL
  );

  -- Pages published for the owner to read. A key ties a page to what it shows (a note), so
  -- sending that again updates the same link.
  CREATE TABLE IF NOT EXISTS documents (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    key TEXT UNIQUE,
    title TEXT NOT NULL,
    url TEXT,
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS list_items (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    list TEXT NOT NULL,
    text TEXT NOT NULL,
    done INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
  );

  -- Background tasks ("workers") running alongside the main conversation.
  CREATE TABLE IF NOT EXISTS workers (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    kind TEXT NOT NULL,       -- 'web' | 'private'
    title TEXT NOT NULL,
    brief TEXT NOT NULL,
    status TEXT NOT NULL,     -- 'running' | 'done' | 'failed' | 'cancelled' | 'interrupted'
    activity TEXT,            -- last thing it did, for progress checks
    result TEXT,
    created_at INTEGER NOT NULL,
    finished_at INTEGER
  );

  -- Saved procedures: how the owner wants a recurring kind of task done.
  CREATE TABLE IF NOT EXISTS skills (
    name TEXT PRIMARY KEY,
    description TEXT NOT NULL,
    steps TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS task_runs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    task_id INTEGER NOT NULL,
    at INTEGER NOT NULL,
    result TEXT NOT NULL
  );

  -- The running summary of the conversation, and where the word-for-word window begins.
  CREATE TABLE IF NOT EXISTS context (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    summary TEXT NOT NULL DEFAULT '',
    window_start INTEGER NOT NULL DEFAULT 0
  );

  -- Full-text index over everything said, for search_history.
  CREATE VIRTUAL TABLE IF NOT EXISTS history_fts USING fts5(text, message_id UNINDEXED, role UNINDEXED, at UNINDEXED, tokenize = 'porter unicode61');

  -- Model usage per day (owner's timezone), for the daily ceiling and /usage.
  CREATE TABLE IF NOT EXISTS usage (
    day TEXT PRIMARY KEY,
    calls INTEGER NOT NULL DEFAULT 0,
    input_tokens INTEGER NOT NULL DEFAULT 0,
    output_tokens INTEGER NOT NULL DEFAULT 0
  );

  -- The same spend, split by which part of the assistant incurred it.
  CREATE TABLE IF NOT EXISTS usage_by (
    day TEXT NOT NULL,
    agent TEXT NOT NULL,
    calls INTEGER NOT NULL DEFAULT 0,
    cost_usd REAL NOT NULL DEFAULT 0,
    PRIMARY KEY (day, agent)
  );

  -- And run by run, so it can be seen which turns are the expensive ones. Kept for two months.
  CREATE TABLE IF NOT EXISTS usage_runs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    at INTEGER NOT NULL,
    turn INTEGER NOT NULL DEFAULT 0,
    agent TEXT NOT NULL,
    model TEXT NOT NULL DEFAULT '',
    calls INTEGER NOT NULL DEFAULT 0,
    input_tokens INTEGER NOT NULL DEFAULT 0,
    cache_read_tokens INTEGER NOT NULL DEFAULT 0,
    cache_write_tokens INTEGER NOT NULL DEFAULT 0,
    output_tokens INTEGER NOT NULL DEFAULT 0,
    cost_usd REAL NOT NULL DEFAULT 0
  );

  -- Every action that touched the outside world, and what the policy decided.
  CREATE TABLE IF NOT EXISTS audit (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    at INTEGER NOT NULL,
    agent TEXT NOT NULL,
    tool TEXT NOT NULL,
    input TEXT NOT NULL,
    outcome TEXT NOT NULL
  );
`);

// Columns added after the first release.
for (const sql of [
  "ALTER TABLE tasks ADD COLUMN paused INTEGER NOT NULL DEFAULT 0",
  // What the engineer changed to close a piece of feedback, when, and whether the assistant has told the owner.
  "ALTER TABLE feedback ADD COLUMN resolution TEXT",
  "ALTER TABLE feedback ADD COLUMN closed_at INTEGER",
  "ALTER TABLE feedback ADD COLUMN told INTEGER NOT NULL DEFAULT 1",
  // Input tokens that were served from the prompt cache (billed at a small fraction).
  "ALTER TABLE usage ADD COLUMN cached_tokens INTEGER NOT NULL DEFAULT 0",
  "ALTER TABLE usage ADD COLUMN cost_usd REAL NOT NULL DEFAULT 0",
  // 1 when the turn the message belongs to had read outside content.
  "ALTER TABLE messages ADD COLUMN tainted INTEGER NOT NULL DEFAULT 0",
  // 1 when the text was written in a run that had read outside content.
  "ALTER TABLE notes ADD COLUMN outside INTEGER NOT NULL DEFAULT 0",
  "ALTER TABLE list_items ADD COLUMN outside INTEGER NOT NULL DEFAULT 0",
  // 1 when the task was created or reworded in a run that had read outside content: it then runs as one.
  "ALTER TABLE tasks ADD COLUMN outside INTEGER NOT NULL DEFAULT 0",
  // What a note said before it was overwritten.
  "CREATE TABLE IF NOT EXISTS notes_archive (id INTEGER PRIMARY KEY, note_id INTEGER NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL, outside INTEGER NOT NULL DEFAULT 0, replaced_at INTEGER NOT NULL)",
  // 'text' or 'call': how the owner asked to be told when a background task finishes.
  "ALTER TABLE workers ADD COLUMN deliver TEXT NOT NULL DEFAULT 'text'",
  // The earlier background task this one continues, if any.
  "ALTER TABLE workers ADD COLUMN follow_up_to INTEGER",
  // For a task delivered by phone: ring again this many times, this far apart, until they answer.
  // How many times in a row a scheduled task has failed to run.
  "ALTER TABLE tasks ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0",
  // What a running background task has established so far, as a JSON list of short notes.
  "ALTER TABLE workers ADD COLUMN progress TEXT",
  // The time, in minutes, the owner said a task may take.
  "ALTER TABLE workers ADD COLUMN minutes INTEGER",
  // A watch that says nothing when the reply comes, and speaks up only if none does (waiting on someone).
  "ALTER TABLE watches ADD COLUMN quiet INTEGER NOT NULL DEFAULT 0",
  "ALTER TABLE watches ADD COLUMN no_nudge INTEGER NOT NULL DEFAULT 0",
  // A reminder that repeats until they say it is done: minutes between, and how many more times.
  "ALTER TABLE tasks ADD COLUMN nag_minutes INTEGER NOT NULL DEFAULT 0",
  "ALTER TABLE tasks ADD COLUMN nags_left INTEGER NOT NULL DEFAULT 0",
  // How many mornings such a reminder has already been carried over to.
  "ALTER TABLE tasks ADD COLUMN nag_days INTEGER NOT NULL DEFAULT 0",
  "ALTER TABLE tasks ADD COLUMN call_retries INTEGER NOT NULL DEFAULT 0",
  "ALTER TABLE tasks ADD COLUMN retry_minutes INTEGER NOT NULL DEFAULT 10",
  // A reminder that is only words: sent as written when it comes due, with no model run. `source` says where it came from.
  "ALTER TABLE tasks ADD COLUMN plain INTEGER NOT NULL DEFAULT 0",
  "ALTER TABLE tasks ADD COLUMN source TEXT",
  // Who put an item on a list: 'owner' when they asked in a live turn, otherwise 'assistant'. And when it was last added, ticked or reopened.
  "ALTER TABLE list_items ADD COLUMN added_by TEXT NOT NULL DEFAULT 'assistant'",
  "ALTER TABLE list_items ADD COLUMN touched_at INTEGER",
  // A list made for a dated event or a trip stops counting as open after that date.
  "CREATE TABLE IF NOT EXISTS lists (name TEXT PRIMARY KEY, relevant_until INTEGER, about TEXT, stale_shown_at INTEGER)",
  // What the owner said is done, paid, not theirs or to be ignored, so it is never raised again. key names a row ('reminder:57') or is empty for a plain statement.
  "CREATE TABLE IF NOT EXISTS settled (id INTEGER PRIMARY KEY AUTOINCREMENT, key TEXT, note TEXT NOT NULL, status TEXT NOT NULL, at INTEGER NOT NULL, outside INTEGER NOT NULL DEFAULT 0)",
  // 1 when the alert or round-up was worded in a run that had read outside content: its checks then start as having read it too.
  "ALTER TABLE alerts ADD COLUMN outside INTEGER NOT NULL DEFAULT 0",
  // The words of a page that was sent, so the assistant can read it back or give its link again; and whether they were written after reading outside content.
  "ALTER TABLE documents ADD COLUMN body TEXT",
  "ALTER TABLE documents ADD COLUMN outside INTEGER NOT NULL DEFAULT 0",
  // One list of things to do. A to-do on a list can have a time: the schedule entry that brings it up points at it.
  // `about` is the conversation a to-do is about (as needs_reply keys it), so the two are shown as one line.
  "ALTER TABLE tasks ADD COLUMN item_id INTEGER",
  "ALTER TABLE tasks ADD COLUMN about TEXT",
  "ALTER TABLE list_items ADD COLUMN about TEXT",
  // A to-do in full (see todo.ts): the day it is due (YYYY-MM-DD) and, while that day is only a guess, what the guess rests on;
  // the project it is for; notes; how many days before the due day it is brought up, and at what time (no days: no reminder);
  // the day it was pulled up to be done; and whether it is only good to know. done: 0 open, 1 done, 2 dropped.
  "ALTER TABLE list_items ADD COLUMN due TEXT",
  "ALTER TABLE list_items ADD COLUMN due_why TEXT",
  "ALTER TABLE list_items ADD COLUMN project_id INTEGER",
  "ALTER TABLE list_items ADD COLUMN notes TEXT NOT NULL DEFAULT ''",
  "ALTER TABLE list_items ADD COLUMN remind_days INTEGER",
  "ALTER TABLE list_items ADD COLUMN remind_time TEXT NOT NULL DEFAULT '09:00'",
  "ALTER TABLE list_items ADD COLUMN pulled TEXT",
  "ALTER TABLE list_items ADD COLUMN fyi INTEGER NOT NULL DEFAULT 0",
  "CREATE TABLE IF NOT EXISTS item_steps (id INTEGER PRIMARY KEY AUTOINCREMENT, item_id INTEGER NOT NULL, text TEXT NOT NULL, done INTEGER NOT NULL DEFAULT 0)",
  // What happened on a to-do, dated, with where it was learnt.
  "CREATE TABLE IF NOT EXISTS item_log (id INTEGER PRIMARY KEY AUTOINCREMENT, item_id INTEGER NOT NULL, at INTEGER NOT NULL, entry TEXT NOT NULL, source TEXT NOT NULL DEFAULT '', outside INTEGER NOT NULL DEFAULT 0)",
  "ALTER TABLE projects ADD COLUMN aliases TEXT NOT NULL DEFAULT ''",
  "ALTER TABLE projects ADD COLUMN people TEXT NOT NULL DEFAULT ''",
  "ALTER TABLE projects ADD COLUMN target TEXT",
  // A project the assistant thinks something should become. The owner starts it, or not.
  "CREATE TABLE IF NOT EXISTS project_ideas (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, goal TEXT NOT NULL DEFAULT '', item_id INTEGER, at INTEGER NOT NULL, answered INTEGER NOT NULL DEFAULT 0)",
  // Whether a message seems to need an answer, as judged once for the newest message in a conversation. by_owner: they said so.
  "CREATE TABLE IF NOT EXISTS reply_judged (key TEXT PRIMARY KEY, at INTEGER NOT NULL, need INTEGER NOT NULL, by_owner INTEGER NOT NULL DEFAULT 0)",
  // What was promised to be brought up before an event on the calendar.
  "CREATE TABLE IF NOT EXISTS event_notes (id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL, start INTEGER NOT NULL, note TEXT NOT NULL, outside INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, said_at INTEGER)",
  // In a sentence or two, what the newest message in a conversation says and wants. Made once for each new message, shown on the board.
  "CREATE TABLE IF NOT EXISTS reply_gist (key TEXT PRIMARY KEY, at INTEGER NOT NULL, text TEXT NOT NULL)",
  // The owner's devices that asked to be rung (see push.ts).
  "CREATE TABLE IF NOT EXISTS push_devices (endpoint TEXT PRIMARY KEY, p256dh TEXT NOT NULL, auth TEXT NOT NULL, at INTEGER NOT NULL)",
  // The chat as it was shown, so it can be shown somewhere other than Telegram (see chat.ts). Nothing the assistant reads.
  "CREATE TABLE IF NOT EXISTS chat_log (id INTEGER PRIMARY KEY AUTOINCREMENT, tg INTEGER NOT NULL, mine INTEGER NOT NULL, kind TEXT NOT NULL, text TEXT NOT NULL DEFAULT '', marks TEXT, buttons TEXT, file_id TEXT, file_name TEXT, file_mime TEXT, seconds INTEGER, reply_to INTEGER, silent INTEGER NOT NULL DEFAULT 0, reaction TEXT NOT NULL DEFAULT '', via TEXT NOT NULL DEFAULT 'telegram', at INTEGER NOT NULL, edited INTEGER NOT NULL DEFAULT 0, rev INTEGER NOT NULL)",
  // A task handed over: the whole record of the work on one to-do (see jobs.ts).
  "CREATE TABLE IF NOT EXISTS jobs (id INTEGER PRIMARY KEY AUTOINCREMENT, item_id INTEGER NOT NULL, status TEXT NOT NULL, doing TEXT NOT NULL DEFAULT '', steps TEXT, gives TEXT NOT NULL DEFAULT '', ask TEXT, found TEXT, thread TEXT, reports TEXT, result TEXT, tries INTEGER NOT NULL DEFAULT 0, retry_at INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, touched_at INTEGER NOT NULL)",
  "CREATE INDEX IF NOT EXISTS jobs_item ON jobs (item_id)",
  // Whether a to-do looks like one that could be handed over, judged once for its words.
  "CREATE TABLE IF NOT EXISTS job_fit (item_id INTEGER PRIMARY KEY, print TEXT NOT NULL, fit INTEGER NOT NULL)",
  // What the owner wrote last in a conversation, and whether it asks for something: who they are waiting on (see waiting-on.ts).
  "CREATE TABLE IF NOT EXISTS owed (key TEXT PRIMARY KEY, at INTEGER NOT NULL, who TEXT NOT NULL, place TEXT NOT NULL, said TEXT NOT NULL, asks INTEGER, what TEXT NOT NULL DEFAULT '', day TEXT, item INTEGER, heard TEXT NOT NULL DEFAULT '', hush INTEGER NOT NULL DEFAULT 0, offered INTEGER NOT NULL DEFAULT 0, open INTEGER NOT NULL DEFAULT 1)",
  // Waits the program once began by itself after sending something. The table above has them now; a watch is only what they asked for.
  "UPDATE watches SET enabled = 0 WHERE quiet = 1",
  // An approval card's parts, so it can be laid out and not only printed (see chat.ts).
  "ALTER TABLE chat_log ADD COLUMN card TEXT",
  "CREATE INDEX IF NOT EXISTS chat_log_tg ON chat_log (tg)",
  "CREATE INDEX IF NOT EXISTS chat_log_rev ON chat_log (rev)",
  // The clock a one-off was set by, the moment it stood at then, and the zone it has been asked about in (see zone.ts).
  "ALTER TABLE tasks ADD COLUMN zone TEXT",
  "ALTER TABLE tasks ADD COLUMN zone_run INTEGER",
  "ALTER TABLE tasks ADD COLUMN zone_asked TEXT",
  // What a link in the chat leads to (see links.ts). An empty title: the site was asked and gave nothing to show.
  "CREATE TABLE IF NOT EXISTS links (url TEXT PRIMARY KEY, title TEXT NOT NULL, picture TEXT NOT NULL, video INTEGER NOT NULL DEFAULT 0, at INTEGER NOT NULL)",
  // A reply being written on the board, one for each conversation, kept until it is sent or thrown away.
  "CREATE TABLE IF NOT EXISTS reply_drafts (key TEXT PRIMARY KEY, state TEXT NOT NULL, text TEXT NOT NULL DEFAULT '', note TEXT NOT NULL DEFAULT '', at INTEGER NOT NULL)",
  // Whether the owner is writing it themselves.
  "ALTER TABLE reply_drafts ADD COLUMN own INTEGER NOT NULL DEFAULT 0",
  // Who it goes to (To, Cc and Bcc, as JSON), where that is not simply the one who wrote.
  "ALTER TABLE reply_drafts ADD COLUMN whom TEXT",
  // A new mail the owner is writing on the board (see compose.ts).
  "CREATE TABLE IF NOT EXISTS mail_drafts (id TEXT PRIMARY KEY, to_ TEXT NOT NULL DEFAULT '', cc TEXT NOT NULL DEFAULT '', from_ TEXT NOT NULL DEFAULT '', subject TEXT NOT NULL DEFAULT '', text TEXT NOT NULL DEFAULT '', note TEXT NOT NULL DEFAULT '', sending INTEGER NOT NULL DEFAULT 0, at INTEGER NOT NULL)",
  // What on the board a message of theirs in the chat was about: its key, and what it was called.
  "ALTER TABLE chat_log ADD COLUMN about TEXT",
]) {
  try {
    db.exec(sql);
  } catch {
    // already there
  }
}

// Reminders made before tasks recorded whether they were worded in a run that had read outside
// content (2026-11-22, 11:37 PM Pacific) are treated as if they were, once: when one fires,
// anything beyond a look-up asks the owner.
// Items that were on a list before lists recorded who added them are taken to be the owner's:
// left as "the assistant's", every older list would be set aside as probably stale.
if (!db.prepare("SELECT 1 FROM kv WHERE key = 'lists_owner_backfilled'").get()) {
  db.exec("UPDATE list_items SET added_by = 'owner'");
  db.prepare("INSERT INTO kv (key, value) VALUES ('lists_owner_backfilled', '1')").run();
}
if (!db.prepare("SELECT 1 FROM kv WHERE key = 'tasks_outside_backfilled'").get()) {
  db.prepare("UPDATE tasks SET outside = 1 WHERE cron IS NULL AND enabled = 1 AND created_at < ?").run(1795419420000);
  db.prepare("INSERT INTO kv (key, value) VALUES ('tasks_outside_backfilled', '1')").run();
}

export type Row = Record<string, any>;

export const all = (sql: string, ...params: any[]) => db.prepare(sql).all(...params) as Row[];
export const get = (sql: string, ...params: any[]) => db.prepare(sql).get(...params) as Row | undefined;
export const run = (sql: string, ...params: any[]) => db.prepare(sql).run(...params);

/** One small named value the assistant keeps for itself (when something last ran, a setting the owner changed by asking). */
export const kv = (key: string) => get("SELECT value FROM kv WHERE key = ?", key)?.value as string | undefined;
export const setKv = (key: string, value: string) => run("INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", key, value);
