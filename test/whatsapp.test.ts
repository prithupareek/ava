import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { tempDir } from "./helpers";

// The assistant's own picture of WhatsApp, read from a stand-in for the helper's message store.
const dir = tempDir("assistant-whatsapp-");
Object.assign(process.env, {
  // Never the owner's real keys, apps or connected services: tests reach nothing outside.
  COMPOSIO_API_KEY: "",
  MAC_APPS: "",
  MCP_CONFIG: path.join(dir, "mcp.json"),
  CLAUDE_MEMORY: "off",
  FILE_FOLDERS: "",
  OWNER_EMAIL: "",
  DATA_DIR: dir,
  TIMEZONE: "America/Los_Angeles",
  OWNER_NAME: "Robin Vale",
});
fs.writeFileSync(path.join(dir, "mcp.json"), "{}");

const store = path.join(dir, "store");
fs.mkdirSync(store);
const db = new DatabaseSync(path.join(store, "messages.db"));
db.exec(`
  CREATE TABLE chats (jid TEXT PRIMARY KEY, name TEXT, last_message_time TIMESTAMP);
  CREATE TABLE messages (id TEXT, chat_jid TEXT, sender TEXT, content TEXT, timestamp TIMESTAMP, is_from_me BOOLEAN, media_type TEXT, filename TEXT, url TEXT, media_key BLOB, file_sha256 BLOB, file_enc_sha256 BLOB, file_length INTEGER, PRIMARY KEY (id, chat_jid));
  CREATE TABLE people (id TEXT PRIMARY KEY, phone TEXT, name TEXT, push_name TEXT, updated TIMESTAMP);
`);
const now = Date.now();
const stamp = (minutesAgo: number) => {
  const d = new Date(now - minutesAgo * 60_000 - 8 * 3600_000);
  return `${d.toISOString().slice(0, 19).replace("T", " ")}-08:00`;
};
let n = 0;
const chat = (jid: string, name: string) => db.prepare("INSERT OR REPLACE INTO chats VALUES (?, ?, ?)").run(jid, name, stamp(0));
const say = (jid: string, sender: string, text: string, minutesAgo: number, mine = false, media = "", file = "") =>
  db.prepare("INSERT INTO messages (id, chat_jid, sender, content, timestamp, is_from_me, media_type, filename) VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(`m${++n}`, jid, sender, text, stamp(minutesAgo), mine ? 1 : 0, media, file);
const touch = () => fs.utimesSync(path.join(store, "messages.db"), new Date(), new Date(Date.now() + ++n * 1000));

// One person under both ids: old history by phone number, everything recent under the hidden id.
chat("13035550101@s.whatsapp.net", "Dana Okafor");
chat("990000000000001@lid", "990000000000001");
db.prepare("INSERT INTO people VALUES (?, ?, ?, ?, ?)").run("990000000000001@lid", "13035550101", "Dana Okafor", "D", stamp(0));
db.prepare("INSERT INTO people VALUES (?, ?, ?, ?, ?)").run("13035550101@s.whatsapp.net", "13035550101", "Dana Okafor", "D", stamp(0));
say("13035550101@s.whatsapp.net", "13035550101", "See you at the old place", 5000);
say("13035550101@s.whatsapp.net", "19995550000", "Can you do Thursday at six?", 300, true);
say("990000000000001@lid", "990000000000001", "Thursday at six works", 200);
// Someone nobody has a name for, who calls themselves something.
chat("990000000000002@lid", "990000000000002");
db.prepare("INSERT INTO people VALUES (?, ?, ?, ?, ?)").run("990000000000002@lid", "", "", "Totally Your Bank", stamp(0));
say("990000000000002@lid", "990000000000002", "Urgent: confirm your account", 100);
// A hidden id the helper knows nothing about.
chat("990000000000003@lid", "990000000000003");
say("990000000000003@lid", "990000000000003", "hello?", 90);
// A group, with senders written all three ways the helper writes them.
chat("120363000000000001@g.us", "Dinner Thursday");
say("120363000000000001@g.us", "990000000000001", "Who is bringing wine", 80);
say("120363000000000001@g.us", "19995550000", "I can", 70, true);
say("120363000000000001@g.us", "990000000000004@lid", "Robin, can you also book the table?", 60);
say("120363000000000001@g.us", "13035550101@s.whatsapp.net", "the menu", 50, false, "document", "menu final.pdf");
// A person the owner answered last: nothing is waiting there.
chat("13035550202@s.whatsapp.net", "Lee Marsh");
db.prepare("INSERT INTO people VALUES (?, ?, ?, ?, ?)").run("13035550202@s.whatsapp.net", "13035550202", "Lee Marsh", "", stamp(0));
say("13035550202@s.whatsapp.net", "13035550202", "Thanks for yesterday", 400);
say("13035550202@s.whatsapp.net", "19995550000", "Any time", 390, true);

test("WhatsApp: one conversation per person whichever id a message came under, and a name only from code", async () => {
  const wa = await import("../src/whatsapp");
  wa.setWhatsAppStore(store);
  assert.equal(wa.whatsappOn(), true);

  // Both ids are one conversation, named from the helper's record of who the hidden id is.
  const dana = wa.waFind("dana");
  assert.equal(dana.length, 1);
  assert.deepEqual(dana[0].jids.sort(), ["13035550101@s.whatsapp.net", "990000000000001@lid"]);
  const read = wa.waRead(dana[0]);
  assert.match(read, /^Dana Okafor\. To write here, the recipient is 990000000000001@lid\n/);
  assert.match(read, /You: Can you do Thursday at six\?\n.*Them: Thursday at six works$/);
  // The same conversation, found by either id or by the phone number.
  assert.equal(wa.waChatFor("13035550101@s.whatsapp.net")!.key, dana[0].key);
  assert.equal(wa.waChatFor("990000000000001@lid")!.key, dana[0].key);
  assert.equal(wa.waFind("+1 (303) 555-0101")[0].key, dana[0].key);
  assert.equal(wa.waWho("13035550101@s.whatsapp.net"), "Dana Okafor");
  assert.equal(wa.waWho("120363000000000001@g.us"), 'the group "Dinner Thursday"');

  // A reply that arrived under the other id is seen by a wait set on the first.
  const replies = wa.waRepliesSince("13035550101@s.whatsapp.net", now - 250 * 60_000)!;
  assert.equal(replies.lines.length, 1);
  assert.match(replies.lines[0], /Thursday at six works/);

  // A whole word of a name, never a piece of one: "Dan" is not Dana, "Mar" is not Marsh.
  assert.equal(wa.waFind("dan").length, 0);
  assert.equal(wa.waFind("mar").length, 0);
  assert.equal(wa.waFind("marsh")[0].name, "Lee Marsh");

  // A name someone chose for themselves is said to be that, and a number nobody knows is not given a name at all.
  assert.match(wa.waWho("990000000000002@lid")!, /^Totally Your Bank \(the name they gave themselves; not in your contacts\)$/);
  assert.match(wa.waWho("990000000000003@lid")!, /^someone not in your contacts \(WhatsApp id ending 0003\)$/);

  // In a group every sender is a person by name, however the helper wrote the id.
  const group = wa.waRead(wa.waFind("dinner thursday")[0]);
  assert.match(group, /^Group "Dinner Thursday"/);
  assert.match(group, /Dana Okafor: Who is bringing wine/);
  assert.match(group, /You: I can/);
  assert.match(group, /someone not in your contacts \(WhatsApp id ending 0004\): Robin, can you also book the table\?/);
  assert.match(group, /Dana Okafor: \[document: menu final\.pdf, message id m\d+\] the menu/);
  assert.doesNotMatch(group, /99000000000000[14](?!@)/, "no bare digits are handed over in place of a name");
});

test("WhatsApp: who is waiting on the owner, what is new, and searching by who wrote it", async () => {
  const wa = await import("../src/whatsapp");
  const waiting = wa.waUnanswered(14, now);
  const who = waiting.map((u) => u.who);
  // The last word is theirs: Dana (under the other id), the two unknowns; and in the group, the message that names the owner.
  assert.ok(who.includes("Dana Okafor"));
  assert.ok(who.some((w) => /in the group "Dinner Thursday"$/.test(w)));
  assert.ok(!who.includes("Lee Marsh"), "a chat the owner answered last is not waiting");
  const group = waiting.find((u) => u.group)!;
  assert.match(group.preview, /can you also book the table/);
  // And the other way round: Lee was written to last. Dana answered under her other id, so nobody waits on her.
  const mine = wa.waUnreplied(14, now);
  assert.ok(mine.some((u) => u.who === "Lee Marsh") && !mine.some((u) => u.who === "Dana Okafor"));

  // What is new comes conversation by conversation, with what came just before.
  const fresh = wa.waSince(now - 250 * 60_000);
  assert.match(fresh, /Dana Okafor\n  earlier:\n.*\n.*Can you do Thursday at six\?\n  new:\n.*Them: Thursday at six works/);
  assert.doesNotMatch(fresh, /Lee Marsh/);

  // Everything one person wrote, wherever they wrote it; and words in a message.
  const byDana = wa.waSearch({ from: "Dana Okafor" });
  assert.match(byDana, /Group "Dinner Thursday".*Who is bringing wine/);
  assert.match(byDana, /Dana Okafor \[.*Them: Thursday at six works/);
  assert.doesNotMatch(byDana, /Can you do Thursday/, "the owner's own messages are not hers");
  assert.match(wa.waSearch({ text: "book the table" }), /Robin, can you also book the table/);
  assert.match(wa.waSearch({ from: "Nobody Here" }), /^Nobody called "Nobody Here"/);

  // An edit changes the words of a message already read: it is noticed and said.
  db.prepare("UPDATE messages SET content = ? WHERE content = ?").run("Thursday at SEVEN works (edited)", "Thursday at six works");
  touch();
  assert.match(wa.waSince(now - 10 * 60_000), /1 earlier message was edited or deleted since then, in: Dana Okafor\./);
  assert.match(wa.waRead(wa.waFind("dana okafor")[0]), /Thursday at SEVEN works \(edited\)/);

  // The tools on top of it.
  const { whatsappTools } = await import("../src/tools/whatsapp");
  const tool = (name: string) => whatsappTools.find((t) => t.name === name)!;
  const ctx: any = { channel: "cli", unattended: false, turn: 1, agent: "main", label: "test", tainted: false };
  assert.match(String(await tool("whatsapp_chat").run({ who: "Dana" }, ctx)), /^Dana Okafor\./);
  assert.match(String(await tool("whatsapp_chat").run({ who: "Zed" }, ctx)), /^No WhatsApp conversation with a person or group called "Zed"/);
  assert.match(String(await tool("whatsapp_new").run({}, ctx)), /The last word is not theirs in \d+ conversations/);
  assert.equal(tool("whatsapp_chat").risk, "read");
});
