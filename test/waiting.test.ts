import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { beforeEach, test } from "node:test";
import { tempDir } from "./helpers";

// Who the owner is waiting on: conversations where they had the last word and it asks for something.
const dir = tempDir("assistant-waiting-");
Object.assign(process.env, { COMPOSIO_API_KEY: "", MAC_APPS: "", MCP_CONFIG: path.join(dir, "mcp.json"), CLAUDE_MEMORY: "off", FILE_FOLDERS: "", OWNER_EMAIL: "sam@home.test", DATA_DIR: dir, TIMEZONE: "America/Los_Angeles", QUIET_HOURS: "off", TELEGRAM_BOT_TOKEN: "", TELEGRAM_OWNER_ID: "" });
fs.writeFileSync(path.join(dir, "mcp.json"), "{}");

const { setDriver } = await import("../src/agent");
const { run, get, all } = await import("../src/db");
const { today } = await import("../src/config");
const { setNotifier } = await import("../src/notify");
const { setConnectorTools } = await import("../src/connectors");
const conv = await import("../src/conversations");
const w = await import("../src/waiting-on");
const { nudgeDay } = w;
const days = await import("../src/workdays");
const { createTodo, dayPlus, momentOn } = await import("../src/todo");
const board = await import("../src/board");
const { draftOf } = await import("../src/replies");
const { needsReply } = await import("../src/needs-reply");
const DAY = 24 * 3600_000;

let answers: string[] = [];
let main: Array<{ say?: string; tool?: string; input?: any }> = [];
const asked: string[] = [];
setDriver(async (req) => {
  const judge = req.system.join("\n").includes("what its owner is waiting to hear back about");
  asked.push(JSON.stringify(req.fresh));
  let last = "";
  for (;;) {
    const s = judge ? { say: answers.shift() ?? "" } : (main.shift() ?? { say: "NOTHING_TO_REPORT" });
    if (!("tool" in s) || !s.tool) {
      last = s.say ?? "";
      break;
    }
    await req.callTool(s.tool, s.input ?? {});
  }
  return { text: last, last, usage: { calls: 1, input: 0, cached: 0, output: 0, costUsd: 0 } } as any;
});
const told: string[] = [];
setNotifier(async (t) => void told.push(t));
const row = (o: Partial<import("../src/conversations").LastWord>) => ({ key: "texts:Ada Finch", where: "text" as const, who: "Ada Finch", at: Date.now() - DAY, mine: true, preview: "Could we talk on the 9th?", count: 1, known: true, ...o });
beforeEach(() => {
  answers = [];
  main = [];
  asked.length = told.length = 0;
  w.forgetJudging();
  conv.forgetMail();
  setConnectorTools([]);
  for (const t of ["owed", "settled", "watches", "tasks", "list_items", "reply_drafts", "reply_judged", "messages"]) run(`DELETE FROM ${t}`);
});

test("when it is fair to follow up: working days, no holidays, and not long before the day it is about", () => {
  assert.ok(["2026-12-24", "2026-12-25", "2027-01-01", "2027-01-18", "2026-11-26", "2026-11-27", "2026-12-26"].every((d) => !days.isWorkday(d)));
  assert.ok(["2026-12-23", "2026-12-28", "2027-01-04", "2026-05-26"].every(days.isWorkday));
  assert.equal(days.isWorkday("2026-05-25"), false, "the last Monday of May");
  assert.equal(nudgeDay("2026-12-14"), "2026-12-17");
  assert.equal(nudgeDay("2026-12-23"), "2026-12-30", "Christmas and the weekend do not count");
  // Asked on a Sunday about a Saturday three weeks off: ten days before it, not three days after asking.
  assert.equal(nudgeDay("2026-12-20", "2027-01-09"), "2026-12-30");
  assert.equal(nudgeDay("2026-12-14", "2026-12-16"), undefined, "the day would be over");
});

