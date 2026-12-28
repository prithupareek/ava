import { waFind, waRead, waSearch, whatsappOn } from "../whatsapp";
import { formatTime, localStamp } from "../config";
import { connectorTools } from "../connectors";
import { historyTools } from "../context";
import { all, get, run } from "../db";
import { refreshPage, setProjectPage } from "../documents";
import { googleEnabled, googleTools } from "./google";
import { macTools, on, photoHint } from "./mac";
import { mailLine, missedLine, readMail } from "../mailbox";
import { nearlyTheSameName } from "../names";
import { isDay, projectNamed } from "../todo";
import { lookUp } from "./index";
import { plainWords } from "./schedule";
import { WHATSAPP_MESSAGES } from "./brief";
import { ToolDef, ToolError, TurnContext, firstLine, requireString, systemCtx } from "./types";

/**
 * The longer threads of the owner's life: projects that run for weeks, and the people in it.
 *
 * A project is a goal that outlives a conversation ("hire a spring trip"), with a state:
 * where it stands, what happens next, and a log of what has been done. Active projects are
 * shown to the assistant on every turn, so it can connect a passing remark to the project it
 * belongs to and keep the state current.
 *
 * The people file is who is who: how they are related to the owner, how the two of them
 * usually talk, and anything worth remembering about them. It is what lets "my trainer" or a
 * half-heard name on a call resolve to a person.
 */

const mark = (ctx: TurnContext) => (ctx.tainted ? 1 : 0);

/** The next to-do of a project, by its due day: what stands in for a "next step", so there is one place it is written. Words from outside are not shown here. */
const nextOf = (project: number) => {
  const t = get("SELECT text, due, outside FROM list_items WHERE project_id = ? AND done = 0 ORDER BY due IS NULL, due, id LIMIT 1", project);
  const n = Number(get("SELECT COUNT(*) AS n FROM list_items WHERE project_id = ? AND done = 0", project)?.n ?? 0);
  return t ? ` ${n} open to-do${n === 1 ? "" : "s"}${t.outside ? "" : `, next: ${String(t.text).slice(0, 120)}${t.due ? ` (due ${t.due})` : ""}`}.` : "";
};

/** Active projects, for the top of every turn. */
export function projectsBlock(): string {
  const rows = all("SELECT id, name, goal, next_step, outside FROM projects WHERE status = 'active' ORDER BY updated_at DESC LIMIT 12");
  // This text is read as the assistant's own knowledge on every turn. A project touched while
  // outside content was in play is listed by its number only: even its name may be words someone
  // else chose. All of it is read on request, as outside content.
  return rows.length ? rows.map((p) => (p.outside ? `[${p.id}] (saved from outside content; open it with project_view)` : `[${p.id}] ${p.name}: ${p.goal}${nextOf(Number(p.id))}`)).join("\n") : "(none)";
}

/** The people file, one line each, for the top of every turn. */
/**
 * Someone saved while outside content was in play is still shown by name when the name is plainly
 * just a name (a few words of letters, nothing shouted): without it "Aaron" could never be matched
 * to the person it means. Anything else stays a number until it is looked up.
 */
