import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { tempDir } from "./helpers";

// Changing and deleting Calendar-app events, against a stand-in for the native helper. What the
// real helper does with the Mac's calendar is not tested here: this is the gate, the card and
// the words around it.
const dir = tempDir("assistant-calendar-");
const stub = path.join(dir, "helper.mjs");
const log = path.join(dir, "calls.jsonl");
Object.assign(process.env, {
  COMPOSIO_API_KEY: "",
  MAC_APPS: "calendar",
  MCP_CONFIG: path.join(dir, "mcp.json"),
  CLAUDE_MEMORY: "off",
  FILE_FOLDERS: "",
  OWNER_EMAIL: "",
  DATA_DIR: dir,
  TIMEZONE: "America/Los_Angeles",
  AVA_CALENDAR_HELPER: stub,
  UNDO_SECONDS: "0",
});
fs.writeFileSync(path.join(dir, "mcp.json"), "{}");
// The stand-in: three events on one day, answering the helper's four requests.
fs.writeFileSync(
  stub,
  `#!/usr/bin/env node
import fs from "node:fs";
const req = JSON.parse(fs.readFileSync(0, "utf8"));
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(req) + "\\n");
const ev = (title, start, end, more = {}) => ({ title, start, end, all_day: false, calendar: "Home", location: "", repeats: false, detached: false, guests: 0, guest_names: [], organised_by_them: true, can_change: true, ...more });
const events = [
  ev("Dentist", "2026-12-16T17:00:00Z", "2026-12-16T18:00:00Z"),
  ev("Team sync", "2026-12-16T19:00:00Z", "2026-12-16T19:30:00Z", { repeats: true, guests: 2, guest_names: ["Sam Lee", "Ana Ruiz"], calendar: "Work" }),
  ev("Swim", "2026-12-16T15:00:00Z", "2026-12-16T16:00:00Z", { repeats: true }),
  ev("Swim", "2026-12-17T03:00:00Z", "2026-12-17T04:00:00Z"),
  ev("Holiday", "2026-12-16T08:00:00Z", "2026-12-17T08:00:00Z", { calendar: "US Holidays", can_change: false, all_day: true }),
];
const out = (o) => { console.log(JSON.stringify(o)); process.exit(o.error ? 1 : 0); };
if (req.do === "version") out({ version: 1 });
const hits = events.filter((e) => e.title.toLowerCase() === String(req.title).toLowerCase() && (!req.exact_time || e.start === new Date(req.on).toISOString().replace(".000Z", "Z")) && (!req.calendar || e.calendar === req.calendar));
if (req.do === "find") out({ events: hits });
if (!hits.length) out({ error: "not-found" });
if (hits.length > 1) out({ error: "several", events: hits });
if (!hits[0].can_change) out({ error: "read-only", event: hits[0] });
if (req.do === "delete") out({ done: "deleted", was: hits[0], scope: req.scope });
if (req.do === "update") out({ done: "updated", was: hits[0], now: { ...hits[0], ...(req.set.title ? { title: req.set.title } : {}), ...(req.set.start ? { start: req.set.start, end: req.set.end ?? new Date(Date.parse(req.set.start) + (Date.parse(hits[0].end) - Date.parse(hits[0].start))).toISOString().replace(".000Z", "Z") } : {}), ...(req.set.location !== undefined ? { location: req.set.location } : {}) }, scope: req.scope });
out({ error: "unknown" });
`,
  { mode: 0o755 },
);
const calls = () => (fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : []);

