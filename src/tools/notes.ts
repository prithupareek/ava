import { formatTime, today } from "../config";
import { all, get, run } from "../db";
import { refreshPage } from "../documents";
import { TODO_LISTS, createTodo, isTodo, listName, projectNamed, reopenTodo } from "../todo";
import { dueWords, sameOpen } from "./open";
import { ToolDef, ToolError, TurnContext, requireString } from "./types";

/**
 * Notes and list items written while outside content was in play are marked. Reading a marked
 * entry later counts as reading outside content again, so text planted through an email cannot
 * come back in a later conversation looking like the owner's own.
 */
const mark = (ctx: TurnContext) => (ctx.tainted ? 1 : 0);
const flag = (ctx: TurnContext, rows: Array<{ outside?: number }>) => {
  if (rows.some((r) => r.outside)) ctx.outputIsOutside = true;
};

/** How long ago, in the roughest words that are still true. */
export function ago(at: number, now = Date.now()): string {
  const minutes = Math.max(0, Math.round((now - at) / 60_000));
  if (minutes < 60) return minutes <= 1 ? "just now" : `${minutes} minutes ago`;
  if (minutes < 36 * 60) return `${Math.round(minutes / 60)} hour${Math.round(minutes / 60) === 1 ? "" : "s"} ago`;
  return `${Math.round(minutes / 1440)} days ago`;
}

/** An item is the owner's own when they asked for it in a live turn that had read nothing from outside; anything else is the assistant's doing. */
const addedBy = (ctx: TurnContext) => (ctx.ownerWords && !ctx.unattended && !ctx.tainted ? "owner" : "assistant");

