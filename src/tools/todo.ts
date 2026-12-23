import { formatTime, today } from "../config";
import { all, get, run } from "../db";
import { addStep, changeTodo, createTodo, isDay, joinTodos, logOn, projectNamed, reminderOf, stepsOf } from "../todo";
import { dueWords, relatedOpen, sameOpen } from "./open";
import { plainWords } from "./schedule";
import { ToolDef, ToolError, neutralize } from "./types";

/** How many to-dos a run that is acting on something read has added. */
const addedIn = new WeakMap<object, number>();
const one = (s: unknown, n = 120) => neutralize(String(s ?? "").replace(/\s+/g, " ").trim().slice(0, n));
const strings = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && Boolean(x.trim())) : []);

/** The to-do a key from open_items means: item:412, or a reminder that is one's time. */
function itemOf(key: unknown): number | undefined {
  const m = String(key ?? "").trim().toLowerCase().match(/^(?:(item|reminder):)?(\d+)$/);
  if (!m) return undefined;
  return m[1] === "reminder" ? Number(get("SELECT item_id FROM tasks WHERE id = ?", Number(m[2]))?.item_id ?? 0) || undefined : Number(m[2]);
}

export const todoTools: ToolDef[] = [
  {
    name: "todo_save",
    description:
      'Write down something that is theirs to do, or change one. This is the tool for every to-do; list_add is only for checklists (packing, groceries). Do it all in one call: the words, the project, the day it is due, its steps. Give `key` (item:412, from open_items) to change one that is there. Almost every to-do has a due date: use the day they gave; when they gave none, pick a sensible one and say in `guess` what it rests on, so it is shown as a guess until they agree ("for January" -> the 15th, guess: "you said for January"). A due date is when it has to be done; the reminder is separate, comes the day before at 9:00 unless you say otherwise, and moves with the due date. For "remind me at 3 to ..." use remind_me instead. When something happens on a to-do (the person wrote back, a date was agreed), put it in `update` on that to-do; do not make a second one. Needs no approval; say in a few words what you wrote down, with its date.',
    risk: "safe",
    describe: (i) => `${i.key ? `Change the to-do ${i.key}` : "Write down a to-do"}: ${one(i.text ?? i.update ?? "")}`,
    input_schema: {
      type: "object",
      properties: {
        key: { type: "string", description: "The to-do to change. Leave out to write down a new one." },
        text: { type: "string", description: "What it is, one line that stands on its own. For a new one, required." },
        due: { type: "string", description: 'The day it has to be done, YYYY-MM-DD, or "none" when no day makes sense.' },
        guess: { type: "string", description: "Only when they did not give the day: what your guess rests on, a few words." },
        project: { type: "string", description: 'The project it is for, by name, or "none". If it is not clear, leave it out: do not ask.' },
        steps: { type: "array", items: { type: "string" }, description: "Steps to add, in order." },
        steps_done: { type: "array", items: { type: "string" }, description: "Steps that are done, in the words they have on the to-do." },
        remind_days: { type: "integer", description: "How many days before the due date to remind them: 0 on the day, 1 the day before (the default), 7 a week before, -1 for no reminder." },
        remind_time: { type: "string", description: "At what time, 24-hour HH:MM. Default 09:00." },
        notes: { type: "string", description: "Something worth keeping with it. Added to the notes already there." },
        update: { type: "string", description: 'What just happened on it, one line: "Sam wrote that the draft will be ready Friday".' },
        update_from: { type: "string", description: 'Where you saw that: "from an email", "from your text to Sam".' },
        today: { type: "boolean", description: "True when they want to do it today though it is due later: the due date stays." },
        fyi: { type: "boolean", description: "True for something that is only good to know and needs no date." },
        about: { type: "string", description: "When it is about answering or writing to someone in a conversation there already is: that conversation's key, copied from open_items or needs_reply (reply:email:abc), or email: and the thread's id. It is then one line with the conversation, and is known to be done when they write back." },
        same_as: { type: "string", description: "The key of another to-do that is the same thing: this one is joined into it." },
        separate: { type: "boolean", description: "Only after being told it is already on their list, when it truly is a different thing." },
      },
    },
    run(input, ctx) {
      const now = Date.now();
      const read = Boolean(ctx.tainted || ctx.afterOutside);
      const words = (v: unknown, n: number) => (typeof v === "string" ? (read ? plainWords(v, n) : v.replace(/\s+/g, " ").trim().slice(0, n)) : "");
      const text = words(input.text, 240);
      const none = /^none$/i;
      const due = typeof input.due === "string" ? input.due.trim() : undefined;
      if (due !== undefined && !none.test(due) && !isDay(due)) throw new ToolError('"due" is a day, YYYY-MM-DD, or "none".');
      const p = typeof input.project === "string" && input.project.trim() ? (none.test(input.project.trim()) ? null : projectNamed(input.project)) : undefined;
      const noProject = p === undefined && typeof input.project === "string" && input.project.trim() ? ` There is no project called "${one(input.project, 40)}", so it is in none; say so only if they named it.` : "";
      const days = Number.isInteger(input.remind_days) ? (input.remind_days < 0 ? null : Math.min(60, input.remind_days)) : undefined;
      const time = typeof input.remind_time === "string" ? input.remind_time.trim() : undefined;
      if (time !== undefined && !/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) throw new ToolError('"remind_time" is HH:MM, 24-hour.');
      const guess = words(input.guess, 160);
      const about = typeof input.about === "string" ? (input.about.trim().replace(/^reply:/i, "").match(/^(?:texts|whatsapp|email|invite):\S.{0,200}$/i)?.[0] ?? "") : "";

      let id: number | undefined;
      let made = false;
      if (input.key) {
        id = itemOf(input.key);
        const row = id ? get("SELECT text, added_by, outside FROM list_items WHERE id = ? AND done = 0", id) : undefined;
        if (!id || !row) throw new ToolError(`There is no open to-do ${one(input.key, 40)}. Keys are in open_items.`);
        // With nobody watching, what someone else wrote may add to a to-do but not rewrite or move it.
        if (ctx.unattended && (text || due !== undefined || input.today !== undefined || input.same_as || p !== undefined)) throw new ToolError("Nobody is watching this run, so a to-do's words, date and project are left as they are. Put what you saw in `update`, and tell them if it changes the date.");
        if (row.outside) ctx.outputIsOutside = true;
      } else {
        if (!text) throw new ToolError('"text" is required for a new to-do.');
        const same = input.separate === true ? undefined : sameOpen(text, { about });
        if (same) {
          if (same.outside) ctx.outputIsOutside = true;
          throw new ToolError(`Not written down again: it is already on their list. ${same.key}, "${one(same.text)}", ${dueWords(same, now)}. Change that one with its key, or call again with separate: true if it truly is a different thing.`);
        }
        const n = addedIn.get(ctx) ?? 0;
        if ((read || ctx.unattended) && n >= 6) throw new ToolError("Six to-dos have been written down from things read in this run already. Say what else you would add, and let them decide.");
        addedIn.set(ctx, n + 1);
        const today_ = today(now);
        id = createTodo(text, {
          due: due && isDay(due) ? due : undefined, why: guess || (due && isDay(due) && ctx.unattended ? "This day was picked for you." : ""), undated: due !== undefined && none.test(due), fyi: input.fyi === true,
          project: p?.id ?? null, remindDays: days, remindTime: time, pulled: input.today === true ? today_ : null,
          outside: read, by: ctx.ownerWords && !ctx.unattended && !ctx.tainted ? "owner" : "assistant", from: words(input.update_from, 80) || undefined, about: about || undefined, now,
        });
        made = true;
      }

      if (!made) {
        changeTodo(id, {
          ...(text ? { text } : {}),
          ...(due !== undefined ? { due: none.test(due) ? null : due, why: guess } : {}),
          ...(p !== undefined ? { project: p?.id ?? null } : {}),
          ...(days !== undefined ? { remindDays: days } : {}), ...(time ? { remindTime: time } : {}),
          ...(input.fyi !== undefined ? { fyi: input.fyi === true } : {}),
        }, now);
        if (about) run("UPDATE list_items SET about = ? WHERE id = ?", about, id);
        if (input.today !== undefined) changeTodo(id, { pulled: input.today === true ? today(now) : null }, now);
      }
      for (const s of strings(input.steps)) addStep(id, words(s, 200));
      const have = stepsOf(id);
      const missing: string[] = [];
      for (const s of strings(input.steps_done)) {
        const w = s.trim().toLowerCase();
        const step = have.find((h) => h.text.toLowerCase() === w) ?? have.find((h) => h.text.toLowerCase().includes(w) || w.includes(h.text.toLowerCase()));
        if (step) run("UPDATE item_steps SET done = 1 WHERE id = ?", step.id);
        else missing.push(one(s, 60));
      }
      const note = words(input.notes, 2000);
      if (note) changeTodo(id, { notes: [String(get("SELECT notes FROM list_items WHERE id = ?", id)?.notes ?? ""), note].filter(Boolean).join("\n") }, now);
      const update = words(input.update, 300);
      if (update) logOn(id, update, words(input.update_from, 80), read, now);
      if (read && (text || note)) run("UPDATE list_items SET outside = 1 WHERE id = ?", id);

      if (input.same_as) {
        const into = itemOf(input.same_as);
        if (!into || !joinTodos(id, into, now)) throw new ToolError(`${one(input.same_as, 40)} is not another open to-do.`);
        id = into;
      }
      const t = get("SELECT text, due, due_why, outside FROM list_items WHERE id = ?", id)!;
      if (t.outside) ctx.outputIsOutside = true;
      const r = reminderOf(id);
      const steps = stepsOf(id);
      const related = made ? relatedOpen(text, `item:${id}`, now) : [];
      return [
        `${made ? "Written down" : "Changed"}: item:${id}, "${one(t.text)}", ${dueWords({ due: t.due ?? undefined, why: t.due_why ?? undefined }, now)}.`,
        r?.enabled ? `Reminder ${formatTime(Number(r.next_run))}.` : "No reminder is set.",
        steps.length ? `${steps.filter((s) => s.done).length} of ${steps.length} steps done.` : "",
        steps.length && steps.every((s) => s.done) && strings(input.steps_done).length ? "That was the last step. The to-do is still open: ask whether the whole thing is done, and close it only if they say so." : "",
        missing.length ? `No such step: ${missing.join("; ")}.` : "",
        noProject,
        t.due_why && made ? "The date is your guess: say it, so they can correct it." : "",
        related.length ? `Possibly the same thing in other words: ${related.join("; ")}. If one is, join them with same_as.` : "",
      ].filter(Boolean).join(" ");
    },
  },
  {
    name: "todo_view",
    description: "One to-do in full: its notes, steps, reminder and what has happened on it. Read it before answering a question about one, or before drafting something it asks for.",
    risk: "safe",
    input_schema: { type: "object", properties: { key: { type: "string", description: "Its key from open_items (item:412)." } }, required: ["key"] },
    run(input, ctx) {
      const id = itemOf(input.key);
      const t = id ? get("SELECT i.*, p.name AS project FROM list_items i LEFT JOIN projects p ON p.id = i.project_id WHERE i.id = ?", id) : undefined;
      if (!id || !t) throw new ToolError(`There is no to-do ${one(input.key, 40)}.`);
      const log = all("SELECT at, entry, source, outside FROM item_log WHERE item_id = ? ORDER BY at DESC LIMIT 20", id);
      if (t.outside || log.some((l) => l.outside)) ctx.outputIsOutside = true;
      const r = reminderOf(id);
      return [
        `item:${id}: ${t.text}`, dueWords({ due: t.due ?? undefined, why: t.due_why ?? undefined }), t.done ? "Closed." : "", t.project ? `Project: ${t.project}` : "", r?.enabled ? `Reminder: ${formatTime(Number(r.next_run))}` : "No reminder set.",
        stepsOf(id).map((s) => `- [${s.done ? "x" : " "}] ${s.text}`).join("\n"), t.notes ? `Notes:\n${t.notes}` : "", log.length ? `What happened:\n${log.map((l) => `- ${formatTime(Number(l.at))}: ${l.entry}${l.source ? ` (${l.source})` : ""}`).join("\n")}` : "",
      ].filter(Boolean).join("\n");
    },
  },
];

