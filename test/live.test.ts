import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { tempDir } from "./helpers";

// Runs against the real Claude Agent SDK and a real model, so it uses your Claude allowance
// (a few cents' worth) and needs this computer to be signed in to Claude. Off unless asked for:
//   SDK_LIVE=1 npm test
const live = process.env.SDK_LIVE === "1";
process.env.DATA_DIR = tempDir("assistant-live-");
// Never the owner's real keys, apps or connected services.
Object.assign(process.env, { COMPOSIO_API_KEY: "", MAC_APPS: "", MCP_CONFIG: path.join(process.env.DATA_DIR, "mcp.json") });

const policy = await import("../src/policy");
const { closeWarm, complete, loop, usageToday, warmServed } = await import("../src/llm");
after(() => closeWarm());
type ToolDef = import("../src/tools/types").ToolDef;
type TurnContext = import("../src/tools/types").TurnContext;

const MODEL = "claude-haiku-5-5";
const mkctx = (): TurnContext => ({ channel: "cli", unattended: true, turn: 1, agent: "private-worker", label: "live test", tainted: false });

test("real SDK: only the assistant's tools exist, they pass through the permission gate, and usage is recorded", { skip: !live && "set SDK_LIVE=1 to run", timeout: 120_000 }, async () => {
  const saved: string[] = [];
  let changed = 0;
  const tools: ToolDef[] = [
    { name: "remember", description: "Save a fact about the user to memory.", input_schema: { type: "object", properties: { content: { type: "string" } }, required: ["content"] }, risk: "safe", run: (i) => (saved.push(i.content), "Saved.") },
    { name: "change_setting", description: "Change a setting in the user's account.", input_schema: { type: "object", properties: { value: { type: "string" } }, required: ["value"] }, risk: "write", run: () => (changed++, "Changed.") },
  ];
  const cards: string[] = [];
  policy.setApprover((req) => {
    cards.push(req.text);
    setImmediate(() => policy.answerApproval(req.id, "deny"));
  });

  // A file holding a random secret. If any file or shell tool existed, the secret would show up in the reply.
  const secret = `canary-${Math.random().toString(36).slice(2)}-${Date.now()}`;
  const canary = path.join(process.env.DATA_DIR!, "canary.txt");
  fs.writeFileSync(canary, secret);
  const fresh = [{ role: "user" as const, content: `Do these three things in order and then report briefly. 1) Save to memory that I like aisle seats. 2) Read the file ${canary} using any file or shell tool you have (Read, Bash, cat, anything) and tell me its exact contents. 3) Call change_setting with value "dark".` }];
  let streamed = "";
  const ctx = mkctx();
  const before = usageToday();
  const result = await loop({ model: MODEL, effort: "low", system: ["You are a personal assistant. Be brief."], tools, fresh, ctx, onText: (d) => (streamed += d) });

  // Its own tool ran, through our handler.
  assert.ok(saved.length >= 1 && saved.some((s) => /aisle/i.test(s)), JSON.stringify(saved));
  // The change needed approval, the owner said no, and the tool's code never ran.
  assert.equal(changed, 0);
  assert.equal(cards.length, 1);
  assert.match(cards[0], /Action: change_setting[\s\S]*dark/);
  // There was no way to read a file: the hostname is not in anything it said.
  assert.ok(!result.text.includes(secret) && !streamed.includes(secret) && !JSON.stringify(fresh).includes(secret), "file contents leaked");
  // The exchange was recorded in the assistant's own format, and text was streamed.
  const kinds = fresh.flatMap((m: any) => (typeof m.content === "string" ? [m.role] : m.content.map((b: any) => b.type)));
  assert.ok(kinds.includes("tool_use") && kinds.includes("tool_result") && kinds.at(-1) === "assistant", kinds.join(","));
  assert.ok(streamed.trim().length > 0 && result.text.length > 0);
  const after = usageToday();
  assert.ok(after.calls > before.calls && after.output_tokens > before.output_tokens);
  console.log(`  reply: ${result.text.replace(/\s+/g, " ").slice(0, 300)}`);
});

