import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { tempDir } from "./helpers";

// Times follow the owner's phone. Every moment here is a fixed one in winter: 9:30 in the evening in Los Angeles, half past midnight in New York.
const dir = tempDir("assistant-zone-");
Object.assign(process.env, { COMPOSIO_API_KEY: "", MAC_APPS: "", MCP_CONFIG: path.join(dir, "mcp.json"), CLAUDE_MEMORY: "off", FILE_FOLDERS: "", OWNER_EMAIL: "", DATA_DIR: dir, TIMEZONE: "America/Los_Angeles", QUIET_HOURS: "off" });
fs.writeFileSync(path.join(dir, "mcp.json"), "{}");
const LA = "America/Los_Angeles";
const NY = "America/New_York";
const NOW = Date.parse("2026-12-24T05:30:00Z");
const MIN = 60_000;
const at = (s: string) => Date.parse(s);

async function start() {
  const { run, get } = await import("../src/db");
  const { config } = await import("../src/config");
  const zone = await import("../src/zone");
  const notices: string[] = [];
  const asked: Array<{ words: string; id: number }> = [];
  (await import("../src/notify")).setNotifier(async (m) => void notices.push(m));
  zone.setZoneAsker(async (words, id) => asked.push({ words, id }));
  for (const t of ["tasks", "list_items"]) run(`DELETE FROM ${t}`);
  run("DELETE FROM kv WHERE key LIKE 'zone%'");
  config.timezone = LA;
  const add = (name: string, next: string, o: { cron?: string; source?: string; item?: number } = {}) => Number(run("INSERT INTO tasks (name, prompt, cron, next_run, created_at, plain, source, item_id) VALUES (?, ?, ?, ?, ?, 1, ?, ?)", name, name, o.cron ?? null, at(next), NOW, o.source ?? null, o.item ?? null).lastInsertRowid);
  const next = (id: number) => new Date(Number(get("SELECT next_run FROM tasks WHERE id = ?", id)!.next_run)).toISOString().slice(0, 16);
  return { run, get, config, zone, notices, asked, add, next };
}

test("the clock follows the phone: what repeats and what comes with a due day moves by itself, a reminder set for a moment is only moved on a yes", async () => {
  const { run, get, config, zone, notices, asked, add, next } = await start();
  const { today, hhmm } = await import("../src/config");
  const item = Number(run("INSERT INTO list_items (list, text, created_at, touched_at, added_by, due, remind_days, remind_time) VALUES ('to-do', 'Ring the vet', ?, ?, 'owner', '2026-12-24', 0, '09:00')", NOW, NOW).lastInsertRowid);
  const vet = add("Ring the vet", "2026-12-24T17:00:00Z", { item });
  const early = add("Stretch", "2026-12-24T05:40:00Z");
  const far = add("Renew the card", "2027-01-20T17:00:00Z");
  const due = add("Order the paint", "2026-12-26T17:00:00Z", { source: "its due date" });
  const daily = add("Morning weather", "2026-12-24T16:00:00Z", { cron: "0 8 * * *" });
  const night = add("Lock up", "2026-12-24T06:00:00Z", { cron: "0 22 * * *" });
  const hourly = add("Water", "2026-12-24T06:00:00Z", { cron: "0 * * * *" });

  assert.equal(zone.phoneIsIn("US/Pacific", NOW), false, "another name for the same clock");
  assert.equal(config.timezone, LA);
  for (const bad of ["Mars/Base", "../etc", "", null, 5, "America/New_York'; DROP", "x".repeat(80)]) assert.equal(zone.phoneIsIn(bad, NOW), false);
  assert.equal(zone.phoneIsIn(NY, NOW), true);
  assert.deepEqual([config.timezone, today(NOW), hhmm(NOW), zone.zoneNow().away, zone.zoneName(NY, NOW)], [NY, "2026-12-24", "00:30", true, "Eastern Time"]);
  assert.deepEqual([next(daily), next(due), next(hourly)], ["2026-12-24T13:00", "2026-12-26T14:00", "2026-12-24T06:00"]);
  assert.equal(next(night), "2026-12-24T06:00", "ten in the evening has gone by here: tonight's still comes when it was going to");
  assert.deepEqual([next(vet), next(early), next(far)], ["2026-12-24T17:00", "2026-12-24T05:40", "2027-01-20T17:00"]);
  // The to-do says its reminder's time by the clock they are on.
  assert.deepEqual({ ...get("SELECT remind_days, remind_time FROM list_items WHERE id = ?", item) }, { remind_days: 0, remind_time: "12:00" });

  // Not on a stop between two flights; then once, and only about what is near and still ahead.
  await zone.zoneTick(NOW + 10 * MIN);
  assert.equal(asked.length, 0);
  await zone.zoneTick(NOW + 31 * MIN);
  await zone.zoneTick(NOW + 32 * MIN);
  assert.equal(asked.length, 1);
  assert.match(asked[0].words, /^Your phone is on Eastern Time, so I am too now:[^]*\n\nThis reminder was set in another time zone:\n- Ring the vet: Thu, Dec 24, 9:00\sAM Pacific Time, which is 12:00\sPM here\n\nMove it /);
  assert.equal(next(vet), "2026-12-24T17:00", "asking moves nothing");
  assert.equal(zone.answerZone(asked[0].id, true, NOW + 40 * MIN), "Moved 1 reminder to the same time of day here.");
  assert.equal(next(vet), "2026-12-24T14:00");
  assert.equal(get("SELECT remind_time FROM list_items WHERE id = ?", item)!.remind_time, "09:00");
  assert.equal(zone.answerZone(asked[0].id, true, NOW + 41 * MIN), "Already answered.");
  assert.equal(next(vet), "2026-12-24T14:00", "a second press moves nothing twice");

  // It is remembered over a restart, and home again puts back what moved by itself.
  config.timezone = LA;
  zone.loadZone();
  assert.equal(config.timezone, NY);
  const back = at("2026-12-25T01:00:00Z");
  run("UPDATE tasks SET next_run = ? WHERE id = ?", at("2026-12-25T13:00:00Z"), daily);
  assert.equal(zone.phoneIsIn(LA, back), true);
  assert.deepEqual([config.timezone, next(due), next(daily), zone.zoneNow().away], [LA, "2026-12-26T17:00", "2026-12-25T16:00", false]);
  await zone.zoneTick(back + 31 * MIN);
  assert.deepEqual([asked.length, notices.at(-1)], [1, "You're back on Pacific Time, so I am too."]);
  assert.equal(next(far), "2027-01-20T17:00", "set at home and never moved: there is nothing to ask");
});

