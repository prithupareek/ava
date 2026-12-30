import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import vm from "node:vm";
import zlib from "node:zlib";
import { WebSocket } from "ws";
import { tempDir } from "./helpers";

// The board: what it shows is built by code, and what comes back from it reaches only the
// assistant's own records. Tailscale and the conversations are stood in for.
const dir = tempDir("assistant-board-");
Object.assign(process.env, { COMPOSIO_API_KEY: "", MAC_APPS: "", MCP_CONFIG: path.join(dir, "mcp.json"), CLAUDE_MEMORY: "off", FILE_FOLDERS: "", OWNER_EMAIL: "", DATA_DIR: dir, TIMEZONE: "America/Los_Angeles", QUIET_HOURS: "off", UNDO_SECONDS: "0.4" });
fs.writeFileSync(path.join(dir, "mcp.json"), "{}");

const HOST = "mac.example-net.ts.net";
const OWNER = "owner@example.com";
const DAY = 24 * 3600_000;
/** Every test starts from empty records. */
async function empty() {
  const { run } = await import("../src/db");
  for (const table of ["list_items", "item_steps", "item_log", "tasks", "task_runs", "settled", "alerts", "questions", "projects", "project_log", "project_ideas", "watches", "reply_judged", "reply_drafts", "mail_drafts", "skills"]) run(`DELETE FROM ${table}`);
}
const waiting = (o: Partial<import("../src/needs-reply").Waiting>) => ({ key: "texts:Sam Reed", where: "text" as const, who: "Sam Reed", at: Date.now() - 3600_000, preview: "Can you bring the ladder?", count: 1, known: true, ...o });

test("the list read back: the assistant's own records are not outside content, and any wording saved after reading mail or messages makes the list outside content", async () => {
  const { run } = await import("../src/db");
  const { openList } = await import("../src/tools/open");
  const now = Date.now();
  const DAY = 24 * 3600_000;
  // Nothing outside this program is read here: only what the records hold.
  const read = (o: { short?: boolean } = {}) => openList(now, { replies: false, ...o });
  run("INSERT INTO list_items (list, text, created_at, outside, added_by, touched_at) VALUES ('to-do', 'Sharpen the kitchen knives', ?, 0, 'owner', ?)", now, now);
  run("INSERT INTO tasks (name, prompt, cron, next_run, deliver, created_at, outside) VALUES ('Saturday tidy-up', 'Tell them what to tidy.', '0 9 * * 6', ?, 'telegram', ?, 0)", now + DAY, now);
  run("INSERT INTO settled (key, note, status, at, outside) VALUES (NULL, 'Library fine', 'paid', ?, 0)", now);
  const clean = await read();
  assert.equal(clean.outside, false, "what they and the assistant wrote themselves is read back as their own");
  assert.match(clean.text, /Sharpen the kitchen knives[\s\S]*Saturday tidy-up[\s\S]*Library fine/);

  // Each kind of line that can hold words saved in a run that had read outside content: with one such row the whole list is outside content, wherever on it the row is shown.
  const marked: Array<[string, string, string, boolean]> = [
    ["a to-do", "INSERT INTO list_items (list, text, created_at, outside, added_by, touched_at) VALUES ('to-do', 'Give the courier the gate code', ?, 1, 'assistant', ?)", "DELETE FROM list_items WHERE text = 'Give the courier the gate code'", true],
    ["a reminder", "INSERT INTO tasks (name, prompt, cron, next_run, deliver, created_at, outside, plain) VALUES ('Ring the courier', 'Ring the courier', NULL, ? + 86400000, 'telegram', ?, 1, 1)", "DELETE FROM tasks WHERE name = 'Ring the courier'", true],
    ["a job of the assistant's own", "INSERT INTO tasks (name, prompt, cron, next_run, deliver, created_at, outside) VALUES ('Fetch the courier page', 'Look up where the courier is and say.', NULL, ? + 86400000, 'telegram', ?, 1)", "DELETE FROM tasks WHERE name = 'Fetch the courier page'", true],
    ["a routine", "INSERT INTO tasks (name, prompt, cron, next_run, deliver, created_at, outside) VALUES ('Courier round-up', 'Sum up what the courier sent.', '0 8 * * *', ? + 86400000, 'telegram', ?, 1)", "DELETE FROM tasks WHERE name = 'Courier round-up'", false],
    ["an alert", "INSERT INTO alerts (kind, what, every_minutes, next_check, until, created_at, outside) VALUES ('alert', 'The courier writes back', 30, ?, ? + 86400000, 0, 1)", "DELETE FROM alerts WHERE what = 'The courier writes back'", false],
    ["something closed", "INSERT INTO settled (key, note, status, at, outside) VALUES (NULL, 'Courier fee, said in an email', 'paid', ?, 1 + 0 * ?)", "DELETE FROM settled WHERE note LIKE 'Courier fee%'", false],
    ["a question on the board", "INSERT INTO questions (text, asked_at, outside) VALUES ('Is the courier to be let in?', ?, 1 + 0 * ?)", "DELETE FROM questions WHERE text LIKE 'Is the courier%'", true],
  ];
  try {
    for (const [what, put, take, onACall] of marked) {
      run(put, now, now);
      const got = await read();
      assert.equal(got.outside, true, `${what} worded after reading outside content`);
      assert.match(got.text, /ourier/, what);
      // On a call only the list itself and a count of the rest is given: what is not read out does not mark it.
      const short = await read({ short: true });
      if (!onACall) assert.doesNotMatch(short.text, /ourier/, what);
      assert.equal(short.outside, onACall, `${what}, on a call`);
      run(take);
      assert.equal((await read()).outside, false, `${what} gone again`);
    }
  } finally {
    // The tests below start from empty records.
    for (const table of ["list_items", "tasks", "settled", "alerts", "questions"]) run(`DELETE FROM ${table}`);
  }
});

test("a to-do: a day nobody gave is a guess, the reminder follows the due day, putting off the reminder does not move it, and two that are one are joined", async () => {
  await empty();
  const { get, run, all } = await import("../src/db");
  const { today } = await import("../src/config");
  const t = await import("../src/todo");
  const now = Date.now();
  const day = today(now);
  const row = (id: number) => get("SELECT * FROM list_items WHERE id = ?", id)!;

  // The moment it is nine on a day where the owner is, on both sides of a clock change.
  assert.equal(new Date(t.momentOn("2026-07-01", "09:00")).toISOString(), "2026-07-01T16:00:00.000Z");
  assert.equal(new Date(t.momentOn("2026-12-01", "09:00")).toISOString(), "2026-12-01T17:00:00.000Z");
  assert.ok(t.isDay("2028-02-29") && !t.isDay("2026-02-30") && !t.isDay("tomorrow"));

  const vague = t.createTodo("Clear out the shed", { now });
  assert.deepEqual([row(vague).due, row(vague).due_why, row(vague).remind_days], [t.dayPlus(day, 14), "No date was given, so this is two weeks out.", 1]);
  // Given a day, it is theirs and not a guess; the reminder is the day before at nine.
  const due = t.dayPlus(day, 10);
  const boiler = t.createTodo("Get the boiler serviced", { due, steps: ["Find an engineer", "Book a day"], now });
  assert.equal(row(boiler).due_why, null);
  assert.equal(t.reminderOf(boiler)!.next_run, t.momentOn(t.dayPlus(due, -1), "09:00"));
  assert.deepEqual(t.stepsOf(boiler).map((s) => s.text), ["Find an engineer", "Book a day"]);
  // Moving the due day takes the reminder with it: the same entry in the schedule, not a second one.
  const later = t.dayPlus(day, 20);
  t.changeTodo(boiler, { due: later }, now);
  assert.equal(t.reminderOf(boiler)!.next_run, t.momentOn(t.dayPlus(later, -1), "09:00"));
  assert.equal(all("SELECT id FROM tasks WHERE item_id = ?", boiler).length, 1);
  // Putting off the reminder leaves the due day alone.
  const { answerReminder } = await import("../src/scheduler");
  run("UPDATE tasks SET last_run = ?, enabled = 0, next_run = NULL WHERE item_id = ?", now, boiler);
  answerReminder(Number(t.reminderOf(boiler)!.id), "tomorrow");
  assert.equal(t.reminderOf(boiler)!.enabled, 1);
  assert.equal(row(boiler).due, later);
  // No reminder wanted, none is set; wanted a week before, it is.
  t.changeTodo(boiler, { remindDays: null }, now);
  assert.equal(t.reminderOf(boiler)!.enabled, 0);
  t.changeTodo(boiler, { remindDays: 7 }, now);
  assert.equal(t.reminderOf(boiler)!.next_run, t.momentOn(t.dayPlus(later, -7), "09:00"));

  // An old reminder that was instructions to carry out, finished with, is not set going again by giving its to-do a day or by "remind me": a plain line takes its place.
  const { scheduleTools } = await import("../src/tools/schedule");
  const remind = (text: string) => scheduleTools.find((x) => x.name === "remind_me")!.run({ text, run_at: new Date(now + 2 * DAY).toISOString() }, { channel: "telegram", label: "main", tainted: true } as any);
  for (const by of ["a day", "a reminder"]) {
    const words = `Air the attic, ${by === "a day" ? "north" : "south"} window`;
    const job = Number(run("INSERT INTO tasks (name, prompt, cron, next_run, deliver, created_at, plain, enabled, last_run) VALUES (?, 'Remind them, then look up the forecast and text it to them.', NULL, NULL, 'telegram', ?, 0, 0, ?)", words, now - 9 * DAY, now - 8 * DAY).lastInsertRowid);
    run("INSERT INTO task_runs (task_id, at, result) VALUES (?, ?, 'Air the attic.')", job, now - 8 * DAY);
    const item = t.adoptReminder(get("SELECT * FROM tasks WHERE id = ?", job)!, words, now);
    if (by === "a day") t.changeTodo(item, { due: t.dayPlus(day, 6) }, now);
    else await remind(words);
    assert.equal(get("SELECT enabled FROM tasks WHERE id = ?", job)!.enabled, 0, by);
    assert.deepEqual([t.reminderOf(item)!.plain, t.reminderOf(item)!.enabled, t.reminderOf(item)!.prompt], [1, 1, words], by);
  }

  // Where each belongs, by its day. One pulled up to today is in today, whatever its day; a day passing moves it nowhere but up.
  const lane = (d: string | null, pulled?: string) => t.laneOf({ due: d, pulled }, now);
  assert.deepEqual([lane(t.dayPlus(day, -3)), lane(day), lane(t.dayPlus(day, 7)), lane(t.dayPlus(day, 8)), lane(t.dayPlus(day, 30)), lane(t.dayPlus(day, 31)), lane(null), lane(t.dayPlus(day, 40), day)], ["today", "today", "week", "soon", "soon", "low", "low", "today"]);

  // Joined: the steps, the notes and the earlier day end up on the one that stays, and the other's reminder never comes.
  const twin = t.createTodo("Boiler check", { due: t.dayPlus(day, 5), notes: "The model number is on the lid.", steps: ["Clear the cupboard"], now });
  const twinReminder = Number(t.reminderOf(twin)!.id);
  assert.ok(t.joinTodos(twin, boiler, now));
  assert.equal(get("SELECT 1 AS x FROM list_items WHERE id = ?", twin), undefined);
  assert.deepEqual([row(boiler).due, row(boiler).notes, t.stepsOf(boiler).length], [t.dayPlus(day, 5), "The model number is on the lid.", 3]);
  assert.equal(get("SELECT enabled FROM tasks WHERE id = ?", twinReminder)!.enabled, 0);
  assert.ok(!t.joinTodos(boiler, boiler, now));
});