const plainName = (name: unknown) => {
  const n = String(name ?? "").trim();
  return n.length <= 40 && /^[\p{L}][\p{L} .'-]*$/u.test(n) && n.split(/\s+/).length <= 4 && !/\b\p{Lu}{4,}\b/u.test(n) ? `${n} ` : "";
};

export function peopleBlock(): string {
  const rows = all("SELECT id, name, relation, aliases, outside FROM people ORDER BY updated_at DESC LIMIT 60");
  // The same holds here: someone saved while outside content was in play is a number until looked up.
  return rows.length ? rows.map((p) => (p.outside ? `[${p.id}] ${plainName(p.name)}(saved from outside content; open it with person_find)` : `${p.name}${p.aliases ? ` (also: ${String(p.aliases).slice(0, 80)})` : ""}${p.relation ? `: ${String(p.relation).slice(0, 80)}` : ""}`)).join("\n") : "(nobody yet)";
}

export function projectBody(id: number): string | undefined {
  const p = get("SELECT * FROM projects WHERE id = ?", id);
  if (!p) return undefined;
  const log = all("SELECT at, entry FROM project_log WHERE project_id = ? ORDER BY id DESC LIMIT 40", id);
  const todos = all("SELECT id, text, due, due_why FROM list_items WHERE project_id = ? AND done = 0 ORDER BY due IS NULL, due, id LIMIT 60", id);
  return [`**Goal:** ${p.goal}`, `**Status:** ${p.status}${p.target ? `, to be finished by ${p.target}` : ""}`, p.people ? `**With:** ${p.people}` : "", todos.length ? `## To do\n\n${todos.map((t) => `- [ ] ${t.text}${t.due ? ` (due ${t.due}${t.due_why ? ", a guess" : ""})` : ""}`).join("\n")}` : "", p.notes ? `## Where it stands\n\n${p.notes}` : "", log.length ? `## Log\n\n${log.map((l) => `- ${formatTime(l.at)}: ${l.entry}`).join("\n")}` : ""].filter(Boolean).join("\n\n");
}

/** Birthdays in the people file that fall in the next few days. */
export function birthdaysSoon(now = Date.now(), days = 7): string[] {
  const out: string[] = [];
  for (const p of all("SELECT name, birthday FROM people WHERE birthday IS NOT NULL AND birthday != ''")) {
    const m = String(p.birthday).match(/(\d{4}-)?(\d{2})-(\d{2})$/);
    if (!m) continue;
    for (let d = 0; d <= days; d++) {
      const day = new Date(now + d * 24 * 3600_000);
      if (day.getMonth() + 1 === Number(m[2]) && day.getDate() === Number(m[3])) out.push(`${p.name}'s birthday is ${d === 0 ? "today" : d === 1 ? "tomorrow" : `in ${d} days`}`);
    }
  }
  return out;
}

export const lifeTools: ToolDef[] = [
  {
    name: "project_save",
    description:
      "Start a project, or update one. A project is something they are working towards over weeks (hiring someone, planning a trip, a move). What there is to do in it is its to-dos (todo_save with `project`), not its notes. Start one only when they ask for it: then set asked: true. When you think something should become one, call this without asked: it is put to them as a suggestion on their board, and nothing is started. Update one whenever something moves: pass id with whichever of notes (where it stands, as a short document; replaces the old notes), log (one line on what just happened, added to the history), people, target, status. Active projects are shown to you every turn.",
    risk: "safe",
    describe: (i) => [i.id ? `Update project [${i.id}]` : "Start a project", i.name && `Name: ${i.name}`, i.goal && `Goal: ${i.goal}`, i.status && `Status: ${i.status}`, i.log && `Log: ${i.log}`, i.notes && `Notes (replacing what is there):\n${i.notes}`].filter(Boolean).join("\n"),
    input_schema: {
      type: "object",
      properties: {
        id: { type: "integer", description: "The project to update. Omit to start a new one." },
        name: { type: "string", description: "A few words." },
        goal: { type: "string", description: "What done looks like, in a sentence." },
        notes: { type: "string", description: "The current state, as a short document in markdown. Replaces what was there." },
        asked: { type: "boolean", description: "True only when they asked for this project to be started." },
        people: { type: "string", description: "Who it is with, names separated by commas." },
        target: { type: "string", description: "The day it should be finished, YYYY-MM-DD, if there is one." },
        from_item: { type: "string", description: "For a suggestion: the key of the to-do that is really a project (item:412)." },
        log: { type: "string", description: "One line on what just happened." },
        status: { type: "string", enum: ["active", "paused", "done", "dropped"] },
      },
    },
    run(input, ctx) {
      const now = Date.now();
      let id = Number(input.id);
      if (!input.id && !(input.asked === true && !ctx.unattended && ctx.ownerWords)) {
        // Only they start a project. Anything else is a suggestion, waiting on their board for a yes or a no.
        const name = plainWords(requireString(input, "name"), 80);
        const like = projectNamed(name);
        if (like) return `They already have the project "${like.name}" [${like.id}]: use that one.`;
        if (get("SELECT 1 AS x FROM project_ideas WHERE name = ? COLLATE NOCASE", name)) return "That was already suggested to them. Do not raise it again.";
        run("INSERT INTO project_ideas (name, goal, item_id, at) VALUES (?, ?, ?, ?)", name, plainWords(String(input.goal ?? ""), 300), Number(String(input.from_item ?? "").match(/^item:(\d+)$/)?.[1] ?? 0) || null, now);
        return `Suggested on their board: "${name}". Nothing was started; they decide there, or by telling you.`;
      }
      if (!input.id) {
        id = Number(run("INSERT INTO projects (name, goal, status, notes, next_step, created_at, updated_at, outside) VALUES (?, ?, 'active', ?, ?, ?, ?, ?)", requireString(input, "name"), requireString(input, "goal"), typeof input.notes === "string" ? input.notes : "", typeof input.next_step === "string" ? input.next_step : "", now, now, mark(ctx)).lastInsertRowid);
      } else {
        const p = get("SELECT * FROM projects WHERE id = ?", id);
        if (!p) throw new ToolError(`No project with id ${input.id}.`);
        if (typeof input.people === "string") run("UPDATE projects SET people = ? WHERE id = ?", plainWords(input.people, 200), id);
        if (isDay(input.target)) run("UPDATE projects SET target = ? WHERE id = ?", input.target, id);
        const pick = (k: string) => (typeof input[k] === "string" && input[k].trim() ? input[k].trim() : p[k]);
        if (input.status && !["active", "paused", "done", "dropped"].includes(input.status)) throw new ToolError("status must be active, paused, done or dropped.");
        run("UPDATE projects SET name = ?, goal = ?, notes = ?, next_step = ?, status = ?, updated_at = ?, outside = MAX(outside, ?) WHERE id = ?", pick("name"), pick("goal"), pick("notes"), pick("next_step"), pick("status"), now, mark(ctx), id);
      }
      if (typeof input.log === "string" && input.log.trim()) run("INSERT INTO project_log (project_id, at, entry) VALUES (?, ?, ?)", id, now, input.log.trim().slice(0, 500));
      refreshPage(`project:${id}`);
      return input.id ? `Updated project [${id}].` : `Started project [${id}]. Keep it current as things move.`;
    },
  },
  {
    name: "project_view",
    description: "Read a project in full: its goal, state, next step and log. Without an id, lists every project including paused and finished ones.",
    risk: "safe",
    input_schema: { type: "object", properties: { id: { type: "integer" } } },
    run(input, ctx) {
      if (!input.id) {
        const rows = all("SELECT id, name, status, updated_at, outside FROM projects ORDER BY status = 'active' DESC, updated_at DESC");
        if (rows.some((p) => p.outside)) ctx.outputIsOutside = true;
        return rows.map((p) => `[${p.id}] ${p.name} (${p.status}, updated ${formatTime(p.updated_at)})`).join("\n") || "No projects yet.";
      }
      const p = get("SELECT name, outside FROM projects WHERE id = ?", Number(input.id));
      if (!p) throw new ToolError(`No project with id ${input.id}.`);
      if (p.outside) ctx.outputIsOutside = true;
      return `# ${p.name}\n\n${projectBody(Number(input.id))}`;
    },
  },
  {
    name: "person_save",
    description:
      "Add someone to the people file, or update them: who they are to the user (roommate, sister, trainer, advisor, landlord), other names they go by, how the two of them usually talk (texts, WhatsApp, email and the address), their birthday, and anything worth remembering. Do this when they tell you who someone is, when you work out which contact a name refers to, or when you learn something lasting about a person. Give only the fields you are setting; the rest are kept.",
    risk: "safe",
    describe: (i) => [`Keep in the people file: ${i.name}`, i.relation && `Relation: ${i.relation}`, i.aliases && `Also called: ${i.aliases}`, i.reach && `Reached by: ${i.reach}`, i.birthday && `Birthday: ${i.birthday}`, i.note && `Note: ${i.note}`].filter(Boolean).join("\n"),
    input_schema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Their full name as it is in contacts." },
        relation: { type: "string", description: "Who they are to the user, a few words." },
        aliases: { type: "string", description: "Other names for them, comma separated: nicknames, how they are saved elsewhere, how their name gets misheard." },
        reach: { type: "string", description: "How the user usually talks to them, and the address or number if it is not in contacts." },
        birthday: { type: "string", description: "YYYY-MM-DD, or MM-DD when the year is not known." },
        note: { type: "string", description: "Something lasting about them. Added to what is already noted." },
        new_person: { type: "boolean", description: "Set only after being told this name is close to someone already in the file, when it really is a different person." },
      },
      required: ["name"],
    },
    run(input, ctx) {
      const name = requireString(input, "name");
      const now = Date.now();
      const had = get("SELECT * FROM people WHERE lower(name) = lower(?)", name);
      // A name heard on a call is often heard wrong. A new one that is a slip away from someone
      // already in the file is most likely that person: it is not saved as a second person, or as
      // the right spelling, without the assistant saying it really is someone else.
      if (!had && ctx.channel === "voice" && input.new_person !== true) {
        const near = all("SELECT name, aliases FROM people").find((p) => [String(p.name), ...String(p.aliases ?? "").split(",")].some((known) => known.trim() && nearlyTheSameName(name, known)));
        if (near) throw new ToolError(`Not added: "${name}" is very close to ${near.name}, who is already in the people file, and a name heard on a call is often heard wrong. If it is the same person, their name stays as it is: save nothing, or update ${near.name} with the heard spelling under aliases. Only if it really is someone else, call again with new_person set to true.`);
      }
      const set = (k: string) => (typeof input[k] === "string" && input[k].trim() ? input[k].trim() : (had?.[k] ?? ""));
      if (typeof input.birthday === "string" && input.birthday.trim() && !/^(\d{4}-)?\d{2}-\d{2}$/.test(input.birthday.trim())) throw new ToolError("birthday must be YYYY-MM-DD or MM-DD.");
      const notes = [had?.notes, typeof input.note === "string" && input.note.trim() ? input.note.trim() : ""].filter(Boolean).join("\n");
      if (had) run("UPDATE people SET relation = ?, aliases = ?, reach = ?, birthday = ?, notes = ?, updated_at = ?, outside = MAX(outside, ?) WHERE id = ?", set("relation"), set("aliases"), set("reach"), set("birthday"), notes, now, mark(ctx), had.id);
      else run("INSERT INTO people (name, relation, aliases, reach, birthday, notes, created_at, updated_at, outside) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)", name, set("relation"), set("aliases"), set("reach"), set("birthday"), notes, now, now, mark(ctx));
      return had ? `Updated ${name} in the people file.` : `Added ${name} to the people file.`;
    },
  },
  {
    name: "person_find",
    description: "Look someone up in the people file by name, nickname or relation (\"my trainer\", \"Tamsin\"): who they are, how to reach them, what is noted about them. With id, the one person listed under that number. With neither, lists everyone.",
    risk: "safe",
    input_schema: { type: "object", properties: { query: { type: "string" }, id: { type: "integer", description: "The number in brackets from the list of people, for someone shown there by number only." } } },
    run(input, ctx) {
      const q = typeof input.query === "string" ? input.query.trim().toLowerCase().replace(/^my\s+/, "") : "";
      const id = Number.isInteger(Number(input.id)) && Number(input.id) > 0 ? Number(input.id) : undefined;
      const rows = all("SELECT * FROM people ORDER BY name").filter((p) => (id !== undefined ? p.id === id : !q || q.split(/\s+/).every((w: string) => `${p.name} ${p.aliases} ${p.relation} ${p.notes}`.toLowerCase().includes(w))));
      if (!rows.length) return id !== undefined ? `Nobody in the people file has the number ${id}.` : q ? `Nobody in the people file matches "${q}". They may still be in contacts (contacts_lookup).` : "The people file is empty.";
      if (rows.some((p) => p.outside)) ctx.outputIsOutside = true;
      return rows.map((p) => [`${p.name}${p.relation ? `: ${p.relation}` : ""}`, p.aliases && `  also called: ${p.aliases}`, p.reach && `  reach: ${p.reach}`, p.birthday && `  birthday: ${p.birthday}`, p.notes && `  ${String(p.notes).replace(/\n/g, "\n  ")}`].filter(Boolean).join("\n")).join("\n\n");
    },
  },
  {
    name: "search_everything",
    description:
      "Search everywhere at once for something said or written: email in every account, texts, WhatsApp, your notes, their projects, the people file, and your whole past conversation with them. Use it for \"what did Lena say about tomatoes\", \"where did we land on the venue\", \"find the thing about the patent\", and whenever you do not know which place something was said in. Give the few words most likely to appear; add who it was with if you know.",
    risk: "read",
    input_schema: {
      type: "object",
      properties: {
        query: { type: "string", description: "A few distinctive words." },
        person: { type: "string", description: "Only things from or with this person, by name." },
        since: { type: "string", description: "Only things after this time, ISO 8601 with a UTC offset." },
      },
      required: ["query"],
    },
    async run(input, ctx) {
      const query = requireString(input, "query");
      const person = typeof input.person === "string" ? input.person.trim() : "";
      const since = typeof input.since === "string" && input.since.trim() ? Date.parse(input.since) : undefined;
      if (since !== undefined && Number.isNaN(since)) throw new ToolError("since is not a valid ISO 8601 date-time.");
      const words = query.toLowerCase().split(/\s+/).filter(Boolean);
      const like = (text: unknown) => words.every((w) => String(text ?? "").toLowerCase().includes(w));
      const system = systemCtx("search");
      const tools = [...(googleEnabled() ? googleTools : []), ...(await connectorTools())];
      const section = async (title: string, job: () => Promise<string> | string) => {
        try {
          const text = (await job()).trim();
          return text ? `## ${title}\n${text.slice(0, 5000)}` : "";
        } catch (e) {
          return `## ${title}\n(Could not search: ${firstLine(e, 160)})`;
        }
      };
      const run1 = async (list: ToolDef[], name: string | RegExp, args: Record<string, unknown>) => {
        const tool = list.find((t) => (typeof name === "string" ? t.name === name : name.test(t.name)) && (t.available?.(system) ?? true));
        if (!tool) return "";
        const out = await lookUp(tool, args, "search");
        // The look-up returns the service's whole answer; a model is shown a bounded part of it.
        return /^(No |Nothing |\[\]|\{"messages":\[\])/i.test(out.trim()) ? "" : out.length > 12_000 ? `${out.slice(0, 12_000)}\n[cut; narrow the search for the rest]` : out;
      };
      const parts = await Promise.all([
        section("Email, every account", async () => {
          const got = await Promise.all([readMail({ words: query, ...(person ? { who: person } : {}), since, limit: 15 }, "search"), ...(person ? [readMail({ words: query, to: person, since, limit: 8 }, "search")] : [])]);
          const seen = new Set<string>();
          const rows = got.flatMap((r) => r.messages).filter((m) => !seen.has(m.id) && seen.add(m.id)).sort((a, b) => b.at - a.at).slice(0, 20);
          return [...rows.map((m) => mailLine(m, { chars: 400 })), missedLine(got[0])].filter(Boolean).join("\n");
        }),
        // Nothing in words, but the chat has pictures: the details may have been sent as a screenshot.
        section("Texts", async () => (await run1(macTools, "texts_search", { query, ...(person ? { with: person } : {}), ...(since ? { since: new Date(since).toISOString() } : {}), limit: 15 })) || (person ? photoHint(person, since) : "")),
        section("WhatsApp", () => (whatsappOn() ? [waSearch({ text: query, after: since, limit: 12 }), person ? waSearch({ from: person, after: since, limit: 10 }) : "", ...(person ? waFind(person).slice(0, 1).map((c) => waRead(c, { limit: 12, after: since })) : [])].filter((t) => t && !/^No WhatsApp message matches|^Nobody called/.test(t)).join("\n\n") : "")),
        section("Your notes", () => all("SELECT id, title, body FROM notes ORDER BY updated_at DESC").filter((n) => like(`${n.title} ${n.body}`)).slice(0, 5).map((n) => `[note ${n.id}] ${n.title}\n${String(n.body).slice(0, 600)}`).join("\n\n")),
        section("Projects", () => all("SELECT id, name, goal, notes FROM projects").filter((p) => like(`${p.name} ${p.goal} ${p.notes}`)).map((p) => `[project ${p.id}] ${p.name}: ${p.goal}`).join("\n")),
        section("People file", () => all("SELECT name, relation, notes FROM people").filter((p) => like(`${p.name} ${p.relation} ${p.notes}`)).map((p) => `${p.name}: ${p.relation} ${String(p.notes).slice(0, 300)}`).join("\n")),
        section("Your past conversation with them", () => run1(historyTools, "search_history", { query, limit: 8 })),
      ]);
      ctx.outputIsOutside = true;
      const found = parts.filter(Boolean);
      return found.length ? found.join("\n\n") : `Nothing anywhere matches "${query}". Try fewer or different words.`;
    },
  },
];
