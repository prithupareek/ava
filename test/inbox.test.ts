import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { tempDir } from "./helpers";

// What was begun and never finished before a crash is picked up again at start-up.
// (Answering a recent message again runs a real turn, which the main test file's stand-in model covers; here it is the record itself.)
const dir = tempDir("assistant-inbox-");
Object.assign(process.env, { COMPOSIO_API_KEY: "", MAC_APPS: "", MCP_CONFIG: path.join(dir, "mcp.json"), CLAUDE_MEMORY: "off", FILE_FOLDERS: "", OWNER_EMAIL: "", DATA_DIR: dir, TIMEZONE: "America/Los_Angeles", QUIET_HOURS: "off" });
fs.writeFileSync(path.join(dir, "mcp.json"), "{}");

test("after a crash: an old unanswered message is reported, a look that never finished is done again, and a reminder marked as run but never sent is set going again", async () => {
  const { run, get, all, kv, setKv } = await import("../src/db");
  const inbox = await import("../src/inbox");
  const { recoverLostRuns } = await import("../src/scheduler");
  const { setNotifier } = await import("../src/notify");
  const told: string[] = [];
  setNotifier(async (t) => void told.push(t));
  const now = Date.now();

  // The same message is put on record once, however often it is handed over; one that ended keeps no words.
  const id = inbox.begun("owner", "telegram:501", "what is on tomorrow?", now - 5 * 3600_000);
  assert.ok(id);
  assert.equal(inbox.begun("owner", "telegram:501", "what is on tomorrow?"), undefined);
  const done = inbox.begun("owner", "telegram:502", "thanks", now - 60_000)!;
  inbox.ended(done);
  assert.deepEqual({ ...get("SELECT status, payload FROM events WHERE id = ?", done) }, { status: "ended", payload: "" });

  // A look at the mail that began an hour back and never finished, after which the mark moved on.
  setKv("inbox_seen", String(now));
  inbox.begun("look", String(now - 3600_000));

  assert.equal(await inbox.recoverEvents(now), 1);
  // The look is done again from where it began.
  assert.equal(kv("inbox_seen"), String(now - 3600_000));
  // A message hours old is not answered late; they are told it was missed, quietly, and nothing is left begun.
  assert.deepEqual(told, ["I stopped unexpectedly earlier and a message of yours was left unanswered. Send it again if it still matters."]);
  assert.equal(all("SELECT id FROM events WHERE status = 'begun'").length, 0);
  assert.equal(all("SELECT id FROM events WHERE payload != ''").length, 0, "no words are kept once an event is over");
  // Nothing to pick up the next time.
  assert.equal(await inbox.recoverEvents(now), 0);

  // Three one-off reminders that came due ten minutes ago and were marked as run: one never got further,
  // one was sent, one was settled. Only the first is set going again. A repeating one, and an old one, are left alone.
  const add = (name: string, last: number, cron: string | null = null) => Number(run("INSERT INTO tasks (name, prompt, cron, next_run, deliver, created_at, enabled, last_run, plain) VALUES (?, ?, ?, NULL, 'telegram', ?, 0, ?, 1)", name, name, cron, now, last).lastInsertRowid);
  const lost = add("lost", now - 600_000);
  const sent = add("sent", now - 600_000);
  run("INSERT INTO task_runs (task_id, at, result) VALUES (?, ?, '[sent as written]')", sent, now - 600_000);
  const settled = add("settled", now - 600_000);
  run("INSERT INTO settled (key, note, status, at, outside) VALUES (?, 'done', 'done', ?, 0)", `reminder:${settled}`, now - 300_000);
  const old = add("old", now - 3 * 3600_000);
  assert.equal(recoverLostRuns(now), 1);
  assert.deepEqual({ ...get("SELECT enabled, next_run FROM tasks WHERE id = ?", lost) }, { enabled: 1, next_run: now });
  for (const other of [sent, settled, old]) assert.equal(get("SELECT enabled FROM tasks WHERE id = ?", other)!.enabled, 0);
});
