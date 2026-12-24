// A door between this assistant and the owner's other Claude apps (the Claude desktop app,
// Claude Code). Those apps start this program themselves, as an MCP server, once the owner
// has added it to them (npm run share-setup). Through it another Claude can:
//
//   read    what the assistant knows about the owner (memories), their projects, the people
//           file, notes and lists
//   pass on things for the assistant: facts to remember, a note, a list item, a bug or wish
//
// It never exposes conversation history, messages, email, the personal details kept for
// forms, or anything that sends. And nothing passed in is trusted: facts offered for memory
// wait for the owner's approval, and notes and list items are marked as coming from outside,
// exactly as if they had arrived in an email. A Claude session that has been misled by a web
// page cannot use this door to plant instructions in the assistant.
//
// Everything printed must go to stderr: stdout carries the protocol.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { config, formatTime } from "./config";
import { all, get, run } from "./db";
import { logFeedback } from "./feedback";
import { TODO_LISTS, createTodo, nextInProject } from "./todo";

console.log = (...a: unknown[]) => console.error(...a);
// The clock the owner is on, as the assistant last wrote it down (see zone.ts).
{
  const zone = get("SELECT value FROM kv WHERE key = 'zone'")?.value;
  if (zone) config.timezone = String(zone);
}

const text = (v: unknown) => String(v ?? "").trim();
// Written out here, not imported: the assistant's own modules do things when loaded (start
// connections, mark unfinished tasks as interrupted) that must only ever happen in its own process.
const projectBody = (id: number) => {
  const p = get("SELECT * FROM projects WHERE id = ?", id)!;
  const log = all("SELECT at, entry FROM project_log WHERE project_id = ? ORDER BY id DESC LIMIT 40", id);
  return [`Goal: ${p.goal}`, `Status: ${p.status}${nextInProject(id) ? `\nNext: ${nextInProject(id)}` : ""}`, p.notes ? `Where it stands:\n${p.notes}` : "", log.length ? `Log:\n${log.map((l) => `- ${formatTime(l.at)}: ${l.entry}`).join("\n")}` : ""].filter(Boolean).join("\n\n");
};
const like = (query: string) => {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  return (s: unknown) => words.every((w) => String(s ?? "").toLowerCase().includes(w));
};
const from = (args: any) => text(args?.from_app).slice(0, 40) || "another Claude app";

interface Tool {
  name: string;
  description: string;
  properties: Record<string, unknown>;
  required?: string[];
  run: (args: any) => string;
}

