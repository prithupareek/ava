import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { tempDir } from "./helpers";

// The board: what it shows is built by code, and what comes back from it reaches only the
// assistant's own records. Tailscale and the conversations are stood in for.
const dir = tempDir("assistant-board-");
Object.assign(process.env, { COMPOSIO_API_KEY: "", MAC_APPS: "", MCP_CONFIG: path.join(dir, "mcp.json"), CLAUDE_MEMORY: "off", FILE_FOLDERS: "", OWNER_EMAIL: "", DATA_DIR: dir, TIMEZONE: "America/Los_Angeles", QUIET_HOURS: "off" });
fs.writeFileSync(path.join(dir, "mcp.json"), "{}");

const HOST = "mac.example-net.ts.net";
const OWNER = "owner@example.com";
const DAY = 24 * 3600_000;
/** Every test starts from empty records. */
async function empty() {
  const { run } = await import("../src/db");
  for (const table of ["list_items", "item_steps", "item_log", "tasks", "task_runs", "settled", "alerts", "questions", "projects", "project_log", "project_ideas", "watches", "reply_judged"]) run(`DELETE FROM ${table}`);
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
  const replies = { rows: [waiting({ need: true }), waiting({ key: "texts:Ola", who: "Ola", preview: "Thanks!", need: false }), waiting({ key: "email:x9", who: "A Stranger", where: "email", known: false, need: true })], missed: [] };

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
  const rows = [waiting({}), waiting({ key: "texts:Ola", who: "Ola", preview: "Thanks so much!" }), waiting({ key: "whatsapp:p:1", who: "Bea", where: "WhatsApp", preview: "https://photos.example/a" }), waiting({ key: "email:1", who: "Stranger", known: false })];
  assert.deepEqual(n.withNeed(rows).map((r) => r.need), [true, false, false, true]);
  let asked = "";
  setDriver(async (req) => {
    asked = JSON.stringify(req.fresh);
    return { text: "1 NO\n2 NO\n3 YES", messages: [], usage: { calls: 1, input: 0, cached: 0, output: 0, costUsd: 0 } } as any;
  });
  assert.equal(await n.judgeReplies(rows), true);
  assert.match(asked, /bring the ladder/);
  assert.doesNotMatch(asked, /Stranger/, "only people they know");
  assert.deepEqual(n.withNeed(rows).slice(0, 3).map((r) => r.need), [false, false, true]);
  assert.equal(all("SELECT key FROM reply_judged").length, 3);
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
    const nonce = page.text.match(/<script nonce="([^"]+)">/)![1];
    assert.ok(page.headers["content-security-policy"].includes(`script-src 'nonce-${nonce}'`) && page.headers["content-security-policy"].includes("default-src 'none'"));
    // It asks nothing of any other site.
    assert.doesNotMatch(page.text.replace(/http:\/\/www\.w3\.org\/2000\/svg/g, ""), /https?:\/\//);
    assert.equal((await ask("GET", "/fonts/barlow-500.woff2")).headers["content-type"], "font/woff2");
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
    const reply = r.state.tasks.find((x: any) => x.title === "Reply to Sam Reed");
    assert.ok(reply.log[0].e.includes("I'm free Friday") && !r.state.replies.some((x: any) => x.who === "Sam Reed"), "one line, not two");
    await act({ a: "undo", token: r.undo });
    r = await act({ a: "reply_need", k: "texts:Ola" });
    assert.equal(r.state.replies.find((x: any) => x.who === "Ola").need, true);
    r = await act({ a: "reply_none", k: "texts:Ola" });
    assert.ok(!r.state.replies.some((x: any) => x.who === "Ola"));
    const wanted: string[] = [];
    board.setBoardDrafts(async (w) => wanted.push(w.key));
    await act({ a: "reply_draft", k: "texts:Sam Reed" });
    assert.deepEqual(wanted, ["texts:Sam Reed"]);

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