export const notesTools: ToolDef[] = [
  {
    name: "save_note",
    description:
      "Save a free-form note (ideas, meeting notes, reference info, things to look at later). Pass an id to overwrite an existing note.",
    risk: "safe",
    input_schema: {
      type: "object",
      properties: {
        title: { type: "string" },
        body: { type: "string" },
        id: { type: "integer", description: "Existing note id to overwrite. Omit to create a new note." },
      },
      required: ["title", "body"],
    },
    run(input, ctx) {
      const title = requireString(input, "title");
      const body = requireString(input, "body");
      const now = Date.now();
      if (input.id != null) {
        const old = get("SELECT title, body, outside FROM notes WHERE id = ?", Number(input.id));
        if (!old) throw new ToolError(`No note with id ${input.id}.`);
        // A run that has read outside content does not write over a note the owner made: what it
        // has goes into a note of its own, and the owner's stays as it was.
        if (ctx.tainted && !old.outside) {
          const made = run("INSERT INTO notes (title, body, created_at, updated_at, outside) VALUES (?, ?, ?, ?, 1)", title, body, now, now);
          return `Note [${input.id}] was left as it is, because this run has read outside content and that note is the owner's own. What you wrote was saved as a new note [${made.lastInsertRowid}] instead. Tell them so; they can ask you to merge the two.`;
        }
        // The words being replaced are kept.
        run("INSERT INTO notes_archive (note_id, title, body, outside, replaced_at) VALUES (?, ?, ?, ?, ?)", Number(input.id), old.title, old.body, old.outside, now);
        run("UPDATE notes SET title = ?, body = ?, updated_at = ?, outside = ? WHERE id = ?", title, body, now, mark(ctx), Number(input.id));
        refreshPage(`note:${Number(input.id)}`);
        return `Updated note [${input.id}].`;
      }
      const r = run("INSERT INTO notes (title, body, created_at, updated_at, outside) VALUES (?, ?, ?, ?, ?)", title, body, now, now, mark(ctx));
      return `Saved note [${r.lastInsertRowid}].`;
    },
  },
  {
    name: "search_notes",
    description: "Find notes. With a query, returns notes whose title or body contains every word. Without one, lists the most recent notes.",
    risk: "safe",
    input_schema: { type: "object", properties: { query: { type: "string" } } },
    run(input, ctx) {
      const words = typeof input.query === "string" ? input.query.split(/\s+/).filter(Boolean) : [];
      const where = words.map(() => "(title LIKE ? OR body LIKE ?)").join(" AND ") || "1";
      const params = words.flatMap((w: string) => [`%${w}%`, `%${w}%`]);
      const rows = all(`SELECT id, title, body, updated_at, outside FROM notes WHERE ${where} ORDER BY updated_at DESC LIMIT 15`, ...params);
      if (!rows.length) return "No notes found.";
      flag(ctx, rows);
      return rows
        .map((r) => `[${r.id}] ${r.title} (${new Date(r.updated_at).toISOString().slice(0, 10)})\n${r.body}`)
        .join("\n\n");
    },
  },
  {
    name: "delete_note",
    description: "Delete a note by id.",
    risk: "safe",
    describe: (i) => `Delete note [${i.id}]`,
    input_schema: { type: "object", properties: { id: { type: "integer" } }, required: ["id"] },
    run(input) {
      const r = run("DELETE FROM notes WHERE id = ?", Number(input.id));
      if (!r.changes) throw new ToolError(`No note with id ${input.id}.`);
      return `Deleted note [${input.id}].`;
    },
  },
  {
    name: "list_add",
    description: "Add one or more items to a checklist by name (groceries, packing, movies to watch...). Something they have to do is a to-do, not a list item: use todo_save, which gives it a date and a project. A checklist shows on their list as one line. The list is created if it does not exist. When the list is for a dated event or a trip (\"packing for Vegas\"), give relevant_until (the day it is over, e.g. the return date): after that, anything still unticked on it stays on their list, marked as left over from something that has ended, until they say it is done or dropped. A general to-do list takes no end date.",
    risk: "safe",
    input_schema: {
      type: "object",
      properties: {
        list: { type: "string", description: "List name, e.g. 'todo' or 'groceries'." },
        items: { type: "array", items: { type: "string" } },
        relevant_until: { type: "string", description: "For a list tied to an event or trip: the date it stops mattering, YYYY-MM-DD or ISO 8601." },
        about: { type: "string", description: "What the list is for, a few words (\"Vegas trip, Dec 4 to 7\")." },
      },
      required: ["list", "items"],
    },
    run(input, ctx) {
      const list = requireString(input, "list").trim().toLowerCase();
      const isNew = !get("SELECT 1 AS x FROM list_items WHERE list = ? LIMIT 1", list);
      // A new list gets a plain name. (The names of all lists are shown together, so a name is not a place for a sentence.)
      if (!/^[a-z0-9][a-z0-9 -]{0,39}$/.test(list) && isNew) throw new ToolError("A new list's name is letters, digits, spaces and hyphens only, 40 characters at most.");
      const items = Array.isArray(input.items) ? input.items.filter((i: unknown) => typeof i === "string" && i.trim()) : [];
      if (!items.length) throw new ToolError(`"items" must be a non-empty array of strings.`);
      let until: number | undefined;
      let note = "";
      if (typeof input.relevant_until === "string" && input.relevant_until.trim()) {
        const day = input.relevant_until.trim();
        // A bare date means the whole of that day.
        until = /^\d{4}-\d{2}-\d{2}$/.test(day) ? Date.parse(`${day}T23:59:59`) : Date.parse(day);
        if (Number.isNaN(until)) throw new ToolError("relevant_until is not a date. Use YYYY-MM-DD.");
        if (until < Date.now()) throw new ToolError("relevant_until is in the past. Leave it out, or give the day the event or trip ends.");
        // A general to-do list is not for one event: it has no end.
        if (/^(to-?dos?|tasks?|things to do)$/i.test(list)) {
          until = undefined;
          note = " No end date was set: a general to-do list does not end. For things tied to a trip or an event, use a list named for it.";
        }
        // A date takes a list off the open list when it passes. A run that has read outside
        // content may give one to a list it is starting, never to one that is already there.
        if (ctx.tainted && !isNew) {
          until = undefined;
          note = " Its end date was left as it was, because this run has read outside content and the list already existed.";
        }
      }
      const now = Date.now();
      // A to-do list, or a list that carries a project's name, is not a checklist: these are to-dos, each with a day.
      const project = TODO_LISTS.test(list) ? undefined : isNew ? projectNamed(list) : undefined;
      if (TODO_LISTS.test(list) || project) {
        const out: string[] = [];
        for (const text of items) {
          const same = sameOpen(text.trim(), { now });
          if (same) out.push(`"${text.trim().slice(0, 80)}" was already on their list (${same.key}, ${dueWords(same, now)})`);
          else out.push(`item:${createTodo(text, { project: project?.id, outside: Boolean(mark(ctx)), by: addedBy(ctx), now })} "${text.trim().slice(0, 80)}"`);
        }
        return `Written down as to-dos${project ? ` for the project ${project.name}` : ""}, each due in two weeks as a guess: ${out.join("; ")}. Give each the right date with todo_save if you know it.${note}`;
      }
      // One thing is on the list once: what is already there (on this list, or as a reminder) is not added again.
      const had: string[] = [];
      let added = 0;
      for (const text of items) {
        const same = sameOpen(text.trim(), { list, now });
        if (same) {
          had.push(`"${text.trim().replace(/\s+/g, " ").slice(0, 80)}" (${same.key}${same.comes !== undefined ? `, comes up ${formatTime(same.comes)}` : ""})`);
          continue;
        }
        run("INSERT INTO list_items (list, text, created_at, outside, added_by, touched_at) VALUES (?, ?, ?, ?, ?, ?)", list, text.trim(), now, mark(ctx), addedBy(ctx), now);
        added++;
      }
      // Something new on a list whose date has passed means the list is in use again.
      run("UPDATE lists SET relevant_until = NULL, stale_shown_at = NULL WHERE name = ? AND relevant_until < ?", list, now);
      if (until) run("INSERT INTO lists (name, relevant_until, about) VALUES (?, ?, ?) ON CONFLICT(name) DO UPDATE SET relevant_until = excluded.relevant_until, about = COALESCE(excluded.about, about)", list, until, typeof input.about === "string" && input.about.trim() ? input.about.trim().slice(0, 120) : null);
      refreshPage(`list:${list}`);
      return `Added ${added} item(s) to "${list}".${had.length ? ` Not added, because already on their list: ${had.join("; ")}.` : ""}${until ? ` The list counts as open until ${today(until)}.` : ""}${note}`;
    },
  },
  {
    name: "list_view",
    description: "Show a list's items with their ids. Omit the list name to see every list, how many open items each has and when it last changed.",
    risk: "safe",
    input_schema: {
      type: "object",
      properties: { list: { type: "string" }, include_done: { type: "boolean" } },
    },
    run(input, ctx) {
      if (typeof input.list !== "string" || !input.list.trim()) {
        const rows = all("SELECT list, SUM(done = 0) AS open, SUM(done < 2) AS total, MAX(outside) AS outside, MAX(COALESCE(touched_at, created_at)) AS changed FROM list_items GROUP BY list ORDER BY list");
        flag(ctx, rows);
        const until = new Map(all("SELECT name, relevant_until FROM lists WHERE relevant_until IS NOT NULL").map((l) => [String(l.name), Number(l.relevant_until)]));
        // The age is there so an old list is not read out as if it were today's.
        return rows.length ? rows.map((r) => `${r.list}: ${r.open} open of ${r.total}, last changed ${ago(Number(r.changed))}${until.has(r.list) ? (until.get(r.list)! < Date.now() ? " (for something that is over)" : ` (for something that ends ${today(until.get(r.list)!)})`) : ""}`).join("\n") : "No lists yet.";
      }
      const list = listName(input.list);
      const rows = all(
        `SELECT id, text, done, outside FROM list_items WHERE list = ? ${input.include_done ? "AND done < 2" : "AND done = 0"} ORDER BY id`,
        list,
      );
      flag(ctx, rows);
      return rows.length ? rows.map((r) => `[${r.id}] ${r.done ? "(done) " : ""}${r.text}`).join("\n") : `"${list}" has no open items.`;
    },
  },
  {
    name: "list_update",
    description: "Mark list items done, reopen them, or remove them, by item id.",
    risk: "safe",
    describe: (i) => `${i.action} list items ${JSON.stringify(i.ids)}`,
    input_schema: {
      type: "object",
      properties: {
        ids: { type: "array", items: { type: "integer" } },
        action: { type: "string", enum: ["done", "reopen", "remove"] },
      },
      required: ["ids", "action"],
    },
    run(input) {
      const ids: number[] = Array.isArray(input.ids) ? input.ids.map(Number).filter(Number.isInteger) : [];
      if (!ids.length) throw new ToolError(`"ids" must be a non-empty array of item ids.`);
      const missing = ids.filter((id) => !get("SELECT 1 FROM list_items WHERE id = ?", id));
      if (missing.length) throw new ToolError(`No list item with id ${missing.join(", ")}. Nothing was changed.`);
      for (const l of new Set(ids.map((id) => String(get("SELECT list FROM list_items WHERE id = ?", id)!.list)))) refreshPage(`list:${l}`);
      for (const id of ids) {
        // A to-do's time goes with it: nothing is brought up for one that is ticked or taken off.
        if (input.action === "remove" || input.action === "done") {
          for (const t of all("SELECT id, enabled FROM tasks WHERE item_id = ? AND cron IS NULL", id)) {
            if (t.enabled) run("UPDATE tasks SET enabled = 0, nags_left = 0 WHERE id = ?", t.id);
            run("INSERT INTO task_runs (task_id, at, result) VALUES (?, ?, ?)", t.id, Date.now(), input.action === "remove" ? "[removed by them]" : "[closed as done: its to-do was ticked]");
          }
        }
        if (input.action === "remove") run("UPDATE list_items SET done = 2, touched_at = ? WHERE id = ?", Date.now(), id);
        else if (input.action === "done") run("UPDATE list_items SET done = 1, touched_at = ? WHERE id = ?", Date.now(), id);
        // A to-do comes back with its reminder.
        else if (input.action === "reopen" && isTodo(get("SELECT * FROM list_items WHERE id = ?", id)!)) reopenTodo(id);
        else if (input.action === "reopen") run("UPDATE list_items SET done = 0, touched_at = ? WHERE id = ?", Date.now(), id);
        else throw new ToolError(`"action" must be done, reopen or remove.`);
      }
      return `${input.action}: ${ids.length} item(s).`;
    },
  },
];