test("a reminder set by another clock: leaving it leaves it, one changed since is not touched, and one set there is asked about at home", async () => {
  const { run, zone, asked, add, next } = await start();
  const a = add("Call Tamsin", "2026-12-25T17:00:00Z");
  const b = add("Call Sam", "2026-12-26T17:00:00Z");
  zone.phoneIsIn(NY, NOW);
  await zone.zoneTick(NOW + 31 * MIN);
  assert.match(asked[0].words, /These reminders were[^]*Call Tamsin[^]*Call Sam/);
  // One of them is put to another time before the question is answered.
  run("UPDATE tasks SET next_run = ? WHERE id = ?", at("2026-12-26T20:00:00Z"), b);
  assert.equal(zone.answerZone(asked[0].id, true, NOW + 40 * MIN), "Moved 1 reminder to the same time of day here. 1 had already come, changed or gone past.");
  assert.deepEqual([next(a), next(b)], ["2026-12-25T14:00", "2026-12-26T20:00"]);
  // Home again: both are by the other clock now, the moved one and the one set there.
  zone.phoneIsIn(LA, NOW + 120 * MIN);
  await zone.zoneTick(NOW + 160 * MIN);
  assert.equal(asked.length, 2);
  assert.match(asked[1].words, /You're back on Pacific Time[^]*Call Tamsin: Fri, Dec 25, 9:00\sAM Eastern Time, which is 6:00\sAM here[^]*Call Sam: Sat, Dec 26, 3:00\sPM Eastern Time/);
  assert.equal(zone.answerZone(asked[1].id, false, NOW + 170 * MIN), "Left as they were.");
  assert.deepEqual([next(a), next(b)], ["2026-12-25T14:00", "2026-12-26T20:00"]);
  // A question left lying is not carried out by the wrong clock.
  zone.phoneIsIn(NY, NOW + 200 * MIN);
  await zone.zoneTick(NOW + 240 * MIN);
  zone.phoneIsIn("Europe/Paris", NOW + 300 * MIN);
  if (asked[2]) assert.match(zone.answerZone(asked[2].id, true, NOW + 301 * MIN), /another clock by now/);
  assert.deepEqual([next(a), next(b)], ["2026-12-25T14:00", "2026-12-26T20:00"]);
});

test("the board says the phone's zone and shows it", async () => {
  const { config, zone } = await start();
  const { applyBoardAction, boardState } = await import("../src/board");
  assert.deepEqual(applyBoardAction({ a: "zone", z: NY }), {});
  assert.equal(config.timezone, NY);
  const s: any = await boardState(NOW, { rows: [], missed: [] });
  assert.deepEqual([s?.day, s?.zone], ["2026-12-24", { name: "Eastern Time", home: "Pacific Time", away: true, heard: NY }]);
  assert.deepEqual(applyBoardAction({ a: "zone", z: "nonsense place" }), {});
  assert.equal(config.timezone, NY);
  assert.equal(zone.zoneNow().away, true);
});