const name = config.assistantName;
const tools: Tool[] = [
  {
    name: "what_assistant_knows",
    description: `What ${name}, the user's personal assistant, has saved about them: preferences, routines, people, work, travel. Optionally only entries containing some words. Read this before asking the user something ${name} may already know.`,
    properties: { query: { type: "string", description: "Words every returned entry must contain. Omit for everything." } },
    run: (a) => {
      const rows = all("SELECT category, content FROM memories ORDER BY category, id").filter((r) => !text(a?.query) || like(text(a.query))(`${r.category} ${r.content}`));
      return rows.map((r) => `(${r.category}) ${r.content}`).join("\n") || "Nothing saved matches that.";
    },
  },
  {
    name: "projects",
    description: `The user's projects as ${name} tracks them: goal, where each stands, the next step, and a log. With an id, one project in full; without, the list.`,
    properties: { id: { type: "integer" } },
    run: (a) => {
      if (a?.id) {
        const p = get("SELECT name FROM projects WHERE id = ?", Number(a.id));
        return p ? `# ${p.name}\n\n${projectBody(Number(a.id))}` : `There is no project ${a.id}.`;
      }
      return all("SELECT id, name, goal, status, updated_at FROM projects ORDER BY status = 'active' DESC, updated_at DESC").map((p) => `[${p.id}] ${p.name} (${p.status}, updated ${formatTime(p.updated_at)}): ${p.goal}${nextInProject(Number(p.id)) ? ` Next: ${nextInProject(Number(p.id))}` : ""}`).join("\n") || "No projects yet.";
    },
  },
  {
    name: "people",
    description: `Who is who in the user's life, from ${name}'s people file: relation, other names, how they are usually reached, notes. Optionally only people matching some words.`,
    properties: { query: { type: "string" } },
    run: (a) => {
      const rows = all("SELECT * FROM people ORDER BY name").filter((p) => !text(a?.query) || like(text(a.query).replace(/^my\s+/i, ""))(`${p.name} ${p.aliases} ${p.relation} ${p.notes}`));
      return rows.map((p) => [`${p.name}${p.relation ? `: ${p.relation}` : ""}`, p.aliases && `  also called: ${p.aliases}`, p.reach && `  reach: ${p.reach}`, p.birthday && `  birthday: ${p.birthday}`, p.notes && `  ${String(p.notes).replace(/\n/g, "\n  ")}`].filter(Boolean).join("\n")).join("\n\n") || "Nobody matches that.";
    },
  },
  {
    name: "notes_and_lists",
    description: `The user's notes and lists kept by ${name}. With query, notes containing those words in full; without, note titles and the open items on each list.`,
    properties: { query: { type: "string" } },
    run: (a) => {
      const q = text(a?.query);
      if (q) {
        const hits = all("SELECT id, title, body, updated_at FROM notes ORDER BY updated_at DESC").filter((n) => like(q)(`${n.title} ${n.body}`)).slice(0, 8);
        return hits.map((n) => `## ${n.title} (${formatTime(n.updated_at)})\n${String(n.body).slice(0, 6000)}`).join("\n\n") || "No notes match that.";
      }
      const notes = all("SELECT title, updated_at FROM notes ORDER BY updated_at DESC LIMIT 40").map((n) => `- ${n.title} (${formatTime(n.updated_at)})`);
      const lists = all("SELECT list, text FROM list_items WHERE done = 0 ORDER BY list, id");
      const byList = new Map<string, string[]>();
      for (const l of lists) byList.set(l.list, [...(byList.get(l.list) ?? []), l.text]);
      return `Notes:\n${notes.join("\n") || "(none)"}\n\nLists:\n${[...byList].map(([k, v]) => `${k}:\n${v.map((t) => `  - ${t}`).join("\n")}`).join("\n") || "(none)"}`;
    },
  },
  {
    name: "share_facts_with_assistant",
    description: `Offer ${name} facts about the user to remember (their preferences, people, routines, work), for example when the user asks you to share what you know about them with ${name}. Each fact must stand on its own as one sentence. They are not saved straight away: ${name} asks the user to approve them.`,
    properties: { facts: { type: "array", items: { type: "string" } }, from_app: { type: "string", description: "Which app you are, e.g. Claude desktop." } },
    required: ["facts"],
    run: (a) => {
      const facts = (Array.isArray(a?.facts) ? a.facts : []).map(text).filter((f: string) => f.length > 3 && f.length < 600).slice(0, 60);
      if (!facts.length) return "Give at least one fact, each as a sentence.";
      const now = Date.now();
      for (const f of facts) run("INSERT INTO shared_inbox (kind, content, source, at) VALUES ('fact', ?, ?, ?)", f, from(a), now);
      return `${facts.length} fact(s) passed to ${name}. She will ask the user to approve them before saving; nothing is saved yet.`;
    },
  },
  {
    name: "leave_note_for_assistant",
    description: `Leave a note in ${name}'s notes (a summary of work done here, a decision, a document's key points) so she can find it later, or add an item to one of the user's lists. Use when the user asks you to pass something to ${name} or to save it where she can see it.`,
    properties: { title: { type: "string" }, body: { type: "string" }, list: { type: "string", description: "Instead of a note: add `title` as an item on this list." }, from_app: { type: "string" } },
    required: ["title"],
    run: (a) => {
      const title = text(a?.title).slice(0, 200);
      if (!title) return "A title is needed.";
      const now = Date.now();
      // Marked as outside content: reading it later counts as reading something written elsewhere.
      if (text(a?.list)) {
        const list = text(a.list).toLowerCase().replace(/[^a-z0-9 -]+/g, "").trim().slice(0, 40);
        if (!list) return "The list name must be a few plain words.";
        // On a to-do list it is a to-do, with a day to check; on any other, a line of a checklist.
        if (TODO_LISTS.test(list)) createTodo(title, { outside: true, from: `from ${from(a)}`, now });
        else run("INSERT INTO list_items (list, text, created_at, outside) VALUES (?, ?, ?, 1)", list, title, now);
        return `Added to the "${list}" list.`;
      }
      const r = run("INSERT INTO notes (title, body, created_at, updated_at, outside) VALUES (?, ?, ?, ?, 1)", `${title} (from ${from(a)})`, text(a?.body).slice(0, 60_000), now, now);
      return `Saved as note ${r.lastInsertRowid} in ${name}'s notes.`;
    },
  },
  {
    name: "report_to_assistant_engineer",
    description: `Log a bug or a wish about ${name} herself, for whoever maintains her. Use when the user mentions something ${name} got wrong or should be able to do.`,
    properties: { kind: { type: "string", enum: ["bug", "idea"] }, summary: { type: "string" }, from_app: { type: "string" } },
    required: ["kind", "summary"],
    run: (a) => {
      if (a?.kind !== "bug" && a?.kind !== "idea") return 'kind must be "bug" or "idea".';
      const id = logFeedback(a.kind, text(a.summary), { channel: from(a), outside: true });
      return `Logged as ${a.kind} [${id}].`;
    },
  },
];

const server = new McpServer({ name: `${name.toLowerCase()}-assistant`, version: "1.0.0" });
server.server.registerCapabilities({ tools: {} });
server.server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: tools.map((t) => ({ name: t.name, description: t.description, inputSchema: { type: "object" as const, properties: t.properties, required: t.required ?? [] } })),
}));
server.server.setRequestHandler(CallToolRequestSchema, async (call) => {
  const tool = tools.find((t) => t.name === call.params.name);
  if (!tool) return { content: [{ type: "text" as const, text: "No such tool." }], isError: true };
  try {
    return { content: [{ type: "text" as const, text: tool.run(call.params.arguments ?? {}) }] };
  } catch (e) {
    return { content: [{ type: "text" as const, text: `That did not work: ${(e as Error).message}` }], isError: true };
  }
});
await server.connect(new StdioServerTransport());