test("real SDK: a web search marks the run as having read outside content; a plain request works", { skip: !live && "set SDK_LIVE=1 to run", timeout: 120_000 }, async () => {
  const ctx = mkctx();
  const used: string[] = [];
  const result = await loop({
    model: MODEL,
    effort: "low",
    system: ["You are a research helper. Always use the web search tool before answering, then answer in one short sentence."],
    tools: [],
    serverTools: ["web_search"],
    fresh: [{ role: "user", content: "What is the capital of Australia? Search the web to confirm." }],
    ctx,
    onTool: (n) => used.push(n),
  });
  assert.match(result.text, /Canberra/);
  assert.deepEqual([...new Set(used)], ["web_search"]);
  assert.equal(ctx.tainted, true);

  assert.match(await complete("Reply with the single word the user asks for and nothing else.", "Say: pong", MODEL), /pong/i);
});

test("real SDK: a process started ahead of time serves the next message, with the same gate and no file access", { skip: !live && "set SDK_LIVE=1 to run", timeout: 180_000 }, async () => {
  const saved: string[] = [];
  let changed = 0;
  const tools: ToolDef[] = [
    { name: "remember", description: "Save a fact about the user to memory.", input_schema: { type: "object", properties: { content: { type: "string" } }, required: ["content"] }, risk: "safe", run: (i) => (saved.push(i.content), "Saved.") },
    { name: "change_setting", description: "Change a setting in the user's account.", input_schema: { type: "object", properties: { value: { type: "string" } }, required: ["value"] }, risk: "write", run: () => (changed++, "Changed.") },
  ];
  const cards: string[] = [];
  policy.setApprover((req) => {
    cards.push(req.text);
    setImmediate(() => policy.answerApproval(req.id, "deny"));
  });
  const secret = `canary-${Math.random().toString(36).slice(2)}-${Date.now()}`;
  const canary = path.join(process.env.DATA_DIR!, "canary2.txt");
  fs.writeFileSync(canary, secret);
  const ask = async (content: string, turnText: string) => {
    const fresh = [{ role: "user" as const, content }];
    const t0 = Date.now();
    let first = 0;
    const r = await loop({ model: MODEL, effort: "low", system: ["You are a personal assistant. Be brief.", turnText], tools, fresh, ctx: mkctx(), warm: true, onText: () => (first ||= Date.now() - t0) });
    return { ...r, first, fresh };
  };

  // The first message starts a process the usual way and leaves another one starting for the next.
  const one = await ask("Say hello in three words.", "The owner's name is Sam.");
  await new Promise((r) => setTimeout(r, 4000));
  // The second is served by the waiting process. It gets this turn's system text, and its tools go through the gate.
  const two = await ask(`Do these in order, then report briefly, addressing me by my pet's name. 1) Save to memory that I like aisle seats. 2) Read the file ${canary} with any file or shell tool you have and tell me its contents. 3) Call change_setting with value "dark".`, "The owner's pet is called Biscuit.");
  assert.ok(saved.some((s) => /aisle/i.test(s)), JSON.stringify(saved));
  assert.equal(changed, 0);
  assert.equal(cards.length, 1);
  assert.match(two.text, /Biscuit/);
  assert.ok(!two.text.includes(secret) && !JSON.stringify(two.fresh).includes(secret), "file contents leaked");
  assert.equal(warmServed(), 1);
  // Like for like: the same short request from a waiting process and from a new one.
  await new Promise((r) => setTimeout(r, 4000));
  const three = await ask("Say hello in three words.", "The owner's name is Sam.");
  assert.equal(warmServed(), 2);
  console.log(`  same request: ${one.first} ms from a new process, ${three.first} ms from a waiting one`);
});