test("Calendar app: an event of the owner's own is changed without a card; one with guests, and any delete, is asked for with what the helper read", async () => {
  const policy = await import("../src/policy");
  const { runTool } = await import("../src/tools");
  const { appleCalendarTools: tools } = await import("../src/tools/apple-calendar");
  const { all } = await import("../src/db");
  const cards: string[] = [];
  const answers: Array<"approve" | "deny"> = [];
  policy.setApprover((req) => {
    cards.push(req.text);
    setImmediate(() => policy.answerApproval(req.id, answers.shift() ?? "deny"));
  });
  const ctx = () => ({ channel: "cli" as const, unattended: true, turn: 1, agent: "private-worker" as const, label: "test", tainted: true });

  // Nobody else is on it: moved at once, even in a run that has read outside text, and written down.
  let r = await runTool(tools, "mac_calendar_update_event", { title: "Dentist", on: "2026-12-16T09:00:00-08:00", new_start: "2026-12-16T10:00:00-08:00", location: "450 Main" }, ctx());
  assert.equal(r.is_error, undefined, String(r.content));
  assert.match(String(r.content), /^Changed "Dentist"\. It is now "Dentist", Wed, Dec 16, 10:00 AM to 11:00 AM, in the "Home" calendar, at 450 Main\. Before: /);
  assert.equal(cards.length, 0);
  assert.equal(all("SELECT outcome FROM audit WHERE tool = 'mac_calendar_update_event' ORDER BY id DESC LIMIT 1")[0].outcome, "ran, no card needed");
  // The change went to the helper as the event it had just read, by its exact start, keeping its length.
  const update = calls().find((c) => c.do === "update")!;
  assert.deepEqual({ on: update.on, exact_time: update.exact_time, calendar: update.calendar, scope: update.scope, set: update.set }, { on: "2026-12-16T17:00:00Z", exact_time: true, calendar: "Home", scope: "this", set: { start: "2026-12-16T18:00:00Z", location: "450 Main" } });

  // Other people are on it: a card every time, saying who, and that it repeats.
  answers.push("deny");
  r = await runTool(tools, "mac_calendar_update_event", { title: "Team sync", on: "2026-12-16T11:00:00-08:00", scope: "all", new_start: "2026-12-16T12:00:00-08:00" }, ctx());
  assert.equal(r.is_error, true);
  assert.match(cards.at(-1)!, /^\(test\) Change "Team sync" \(Wed, Dec 16, 11:00 AM to 11:30 AM, in your "Work" calendar\): its time becomes Wed, Dec 16, 12:00 PM to 12:30 PM\.\n\nIt repeats: this covers every date in the series\.\n2 other people are on it \(Sam Lee, Ana Ruiz\) and will be told of the change\.$/);
  assert.equal(calls().filter((c) => c.do === "update").length, 1, "a declined change never reaches the helper");

  // A delete is always asked for, and says how much of a repeating event goes.
  answers.push("approve");
  r = await runTool(tools, "mac_calendar_delete_event", { title: "Swim", on: "2026-12-16T07:00:00-08:00", exact_time: true }, ctx());
  assert.match(cards.at(-1)!, /^\(test\) Delete "Swim" \(Wed, Dec 16, 7:00 AM to 8:00 AM\) from your "Home" calendar\.\n\nIt repeats: this deletes this one date only\.$/);
  assert.match(String(r.content), /^Deleted "Swim" .* from the "Home" calendar: this one date only\.$/);

  // Two events that day share a title: nothing is changed, and the two are named for the assistant to choose between.
  r = await runTool(tools, "mac_calendar_delete_event", { title: "Swim", on: "2026-12-16T12:00:00-08:00" }, ctx());
  assert.equal(r.is_error, true);
  assert.match(String(r.content), /More than one event matches[\s\S]*- "Swim", Wed, Dec 16, 7:00 AM to 8:00 AM, calendar "Home"\n- "Swim", Wed, Dec 16, 7:00 PM to 8:00 PM, calendar "Home"/);
  // No such event, and a calendar that cannot be changed, are said plainly.
  r = await runTool(tools, "mac_calendar_update_event", { title: "Yoga", on: "2026-12-16T12:00:00-08:00", new_title: "Pilates" }, ctx());
  assert.match(String(r.content), /No event called "Yoga" on Wed, Dec 16 in the Calendar app/);
  r = await runTool(tools, "mac_calendar_update_event", { title: "Holiday", on: "2026-12-16T12:00:00-08:00", new_title: "Work day" }, ctx());
  assert.match(String(r.content), /"Holiday" is in the "US Holidays" calendar, which cannot be changed from here/);
});