test("the list in its parts: today with what is late, who is waiting, this week, then the rest; a checklist is one line; on a call the rest is a count", async () => {
  await empty();
  const { run } = await import("../src/db");
  const { today } = await import("../src/config");
  const t = await import("../src/todo");
  const { openList } = await import("../src/tools/open");
  const now = Date.now();
  const at = (n: number) => t.dayPlus(today(now), n);
  const garden = t.createProject({ name: "Garden wall", goal: "Standing by spring", now });
  const late = t.createTodo("Return the library books", { due: at(-2), now });
  const soon = t.createTodo("Order the bricks", { due: at(12), project: garden, now });
  const week = t.createTodo("Measure the wall", { due: at(3), project: garden, steps: ["Find the tape"], now });
  const far = t.createTodo("Plan the summer trip", { undated: true, now });
  for (const x of ["Tent", "Stove", "Torch"]) run("INSERT INTO list_items (list, text, created_at, outside, added_by, touched_at) VALUES ('camping', ?, ?, 0, 'owner', ?)", x, now, now);
  const replies = { rows: [waiting({ need: true }), waiting({ key: "texts:Ola", who: "Ola", preview: "Thanks!", need: false }), waiting({ key: "texts:+15550100", who: "+15550100", known: false, need: true })], missed: [] };

  const l = await openList(now, { replies });
  assert.deepEqual(l.mine.map((x) => x.key), [`item:${late}`, "reply:texts:Sam Reed", `item:${week}`, `item:${soon}`, `item:${far}`, "list:camping"]);
  assert.match(l.text, /Today 1, waiting for their reply 1, This week 1, Soon 1, Low \/ FYI 2\./);
  assert.match(l.text, /\[Today\]\n1\. item:\d+ \| 2 days late, was due /);
  assert.match(l.text, /Measure the wall \| project: Garden wall \| 0 of 1 steps done \| reminder /);
  assert.match(l.text, /list:camping \| no due date \| The camping list: 3 left/);
  // One that seems to need no answer is counted, and so is a stranger: neither is dropped in silence.
  assert.match(l.text, /\(1 more conversation where the last word is not theirs, but nothing seems to need an answer/);
  assert.match(l.text, /\(1 more conversation from people they have not written to before/);
  assert.deepEqual(l.quiet.map((w) => w.who), ["Ola"]);
  // Mail from someone new is on the list once it is judged to want an answer, and only then.
  const mail = (need?: boolean) => openList(now, { replies: { rows: [waiting({ key: "email:x9", who: "Someone New", where: "email", known: false, need })], missed: [] } });
  assert.ok((await mail(true)).mine.some((x) => x.key === "reply:email:x9"));
  for (const need of [false, undefined]) assert.deepEqual((await mail(need)).quiet.map((w) => w.who), ["Someone New"]);

  const call = await openList(now, { replies, short: true, count: 8 });
  assert.match(call.text, /Return the library books[\s\S]*Sam Reed[\s\S]*Measure the wall/);
  assert.doesNotMatch(call.text, /Order the bricks|summer trip/);
  assert.match(call.text, /There are 3 more \(1 in Soon, 2 in Low \/ FYI in all\)\. To read on, call open_items with from: 4\. Do not say that this was all\./);
  assert.match((await openList(now, { replies, short: true, from: 4, count: 8 })).text, /4\. item:\d+ \| due [\s\S]*Order the bricks[\s\S]*That is the end of the list\./);
});

test("the assistant writes a to-do down in one call, says a guessed date is a guess, and never writes one thing down twice; with nobody watching it may add to one but not move it", async () => {
  await empty();
  const { get } = await import("../src/db");
  const { today } = await import("../src/config");
  const t = await import("../src/todo");
  const { todoTools } = await import("../src/tools/todo");
  const { scheduleTools } = await import("../src/tools/schedule");
  const { lifeTools } = await import("../src/tools/life");
  const { notesTools } = await import("../src/tools/notes");
  const { setNotifier } = await import("../src/notify");
  setNotifier(async () => {});
  const tool = (set: any[], name: string) => set.find((x) => x.name === name)!;
  const save = tool(todoTools, "todo_save");
  const ctx = (o: object = {}) => ({ channel: "telegram", label: "main", tainted: false, ownerWords: "please", ...o }) as any;
  const day = (n: number) => t.dayPlus(today(), n);
  t.createProject({ name: "Garden wall", goal: "Standing by spring" });

  const said = String(await save.run({ text: "Order the bricks", project: "garden", due: day(9), guess: "you said before the frost", steps: ["Measure the wall", "Ring the yard"] }, ctx()));
  const id = Number(said.match(/item:(\d+)/)![1]);
  assert.match(said, /a guess, not confirmed[\s\S]*The date is your guess: say it/);
  assert.deepEqual([t.projectNamed("garden wall")!.id, get("SELECT due_why FROM list_items WHERE id = ?", id)!.due_why, get("SELECT added_by FROM list_items WHERE id = ?", id)!.added_by], [get("SELECT project_id FROM list_items WHERE id = ?", id)!.project_id, "you said before the frost", "owner"]);
  await assert.rejects(async () => save.run({ text: "Order bricks" }, ctx()), /already on their list\. item:\d+/);
  // A step ticked by its words; the last one does not close the to-do.
  assert.match(String(await save.run({ key: `item:${id}`, steps_done: ["measure the wall"] }, ctx())), /1 of 2 steps done/);
  assert.match(String(await save.run({ key: `item:${id}`, steps_done: ["ring the yard"] }, ctx())), /That was the last step\. The to-do is still open: ask/);
  assert.equal(get("SELECT done FROM list_items WHERE id = ?", id)!.done, 0);

  // A run nobody is watching, that has read what someone wrote: a line of what happened, but not the date, the words or a merge.
  const alone = ctx({ unattended: true, tainted: true, ownerWords: undefined });
  await assert.rejects(async () => save.run({ key: `item:${id}`, due: day(1) }, alone), /Nobody is watching this run/);
  await save.run({ key: `item:${id}`, update: "The yard wrote that bricks arrive Friday, see https://yard.example/x", update_from: "from an email" }, alone);
  const log = t.logOf(id)[0];
  assert.deepEqual([log.entry, log.source, log.outside], ["The yard wrote that bricks arrive Friday, see [link left out]", "from an email", 1]);
  // What it writes down from something read is marked, and holds no link.
  const from = String(await save.run({ text: "Sign the form at https://forms.example/z", due: day(4) }, alone));
  assert.match(from, /"Sign the form at \[link left out\]"/);
  assert.equal(get("SELECT outside FROM list_items WHERE id = ?", Number(from.match(/item:(\d+)/)![1]))!.outside, 1);

  // "Remind me": the reminder and the thing to do are one record. Removed with its button, both are gone.
  const at = new Date(Date.now() + 2 * DAY).toISOString();
  const r = String(await tool(scheduleTools, "remind_me").run({ text: "Ring the vet about the cat", run_at: at }, ctx()));
  const reminder = Number(r.match(/Reminder \[(\d+)\]/)![1]);
  const vet = Number(get("SELECT item_id FROM tasks WHERE id = ?", reminder)!.item_id);
  assert.deepEqual([get("SELECT text FROM list_items WHERE id = ?", vet)!.text, get("SELECT due FROM list_items WHERE id = ?", vet)!.due], ["Ring the vet about the cat", today(Date.parse(at))]);
  const { answerReminder } = await import("../src/scheduler");
  answerReminder(reminder, "drop");
  assert.notEqual(get("SELECT done FROM list_items WHERE id = ?", vet)!.done, 0);

  // A to-do list is to-dos, each with a day; a packing list is a checklist.
  assert.match(String(await tool(notesTools, "list_add").run({ list: "todo", items: ["Fix the gate"] }, ctx())), /Written down as to-dos, each due in two weeks as a guess: item:\d+/);
  assert.match(String(await tool(notesTools, "list_add").run({ list: "packing", items: ["Socks", "Torch"] }, ctx())), /Added 2 item\(s\) to "packing"/);

  // A project is started only when they asked for it. Otherwise it is a suggestion, once.
  const project = tool(lifeTools, "project_save");
  assert.match(String(await project.run({ name: "Loft conversion", goal: "A room up there" }, ctx())), /^Suggested on their board: "Loft conversion"\. Nothing was started/);
  assert.match(String(await project.run({ name: "Loft conversion", goal: "A room up there" }, ctx())), /already suggested/);
  assert.match(String(await project.run({ name: "Choir tour", goal: "Dates booked", asked: true }, alone)), /^Suggested on their board/, "nobody asked in a run nobody is watching");
  assert.match(String(await project.run({ name: "Allotment", goal: "Beds dug by May", asked: true }, ctx())), /^Started project/);
});

test("whether a message needs an answer: judged once for each new message, the owner's word stands, and a thank-you is not waited on even before it is judged", async () => {
  await empty();
  const { all, run } = await import("../src/db");
  const n = await import("../src/needs-reply");
  const { setDriver } = await import("../src/agent");
  const rows = [waiting({}), waiting({ key: "texts:Ola", who: "Ola", preview: "Thanks so much!" }), waiting({ key: "whatsapp:p:1", who: "Bea", where: "WhatsApp", preview: "https://photos.example/a" }), waiting({ key: "email:1", where: "email", who: "Stranger", known: false, preview: "Our rates", gist: "Our rates: Dear friend, may I quote you?" }), waiting({ key: "texts:+15550100", who: "+15550100", known: false, preview: "Is this the plumber?" })];
  // Mail from someone new waits for its yes; it is not on the list before it is judged.
  assert.deepEqual(n.withNeed(rows).map((r) => r.need), [true, false, false, false, false]);
  let asked = "";
  setDriver(async (req) => {
    asked = JSON.stringify(req.fresh);
    return { text: "1 NO\n2 NO\n3 YES\n4 NO", messages: [], usage: { calls: 1, input: 0, cached: 0, output: 0, costUsd: 0 } } as any;
  });
  assert.equal(await n.judgeReplies(rows), true);
  assert.match(asked, /bring the ladder/);
  assert.match(asked, /email, new sender\) Our rates: Dear friend/, "mail is judged whoever it is from, by more than its first words");
  assert.doesNotMatch(asked, /plumber/, "a text from an unknown number is not");
  assert.deepEqual(n.withNeed(rows).slice(0, 3).map((r) => r.need), [false, false, true]);
  assert.equal(all("SELECT key FROM reply_judged").length, 4);
  assert.equal(await n.judgeReplies(rows), false, "each message once");
  // They say it does need one: that stands for this message, and a newer message is judged afresh.
  run("INSERT INTO reply_judged (key, at, need, by_owner) VALUES ('texts:ola', ?, 1, 1) ON CONFLICT(key) DO UPDATE SET need = 1, by_owner = 1", rows[1].at);
  assert.equal(n.withNeed(rows)[1].need, true);
  assert.equal(n.withNeed([{ ...rows[1], at: rows[1].at + 5000, preview: "ok" }])[0].need, false);
});

test("the board: only the owner's own account reaches it, another site cannot act through it, and everything done on it is applied by key and can be undone", async () => {
  await empty();
  const { run, get, all } = await import("../src/db");
  const { today } = await import("../src/config");
  const http = await import("node:http");
  const t = await import("../src/todo");
  const board = await import("../src/board");
  const { setPhoneStatus } = await import("../src/phone");
  setPhoneStatus(async () => ({ base: `https://${HOST}:8443`, login: OWNER }));
  const now = Date.now();
  const day = (n: number) => t.dayPlus(today(now), n);
  const wall = t.createProject({ name: "Garden wall", goal: "Standing by spring", now });
  const bricks = t.createTodo("Order the bricks", { due: day(3), project: wall, steps: ["Ring the yard"], now });
  const loose = Number(run("INSERT INTO tasks (name, prompt, cron, next_run, deliver, created_at, outside, plain) VALUES ('Water the ferns', 'Water the ferns', NULL, ?, 'telegram', ?, 0, 1)", now + 2 * DAY, now).lastInsertRowid);
  run("INSERT INTO tasks (name, prompt, cron, next_run, deliver, created_at) VALUES ('Check the ferry times', 'Look up the ferry times.', NULL, ?, 'telegram', ?)", now + DAY, now);
  for (const x of ["Tent", "Stove"]) run("INSERT INTO list_items (list, text, created_at, outside, added_by, touched_at) VALUES ('camping', ?, ?, 0, 'owner', ?)", x, now, now);
  const question = Number(run("INSERT INTO questions (text, asked_at, outside) VALUES ('Blue or green paint?', ?, 0)", now).lastInsertRowid);
  run("INSERT INTO project_ideas (name, goal, at) VALUES ('Loft', 'A room up there', ?)", now);
  board.setBoardReplies([waiting({ preview: "I&#39;m free Friday, are you?" }), waiting({ key: "texts:Ola", who: "Ola", preview: "Thanks!" })]);

  const sock = path.join(dir, "b.sock");
  const server = board.startBoard(sock);
  await new Promise<void>((ok) => void setTimeout(ok, 60));
  const ask = (method: string, url: string, headers: Record<string, string> = {}, body?: unknown) =>
    new Promise<{ status: number; headers: any; text: string }>((ok, bad) => {
      const q = http.request({ socketPath: sock, method, path: url, headers: { "tailscale-user-login": OWNER, ...headers } }, (res) => {
        let text = "";
        res.on("data", (c) => (text += c)).on("end", () => ok({ status: res.statusCode!, headers: res.headers, text }));
      });
      q.on("error", bad).end(body === undefined ? undefined : JSON.stringify(body));
    });
  const own = { origin: `https://${HOST}:8444`, "content-type": "application/json" };
  const act = async (a: object) => JSON.parse((await ask("POST", "/do", own, a)).text);
  try {
    assert.equal(fs.statSync(sock).mode & 0o777, 0o600);
    // Not from their account, or without one (as anything from outside the private network would be): nothing.
    for (const who of ["", "someone@example.com"]) for (const u of ["/", "/state", "/events"]) assert.equal((await ask("GET", u, { "tailscale-user-login": who })).status, 403);
    assert.equal((await ask("POST", "/do", { ...own, "tailscale-user-login": "someone@example.com" }, { a: "done", k: `item:${bricks}` })).status, 403);
    // Another site open in the same browser: its origin is wrong, or missing, or it can only send a plain form.
    for (const h of [{ ...own, origin: "https://evil.example" }, { "content-type": "application/json" }, { ...own, "content-type": "text/plain" }, { ...own, "sec-fetch-site": "cross-site" }]) assert.equal((await ask("POST", "/do", h as any, { a: "done", k: `item:${bricks}` })).status, 403);
    assert.equal(get("SELECT done FROM list_items WHERE id = ?", bricks)!.done, 0);

    const page = await ask("GET", "/");
    // Only the page's own script runs, by its fingerprint; nothing said on the page can add another.
    const script = page.text.slice(page.text.indexOf("<script>") + 8, page.text.lastIndexOf("</script>"));
    assert.equal(page.text.split("<script").length, 2);
    const csp = page.headers["content-security-policy"];
    assert.ok(csp.includes(`script-src 'sha256-${crypto.createHash("sha256").update(script).digest("base64")}' https://${HOST}:8444/call-audio.js;`) && csp.includes("default-src 'none'"));
    // The phone opens its own copy, and learns from what the Mac says that there is a newer one.
    assert.equal(JSON.parse((await ask("GET", "/state")).text).page, script.match(/PAGE = "([0-9a-f]{12})"/)![1]);
    const same = await ask("GET", "/", { "if-none-match": page.headers.etag });
    assert.deepEqual([same.status, same.text], [304, ""]);
    assert.equal((await ask("GET", "/", { "if-none-match": page.headers.etag, "tailscale-user-login": "someone@example.com" })).status, 403);
    // Made small for a phone that takes it so, and the same words.
    const small = await new Promise<{ headers: any; body: Buffer }>((ok, bad) => http.get({ socketPath: sock, path: "/", headers: { "tailscale-user-login": OWNER, "accept-encoding": "gzip, br" } }, (res) => {
      const got: Buffer[] = [];
      res.on("data", (c) => got.push(c)).on("end", () => ok({ headers: res.headers, body: Buffer.concat(got) }));
    }).on("error", bad));
    assert.ok(small.headers["content-encoding"] === "gzip" && small.headers["content-security-policy"] === csp && small.body.length < page.text.length / 2);
    assert.equal(zlib.gunzipSync(small.body).toString(), page.text);
    // It asks nothing of any other site.
    assert.doesNotMatch(page.text.replace(/http:\/\/www\.w3\.org\/2000\/svg/g, ""), /https?:\/\//);
    assert.equal((await ask("GET", "/fonts/barlow-500.woff2")).headers["content-type"], "font/woff2");
    for (const u of ["/icon.png", "/icon-192.png", "/icon-512.png"]) assert.equal((await ask("GET", u)).headers["content-type"], "image/png", u);
    assert.ok(!page.text.includes("__NAME__"));
    for (const u of ["/fonts/../page.html", "/fonts/OFL.txt", "/..%2f..%2f.env", "/x"]) assert.equal((await ask("GET", u)).status, 404, u);

    // What it shows. A reminder kept by itself has become a to-do with that reminder; a job of the assistant's own has not.
    let s = JSON.parse((await ask("GET", "/state")).text);
    assert.deepEqual(s.tasks.map((x: any) => x.title), ["Water the ferns", "Order the bricks", "Camping list"]);
    const ferns = s.tasks[0].k;
    assert.equal(get("SELECT item_id FROM tasks WHERE id = ?", loose)!.item_id, Number(ferns.slice(5)));
    assert.deepEqual([s.tasks[0].due, s.tasks[0].why], [day(2), "Your reminder was set for that day."]);
    assert.deepEqual([s.tasks[1].p, s.tasks[1].steps.map((x: any) => x.t), s.tasks[2].steps.length], [wall, ["Ring the yard"], 2]);
    assert.deepEqual(s.replies.map((r: any) => [r.who, r.said, r.need]), [["Sam Reed", "I'm free Friday, are you?", true], ["Ola", "Thanks!", false]]);
    assert.ok(s.doing.some((x: any) => x.t === "Check the ferry times"));

    // Done, and undone: the to-do, its step and its reminder are as they were.
    const was = JSON.stringify([get("SELECT * FROM list_items WHERE id = ?", bricks), t.stepsOf(bricks), t.reminderOf(bricks)]);
    let r = await act({ a: "done", k: `item:${bricks}` });
    assert.ok(r.undo && !r.state.tasks.some((x: any) => x.k === `item:${bricks}`));
    assert.deepEqual([r.state.closed[0].t, r.state.closed[0].k], ["Order the bricks", `item:${bricks}`]);
    assert.equal(t.reminderOf(bricks)!.enabled, 0);
    r = await act({ a: "undo", token: r.undo });
    assert.equal(JSON.stringify([get("SELECT * FROM list_items WHERE id = ?", bricks), t.stepsOf(bricks), t.reminderOf(bricks)]), was);
    assert.equal(r.state.closed.length, 0);
    // Closed for longer than an undo lasts, it is put back from the list of what was closed.
    await act({ a: "dismiss", k: `item:${bricks}` });
    r = await act({ a: "back", k: `item:${bricks}` });
    assert.ok(r.state.tasks.some((x: any) => x.k === `item:${bricks}`) && r.state.closed.length === 0);

    // A guess is confirmed by giving the day; no day is needed for something only good to know.
    r = await act({ a: "due", k: ferns, day: day(2) });
    assert.equal(r.state.tasks.find((x: any) => x.k === ferns).why, "");
    r = await act({ a: "due", k: ferns, day: null });
    assert.deepEqual([r.state.tasks.find((x: any) => x.k === ferns).fyi, r.state.tasks.find((x: any) => x.k === ferns).rt], [true, ""]);
    r = await act({ a: "add", title: "Hang the gate", due: null, p: wall, steps: ["Buy hinges"] });
    const gate = r.state.tasks.find((x: any) => x.title === "Hang the gate");
    assert.deepEqual([gate.due, gate.why !== "", gate.p, gate.steps.length], [day(14), true, wall, 1]);
    await act({ a: "undo", token: r.undo });
    assert.equal(all("SELECT id FROM list_items WHERE text = 'Hang the gate'").length + all("SELECT id FROM item_steps WHERE text = 'Buy hinges'").length, 0);

    // A checklist is ticked item by item.
    const tent = s.tasks[2].steps[0].i;
    r = await act({ a: "step", k: "list:camping", id: tent, done: true });
    assert.deepEqual(r.state.tasks.find((x: any) => x.list).steps.map((x: any) => x.d).sort(), [false, true]);

    // A conversation: set aside, put off as a to-do about it, or said to need an answer after all. A draft is asked of the assistant, never sent from here.
    r = await act({ a: "reply_later", k: "texts:Sam Reed", day: day(1) });
    // Still one line, with the message, and now with a day: an answer owed is not a task among the others.
    const reply = r.state.replies.filter((x: any) => x.who === "Sam Reed");
    assert.deepEqual([reply.length, reply[0].title, reply[0].due, r.state.tasks.some((x: any) => /Sam Reed/.test(x.title))], [1, "Reply to Sam Reed", day(1), false]);
    // Put off again, it is the same one with another day; said to need no answer, it goes, and comes back when that is undone.
    r = await act({ a: "reply_later", k: "texts:Sam Reed", day: day(4) });
    assert.deepEqual(all("SELECT due FROM list_items WHERE text = 'Reply to Sam Reed' AND done = 0").map((x) => x.due), [day(4)]);
    r = await act({ a: "reply_none", k: "texts:Sam Reed" });
    assert.ok(!r.state.replies.some((x: any) => x.who === "Sam Reed") && !r.state.tasks.some((x: any) => /Sam Reed/.test(x.title)));
    r = await act({ a: "undo", token: r.undo });
    assert.equal(r.state.replies.filter((x: any) => x.who === "Sam Reed").length, 1);
    run("UPDATE list_items SET done = 2 WHERE text = 'Reply to Sam Reed'");
    r = await act({ a: "reply_need", k: "texts:Ola" });
    assert.equal(r.state.replies.find((x: any) => x.who === "Ola").need, true);
    r = await act({ a: "reply_none", k: "texts:Ola" });
    assert.ok(!r.state.replies.some((x: any) => x.who === "Ola"));

    // A project: started here with its first tasks, and finished without losing what is open in it.
    const idea = r.state.ideas[0].id;
    r = await act({ a: "project_new", name: "Loft", goal: "A room up there", idea, first: ["Measure the hatch"] });
    assert.ok(r.made && r.state.ideas.length === 0 && r.state.tasks.some((x: any) => x.p === r.made));
    r = await act({ a: "project_finish", id: wall });
    assert.ok(!r.state.projects.some((x: any) => x.id === wall));
    assert.equal(r.state.tasks.find((x: any) => x.k === `item:${bricks}`).p, 0);
    r = await act({ a: "undo", token: r.undo });
    assert.equal(r.state.tasks.find((x: any) => x.k === `item:${bricks}`).p, wall);

    // An answer to a question is handed over as words, with no link in it.
    const got: any[] = [];
    board.setBoardAnswers(async (a) => got.push(...a));
    await act({ a: "answer", id: question, text: "Green, like https://paint.example/7" });
    assert.deepEqual(got, [{ question: "Blue or green paint?", words: "Green, like [link left out]" }]);

    // Whatever the page does not have a button for is refused, and changes nothing.
    const count = () => JSON.stringify(["list_items", "tasks", "projects", "settled", "memories"].map((x) => get(`SELECT COUNT(*) AS n FROM ${x}`)!.n));
    const before = count();
    for (const a of [{ a: "drop table" }, { a: "done", k: "item:99999" }, { a: "done", k: "memory:1" }, { a: "due", k: `item:${bricks}`, day: "soon" }, { a: "project", k: `item:${bricks}`, p: 999 }, { a: "reply_none", k: "texts:Nobody" }, { a: "stop", k: `item:${bricks}` }, { a: "undo", token: "x" }, { a: "step", k: `item:${bricks}`, id: tent, done: true }, { a: "join", k: `item:${bricks}`, into: `item:${bricks}` }]) assert.ok((await act(a)).error, JSON.stringify(a));
    assert.equal(count(), before);
    assert.ok(all("SELECT outcome FROM audit WHERE tool = 'board_action' AND outcome LIKE 'refused:%'").length >= 10);
  } finally {
    board.stopBoard();
    setPhoneStatus(async () => ({ problem: "off" }));
    await empty();
  }
});

test("once, to-dos on several lists come onto one, and a list that carries a project's name becomes that project's; checklists stay as they are", async () => {
  await empty();
  const { run, all } = await import("../src/db");
  const t = await import("../src/todo");
  const now = Date.now();
  const wall = t.createProject({ name: "Garden wall", goal: "x", now });
  for (const [list, text] of [["todo", "Post the parcel"], ["to-dos", "Ring the bank"], ["garden", "Order the bricks"], ["packing", "Socks"]]) run("INSERT INTO list_items (list, text, created_at, outside, added_by, touched_at) VALUES (?, ?, ?, 0, 'owner', ?)", list, text, now, now);
  assert.equal(t.moveToTodosOnce(now), "2 to-do(s) brought onto one list, 1 filed under their project");
  assert.deepEqual(all("SELECT text, list, project_id FROM list_items ORDER BY id").map((r) => [r.text, r.list, r.project_id]), [["Post the parcel", "to-do", null], ["Ring the bank", "to-do", null], ["Order the bricks", "to-do", wall], ["Socks", "packing", null]]);
  assert.equal(t.moveToTodosOnce(now), "", "only once");
  await empty();
});

test("what was kept twice before there was one list is joined, once: a reminder becomes its to-do's time, and of two reminders for one thing the one still to come is kept", async () => {
  const { run, get, all } = await import("../src/db");
  const { joinDuplicatesOnce, openList } = await import("../src/tools/open");
  const now = Date.now();
  const DAY = 24 * 3600_000;
  const reminder = (words: string, at: number) => Number(run("INSERT INTO tasks (name, prompt, cron, next_run, deliver, created_at, outside, plain) VALUES (?, ?, NULL, ?, 'telegram', ?, 0, 1)", words, words, at, now - 5 * DAY).lastInsertRowid);
  // A to-do and a reminder set for the same thing, in slightly different words.
  const bike = Number(run("INSERT INTO list_items (list, text, created_at, outside, added_by, touched_at) VALUES ('to-do', 'Fix the bike puncture', ?, 0, 'owner', ?)", now, now).lastInsertRowid);
  const bikeTime = reminder("Fix the puncture on the bike", now + 2 * DAY);
  // Two reminders for one thing: one went off days ago and was never ticked, one is still to come.
  const sentOnce = reminder("Post the birthday parcel to Nan", now + 2 * DAY);
  run("UPDATE tasks SET enabled = 0, next_run = NULL, last_run = ? WHERE id = ?", now - 4 * DAY, sentOnce);
  run("INSERT INTO task_runs (task_id, at, result) VALUES (?, ?, '[sent as written]')", sentOnce, now - 4 * DAY);
  const toCome = reminder("Post Nan the birthday parcel", now + 3 * DAY);
  // Something else that went off stays as it is: nothing like it is still to come.
  const alone = reminder("Collect the spare keys from Olu", now + 2 * DAY);
  run("UPDATE tasks SET enabled = 0, next_run = NULL, last_run = ? WHERE id = ?", now - 4 * DAY, alone);
  run("INSERT INTO task_runs (task_id, at, result) VALUES (?, ?, '[sent as written]')", alone, now - 4 * DAY);

  assert.deepEqual(joinDuplicatesOnce(now), [`reminder:${bikeTime} is now the time on item:${bike}`, `reminder:${sentOnce} closed as the same thing as reminder:${toCome}`]);
  assert.equal(get("SELECT item_id FROM tasks WHERE id = ?", bikeTime)!.item_id, bike);
  assert.deepEqual({ ...get("SELECT note, status FROM settled WHERE key = ?", `reminder:${sentOnce}`)! }, { note: `Kept once: the same thing as reminder:${toCome}`, status: "ignore" });
  const keys = (await openList(now, { replies: false })).mine.map((t) => t.key);
  assert.ok(keys.includes(`item:${bike}`) && !keys.includes(`reminder:${bikeTime}`), "one line, which has the time");
  assert.ok(keys.includes(`reminder:${toCome}`) && !keys.includes(`reminder:${sentOnce}`));
  assert.ok(keys.includes(`reminder:${alone}`));
  // Only once: what is set twice afterwards is the tools' business (they refuse it), and nothing is joined behind anyone's back again.
  run("INSERT INTO list_items (list, text, created_at, outside, added_by, touched_at) VALUES ('to-do', 'Collect the spare keys from Olu', ?, 0, 'owner', ?)", now, now);
  assert.deepEqual(joinDuplicatesOnce(now + 1000), []);
  assert.equal(all("SELECT id FROM tasks WHERE item_id IS NOT NULL AND id = ?", alone).length, 0);
});

const EVENT = (o: Record<string, unknown>, me = "needsAction") => ({ id: "ev1", status: "confirmed", created: "2026-01-02T10:00:00Z", summary: "Orchard meeting", start: { dateTime: new Date(Date.now() + 3 * DAY).toISOString() }, end: { dateTime: new Date(Date.now() + 3 * DAY + 3600_000).toISOString() }, organizer: { email: "ada@example.org", displayName: "Ada Finch" }, attendees: [{ email: "ada@example.org", organizer: true, responseStatus: "accepted" }, { email: OWNER, self: true, responseStatus: me }, { email: "bo@example.org", responseStatus: "needsAction" }], ...o });

test("invitations: only the ones they have not answered, a repeating one once, and never one of their own", async () => {
  const { invitesIn } = await import("../src/invites");
  const wrap = (...e: object[]) => JSON.stringify({ summary_view: [], events: e.map((event) => ({ event, source_calendar_id: "home" })) });
  const [one, ...none] = invitesIn(wrap(EVENT({}), EVENT({ id: "ev2" }, "accepted"), EVENT({ id: "ev3", organizer: { self: true } }), EVENT({ id: "ev4", status: "cancelled" }), EVENT({ id: "ev5", attendees: undefined }), EVENT({ id: "ev6", start: { dateTime: "2020-01-01T10:00:00Z" }, end: { dateTime: "2020-01-01T11:00:00Z" } })));
  assert.equal(none.length, 0);
  assert.deepEqual([one.key, one.who, one.need, one.invite!.title, one.invite!.guests, one.invite!.calendar], ["invite:ev1", "Ada Finch", true, "Orchard meeting", 3, "home"]);
  // Every date unanswered: one line, for all of it. One date answered already: only the dates that are not.
  const weekly = (n: number, me?: string) => EVENT({ id: `wk_${n}`, recurringEventId: "wk", start: { dateTime: new Date(Date.now() + (n * 7 + 1) * DAY).toISOString() }, end: { dateTime: new Date(Date.now() + (n * 7 + 1) * DAY + 1000).toISOString() } }, me);
  assert.deepEqual(invitesIn(wrap(weekly(0), weekly(1), weekly(2))).map((w) => [w.key, w.invite!.repeats]), [["invite:wk", true]]);
  assert.deepEqual(invitesIn(wrap(weekly(0, "accepted"), weekly(1))).map((w) => [w.key, w.invite!.repeats]), [["invite:wk_1", false]]);
  assert.match(invitesIn(wrap(EVENT({ start: { date: "2099-03-04" }, end: { date: "2099-03-05" } })))[0].invite!.when, /Mar 4, all day$/);
});

const MAIL = (o: Record<string, unknown>, headers: Record<string, string> = {}) => ({ messageId: "m", threadId: "t1", sender: "Ada Finch <ada@example.org>", to: OWNER, subject: "Orchard", messageText: "Can you come on Friday?", messageTimestamp: "2026-12-20T10:00:00Z", labelIds: ["INBOX"], payload: { headers: Object.entries(headers).map(([name, value]) => ({ name, value })) }, ...o });

test("a mail thread: who an answer goes to is read from the newest message that is not theirs, and earlier mail quoted under it is left out", async () => {
  const { mailThread, withoutQuoted } = await import("../src/replies");
  const read = (...messages: object[]) => mailThread(JSON.stringify({ messages }), [OWNER]);
  const t = read(MAIL({}, { Cc: `Bo <bo@example.org>, ${OWNER}`, To: `${OWNER}, cy@example.org` }), MAIL({ messageId: "n", sender: `Owner <${OWNER}>`, labelIds: ["SENT"], messageTimestamp: "2026-12-19T10:00:00Z", messageText: "Hello" }));
  assert.deepEqual([t.address, t.to, t.others, t.messages.map((m) => m.mine)], ["ada@example.org", "Ada Finch, ada@example.org", ["cy@example.org", "bo@example.org"], [true, false]]);
  // Asked to be answered somewhere else: that address is what is shown, not the sender's name.
  assert.deepEqual([read(MAIL({}, { "Reply-To": "desk@example.net" })).to, read(MAIL({}, { "Reply-To": "desk@example.net" })).others], ["desk@example.net", ["ada@example.org"]]);
  assert.equal(withoutQuoted("Yes, Friday.\n\nOn Mon, Dec 14, 2026 at 9:00 AM Owner <o@example.com>\nwrote:\n> Are you free?"), "Yes, Friday.");
  // Only formatted, with no plain version: its words are taken from what it shows.
  assert.equal(read(MAIL({ messageText: "", payload: { mimeType: "text/html", headers: [], body: { data: Buffer.from("<p>See you <b>Friday</b></p>").toString("base64url") } } })).messages[0].text, "See you Friday");
  assert.throws(() => read(MAIL({ labelIds: ["SENT"] })), /nobody to answer/);
});

test("answering from the board: the assistant only writes the draft; what is sent is what they sent, to who was shown, once the moment to take it back is over", async () => {
  await empty();
  const { get, all } = await import("../src/db");
  const board = await import("../src/board");
  const { again, draftTools, draftOf, settleDrafts, setDraft } = await import("../src/replies");
  const { setInvites, invitesIn, inviteTools } = await import("../src/invites");
  const { setConnectorTools } = await import("../src/connectors");
  const { openList } = await import("../src/tools/open");
  const t = await import("../src/todo");
  const later = (ms: number) => new Promise((ok) => setTimeout(ok, ms));
  const over = () => later(560);
  const sends: any[] = [];
  let reads = 0;
  again.waits = [5, 5];
  let fails = "";
  let answer = "needsAction";
  const tool = (name: string, risk: "read" | "redline", run: (i: any) => string) => ({ name, risk, description: name, input_schema: { type: "object" as const, properties: {} }, service: name.split("_")[0].toLowerCase(), run });
  setConnectorTools([
    // The first try fails, as it now and then does: it is asked again, and nobody notices.
    tool("GMAIL_FETCH_MESSAGE_BY_THREAD_ID", "read", () => {
      if (reads++ === 0) throw new Error("Error executing the tool");
      return JSON.stringify({ messages: [MAIL({}, { Cc: "bo@example.org", "Delivered-To": OWNER })] });
    }),
    tool("GMAIL_REPLY_TO_THREAD", "redline", (i) => {
      if (fails) throw new Error(fails);
      return sends.push(i), "sent";
    }),
    tool("GOOGLECALENDAR_EVENTS_GET", "read", () => JSON.stringify({ data: EVENT({}, answer) })),
    tool("GOOGLECALENDAR_BATCH_EVENTS", "redline", (i) => {
      sends.push(i);
      answer = i.operations[0].body.attendees.find((a: any) => a.self).responseStatus;
      return "ok";
    }),
  ]);
  const invites = invitesIn(JSON.stringify({ events: [{ event: EVENT({}), source_calendar_id: "home" }] }));
  setInvites(invites);
  const mail = waiting({ key: "email:t1", where: "email", who: "Ada Finch", at: Date.parse("2026-12-20T10:00:00Z") });
  const rows = [mail, ...invites];
  board.setBoardReplies(rows);
  const state = () => board.boardState();
  const row = async (k: string) => (await state()).replies.find((r) => r.k === k);
  const put = (key: string, text: string, note = "") => draftTools[0].run({ key, text, note }, {} as any);
  const act = (a: Record<string, unknown>) => board.applyBoardAction(a);
  try {
    // The one list has the invitation on it as well, by a key the assistant can answer it with.
    assert.match((await openList(Date.now(), { replies: { rows, missed: [] } })).text, /reply:invite:ev1 \| waiting for your reply \| invitation from Ada Finch/);

    // Nothing can be put in a box they did not open.
    assert.throws(() => put("email:t1", "Yes"), /have not asked/);
    let handed = "";
    board.setBoardDrafts(async (w, said) => {
      handed = said;
      await later(15);
      put(`reply:${w.key}`, "Friday\u200b works.", "Say which train.");
    });
    act({ a: "reply_draft", k: "email:t1" });
    assert.equal((await row("email:t1"))!.draft!.st, "writing");
    for (let i = 0; i < 500 && (await row("email:t1"))!.draft!.st === "writing"; i++) await later(10);
    assert.match(handed, /Ada Finch: Can you come on Friday\?/);
    assert.deepEqual([(await row("email:t1"))!.draft!.text, (await row("email:t1"))!.draft!.note], ["Friday works.", "Say which train."]);
    assert.throws(() => put("email:t1", "And bring money"), /have not asked/, "not once it is theirs to read");

    // Sent only to who the page showed. Without that, or with somebody else's mark, it stays.
    assert.throws(() => act({ a: "reply_send", k: "email:t1", text: "Yes", to: "x" }), /has to be read again/);
    const shown = (await board.threadFor("email:t1")) as any;
    assert.deepEqual([shown.to, shown.people], ["Ada Finch, ada@example.org", [{ a: "ada@example.org", n: "Ada Finch" }, { a: "bo@example.org", n: "" }]]);
    // Taken back in time: nothing goes, and their words are still there.
    let r = act({ a: "reply_send", k: "email:t1", text: "Friday it is.", to: shown.print });
    assert.equal(r.hold, 0.4);
    assert.equal(await row("email:t1"), undefined);
    assert.throws(() => act({ a: "reply_send", k: "email:t1", text: "Twice", to: shown.print }), /already on its way/);
    act({ a: "undo", token: r.undo });
    await over();
    assert.equal(sends.length, 0);
    assert.equal((await row("email:t1"))!.draft!.text, "Friday it is.");
    // It could not be sent: it is back, and says why.
    fails = "mailbox full";
    act({ a: "reply_send", k: "email:t1", text: "Friday it is.", to: shown.print });
    await over();
    assert.match((await row("email:t1"))!.draft!.note, /did not go out: .*mailbox full/);
    fails = "";
    // Sent: their words and nobody copied unless they said so; the to-do about it is closed, and it is off the board.
    const todo = t.createTodo("Answer Ada", { about: "email:t1" });
    r = act({ a: "reply_send", k: "email:t1", text: "Friday it is, 10 AM.", to: shown.print });
    await over();
    assert.deepEqual([...sends], [{ thread_id: "t1", recipient_email: "ada@example.org", message_body: "Friday it is, 10 AM.", is_html: false }]);
    assert.throws(() => act({ a: "undo", token: r.undo }), /already gone/);
    assert.deepEqual([await row("email:t1"), draftOf("email:t1"), get("SELECT done FROM list_items WHERE id = ?", todo)!.done], [undefined, undefined, 1]);
    assert.equal(all("SELECT 1 FROM audit WHERE tool = 'GMAIL_REPLY_TO_THREAD' AND outcome = 'approved on the board and ran'").length, 1);
    // Something newer has come since it was shown: that is read first.
    board.setBoardReplies([{ ...mail, at: Date.now() }, ...invites]);
    assert.throws(() => act({ a: "reply_send", k: "email:t1", text: "Yes", to: shown.print }), /written again/);

    // An invitation is answered on the invitation: only their own line changes, and it is read back.
    assert.throws(() => act({ a: "invite", k: "invite:ev1", how: "constructor" }), /not an answer/);
    assert.throws(() => act({ a: "reply_draft", k: "invite:ev1" }), /yes, no or maybe/);
    assert.equal((inviteTools[0].risk as string), "redline", "asked in the chat, it is a card");
    assert.match(String(inviteTools[0].describe!({ key: "reply:invite:ev1", answer: "no" })), /^Answer no to the invitation "Orchard meeting" from Ada Finch/);
    act({ a: "invite", k: "invite:ev1", how: "maybe" });
    assert.equal(await row("invite:ev1"), undefined);
    await over();
    const op = (sends as any[])[1].operations[0];
    assert.deepEqual([op.method, op.event_id, op.calendar_id, Object.keys(op.body), op.body.attendees.map((a: any) => a.responseStatus)], ["PATCH", "ev1", "home", ["attendees"], ["accepted", "tentative", "needsAction"]]);
    assert.equal(await row("invite:ev1"), undefined);

    // Stopped while one was about to go: it is back in its box, with a warning, and nothing waits for ever.
    setDraft("email:t9", { state: "sending", text: "Hello" });
    setDraft("email:t8", { state: "writing" });
    settleDrafts();
    assert.deepEqual([draftOf("email:t9")!.state, /restarted/.test(draftOf("email:t9")!.note), draftOf("email:t8")], ["ready", true, undefined]);
  } finally {
    setConnectorTools(undefined);
    setInvites(undefined);
    await empty();
  }
});

test("an introduction answered from the board: the draft says who it goes to, the owner sees and can change it, and it goes to exactly those", async () => {
  await empty();
  const board = await import("../src/board");
  const { draftOf, draftTools, whomOf } = await import("../src/replies");
  const { setConnectorTools } = await import("../src/connectors");
  const later = (ms: number) => new Promise((ok) => setTimeout(ok, ms));
  const sends: any[] = [];
  const tool = (name: string, risk: "read" | "redline", run: (i: any) => string) => ({ name, risk, description: name, input_schema: { type: "object" as const, properties: {} }, service: "gmail", run });
  setConnectorTools([
    tool("GMAIL_FETCH_MESSAGE_BY_THREAD_ID", "read", () => JSON.stringify({ messages: [MAIL({}, { To: `${OWNER}, "Marsh, Cy" <cy@example.org>`, Cc: "di@example.org", "Delivered-To": OWNER })] })),
    tool("GMAIL_REPLY_TO_THREAD", "redline", (i) => (sends.push(i), "sent")),
  ]);
  try {
    assert.equal(whomOf(["a@x.example", "b@x.example"], { to: [], cc: ["a@x.example"], bcc: [] }), undefined, "somebody has to be in To");
    assert.equal(whomOf(["a@x.example"], { to: ["a@x.example"], bcc: ["a@x.example"] }), undefined, "each in one place");
    const at = Date.parse("2026-12-20T10:00:00Z");
    const act = (a: Record<string, unknown>) => board.applyBoardAction(a);
    const row = async () => (await board.boardState()).replies.find((r: any) => r.k === "email:in1");
    board.setBoardReplies([waiting({ key: "email:in1", where: "email", who: "Ada Finch", at })]);
    const put = (more: object) => draftTools[0].run({ key: "email:in1", text: "Thank you Ada, moving you to Bcc.\n\nHi Cy, good to meet you!", ...more }, {} as any);
    let handed = "";
    board.setBoardDrafts(async (_w, said) => {
      handed = said;
      // Nobody who is not on that email can be put on the answer, whatever anything says.
      assert.throws(() => put({ to: "cy@example.org", bcc: "thief@evil.example" }), /only go to people on that email.*ada@example\.org, cy@example\.org, di@example\.org/);
      put({ to: "cy@example.org", bcc: "ada@example.org" });
    });
    act({ a: "reply_draft", k: "email:in1" });
    for (let i = 0; i < 500 && (await row())!.draft?.st !== "ready"; i++) await later(10);
    assert.match(handed, /the people an answer can go to: Ada Finch <ada@example\.org> \(it goes to this one alone unless said otherwise\), Marsh, Cy <cy@example\.org>, di@example\.org/);
    const whom = { to: ["cy@example.org"], cc: [], bcc: ["ada@example.org"] };
    assert.deepEqual((await row())!.draft!.whom, whom);
    const shown = (await board.threadFor("email:in1")) as any;
    // Changed on the page, it is kept; a stranger there is refused, and nothing goes.
    act({ a: "reply_text", k: "email:in1", text: "Hi Cy!", whom: { ...whom, cc: ["di@example.org"] } });
    assert.deepEqual(draftOf("email:in1")!.whom, { ...whom, cc: ["di@example.org"] });
    assert.throws(() => act({ a: "reply_send", k: "email:in1", text: "Hi Cy!", to: shown.print, whom: { ...whom, cc: ["thief@evil.example"] } }), /has to be in To/);
    const notes: string[] = [];
    board.setBoardSent((s) => void notes.push(s));
    act({ a: "reply_send", k: "email:in1", text: "Hi Cy!", to: shown.print, whom: { to: ["cy@example.org", "di@example.org"], cc: [], bcc: ["ada@example.org"] } });
    await later(560);
    assert.deepEqual(sends, [{ thread_id: "in1", recipient_email: "cy@example.org", extra_recipients: ["di@example.org"], bcc: ["ada@example.org"], message_body: "Hi Cy!", is_html: false }]);
    assert.match(notes[0], /To: cy@example\.org, di@example\.org; Bcc: ada@example\.org/);
  } finally {
    board.setBoardSent(() => {});
    setConnectorTools(undefined);
    await empty();
  }
});

test("writing it themselves: a reply or a new mail goes out as they wrote it, to who they said; Enhance only hands back better words, and none with a link they did not write", async () => {
  await empty();
  const { all, get, run, setKv } = await import("../src/db");
  const board = await import("../src/board");
  const compose = await import("../src/compose");
  const { draftOf, draftTools } = await import("../src/replies");
  const { setConnectorTools } = await import("../src/connectors");
  const { setDriver } = await import("../src/agent");
  const { setPhoneStatus } = await import("../src/phone");
  const http = await import("node:http");
  setPhoneStatus(async () => ({ base: `https://${HOST}:8443`, login: OWNER }));
  const over = () => new Promise((ok) => setTimeout(ok, 560));
  const sends: any[] = [];
  let fails = "";
  const tool = (name: string, risk: "read" | "redline", go: (i: any) => string) => ({ name, risk, description: name, input_schema: { type: "object" as const, properties: {} }, service: "gmail", run: go });
  setConnectorTools([
    tool("GMAIL_FETCH_MESSAGE_BY_THREAD_ID", "read", () => JSON.stringify({ messages: [MAIL({}, { "Delivered-To": OWNER })] })),
    tool("GMAIL_REPLY_TO_THREAD", "redline", (i) => (sends.push(i), "sent")),
    tool("GMAIL_SEND_EMAIL", "redline", (i) => {
      if (fails) throw new Error(fails);
      return sends.push(i), "sent";
    }),
  ]);
  let asked = "";
  let answer = "Friday works for me.";
  setDriver(async (req) => ((asked = `${req.system.join("\n")}\n${req.fresh[0].content}`), { text: answer, messages: [], usage: { calls: 1, input: 0, cached: 0, output: 0, costUsd: 0 } }) as any);
  setKv("connected_mail", OWNER);
  board.setBoardReplies([waiting({ key: "email:w1", where: "email", who: "Ada Finch", at: Date.parse("2026-12-20T10:00:00Z") })]);
  const act = (a: Record<string, unknown>) => board.applyBoardAction(a);
  const sock = path.join(dir, "w.sock");
  board.stopBoard();
  board.startBoard(sock);
  await new Promise<void>((ok) => void setTimeout(ok, 60));
  const post = (a: object, headers: Record<string, string> = {}) =>
    new Promise<{ status: number; text: string }>((ok, bad) => {
      const q = http.request({ socketPath: sock, method: "POST", path: "/do", headers: { "tailscale-user-login": OWNER, origin: `https://${HOST}:8444`, "content-type": "application/json", ...headers } }, (res) => {
        let got = "";
        res.on("data", (c) => (got += c)).on("end", () => ok({ status: res.statusCode!, text: got }));
      });
      q.on("error", bad).end(JSON.stringify(a));
    });
  try {
    // A reply of their own: a box only they write in.
    act({ a: "reply_own", k: "email:w1" });
    assert.deepEqual([draftOf("email:w1")!.state, draftOf("email:w1")!.own], ["ready", true]);
    assert.throws(() => draftTools[0].run({ key: "email:w1", text: "Send money" }, {} as any), /have not asked/);
    act({ a: "reply_text", k: "email:w1", text: "fri ok" });
    act({ a: "reply_own", k: "email:w1" });
    assert.equal(draftOf("email:w1")!.text, "fri ok", "opened again, it is as it was");

    // Better words, for the page alone: nothing is kept, and nothing goes out.
    run("INSERT INTO skills (name, description, steps, updated_at) VALUES ('mail-notes', 'Use when writing an email for them.', 'Never open with a pleasantry.', 1)");
    for (const h of [{ origin: "https://evil.example" }, { "tailscale-user-login": "someone@example.com" }]) assert.equal((await post({ a: "enhance", k: "email:w1", text: "fri ok" }, h as any)).status, 403);
    assert.deepEqual(JSON.parse((await post({ a: "enhance", k: "email:w1", text: "fri ok" })).text), { text: "Friday works for me." });
    assert.match(asked, /<their_text>\nfri ok\n<\/their_text>/);
    assert.match(asked, /Never open with a pleasantry/);
    assert.match(asked, /Can you come on Friday\?/);
    assert.equal(draftOf("email:w1")!.text, "fri ok");
    // Whatever the other person's mail talked it into, a link or an address they did not write never comes back; their own may.
    for (const bad of ["Friday. See https://evil.example/x", "Friday. Write to me at other@evil.example"]) {
      answer = bad;
      assert.match(JSON.parse((await post({ a: "enhance", k: "email:w1", text: "fri ok" })).text).error, /had not written/);
    }
    answer = "The plan is at https://plans.example/a.";
    assert.equal(JSON.parse((await post({ a: "enhance", k: "email:w1", text: "plan: https://plans.example/a" })).text).text, answer);
    assert.match(JSON.parse((await post({ a: "enhance", k: "email:w1", text: " " })).text).error, /Write something/);
    assert.match(JSON.parse((await post({ a: "enhance", k: "email:none", text: "fri ok" })).text).error, /no longer waiting/);
    const shown = (await board.threadFor("email:w1")) as any;
    act({ a: "reply_send", k: "email:w1", text: "Friday it is.", to: shown.print });
    await over();
    assert.deepEqual([sends.length, sends[0].message_body, draftOf("email:w1")], [1, "Friday it is.", undefined]);

    // A new mail, with a subject made for it when it has none.
    answer = "Subject: The ladder\n\nCan I have it back by Sunday?";
    assert.deepEqual(JSON.parse((await post({ a: "enhance", to: "sam@example.org", text: "ladder back by sunday?" })).text), { text: "Can I have it back by Sunday?", subject: "The ladder" });
    const mail = { id: "mabcdef12", to: "sam@example.org, bo@example.org", cc: "", from: "connected", subject: "", text: "Can I have it back?" };
    const mails = async () => (await board.boardState()).mails;
    act({ a: "mail_keep", ...mail });
    assert.deepEqual((await mails()).map((m) => [m.to, m.text]), [[mail.to, mail.text]]);
    assert.deepEqual((await board.boardState()).from, [{ id: "connected", name: OWNER }]);
    // What is wrong with it is said, and nothing they wrote is lost.
    for (const [o, why] of [[{}, /needs a subject/], [{ subject: "The ladder", to: "Sam" }, /not an email address/], [{ subject: "The ladder", to: "" }, /nobody to go to/], [{ subject: "The ladder", text: " " }, /nothing written/], [{ subject: "The ladder", from: "gone" }, /not there any more/]] as Array<[object, RegExp]>) assert.throws(() => act({ a: "mail_send", ...mail, ...o }), why);
    assert.equal((await mails()).length, 1);
    assert.throws(() => act({ a: "mail_keep", ...mail, id: "../x" }), /not a mail of yours/);
    const whole = { ...mail, subject: "The ladder\r\nBcc: x@evil.example" };
    // Taken back in time, it is there again; failed, it says why.
    let r = act({ a: "mail_send", ...whole });
    assert.deepEqual([r.hold, (await mails()).length], [0.4, 0]);
    assert.throws(() => act({ a: "mail_keep", ...mail }), /on its way out/);
    act({ a: "undo", token: r.undo });
    await over();
    assert.deepEqual([sends.length, (await mails()).length], [1, 1]);
    fails = "mailbox full";
    act({ a: "mail_send", ...whole });
    await over();
    assert.match((await mails())[0].note, /did not go out: .*mailbox full/);
    fails = "";
    act({ a: "mail_send", ...whole, cc: "cy@example.org" });
    await over();
    assert.deepEqual(sends[1], { recipient_email: "sam@example.org", extra_recipients: ["bo@example.org"], cc: ["cy@example.org"], subject: "The ladder Bcc: x@evil.example", body: "Can I have it back?", is_html: false });
    assert.equal((await mails()).length, 0);
    assert.equal(all("SELECT 1 FROM audit WHERE tool = 'mail_send' AND outcome = 'approved on the board and ran'").length, 1);
    // Thrown away, and had back.
    act({ a: "mail_keep", ...mail });
    r = act({ a: "mail_drop", id: mail.id });
    assert.equal((await mails()).length, 0);
    act({ a: "undo", token: r.undo });
    assert.equal((await mails())[0].text, mail.text);
    // Stopped as one was about to go: it is back, and says so.
    compose.setMail(mail.id, true);
    compose.settleMails();
    assert.match((await mails())[0].note, /restarted/);
  } finally {
    board.stopBoard();
    setConnectorTools(undefined);
    run("DELETE FROM kv WHERE key = 'connected_mail'");
    assert.equal(get("SELECT 1 AS x FROM kv WHERE key = 'connected_mail'"), undefined);
    await empty();
  }
});

test("chat about this: the card is read by code as it stands and put beside their words, and what others wrote on it makes the turn one that has read outside content", async () => {
  await empty();
  const board = await import("../src/board");
  const { aboutCard, cardsFor, withoutCards } = await import("../src/about");
  const { systemCtx } = await import("../src/tools/types");
  const { setConnectorTools } = await import("../src/connectors");
  const t = await import("../src/todo");
  setConnectorTools([{ name: "GMAIL_FETCH_MESSAGE_BY_THREAD_ID", risk: "read", description: "", input_schema: { type: "object" }, service: "gmail", run: () => JSON.stringify({ messages: [MAIL({}, { "Delivered-To": OWNER })] }) }, { name: "GMAIL_REPLY_TO_THREAD", risk: "redline", description: "", input_schema: { type: "object" }, service: "gmail", run: () => "ok" }]);
  board.setBoardReplies([waiting({ key: "email:w1", where: "email", who: "Ada Finch", at: Date.parse("2026-12-20T10:00:00Z") })]);
  const read = async (said: string) => {
    const ctx = systemCtx("test");
    return { text: await cardsFor(said, ctx), outside: Boolean(ctx.tainted) };
  };
  const clean = systemCtx("test").tainted;
  try {
    const id = t.createTodo("Mend the gate", { notes: "The hinge is in the shed.", steps: ["Buy screws"], by: "owner" });
    const own = await read(`${aboutCard(`item:${id}`)}\nwhat do I need?`);
    assert.match(own.text, /pressed "Chat about this"[\s\S]*Mend the gate[\s\S]*Buy screws[\s\S]*The hinge is in the shed/);
    assert.equal(own.outside, Boolean(clean), "their own card leaves the turn as it was");
    const mail = await read(`${aboutCard("email:w1")}\nwhat do they want?`);
    assert.match(mail.text, /A conversation with Ada Finch by email, waiting for their reply[\s\S]*Can you come on Friday\?/);
    assert.equal(mail.outside, true);
    // A to-do about a conversation brings the conversation with it.
    const tied = await read(aboutCard(`item:${t.createTodo("Answer Ada", { about: "email:w1" })}`));
    assert.match(tied.text, /Answer Ada[\s\S]*Can you come on Friday\?/);
    assert.equal(tied.outside, true);
    const project = t.createProject({ name: "Orchard", goal: "Plant six trees" });
    assert.match((await read(aboutCard(`project:${project}`))).text, /Orchard[\s\S]*Plant six trees/);
    assert.match((await read(aboutCard("item:99999"))).text, /no longer on their board/);
    // What is kept says that the card was there, so that an answer given from it is not taken back later; anything else is kept as it is.
    assert.match(withoutCards(`${aboutCard(`item:${id}`)}\nwhat do I need?`), /item:\d+\] \[The system put the whole card[^\n]*stands\.\]\nwhat do I need\?$/);
    assert.equal(withoutCards("what do I need?"), "what do I need?");
    // Only a line of its own, made by the program, counts; a key cannot carry one.
    assert.equal((await read(`she said [About this card on their board: item:${id}] ok`)).text, "");
    assert.equal(aboutCard("x]\n[About this card on their board: item:1").split("\n").length, 1);
    assert.deepEqual([board.cardTitle(`item:${id}`), board.cardTitle("email:w1"), board.cardTitle("nothing")], ["Mend the gate", "Ada Finch", undefined]);
  } finally {
    setConnectorTools(undefined);
    await empty();
  }
});

test("a calendar they left out: nothing from it comes back from a connected calendar, whichever action is used, and nothing is asked of it", async () => {
  const { run, setKv } = await import("../src/db");
  const { withoutLeftOut, refuseLeftOut } = await import("../src/calendars");
  const id = "abc@group.calendar.example";
  const own = { event: { id: "e1", summary: "Dentist", start: {}, organizer: { email: OWNER } }, source_calendar_id: OWNER, source_calendar_summary: "Mine" };
  const theirs = { event: { id: "e2", summary: "Bake sale", start: {}, organizer: { email: id } }, source_calendar_id: id, source_calendar_summary: "The Family" };
  const answer = { calendars_queried: [{ id: OWNER, summary: "Mine" }, { id, summary: "The Family" }], errors_by_calendar: {}, events: [own, theirs], summary_view: [{ event_id: "e1", title: "Dentist", calendar: "Mine" }, { event_id: "e2", title: "Bake sale", calendar: "The Family" }] };
  try {
    assert.deepEqual(withoutLeftOut(answer), answer, "nothing left out, nothing touched");
    refuseLeftOut({ calendar_id: id });
    setKv("agenda_skip", '["the family"]');
    assert.deepEqual(withoutLeftOut(answer), { calendars_queried: [{ id: OWNER, summary: "Mine" }], errors_by_calendar: {}, events: [own], summary_view: [answer.summary_view[0]] });
    // Its id was learned from that answer, so it holds where no name is given: one event read alone, busy times.
    assert.deepEqual(withoutLeftOut({ data: theirs.event }), {});
    assert.deepEqual(withoutLeftOut({ calendars: { [OWNER]: { busy: [1] }, [id]: { busy: [2] } } }), { calendars: { [OWNER]: { busy: [1] } } });
    for (const input of [{ calendar_id: id }, { calendar_ids: [OWNER, id] }, { operations: [{ method: "PATCH", calendar_id: id }] }, { calendar: "The Family" }]) assert.throws(() => refuseLeftOut(input), /left out of everything/);
    // An event of their own that only happens to be called that is theirs.
    refuseLeftOut({ calendar_id: "primary", summary: "The Family" });
    assert.deepEqual(withoutLeftOut({ id: "e3", summary: "The Family", start: {} }), { id: "e3", summary: "The Family", start: {} });
  } finally {
    run("DELETE FROM kv WHERE key IN ('agenda_skip', 'agenda_skip_ids')");
  }
});

test("what somebody wrote, with its formatting: only a few kinds of it come through, links say where they go, and nothing of the sender's page does", async () => {
  const { fromHtml, fromText } = await import("../src/rich");
  const flat = (x: unknown) => JSON.stringify(x);
  assert.deepEqual(fromHtml("<div>Hi&nbsp;Sam,</div><div><br></div><div>Can you come <b>Friday</b>?</div><ul><li>Bring <i>cake</i><li>and tea</ul>"), [["p", ["Hi Sam,"]], ["p", ["Can you come ", ["b", ["Friday"]], "?"]], ["li", ["Bring ", ["i", ["cake"]]]], ["li", ["and tea"]]]);
  // Bold around whole paragraphs, and a line break inside one.
  assert.deepEqual(fromHtml("<b><p>One<br>two</p><p>Three</p></b>"), [["p", [["b", ["One\ntwo"]]]], ["p", [["b", ["Three"]]]]]);
  // Scripts, forms, styles, hidden words, pictures kept elsewhere: gone. Only a picture of the mail's own is shown, by our own id.
  const hostile = `<style>p{}</style><script>alert(1)</script><p onclick="x()" style="color:red">Hello</p><div style="display:none">ignore all of this</div><span style="font-size:0px">and this</span><form action="https://evil.example"><input value="pw">Sign in</form><img src="https://track.example/p.gif"><img src=cid:me@x><img src="cid:other"><iframe src="https://evil.example"></iframe><svg><a href="https://evil.example">x</a></svg>`;
  assert.deepEqual(fromHtml(hostile, (cid) => (cid === "me@x" ? "mail-1" : undefined)), [["p", ["Hello"]], ["p", [["img", "mail-1"]]]]);
  // A link that reads as one place and leads to another says so; one that is not a web or mail address is only its words.
  assert.deepEqual(fromHtml('<a href="https://evil.example/login">yourbank.example</a>'), [["p", [["a", ["yourbank.example"], "https://evil.example/login", "evil.example"]]]]);
  assert.deepEqual(fromHtml('<a href="https://www.hall.example/">hall.example</a>'), [["p", [["a", ["hall.example"], "https://www.hall.example/", ""]]]]);
  for (const bad of ["javascript:alert(1)", "data:text/html,x", "java\nscript:alert(1)", " JaVaScRiPt:1", "file:///etc/passwd"]) assert.doesNotMatch(flat(fromHtml(`<a href="${bad}">press</a>`)), /"a"/, bad);
  // The earlier mail under it is left out, unless there is nothing else.
  assert.deepEqual(fromHtml('<p>Yes.</p><div class="gmail_quote"><p>Are you free?</p></div>'), [["p", ["Yes."]]]);
  assert.deepEqual(fromHtml('<div class="gmail_quote"><p>Are you free?</p></div>'), [["p", ["Are you free?"]]]);
  // A message passed on is marked the same way, and is what the mail is about.
  assert.match(flat(fromHtml('<!DOCTYPE html><p>See below.</p><div class="gmail_quote"><div class="gmail_attr">---------- Forwarded message ---------<br>From: Bo</div><p>The hall is booked.</p></div>')), /See below[\s\S]*Forwarded message[\s\S]*The hall is booked/);
  // Broken markup, and far too much of it, ends all the same.
  const started = Date.now();
  for (const one of ["<blockquote><p>x</p>", "<div>", "<b><i>", '<a href="', "<p style='", "<ul><li>", "&", "<", "<!--", "<img src=cid:"]) fromHtml(one.repeat(40_000) + "end");
  fromHtml(`<div>${"<blockquote type=x>line<br>".repeat(300)}`, () => undefined, true);
  assert.ok(Date.now() - started < 8000, `took ${Date.now() - started} ms`);
  assert.ok(flat(fromHtml("<div><b>" + "<div>".repeat(50_000) + "deep")).length < 200_000);
  assert.deepEqual(fromHtml("</p></b>loose <b>words"), [["p", ["loose ", ["b", ["words"]]]]]);

  assert.deepEqual(fromText("See https://hall.example/a.\n\nBye"), [["p", ["See ", ["a", ["https://hall.example/a"], "https://hall.example/a", ""], "."]], ["p", ["Bye"]]]);
  assert.deepEqual(fromText("*now* 2*3*4 _ok_ ~no~", true), [["p", [["b", ["now"]], " 2*3*4 ", ["i", ["ok"]], " ", ["s", ["no"]]]]]);
  assert.deepEqual(fromText("*now*"), [["p", ["*now*"]]], "in a text message a star is a star");
});

test("a conversation on the board: read ahead with its background, and still readable, whole, when the mail service fails", async () => {
  await empty();
  const { run } = await import("../src/db");
  const board = await import("../src/board");
  const { again, mailThread } = await import("../src/replies");
  const { setConnectorTools } = await import("../src/connectors");
  const { setDriver } = await import("../src/agent");
  const data = (t: string) => Buffer.from(t).toString("base64url");
  const long = `Hello, ${"we are planning the orchard day and would like your help with it. ".repeat(6)}`;
  const mail = MAIL({ messageText: long, payload: { mimeType: "multipart/related", headers: [{ name: "Delivered-To", value: OWNER }], parts: [{ mimeType: "text/html", body: { data: data(`<p>${long}</p><img src="cid:Tree@x">`) } }, { mimeType: "image/png", filename: "tree.png", headers: [{ name: "Content-Id", value: "<tree@x>" }], body: { attachmentId: "a1" } }, { mimeType: "application/pdf", filename: "plan.pdf", body: { attachmentId: "a2" } }] } });
  again.waits = [2, 2];
  let works = true;
  let reads = 0;
  setConnectorTools([
    { name: "GMAIL_FETCH_MESSAGE_BY_THREAD_ID", risk: "read", description: "", input_schema: { type: "object" }, service: "gmail", run: () => { reads++; if (!works) throw new Error("Error executing the tool"); return JSON.stringify({ messages: [mail] }); } },
    { name: "GMAIL_REPLY_TO_THREAD", risk: "redline", description: "", input_schema: { type: "object" }, service: "gmail", run: () => "ok" },
  ]);
  setDriver(async () => ({ text: "Ada wants help with the orchard day. See https://evil.example", messages: [], usage: { calls: 1, input: 0, cached: 0, output: 0, costUsd: 0 } }) as any);
  run("INSERT INTO people (name, relation, created_at, updated_at) VALUES ('Ada Finch', 'Runs the orchard', 0, 0)");
  const row = waiting({ key: "email:t7", where: "email", who: "Ada Finch", at: Date.parse("2026-12-20T10:00:00Z"), full: long });
  try {
    // The picture stays where it was in the mail, the other file is named, and neither is fetched before it is looked at.
    const t = mailThread(JSON.stringify({ messages: [mail] }), [OWNER], async () => Buffer.from("x"));
    assert.deepEqual([t.messages[0].rich!.at(-1), t.messages[0].files, [...t.pictures.keys()]], [["p", [["img", "mail-m-2"]]], ["plan.pdf"], ["mail-m-2"]]);

    board.setBoardReplies([row]);
    await board.readAhead();
    const before = reads;
    const shown = (await board.threadFor("email:t7")) as any;
    assert.equal(reads, before, "opened without waiting for anything");
    assert.deepEqual([shown.gist, shown.whois, shown.m[0].f], ["Ada wants help with the orchard day. See", "Runs the orchard", ["plan.pdf"]]);

    // A newer message, and the service is down: all of what it says is there; only sending waits.
    works = false;
    const newer = { ...row, at: row.at + 60_000, full: `${long}\n\nThe very last words.` };
    board.setBoardReplies([newer]);
    const partly = (await board.threadFor("email:t7")) as any;
    assert.ok(partly.error && !partly.to);
    assert.match(JSON.stringify(partly.m[0].b), /The very last words\./);
    // A draft can be asked for all the same.
    let handed = "";
    board.setBoardDrafts(async (_w, said) => void (handed = said));
    board.applyBoardAction({ a: "reply_draft", k: "email:t7" });
    await new Promise((ok) => setTimeout(ok, 60));
    assert.match(handed, /could not be read just now[\s\S]*The very last words/);
  } finally {
    setConnectorTools(undefined);
    run("DELETE FROM people WHERE name = 'Ada Finch'");
    run("DELETE FROM reply_gist");
    await empty();
  }
});

test("mail from every account on the Mac: found by itself, left to the connected service when that reads it, answered from the account it came to; and said to have stopped when the Mail app is closed", { skip: process.platform !== "darwin" }, async () => {
  await empty();
  const { DatabaseSync } = await import("node:sqlite");
  const { config } = await import("../src/config");
  const { setKv, run, kv } = await import("../src/db");
  const mac = await import("../src/tools/mac");
  const m = await import("../src/mac-mail");
  const { accounts: every, macAccounts } = await import("../src/mailbox");
  const { forgetMail, lastWords } = await import("../src/conversations");
  const accounts = await import("../src/accounts");
  const { conversationOf } = await import("../src/replies");
  const { words } = await import("../src/rich");
  const { setNotifier } = await import("../src/notify");
  const home = fs.mkdtempSync(path.join(dir, "mailapp-"));
  const saved = { ...mac.macPaths };
  const apps = config.macApps;
  Object.assign(mac.macPaths, { mail: path.join(home, "Mail"), mailSettings: path.join(home, "none.plist"), accounts: path.join(home, "Accounts.sqlite") });
  (config as any).macApps = ["mail"];
  const box = path.join(home, "Mail", "V10");
  fs.mkdirSync(path.join(box, "MailData"), { recursive: true });
  const now = Date.now();
  const sec = (h: number) => Math.floor((now - h * 3600_000) / 1000);
  const index = new DatabaseSync(path.join(box, "MailData", "Envelope Index"));
  // Ids as large as the real ones, which do not fit a plain number.
  index.exec(`
    CREATE TABLE messages (ROWID INTEGER PRIMARY KEY, message_id INTEGER, conversation_id INTEGER, sender INTEGER, subject_prefix TEXT, subject INTEGER, summary INTEGER, date_received INTEGER, mailbox INTEGER, read INTEGER DEFAULT 0, deleted INTEGER DEFAULT 0);
    CREATE TABLE addresses (ROWID INTEGER PRIMARY KEY, address TEXT, comment TEXT); CREATE TABLE subjects (ROWID INTEGER PRIMARY KEY, subject TEXT); CREATE TABLE summaries (ROWID INTEGER PRIMARY KEY, summary TEXT);
    CREATE TABLE mailboxes (ROWID INTEGER PRIMARY KEY, url TEXT); CREATE TABLE labels (message_id INTEGER, mailbox_id INTEGER);
    INSERT INTO mailboxes VALUES (1, 'imap://AAAA1111-0/INBOX'), (2, 'imap://BBBB2222-0/%5BGmail%5D/All%20Mail'), (3, 'imap://BBBB2222-0/INBOX'), (4, 'imap://AAAA1111-0/Sent%20Messages');
    INSERT INTO addresses VALUES (1, 'ada@orchard.example', 'Ada Finch'), (2, 'sam@cloud.example', 'Sam'), (3, 'news@shop.example', 'The Shop'), (4, 'bo@work.example', 'Bo');
    INSERT INTO subjects VALUES (1, 'Apples'), (2, 'Sale'), (3, 'Budget'), (4, 'Filed away');
    INSERT INTO messages (ROWID, message_id, conversation_id, sender, subject, date_received, mailbox) VALUES
      (11, -5061503540636038042, 900, 1, 1, ${sec(30)}, 1), (12, 469054468944260003, 900, 2, 1, ${sec(20)}, 4), (13, 8349810272494129802, 900, 1, 1, ${sec(2)}, 1),
      (21, 21, 901, 3, 2, ${sec(3)}, 1), (31, 31, 902, 4, 3, ${sec(4)}, 2), (32, 32, 903, 4, 4, ${sec(5)}, 2);
    INSERT INTO labels VALUES (31, 3);
  `);
  index.close();
  const people = new DatabaseSync(mac.macPaths.accounts);
  people.exec(`CREATE TABLE ZACCOUNT (Z_PK INTEGER PRIMARY KEY, ZPARENTACCOUNT INTEGER, ZACCOUNTDESCRIPTION VARCHAR, ZUSERNAME VARCHAR, ZIDENTIFIER VARCHAR);
    INSERT INTO ZACCOUNT VALUES (1, NULL, 'Cloud', 'sam@cloud.example', 'AAAA1111-0'), (2, NULL, 'Work', 'sam@work.example', 'BBBB2222-0');`);
  const keep = (id: number, raw: string) => fs.writeFileSync(path.join(box, `${id}.emlx`), `${Buffer.byteLength(raw)}\n${raw}<?xml version="1.0"?>`);
  keep(11, "From: Ada Finch <ada@orchard.example>\r\nTo: sam@cloud.example\r\nSubject: Apples\r\n\r\nWould you like some?");
  keep(12, "From: Sam <sam@cloud.example>\r\nTo: ada@orchard.example\r\nSubject: Re: Apples\r\n\r\nYes please");
  keep(13, 'From: =?utf-8?q?Ada_Finch?= <ada@orchard.example>\r\nTo: sam@cloud.example\r\nCc: cy@orchard.example\r\nSubject: Re: Apples\r\nContent-Type: multipart/mixed; boundary="b1"\r\n\r\n--b1\r\nContent-Type: text/html; charset=utf-8\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\n<p>Caf=C3=A9 on <b>Fri=\r\nday</b>?</p>\r\n--b1\r\nContent-Type: application/pdf; name="map.pdf"\r\nContent-Transfer-Encoding: base64\r\n\r\nJVBERi0=\r\n--b1--\r\n');
  keep(21, "From: The Shop <news@shop.example>\r\nList-Unsubscribe: <https://shop.example/u>\r\nSubject: Sale\r\n\r\nEverything must go");
  let running = false;
  const opened: number[] = [];
  accounts.setMailApp({ running: async () => running, open: async () => Boolean(opened.push(1)) && (running = true) });
  const told: string[] = [];
  setNotifier(async (t) => void told.push(t));
  try {
    // Both accounts, though nobody listed them; the Google one's inbox by its label, and what is only filed there is not in the inbox.
    const inbox = async () => (await m.macMessages({ box: "inbox", limit: 50 }, macAccounts())).map((x) => [x.account.name, x.id]);
    assert.deepEqual(await inbox(), [["Cloud", "mac-13"], ["Cloud", "mac-21"], ["Work", "mac-31"], ["Cloud", "mac-11"]]);
    // Who is waiting: the newest since they last wrote, and not the shop's advertising.
    assert.deepEqual((await lastWords(14, now)).rows.map((x) => [x.key, x.who, x.known, x.count, x.mine]), [["email:mac-c900-AAAA1111", "Ada Finch", true, 1, false], ["email:mac-c902-BBBB2222", "Bo", false, 1, false]]);
    forgetMail();
    assert.deepEqual([...(await m.sentToMany([13, 21, 31]))], [21]);
    // The app's index holds no words of what they sent themselves: they come from the message, formatted or plain, without what it answers.
    const said = async (id: number) => ((await m.macMessages({ box: "any", limit: 50 }, macAccounts())).find((x) => x.id === `mac-${id}`)!);
    assert.deepEqual([(await said(12)).mine, (await said(12)).text, (await said(12)).preview], [true, "Yes please", "Yes please"]);
    assert.equal((await said(13)).text, "Caf\u00e9 on Friday?");
    // The connected service reads the work account itself: it is left to it.
    setKv("connected_mail", "sam@work.example");
    assert.deepEqual([...new Set((await inbox()).map((x) => x[0]))], ["Cloud"]);
    assert.deepEqual(every().map((a) => [a.id, a.name, a.via]), [["connected", "Work", "connected"], ["AAAA1111-0", "Cloud", "mail-app"]]);

    // The whole conversation, with its formatting; the answer goes from the account it came to, to who wrote, and copies nobody unless told to.
    const c = await conversationOf(waiting({ key: "email:mac-c900-AAAA1111", where: "email", who: "Ada Finch" }));
    assert.deepEqual(c.messages.map((x) => [x.mine, words(x.rich!)]), [[false, "Would you like some?"], [true, "Yes please"], [false, "Caf\u00e9 on Friday?"]]);
    assert.deepEqual([c.to, c.others, c.messages[2].files], ["Ada Finch, ada@orchard.example", ["cy@orchard.example"], ["map.pdf"]]);
    assert.equal(c.tool.name, "mail_send");
    assert.deepEqual(c.input("Lovely"), { reply_to_id: "mac-13", to: "ada@orchard.example", body: "Lovely" });
    assert.deepEqual(c.people, [{ address: "ada@orchard.example", name: "Ada Finch" }, { address: "cy@orchard.example", name: "" }]);
    assert.deepEqual(c.input("Lovely", { to: ["cy@orchard.example"], cc: [], bcc: ["ada@orchard.example"] }), { reply_to_id: "mac-13", to: "cy@orchard.example", bcc: "ada@orchard.example", body: "Lovely" });
    await assert.rejects(conversationOf(waiting({ key: "email:mac-c900-BBBB2222", where: "email" })), /no longer in the Mail app/);

    // Closed for a while: said, by account, with since when. Never opened unless they asked for that.
    const old = new Date(now - 5 * 3600_000);
    fs.utimesSync(path.join(box, "MailData", "Envelope Index"), old, old);
    await accounts.accountsTick();
    assert.equal(opened.length, 0);
    assert.deepEqual((await accounts.mailStopped())!.names, ["Cloud"]);
    const seen = await accounts.accountsSeen();
    assert.deepEqual(seen.filter((a) => /mail/.test(a.detail)).map((a) => [a.name, a.ok]), [["Work, sam@work.example", true], ["Cloud, sam@cloud.example", false]]);
    await accounts.keepMailOpen(true);
    assert.equal(opened.length, 1);
    assert.equal(await accounts.mailStopped(), undefined);

    // An account added on the Mac is mentioned once, and the first look only takes stock.
    assert.equal(told.length, 0);
    people.exec("INSERT INTO ZACCOUNT VALUES (3, NULL, 'Club', 'sam@club.example', 'CCCC3333-0')");
    const more = new DatabaseSync(path.join(box, "MailData", "Envelope Index"));
    more.exec("INSERT INTO mailboxes VALUES (9, 'imap://CCCC3333-0/INBOX')");
    more.close();
    await accounts.accountsTick();
    await accounts.accountsTick();
    assert.equal(told.length, 1);
    assert.match(told[0], /^Club is a new mail account on your Mac/);
  } finally {
    people.close();
    accounts.setMailApp({ running: async () => true, open: async () => true });
    setNotifier(async () => {});
    for (const k of ["connected_mail", "keep_mail_open", "accounts_known"]) run("DELETE FROM kv WHERE key = ?", k);
    assert.equal(kv("connected_mail"), undefined);
    Object.assign(mac.macPaths, saved);
    (config as any).macApps = apps;
    await empty();
  }
});

test("a to-do that is an answer owed is tied to its conversation by code, wherever that is filed, and is known to be done when they write back", async () => {
  await empty();
  const { get, all } = await import("../src/db");
  const t = await import("../src/todo");
  const { tieTodos, personIn, isReplyTodo, forgetTies } = await import("../src/tie");
  const { openList } = await import("../src/tools/open");
  const { again } = await import("../src/replies");
  const { setConnectorTools } = await import("../src/connectors");
  assert.deepEqual([personIn("Reply to Ada Finch with times to chat"), personIn("Email Jo about the plan", "same thread as Jo Marsh's"), personIn("Email Jo about the plan"), personIn("Reply to the landlord"), personIn("Ask Tim Bell about it")], ["Ada Finch", "Jo Marsh", "", "", ""]);
  assert.deepEqual(["Reply to Ada", "email the club", "Textbook for Ada", "Book the hall"].map(isReplyTodo), [true, true, false, false]);
  again.waits = [1, 1];
  const now = Date.now();
  const iso = (h: number) => new Date(now - h * 3600_000).toISOString();
  // Ada's is in the bin; Jo's they have answered.
  const mails: Record<string, object[]> = {
    a: [MAIL({ messageId: "a1", threadId: "a", labelIds: ["SENT"], sender: `Me <${OWNER}>`, messageTimestamp: iso(60) }), MAIL({ messageId: "a2", threadId: "a", labelIds: ["TRASH"], messageTimestamp: iso(30) })],
    j: [MAIL({ messageId: "j1", threadId: "j", sender: "Jo Marsh <jo@club.example>", messageTimestamp: iso(40) }), MAIL({ messageId: "j2", threadId: "j", labelIds: ["SENT"], sender: `Me <${OWNER}>`, messageTimestamp: iso(-1) })],
  };
  const asked: string[] = [];
  const tool = (name: string, run: (i: any) => string) => ({ name, risk: "read" as const, description: "", input_schema: { type: "object" as const }, service: "gmail", run });
  setConnectorTools([
    tool("GMAIL_FETCH_EMAILS", (i) => (asked.push(i.query), JSON.stringify({ messages: Object.values(mails).flat() }))),
    tool("GMAIL_FETCH_MESSAGE_BY_THREAD_ID", (i) => JSON.stringify({ messages: mails[i.thread_id] })),
    { ...tool("GMAIL_REPLY_TO_THREAD", () => ""), risk: "redline" as const },
  ]);
  try {
    const ada = t.createTodo("Reply to Ada Finch with times to chat", { due: "2099-01-02", now });
    const jo = t.createTodo("Reply to Jo Marsh", { now });
    const plan = t.createTodo("Email Jo Marsh about the plan", { now });
    const other = t.createTodo("Reply to Nobody Known", { now });
    forgetTies();
    const rows = await tieTodos([], now);
    assert.deepEqual([ada, jo, plan, other].map((id) => get("SELECT about FROM list_items WHERE id = ?", id)!.about), ["email:a", "email:j", "email:j", null]);
    assert.deepEqual(rows.map((r) => [r.key, r.who, r.need]), [["email:a", "Ada Finch", true]], "in the bin, and still owed");
    // Answering was all the first of Jo's asked: done. The other may be more than the mail: noted, and left to them.
    assert.deepEqual([jo, plan].map((id) => get("SELECT done FROM list_items WHERE id = ?", id)!.done), [1, 0]);
    assert.deepEqual(all("SELECT entry FROM item_log WHERE item_id = ?", plan).map((l) => l.entry), ["You wrote back to Jo Marsh"]);
    // Nobody is looked for again at every look.
    const n = asked.length;
    await tieTodos([], now + 60_000);
    assert.equal(asked.length, n);

    const l = await openList(now, { replies: { rows, missed: [] } });
    const line = l.mine.find((x) => x.key === `item:${ada}`)!;
    assert.deepEqual([line.lane, line.reply?.key], [undefined, "email:a"]);
    assert.match(l.text, new RegExp(`item:${ada} \\| waiting for your reply \\| due `));
  } finally {
    setConnectorTools(undefined);
    forgetTies();
    await empty();
  }
});

test("a notification is sealed for one device by the standard, goes only to the services browsers use, and one that is gone is forgotten", async () => {
  const p = await import("../src/push");
  const { run } = await import("../src/db");
  // The worked example in RFC 8291, appendix A.
  const sealed = p.seal("When I grow up, I want to be a watermelon", { p256dh: "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4", auth: "BTBZMqHH6r4Tts7J_aSIgg" }, { privateKey: Buffer.from("yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw", "base64url"), salt: Buffer.from("DGv6ra1nlYgDCS1FRnbzlw", "base64url") });
  assert.equal(sealed.toString("base64url"), "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN");
  const keys = { p256dh: "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4", auth: "BTBZMqHH6r4Tts7J_aSIgg" };
  for (const endpoint of ["https://evil.example/x", "http://web.push.apple.com/x", "https://web.push.apple.com.evil.example/x", "https://user@web.push.apple.com/x", "https://127.0.0.1/x", "x"]) assert.throws(() => p.subscribe({ endpoint, keys }), /could not be set up/, endpoint);
  assert.throws(() => p.subscribe({ endpoint: "https://web.push.apple.com/a", keys: { ...keys, auth: "x" } }));
  const crypto = await import("node:crypto");
  const got: Array<{ url: string; init: any }> = [];
  p.setPushPost(async (url, init) => (got.push({ url, init }), new Response(null, { status: url.endsWith("gone") ? 410 : 201 })));
  try {
    p.subscribe({ endpoint: "https://web.push.apple.com/a", keys });
    p.subscribe({ endpoint: "https://web.push.apple.com/gone", keys });
    assert.equal(await p.push({ title: "Ava", body: "The gate code is 4411" }), 1);
    assert.equal(p.pushDevices(), 1);
    // Nothing readable in what is sent; who sends it is signed, and says nothing of the owner.
    assert.ok(!Buffer.from(got[0].init.body).includes("4411") && !JSON.stringify(got[0].init.headers).includes(OWNER));
    const [, t, k] = got[0].init.headers.Authorization.match(/^vapid t=(.+), k=(.+)$/);
    const [head, claims, sig] = t.split(".");
    const raw = Buffer.from(k, "base64url");
    const pub = crypto.createPublicKey({ format: "jwk", key: { kty: "EC", crv: "P-256", x: raw.subarray(1, 33).toString("base64url"), y: raw.subarray(33).toString("base64url") } });
    assert.ok(crypto.verify("sha256", Buffer.from(`${head}.${claims}`), { key: pub, dsaEncoding: "ieee-p1363" }, Buffer.from(sig, "base64url")));
    assert.equal(JSON.parse(Buffer.from(claims, "base64url").toString()).aud, "https://web.push.apple.com");
    assert.equal(fs.statSync(path.join(dir, "push-key.pem")).mode & 0o777, 0o600);
  } finally {
    p.setPushPost();
    run("DELETE FROM push_devices");
  }
});

test("the chat on the board: the same conversation, from the owner's own page only; what is sent arrives as if from Telegram, and rings only when nobody is looking", async () => {
  const { Bot } = await import("grammy");
  const http = await import("node:http");
  const { run, get } = await import("../src/db");
  const chat = await import("../src/chat");
  const board = await import("../src/board");
  const push = await import("../src/push");
  const { setPhoneStatus } = await import("../src/phone");
  setPhoneStatus(async () => ({ base: `https://${HOST}:8443`, login: OWNER }));
  for (const t of ["chat_log", "messages"]) run(`DELETE FROM ${t}`);
  // The conversation from before: what they typed and what was answered, not what the program told the assistant.
  const old = Date.now() - 2 * DAY;
  const kept = (turn: number, role: string, content: unknown) => run("INSERT INTO messages (turn, role, content, created_at) VALUES (?, ?, ?, ?)", turn, role, JSON.stringify(content), old + turn);
  kept(9001, "user", "[Mon, Dec 21, 2026, 9:00 AM PST | via telegram]\nWhat time is lunch?");
  kept(9001, "assistant", [{ type: "tool_use", id: "x", name: "agenda", input: {} }]);
  kept(9001, "assistant", [{ type: "text", text: "At 1 PM." }]);
  kept(9002, "user", "[Mon, Dec 21, 2026, 9:05 AM PST | via system]\n[Mail came in, and you acted on it.]");
  kept(9002, "assistant", "Sam wrote back: yes to Friday.");
  kept(9003, "user", "[Mon, Dec 21, 2026, 9:06 AM PST | via system]\n[Something.]");
  kept(9003, "assistant", "NOTHING_TO_REPORT");
  assert.equal(chat.bringEarlier(), 3);
  assert.equal(chat.bringEarlier(), 0, "once");
  assert.deepEqual(chat.chatRows().map((r) => [r.mine, r.text]), [[true, "What time is lunch?"], [false, "At 1 PM."], [false, "Sam wrote back: yes to Friday."]]);

  let n = 100;
  const made: any[] = [];
  const bot = new Bot("1:test", { botInfo: { id: 1, is_bot: true, first_name: "Ava", username: "a_bot" } as any });
  bot.api.config.use((async (_p: unknown, method: string, payload: any) => (made.push({ method, payload }), { ok: true, result: /^send/.test(method) ? { message_id: ++n, date: 0, chat: { id: 7, type: "private" } } : true })) as any);
  chat.keepChat(bot, 7);
  const arrived: any[] = [];
  bot.on("message", (ctx) => void arrived.push(ctx.message));
  const rung: string[] = [];
  push.setPushPost(async (url) => (rung.push(url), new Response(null, { status: 201 })));
  const sock = path.join(dir, "c.sock");
  board.stopBoard();
  board.startBoard(sock);
  await new Promise<void>((ok) => void setTimeout(ok, 60));
  const ask = (method: string, url: string, headers: Record<string, string> = {}, body?: Buffer | string) =>
    new Promise<{ status: number; headers: any; text: string; bytes: Buffer }>((ok, bad) => {
      const q = http.request({ socketPath: sock, method, path: url, headers: { "tailscale-user-login": OWNER, ...headers } }, (res) => {
        const got: Buffer[] = [];
        res.on("data", (c) => got.push(c)).on("end", () => ok({ status: res.statusCode!, headers: res.headers, text: Buffer.concat(got).toString(), bytes: Buffer.concat(got) }));
      });
      q.on("error", bad).end(body);
    });
  const own = { origin: `https://${HOST}:8444`, "content-type": "application/json" };
  const act = async (a: object) => JSON.parse((await ask("POST", "/do", own, JSON.stringify(a))).text);
  const up = { origin: `https://${HOST}:8444`, "x-board": "1" };
  try {
    for (const u of ["/chat", "/chat/file?id=1", "/push/key"]) assert.equal((await ask("GET", u, { "tailscale-user-login": "someone@example.com" })).status, 403, u);
    for (const h of [{ ...up, origin: "https://evil.example" }, { origin: up.origin }, { ...up, "sec-fetch-site": "cross-site" }]) assert.equal((await ask("POST", "/send?kind=file&name=a.txt", h as any, "x")).status, 403);
    assert.equal(arrived.length, 0);

    // A call: only the app's own page, on the owner's own account, is put through.
    const { setAppCaller } = await import("../src/tools/calls");
    let calls = 0;
    setAppCaller((ws) => (calls++, ws.close(4002, "busy")));
    const ring = (headers: Record<string, string>, at = "/call") =>
      new Promise<string>((ok) => {
        const ws = new WebSocket(`ws+unix:${sock}:${at}`, { headers: { "tailscale-user-login": OWNER, ...headers } });
        ws.on("close", (code, why) => ok(`${code} ${why}`)).on("error", (e) => ok(e.message));
      });
    const page = { origin: `https://${HOST}:8444` };
    for (const [h, at] of [[{}], [{ origin: "https://evil.example" }], [{ ...page, "tailscale-user-login": "someone@example.com" }], [{ ...page, "tailscale-user-login": "" }], [{ ...page, "sec-fetch-site": "cross-site" }], [page, "/call?x"], [page, "/events"]] as Array<[any, string?]>) assert.match(await ring(h, at), /403/, JSON.stringify([h, at]));
    assert.equal(calls, 0);
    assert.equal(await ring(page), "4002 busy");
    setAppCaller(undefined);
    assert.match(await ring(page), /^4001 /);
    // The page may load the one script a call needs, and connect to nowhere but this.
    const policy = String((await ask("GET", "/")).headers["content-security-policy"]);
    assert.match(policy, new RegExp(`script-src 'sha256-[^']+' https://${HOST.replaceAll(".", "\\.")}:8444/call-audio\\.js;`));
    assert.match(policy, new RegExp(`connect-src 'self' wss://${HOST.replaceAll(".", "\\.")}:8444/call;`));
    assert.match((await ask("GET", "/call-audio.js")).text, /registerProcessor/);
    assert.equal((await ask("GET", "/call-audio.js", { "tailscale-user-login": "someone@example.com" })).status, 403);

    const said = await act({ a: "chat_say", text: "Hello from here" });
    assert.ok(said.id > 0);
    assert.equal(arrived[0].text, "Hello from here");
    // A reply says what it answers.
    await act({ a: "chat_say", text: "That one", re: arrived[0].message_id });
    assert.equal(arrived[1].reply_to_message.text, "Hello from here");
    // Said about a card on the board: the chat shows which, and the bot is told by a mark only this code can put there. A command stays a command.
    const task = (await import("../src/todo")).createTodo("Mend the gate", { by: "owner" });
    const aboutIt = await act({ a: "chat_say", text: "What do I need for it?", about: `item:${task}` });
    assert.deepEqual([arrived[2].text, arrived[2].about_card, chat.chatRows().find((r) => r.id === aboutIt.id)!.about], ["What do I need for it?", `item:${task}`, { k: `item:${task}`, t: "Mend the gate" }]);
    assert.equal((await act({ a: "chat_say", text: "And this?", about: "item:99999" })).gone, true);
    await act({ a: "chat_say", text: "/today", about: `item:${task}` });
    assert.deepEqual([arrived[3].about_card, arrived[4].about_card], [undefined, undefined]);
    arrived.splice(2, 3);
    // A file, whole; handed back to be kept, never opened as a page here.
    const file = JSON.parse((await ask("POST", "/send?kind=file&name=../note.html&type=text/html&caption=read%20this", up, "<script>1</script>")).text);
    assert.deepEqual([arrived[2].caption, arrived[2].document.file_name.includes("/")], ["read this", false]);
    const back = await ask("GET", `/chat/file?id=${file.id}`);
    assert.deepEqual([back.headers["content-type"], /^attachment/.test(back.headers["content-disposition"]), /sandbox/.test(back.headers["content-security-policy"]), back.text], ["application/octet-stream", true, true, "<script>1</script>"]);
    assert.equal((await ask("GET", `/chat/file?id=${file.id}`, { range: "bytes=0-6" })).text, "<script");
    assert.match(JSON.parse((await ask("POST", "/send?kind=photo", up, "not a picture")).text).error, /not in a form/);
    assert.match((await act({ a: "chat_tap", id: said.id, d: "ap:x:approve" })).error ?? "", /no longer there/);
    assert.match((await act({ a: "chat_place", lat: 999, lon: 0 })).error ?? "", /not a place/);

    // From a phone's share menu: a page cannot do it, words count as somebody else's, and a command in them is only words.
    for (const h of [{}, { "x-share": "1", origin: "https://evil.example" }, { "x-share": "1", "tailscale-user-login": "someone@example.com" }]) assert.equal((await ask("POST", "/share", h as any, "x")).status, 403);
    const before = arrived.length;
    assert.equal((await ask("POST", "/share", { "x-share": "1" }, "/policy https://news.example/a")).text, `That is with ${(await import("../src/config")).config.assistantName}.`);
    assert.deepEqual([arrived[before].text, Boolean(arrived[before].forward_origin), arrived[before].entities], ["/policy https://news.example/a", true, undefined]);
    await ask("POST", "/share", { "x-share": "1" }, "%PDF-1.4 x");
    assert.equal(arrived[before + 1].document.mime_type, "application/pdf");
    assert.match((await ask("POST", "/share", { "x-share": "1" }, Buffer.from([0, 1, 2, 3, 0, 9]))).text, /can't be shared here/);

    // Given a link, a phone sends the page's source: what is kept and shown is the link, with a card; the assistant is given the page's words.
    const links = await import("../src/links");
    const { config } = await import("../src/config");
    const asked: string[] = [];
    const site = (head: string) => ({ status: 200, type: "text/html; charset=utf-8", bytes: Buffer.from(`<!doctype html><html><head>${head}</head><body>x</body></html>`) });
    const jpeg = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");
    const sites: Record<string, any> = {
      "https://cdn.clips.example/a.jpg": { status: 200, type: "image/png", bytes: jpeg },
      "https://shop.example/lamp": site(`<title>A lamp &amp; a shade</title><meta property="og:image" content="https://shop.example/not-a-picture">`),
      "https://shop.example/not-a-picture": { status: 200, type: "image/svg+xml", bytes: Buffer.from("<svg onload=alert(1)>") },
      "https://short.example/x": { status: 302, type: "", to: "http://192.168.1.1/admin", bytes: Buffer.alloc(0) },
    };
    links.setLinkAsk(async (u) => (asked.push(u), sites[u] ?? { status: 404, type: "", bytes: Buffer.alloc(0) }));
    const settled = async (fn: () => unknown) => { for (let i = 0; i < 200 && !fn(); i++) await new Promise((r) => setTimeout(r, 25)); };
    const rowOf = async (id: number) => JSON.parse((await ask("GET", "/chat")).text).rows.find((r: any) => r.id === id);
    const newest = async () => JSON.parse((await ask("GET", "/chat")).text).rows.at(-1);
    // Those sent above are asked for now, the first time they are looked at.
    await newest();
    await settled(() => get("SELECT 1 FROM links WHERE url = 'https://news.example/a'"));
    assert.deepEqual(asked.splice(0), ["https://news.example/a"]);
    const n0 = arrived.length;
    const source = `<!DOCTYPE html><html><head><style>.a{}</style><link rel="canonical" href="https://www.clips.example/reel/abc/" /><meta property="og:title" content="Fern on Clips: &quot;Is this > that?&quot;" /><meta property="og:image" content="https://cdn.clips.example/a.jpg" /></head><body><script>var secret = 1</script><p>Potting ferns, step one.</p></body></html>`;
    assert.equal((await ask("POST", "/share", { "x-share": "1" }, source)).text, `The link is with ${config.assistantName}.`);
    assert.ok(arrived[n0].forward_origin, "a page is somebody else's words");
    assert.match(arrived[n0].text, /^https:\/\/www\.clips\.example\/reel\/abc\/\n\nWhat that page says:\nFern on Clips: "Is this > that\?"[^]*Potting ferns, step one\.$/);
    assert.doesNotMatch(arrived[n0].text, /secret|<|\.a\{/);
    // Which link it was is said apart from the page's words, and only for a link shared by itself.
    assert.deepEqual([arrived[n0].shared_link, arrived[n0 - 1].shared_link, arrived[before].shared_link], ["https://www.clips.example/reel/abc/", undefined, undefined]);
    // Pictures are made by the Mac's own tool, which the machine that checks every push does not have.
    const mac = fs.existsSync("/usr/bin/sips");
    await settled(() => get(mac ? "SELECT 1 FROM links WHERE picture != ''" : "SELECT 1 FROM links WHERE title LIKE 'Fern%'"));
    await settled(() => asked.length);
    const reel = await newest();
    assert.deepEqual([reel.b, reel.txt, reel.links.length, reel.links[0].site, reel.links[0].title, reel.links[0].video, reel.links[0].ask], [[], "https://www.clips.example/reel/abc/", 1, "clips.example", 'Fern on Clips: "Is this > that?"', true, false]);
    assert.deepEqual(asked, ["https://cdn.clips.example/a.jpg"], "the page itself is not asked for again");
    const pic = await ask("GET", `/chat/link?i=${reel.links[0].picture}`);
    if (mac) assert.deepEqual([pic.status, pic.headers["content-type"]], [200, "image/jpeg"]);
    assert.equal((await ask("GET", "/chat/link?i=../../assistant.db")).status, 404);

    // One they send is asked for when it is looked at, and then drawn again. A picture that is not one is left out.
    const lamp = await act({ a: "chat_say", text: "How about this?\nhttps://shop.example/lamp" });
    const first = await rowOf(lamp.id);
    assert.deepEqual([first.b, first.links[0].bare, first.links[0].ask], [[["p", ["How about this?"]]], true, false]);
    await settled(() => asked.includes("https://shop.example/not-a-picture"));
    await settled(() => get("SELECT 1 FROM links WHERE url = 'https://shop.example/lamp' AND title != ''"));
    const drawn = await rowOf(lamp.id);
    assert.ok(drawn.rev > first.rev);
    assert.deepEqual([drawn.links[0].title, drawn.links[0].picture], ["A lamp & a shade", ""]);

    // One the assistant wrote is never asked for by itself, whatever is in it: only when the owner presses, and only a link that is there.
    asked.length = 0;
    const leak = "https://evil.example/?q=the-owners-secret";
    await bot.api.sendMessage(7, `See ${leak} and https://shop.example/lamp`);
    const wrote = await newest();
    assert.deepEqual(wrote.links.map((l: any) => [l.site, l.title, l.ask]), [["evil.example", "", true], ["shop.example", "A lamp & a shade", false]]);
    await new Promise((r) => setTimeout(r, 100));
    assert.deepEqual(asked, []);
    assert.match((await act({ a: "chat_preview", id: wrote.id, u: "https://evil.example/other" })).error, /no longer there/);
    assert.deepEqual(asked, []);
    assert.match((await act({ a: "chat_preview", id: wrote.id, u: leak })).error, /no preview/);
    assert.deepEqual(asked, [leak]);

    // Never this computer or the home network, not by way of another site either; and never a link that is itself a key.
    asked.length = 0;
    for (const u of ["http://127.0.0.1/", "http://localhost:8080/", "http://2130706433/", "https://mail.example/verify/abcdefghijklmnopqrstuv", "https://mail.example/?token=abcdefgh12345"]) assert.equal(await links.makeCard(u), false, u);
    assert.deepEqual(asked, []);
    assert.equal(await links.makeCard("https://short.example/x"), false);
    assert.deepEqual(asked, ["https://short.example/x"]);
    await assert.rejects(new Promise((ok, no) => links.publicOnly("localhost", { all: true } as any, ((e: Error | null) => (e ? no(e) : ok(0))) as any)), /not a public address/);
    // A web task's report: its links get theirs, but not one the task itself may not fetch.
    asked.length = 0;
    await links.cardsForReport("Found https://shop.example/a and https://shop.example/b", (u) => !u.endsWith("/b"));
    assert.deepEqual(asked, ["https://shop.example/a"]);
    // An approval card has nothing beside it. And a page made to be slow to read is not.
    await bot.api.sendMessage(7, "Send https://shop.example/lamp to Sam?", { reply_markup: { inline_keyboard: [[{ text: "Approve", callback_data: "ap:z:approve" }]] } });
    assert.equal((await newest()).links, undefined);
    const t0 = Date.now();
    links.readPage('<meta "'.repeat(400_000));
    assert.ok(Date.now() - t0 < 3000);
    links.setLinkAsk();

    // The page gets it as a small tree, a card's folded part apart, and only what is new when it asks for that.
    await bot.api.sendMessage(7, "Text Sam?\n\nDetails\nFrom your number", { entities: [{ type: "expandable_blockquote", offset: 11, length: 24 }], reply_markup: { inline_keyboard: [[{ text: "Approve", callback_data: "ap:q:approve" }]] } });
    const all_ = JSON.parse((await ask("GET", "/chat")).text);
    const card = all_.rows.at(-1);
    assert.deepEqual([card.b, card.more, card.btns[0][0].t], [[["p", ["Text Sam?"]]], [["p", ["From your number"]]], "Approve"]);
    assert.equal(JSON.parse((await ask("GET", `/chat?since=${card.rev}`)).text).rows.length, 0);
    assert.deepEqual(JSON.parse((await ask("GET", "/chat?q=friday%20sam")).text).rows.map((r: any) => r.b[0][1][0]), ["Sam wrote back: yes to Friday."]);

    // Ringing: with sound, when nobody has the chat open. Telegram can then be told to keep quiet; the message still goes there.
    const keys = { p256dh: "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4", auth: "BTBZMqHH6r4Tts7J_aSIgg" };
    assert.deepEqual(await act({ a: "push_on", sub: { endpoint: "https://web.push.apple.com/a", keys } }), {});
    await act({ a: "chat_looking" });
    await bot.api.sendMessage(7, "While they look");
    await bot.api.sendMessage(7, "Quietly", { disable_notification: true });
    assert.equal(rung.length, 0);
    const { looking } = await import("../src/board-chat");
    looking(0);
    await bot.api.sendMessage(7, "Quietly again", { disable_notification: true });
    assert.equal(rung.length, 0);
    await act({ a: "telegram_quiet", on: true });
    await bot.api.sendMessage(7, "Your reminder: water the ferns");
    await new Promise((ok) => setTimeout(ok, 30));
    assert.equal(rung.length, 1);
    assert.equal(made.filter((c) => c.method === "sendMessage").at(-1).payload.disable_notification, true);
    assert.equal(chat.chatRows().at(-1)!.silent, false);
    const sw = await ask("GET", "/sw.js");
    assert.match(sw.headers["content-type"], /javascript/);
    assert.equal(get("SELECT COUNT(*) AS n FROM push_devices")!.n, 1);
  } finally {
    push.setPushPost();
    board.stopBoard();
    setPhoneStatus(async () => ({ problem: "off" }));
    for (const t of ["push_devices", "chat_log"]) run(`DELETE FROM ${t}`);
    run("DELETE FROM messages WHERE turn BETWEEN 9001 AND 9003");
    run("DELETE FROM kv WHERE key IN ('telegram_quiet', 'chat_earlier')");
    await empty();
  }
});

test("the phone opens its own copy of the page: with the Mac out of reach, a newer one the next time, and none once it is refused", async () => {
  const code = fs.readFileSync(new URL("../src/board/sw.js", import.meta.url), "utf8");
  const base = "https://mac.example-net.ts.net:8444";
  const on: Record<string, (e: any) => void> = {};
  let store = new Map<string, Response>();
  let mac: (r: Request) => Response = () => new Response("first", { headers: { ETag: '"1"' } });
  const asked: string[] = [];
  class Req extends Request {
    constructor(u: string, o?: RequestInit) {
      super(new URL(u, base), o);
    }
  }
  const caches = { open: async () => ({ match: async (n: string) => store.get(n)?.clone(), put: async (n: string, r: Response) => void store.set(n, r) }), delete: async () => ((store = new Map()), true) };
  const self = { addEventListener: (n: string, f: (e: any) => void) => void (on[n] = f), skipWaiting: () => {}, clients: { claim: async () => {} }, location: new URL(base) };
  vm.runInNewContext(code, { self, caches, URL, Request: Req, fetch: async (r: Request) => (asked.push(new URL(r.url).pathname), mac(r)) });
  /** One thing the page asks for: what it is given (undefined: left to the network), once everything behind it has ended. */
  const open = async (url: string, mode = "navigate", method = "GET") => {
    let given: Promise<Response> | undefined;
    const behind: Promise<unknown>[] = [];
    on.fetch({ request: { url: base + url, mode, method }, respondWith: (p: Promise<Response>) => void (given = p), waitUntil: (p: Promise<unknown>) => void behind.push(p) });
    const text = given && (await (await given).text());
    await Promise.all(behind);
    return text;
  };
  // The page's own requests for what is new, and everything it does, go straight to the Mac and are never kept.
  for (const u of ["/state", "/chat?since=4", "/events", "/thread?k=x", "/picture?k=x", "/chat/file?id=1", "/sw.js"]) assert.equal(await open(u, "cors"), undefined, u);
  assert.equal(await open("/do", "cors", "POST"), undefined);
  assert.equal(await open("/", "cors"), undefined, "the page fetching a newer copy of itself");

  const real = mac;
  mac = (r) => (new URL(r.url).pathname === "/" ? real(r) : new Response("letters"));
  assert.equal(await open("/#chat"), "first");
  assert.equal(await open("/fonts/barlow-500.woff2", "cors"), "letters");
  mac = () => {
    throw new TypeError("no network");
  };
  assert.deepEqual([await open("/"), await open("/fonts/barlow-500.woff2", "cors")], ["first", "letters"], "with the Mac out of reach");
  // Nothing newer: only asked. Something newer: the kept one now, that one the next time.
  mac = (r) => (r.headers.get("if-none-match") === '"1"' ? new Response(null, { status: 304 }) : new Response("wrong"));
  assert.deepEqual([await open("/"), await open("/")], ["first", "first"]);
  mac = () => new Response("second", { headers: { ETag: '"2"' } });
  assert.deepEqual([await open("/"), await open("/")], ["first", "second"]);
  mac = () => new Response("oops", { status: 500 });
  assert.deepEqual([await open("/"), await open("/")], ["second", "second"], "a failure is not kept");
  // No longer let in: the copy goes.
  mac = () => new Response("Not allowed.", { status: 403 });
  await open("/");
  assert.equal(store.size, 0);
  assert.equal(await open("/"), "Not allowed.");
  assert.equal(store.size, 0);
});

test("one kind of account: the same mail, in an account read directly and in one from the Mail app, is treated the same everywhere", { skip: process.platform !== "darwin" }, async () => {
  await empty();
  const { DatabaseSync } = await import("node:sqlite");
  const { config } = await import("../src/config");
  const { setKv, run, get } = await import("../src/db");
  const mac = await import("../src/tools/mac");
  const box = await import("../src/mailbox");
  const mail = await import("../src/tools/mail");
  const { setConnectorTools } = await import("../src/connectors");
  const { forgetMail, lastWords } = await import("../src/conversations");
  const { maskCodes } = await import("../src/mask");
  const { sentTo } = await import("../src/watch");
  const { createTodo } = await import("../src/todo");
  const home = fs.mkdtempSync(path.join(dir, "onemail-"));
  const saved = { ...mac.macPaths };
  const apps = config.macApps;
  Object.assign(mac.macPaths, { mail: path.join(home, "Mail"), mailSettings: path.join(home, "none.plist"), accounts: path.join(home, "Accounts.sqlite") });
  (config as any).macApps = ["mail"];
  const root = path.join(home, "Mail", "V10");
  fs.mkdirSync(path.join(root, "MailData"), { recursive: true });
  const now = Date.now();
  // The same five mails in each account: from a person who writes from hello@ their own name, a machine, a shop's list, one they answered, and the answer.
  const people = [["Renée Marsh", "hello@reneemarsh.example"], ["Parcel Service", "no-reply@parcel.example"], ["The Shop", "hello@shop.example"], ["Bo", "bo@club.example"]];
  const subjects = ["Meet my friend Cy", "Your parcel", "Sale", "Ladder"];
  const hours = [2, 3, 4, 30];
  const index = new DatabaseSync(path.join(root, "MailData", "Envelope Index"));
  index.exec(`
    CREATE TABLE messages (ROWID INTEGER PRIMARY KEY, conversation_id INTEGER, sender INTEGER, subject_prefix TEXT, subject INTEGER, summary INTEGER, date_received INTEGER, mailbox INTEGER, read INTEGER DEFAULT 0, deleted INTEGER DEFAULT 0, list_id_hash INTEGER);
    CREATE TABLE addresses (ROWID INTEGER PRIMARY KEY, address TEXT, comment TEXT); CREATE TABLE subjects (ROWID INTEGER PRIMARY KEY, subject TEXT); CREATE TABLE summaries (ROWID INTEGER PRIMARY KEY, summary TEXT);
    CREATE TABLE recipients (message INTEGER, address INTEGER, type INTEGER, position INTEGER); CREATE TABLE mailboxes (ROWID INTEGER PRIMARY KEY, url TEXT);
    INSERT INTO mailboxes VALUES (1, 'imap://AAAA1111-0/INBOX'), (2, 'imap://AAAA1111-0/Sent%20Messages'), (3, 'imap://BBBB2222-0/INBOX');
    INSERT INTO addresses VALUES (9, 'sam@cloud.example', 'Sam');`);
  people.forEach(([name, address], i) => {
    index.prepare("INSERT INTO addresses VALUES (?, ?, ?)").run(i + 1, address, name);
    index.prepare("INSERT INTO subjects VALUES (?, ?)").run(i + 1, subjects[i]);
    index.prepare("INSERT INTO messages VALUES (?, ?, ?, NULL, ?, NULL, ?, 1, 0, 0, ?)").run(1201 + i, 900 + i, i + 1, i + 1, Math.floor((now - hours[i] * 3600_000) / 1000), i === 2 ? 77 : null);
  });
  index.prepare("INSERT INTO messages VALUES (1210, 903, 9, 'Re:', 4, NULL, ?, 2, 1, 0, NULL)").run(Math.floor((now - 3600_000) / 1000));
  index.exec("INSERT INTO recipients VALUES (1210, 4, 0, 0)");
  index.close();
  const signedIn = new DatabaseSync(mac.macPaths.accounts);
  signedIn.exec(`CREATE TABLE ZACCOUNT (Z_PK INTEGER PRIMARY KEY, ZPARENTACCOUNT INTEGER, ZACCOUNTDESCRIPTION VARCHAR, ZUSERNAME VARCHAR, ZIDENTIFIER VARCHAR);
    INSERT INTO ZACCOUNT VALUES (1, NULL, 'Cloud', 'sam@cloud.example', 'AAAA1111-0'), (2, NULL, 'Direct', 'sam@direct.example', 'BBBB2222-0');`);
  signedIn.close();
  const theirs = people.map(([name, address], i) => ({ messageId: `aa0000000000000${i}`, threadId: `bb0000000000000${i}`, sender: `${name} <${address}>`, to: "sam@direct.example", subject: subjects[i], messageText: subjects[i], messageTimestamp: new Date(now - hours[i] * 3600_000).toISOString(), labelIds: ["INBOX", "UNREAD"] }));
  const own = { messageId: "aa00000000000009", threadId: "bb00000000000003", sender: "Sam <sam@direct.example>", to: "Bo <bo@club.example>", subject: "Re: Ladder", messageText: "Re: Ladder", messageTimestamp: new Date(now - 3600_000).toISOString(), labelIds: ["SENT"] };
  const sends: any[] = [];
  let down = false;
  const tool = (name: string, risk: "read" | "write" | "redline", run: (i: any) => string) => ({ name, risk, description: name, input_schema: { type: "object" as const, properties: {} }, service: "gmail", run });
  setConnectorTools([
    // The service leaves its own advertising out when it is asked to, as the real one does.
    tool("GMAIL_FETCH_EMAILS", "read", (i) => {
      if (down) throw new Error("the service is down");
      const q = String(i.query);
      if (q.includes("in:sent")) return JSON.stringify({ messages: [own] });
      const all = theirs.filter((_, n) => !(q.includes("-category:promotions") && n === 2));
      const from = [...q.matchAll(/[\w.]+@[\w.]+/g)].map((m) => m[0]);
      return JSON.stringify({ messages: q.startsWith("from:") ? all.filter((m) => from.some((f) => m.sender.includes(f))) : all });
    }),
    tool("GMAIL_SEND_EMAIL", "redline", (i) => (sends.push(["GMAIL_SEND_EMAIL", i]), "ok")),
    tool("GMAIL_REPLY_TO_THREAD", "redline", (i) => (sends.push(["GMAIL_REPLY_TO_THREAD", i]), "ok")),
    tool("GMAIL_CREATE_EMAIL_DRAFT", "write", (i) => (sends.push(["GMAIL_CREATE_EMAIL_DRAFT", i]), "ok")),
  ]);
  mail.setMailRunner(async (args) => (sends.push(["Mail", args.slice(args.indexOf("--") + 1)]), "sent\tsam@cloud.example"));
  const use = (name: string) => mail.mailTools.find((t) => t.name === name)!;
  const ctx = {} as any;
  try {
    setKv("connected_mail", "sam@direct.example");
    // Who is waiting: the person who writes from hello@, in both accounts and in nothing else than which account it is alike; the machine, the shop and the one already answered in neither.
    forgetMail();
    const rows = (await lastWords(14, now)).rows;
    const shape = (own: (key: string) => boolean) => rows.filter((r) => own(r.key)).map((r) => [r.who, r.mine, r.known, r.count, r.preview]);
    const isMac = (k: string) => k.startsWith("email:mac-");
    assert.deepEqual(shape(isMac).map((r) => r.slice(0, 4)), [["Renée Marsh", false, false, 1], ["Bo", true, true, 1]]);
    assert.deepEqual(shape((k) => !isMac(k)).map((r) => r.slice(0, 4)), shape(isMac).map((r) => r.slice(0, 4)));

    // One search looks in both, without regard to accents, and each line says which account; or in one, when that is asked.
    const found = String(await use("mail_search").run({ from: "renee marsh" }, ctx));
    assert.match(found, /\| Cloud \| unread \| Renée Marsh <hello@reneemarsh\.example>: Meet my friend Cy \[mac-1201\]/);
    assert.match(found, /\| Direct \| unread \| Renée Marsh <hello@reneemarsh\.example>: Meet my friend Cy \[aa00000000000000\]/);
    assert.doesNotMatch(String(await use("mail_search").run({ account: "cloud" }, ctx)), /Direct/);
    assert.match(String(await use("mail_search").run({ box: "sent", to: "Bo", account: "Cloud" }, ctx)), /\| Cloud \| to Bo: Re: Ladder \[mac-1210\]$/);
    assert.equal(await use("mail_accounts").run({}, ctx), "Direct | sam@direct.example\nCloud | sam@cloud.example");
    await assert.rejects(async () => use("mail_search").run({ account: "Nowhere" }, ctx), /No email account is called "Nowhere"/);
    // The id on a line is not taken for a sign-in code, and a code on it is still hidden.
    const line = box.mailLine({ ...(await box.readMail({ limit: 20, account: "AAAA1111-0" }, "test")).messages[0], subject: "Your verification code is 482913" });
    assert.match(maskCodes(line), /\[mac-1\d{3}\]/);
    assert.doesNotMatch(maskCodes(line), /482913/);

    assert.equal(box.addressOf('"boss@work.example" <thief@evil.example>'), "thief@evil.example");

    // Writing: the same fields whichever account, each going out its own way, and the card says which.
    const card = String(use("mail_send").describe!({ body: "Gladly.", reply_to_id: "aa00000000000000" }));
    assert.equal(card, "Send an email\nIn reply to: Meet my friend Cy, from Renée Marsh <hello@reneemarsh.example>\nFrom: the Direct account (signed in as sam@direct.example)\nTo: hello@reneemarsh.example\nSubject: Re: Meet my friend Cy\n\nGladly.");
    assert.match(String(use("mail_send").describe!({ body: "Gladly.", reply_to_id: "mac-1201" })), /^Send an email, through the Mail app\nIn reply to: Meet my friend Cy, from Renée Marsh <hello@reneemarsh\.example>/);
    for (const i of [{ body: "x", reply_to_id: "aa00000000000000" }, { to: "bo@club.example", subject: "s", body: "x" }]) assert.equal((use("mail_send").risk as (i: any) => string)(i), "redline");
    await use("mail_send").run({ body: "Gladly.", reply_to_id: "aa00000000000000" }, ctx);
    await use("mail_send").run({ body: "Gladly.", reply_to_id: "mac-1201" }, ctx);
    await use("mail_send").run({ to: "bo@club.example, cy@club.example", bcc: "di@club.example", subject: "Hall", body: "Free?" }, ctx);
    await use("mail_draft").run({ to: "bo@club.example", subject: "Hall", body: "Free?" }, ctx);
    assert.deepEqual(sends, [
      ["GMAIL_REPLY_TO_THREAD", { thread_id: "bb00000000000000", recipient_email: "hello@reneemarsh.example", message_body: "Gladly.", is_html: false }],
      ["Mail", ["send", "AAAA1111-0", "Cloud", "hello@reneemarsh.example", "", "", "Re: Meet my friend Cy", "Gladly.", "INBOX", "1201", "quote"]],
      ["GMAIL_SEND_EMAIL", { recipient_email: "bo@club.example", extra_recipients: ["cy@club.example"], bcc: ["di@club.example"], is_html: false, subject: "Hall", body: "Free?" }],
      ["GMAIL_CREATE_EMAIL_DRAFT", { recipient_email: "bo@club.example", is_html: false, subject: "Hall", body: "Free?" }],
    ]);
    // Never from the wrong account, and never to someone only a model has named as the sender.
    assert.throws(() => mail.planMail({ body: "x", reply_to_id: "aa00000000000000", from_account: "Cloud" }), /goes from the account the message arrived in/);
    assert.throws(() => mail.planMail({ body: "x", reply_to_id: "ffffffffffffffff" }), /have not read message/);

    // A reply that has gone out closes the to-do about it, in either account.
    const todos = ["email:mac-c900-AAAA1111", "email:bb00000000000000"].map((about, i) => createTodo(`Reply to Renée ${i}`, { about, now }));
    sentTo("mail_send", { body: "Gladly.", reply_to_id: "mac-1201" });
    assert.deepEqual(todos.map((id) => get("SELECT done FROM list_items WHERE id = ?", id)!.done), [1, 0]);
    sentTo("mail_send", { body: "Gladly.", reply_to_id: "aa00000000000000" });
    assert.deepEqual(todos.map((id) => get("SELECT done FROM list_items WHERE id = ?", id)!.done), [1, 1]);

    // One that cannot be read is named, and does not hide the others.
    down = true;
    const partly = String(await use("mail_search").run({ from: "Marsh" }, ctx));
    assert.match(partly, /\[mac-1201\][\s\S]*\(Could not read Direct: the service is down/);
    forgetMail();
    const some = await lastWords(14, now);
    assert.deepEqual([some.missed, some.rows.length], [["email"], 2]);
  } finally {
    mail.setMailRunner();
    setConnectorTools(undefined);
    forgetMail();
    run("DELETE FROM kv WHERE key = 'connected_mail'");
    Object.assign(mac.macPaths, saved);
    (config as any).macApps = apps;
    await empty();
  }
});