test("what they asked is kept until it is answered, judged once, and tied only to a to-do that was offered", async () => {
  const now = Date.now();
  const meet = createTodo("Set a meeting with Ada");
  const other = createTodo("Water the plants");
  const a = row({ at: now - 2 * DAY });
  const bo = row({ key: "whatsapp:p:1", where: "WhatsApp", who: "Bo Lind", preview: "Thanks!", at: now - DAY });
  w.refreshOwed({ rows: [a, bo], read: ["texts", "WhatsApp", "email"] }, now);
  assert.deepEqual(w.waitsNow(now), [], "nobody is waited on before it is judged");
  answers = [`2 YES | a time to talk on the 9th. See https://x.example/y | ${dayPlus(today(now), 12)} | ${other}\n1 NO`];
  assert.equal(await w.judgeOwed(now), 2);
  assert.match(asked[0], new RegExp(`to-dos: ${meet} `));
  assert.doesNotMatch(asked[0], /Water the plants/);
  const [one, ...rest] = w.waitsNow(now);
  assert.deepEqual([rest.length, one.key, one.item], [0, "owed:texts:Ada Finch", undefined], "a to-do that was not offered is not taken");
  assert.doesNotMatch(one.what, /https/);
  w.forgetJudging();
  assert.equal(await w.judgeOwed(now), 0, "not asked again");

  // They wrote somewhere else: it is still open, says so, and is not chased.
  w.refreshOwed({ rows: [a, row({ key: "email:T1", where: "email", mine: false, at: now - 3600_000 })], read: ["texts", "WhatsApp", "email"] }, now);
  assert.match(w.waitsNow(now)[0].heard, /^wrote by email /);
  assert.equal(w.waitsNow(now)[0].nudge, undefined);
  // A place that was not read (switched off, or its connection down) changes nothing; one that was read and no longer has it ends it.
  w.refreshOwed({ rows: [], read: ["email"] }, now);
  assert.equal(w.waitsNow(now).length, 1);
  w.refreshOwed({ rows: [row({ mine: false, at: now })], read: ["texts", "WhatsApp", "email"] }, now);
  assert.equal(w.waitsNow(now).length, 0);

  // Set aside until they themselves write something newer there.
  w.refreshOwed({ rows: [a], read: ["texts", "WhatsApp", "email"] }, now);
  const { settle } = await import("../src/tools/open");
  settle("owed:texts:ada finch", "ignore", "Ada", { now });
  assert.equal(w.waitsNow(now).length, 0);
  // A mail judged before its words could be read is judged again once they can be, and only then.
  const blank = row({ key: "email:N", where: "email", who: "Cy Marsh", preview: "Re: Hello: " });
  const asks = () => get("SELECT asks FROM owed WHERE key = 'email:N'")!.asks;
  w.refreshOwed({ rows: [a, blank], read: ["email"] }, now);
  run("UPDATE owed SET asks = 0 WHERE key = 'email:N'");
  w.refreshOwed({ rows: [a, blank], read: ["email"] }, now);
  assert.equal(asks(), 0);
  w.refreshOwed({ rows: [a, { ...blank, preview: "Re: Hello: Are you free on Friday?" }], read: ["email"] }, now);
  assert.equal(asks(), null);
  run("UPDATE owed SET asks = 0 WHERE key = 'email:N'");
  w.refreshOwed({ rows: [a, { ...blank, preview: "Re: Hello: Are you free on Friday?" }], read: ["email"] }, now);
  assert.equal(asks(), 0);
  run("DELETE FROM owed WHERE key = 'email:N'");
  w.refreshOwed({ rows: [row({ at: now + 1000 })], read: ["texts", "WhatsApp", "email"] }, now + 2000);
  w.forgetJudging();
  answers = ["1 YES | a yes for the 9th | none | none"];
  await w.judgeOwed(now + 2000);
  assert.equal(w.waitsNow(now + 2000).length, 1);
  // Asked to be told when she writes: one line for one person, not two.
  run("INSERT INTO watches (who, where_, since, until, created_at) VALUES ('Ada Finch', 'texts', ?, ?, ?)", now, now + DAY, now);
  assert.deepEqual(w.waitsNow(now + 2000).map((x) => [x.key, Boolean(x.watch)]), [["owed:texts:Ada Finch", true]]);
});

test("mail: the last word is found in what was sent, and an answer filed away or sent as a mail of its own ends the wait", async () => {
  const now = Date.now();
  const mail = (o: any) => ({ messageId: o.id, threadId: o.t, sender: o.from, to: o.to, subject: o.subject ?? "Hall", messageTimestamp: new Date(now - o.h * 3600_000).toISOString(), messageText: o.text ?? "Which day?" });
  const sent = [
    mail({ id: "s1", t: "A", from: "Sam <sam@home.test>", to: '"Finch, Ada" <ada@orchard.test>, cy@orchard.test', h: 30, text: "Which day suits?\n\nOn Mon, Dec 14, 2026 at 9:00 AM Ada Finch wrote:\n> the old words" }),
    mail({ id: "s2", t: "B", from: "Sam <sam@home.test>", to: "Bo <bo@work.test>", h: 40 }),
    mail({ id: "s3", t: "C", from: "Sam <sam@home.test>", to: "no-reply@shop.test", h: 10 }),
    mail({ id: "s4", t: "D", from: "Sam <sam@home.test>", to: "Di <di@work.test>", h: 50 }),
  ];
  const queries: string[] = [];
  setConnectorTools([{ name: "GMAIL_FETCH_EMAILS", description: "", risk: "read", service: "gmail", input_schema: { type: "object" }, run: (i: any) => {
    queries.push(i.query);
    // Bo answered in the thread, which was then filed; Di in a mail of her own.
    return JSON.stringify({ messages: /^in:sent/.test(i.query) ? sent : /^from:/.test(i.query) ? [mail({ id: "r1", t: "B", from: "Bo <bo@work.test>", to: "sam@home.test", h: 5 }), mail({ id: "r2", t: "Z", from: "Di <di@work.test>", to: "sam@home.test", h: 6 })] : [] });
  } } as any]);
  const { rows, missed } = await conv.lastWords(21, now);
  assert.deepEqual(missed, []);
  assert.deepEqual(rows.map((r) => [r.key, r.mine, r.who]), [["email:A", true, "Finch, Ada and 1 other"]]);
  assert.match(rows[0].preview, /Which day suits\?$/, "without the older mail quoted under it");
  assert.match(queries.at(-1)!, /^from:\(ada@orchard\.test OR cy@orchard\.test OR bo@work\.test OR di@work\.test\) -in:spam/);
  assert.deepEqual([conv.placeOf("email:A"), conv.placeOf("email:mac-c1-AAAA"), conv.placeOf("texts:Ada")], ["email", "the Mail app", "texts"]);
  // Both halves come from the one reading.
  await needsReply(14, now);
  assert.equal(get("SELECT open FROM owed WHERE key = 'email:A'")!.open, 1);
});

test("a follow-up is offered once, in the daytime of a working day, with a draft; and a thread nobody answered can still be followed up", async () => {
  // A Monday to Friday a little ahead, so that the days below are what they are called.
  let day = dayPlus(today(), 7);
  while (new Date(`${day}T12:00:00Z`).getUTCDay() !== 4 || ![0, 1, 2, 3].every((n) => days.isWorkday(dayPlus(day, -n)))) day = dayPlus(day, 1);
  const at = momentOn(day, "10:00");
  const thread = { messageId: "s1", threadId: "A", sender: "Sam <sam@home.test>", to: "Ada Finch <ada@orchard.test>, cy@orchard.test", subject: "Hall", labelIds: ["SENT"], messageTimestamp: new Date(at - 3 * DAY).toISOString(), messageText: "Which day suits?" };
  const tool = (name: string, fn: (i: any) => string) => ({ name, description: "", risk: name.includes("REPLY") ? "redline" : "read", service: "gmail", input_schema: { type: "object" }, run: fn }) as any;
  const sent: any[] = [];
  setConnectorTools([tool("GMAIL_FETCH_MESSAGE_BY_THREAD_ID", () => JSON.stringify({ messages: [thread] })), tool("GMAIL_REPLY_TO_THREAD", (i) => (sent.push(i), "sent"))]);
  w.refreshOwed({ rows: [row({ key: "email:A", where: "email", at: at - 3 * DAY, preview: "Hall: Which day suits?" })], read: ["texts", "WhatsApp", "email"] }, at);
  answers = ["1 YES | a day for the hall | none | none"];
  await w.judgeOwed(at);
  assert.equal(w.waitsNow(at)[0].nudge, day);
  // While its to-do is handed over, following up is that work's to decide.
  const item = createTodo("Hall");
  run("UPDATE owed SET item = ?", item);
  run("INSERT INTO jobs (item_id, status, created_at, touched_at) VALUES (?, 'paused', 0, 0)", item);
  assert.equal(w.waitsNow(at)[0].nudge, undefined);
  run("DELETE FROM jobs");
  assert.equal(await w.offerNudges(momentOn(day, "07:00")), 0, "not before nine");
  assert.equal(await w.offerNudges(at - DAY), 0, "not a day early");
  main = [{ tool: "reply_draft", input: { key: "email:A", text: "Hi Ada, does either day suit for the hall?" } }, { say: "Ada hasn't answered about the hall. A follow-up is on your board." }];
  assert.equal(await w.offerNudges(at), 1);
  assert.match(asked.at(-1)!, /waiting_on key=[\s\S]*Which day suits\?[\s\S]*Send nothing and raise no card/);
  assert.equal(told.at(-1), "Ada hasn't answered about the hall. A follow-up is on your board.");
  assert.equal(draftOf("email:A")!.text, "Hi Ada, does either day suit for the hall?");
  assert.equal(await w.offerNudges(at + 3600_000), 0, "once");

  // On the board it opens like any conversation, addressed to whoever was written to.
  board.setBoardReplies([]);
  const s = await board.boardState(at, { rows: [], missed: [] });
  assert.deepEqual(s.owed.map((o: any) => [o.k, o.what, o.over, o.draft?.st]), [["email:A", "a day for the hall", true, "ready"]]);
  const t: any = await board.threadFor("email:A", at);
  assert.deepEqual([t.to, t.people.map((p: any) => p.a)], ["Ada Finch, ada@orchard.test", ["ada@orchard.test", "cy@orchard.test"]]);
  // Dropped, and taken back.
  const u = board.applyBoardAction({ a: "owed_drop", k: "email:A" }, at);
  assert.equal(w.waitsNow(at).length, 0);
  board.applyBoardAction({ a: "undo", token: u.undo });
  assert.equal(w.waitsNow(at).length, 1);
  assert.equal(all("SELECT id FROM settled").length, 0);
  assert.equal(sent.length, 0, "nothing goes by itself");
});
