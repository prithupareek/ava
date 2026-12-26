import { SEPARATE, notTwice } from "../handed";
import { Cron } from "croner";
import { config, formatTime, today, voiceEnabled, NAGS_PER_DAY } from "../config";
import { all, get, run } from "../db";
import { refreshPage } from "../documents";
import { announceReminder, canSendVoice, notify, setUnannounced } from "../notify";
import { incident } from "../feedback";
import { DUE_SOURCE, REMINDER_DAY, adoptReminder, changeTodo, daysTo, timeOf } from "../todo";
import { relatedOpen, sameOpen } from "./open";
import { INVISIBLE, ToolDef, ToolError, requireString } from "./types";

export function nextCronRun(pattern: string, after = new Date()): number | null {
  const next = new Cron(pattern, { timezone: config.timezone }).nextRun(after);
  return next ? next.getTime() : null;
}

/** How many plain reminders each run has set. Counted by the run itself, not its number: a look that ends silently gives its number back to the next one. */
const remindersIn = new WeakMap<object, number>();
/**
 * One line of plain words: no line breaks, and nothing that could lead somewhere. That is a web
 * address under any scheme (https:, tg:, a made-up one), a "www." name, and a bare site name
 * followed by a path (t.me/x). Characters that cannot be seen, or that change the direction text
 * runs in, are dropped first, so nothing can be hidden from the eye or from this check. Phone
 * numbers and street addresses stay: a reminder needs them.
 */
export const plainWords = (text: string, max: number) =>
  text
    .replace(INVISIBLE, "")
    .replace(/\s+/g, " ")
    .replace(/\b[a-z][a-z0-9+.-]{1,20}:\/\/\S+|\bwww\.\S+|\b(?:[a-z0-9-]+\.)+[a-z]{2,24}\/\S*/gi, "[link left out]")
    .trim()
    .slice(0, max);

/**
 * A reminder about an account: a key, a password, a sign-in, a payment. Set from something read,
 * it would vouch days later for a message nobody checked, so it is asked for on a card while the
 * message is fresh.
 */
const ACCOUNT_MATTER = /\b(buy(?:s|ing)?|bought|purchas\w+|order(?:s|ed|ing)?|gift ?cards?|send(?:ing)? money|transfers?|zelle|venmo|paypal|donat\w+|wallets?|seed phrase|ssn|pass(?:word|code|key|phrase)s?|sign(?:ing)?[- ]?in|log(?:ging)?[- ]?in|accounts?|credentials?|(?:access|api|security|license|licence)[- ]?(?:key|code|token)s?|verif\w+|two[- ]factor|2fa|pay(?:s|ing|ment|ments)?|invoices?|bill(?:s|ing)?|bank\w*|renew\w*|expir\w+|subscriptions?|wire|refunds?|(?:credit|debit) card)\b/i;
/** Whether a reminder's words are about an account, a purchase or a payment, read with hidden characters dropped and look-alike letters folded, so the check sees what the eye will. */
export const accountMatter = (text: string) => ACCOUNT_MATTER.test(text.replace(INVISIBLE, "").normalize("NFKC"));
/** Card-free reminders set from something read in the last day. Past this, no more are set that day and the assistant says what it would have set, so nothing floods. */
const DAILY_PLAIN = 8;
const plainToday = (now = Date.now()) => Number(get("SELECT COUNT(*) AS n FROM tasks WHERE plain = 1 AND outside = 1 AND created_at > ? AND COALESCE(source, '') != ?", now - 24 * 3600_000, DUE_SOURCE)?.n ?? 0);

/**
 * The line under a reminder that says where it came from. When it was set from something read,
 * the line is written here, and the assistant's own note of the source follows in quotes as a
 * note and nothing more: who really sent a message is not something its words can establish.
 */
export const sourceLine = (source: unknown, outside: unknown, words: unknown = ""): string => {
  const note = typeof source === "string" ? source.trim() : "";
  if (outside) return `\n(${config.assistantName} set this from something read, not from you; nobody has checked who sent it.${note ? ` Noted source: "${note}"` : ""}${accountMatter(`${String(words ?? "")} ${note}`) ? " It is about an account, a purchase or a payment: go to that service's own site or app yourself, never to a link in a message." : ""})`;
  return note ? `\n(from ${note})` : "";
};

/**
 * A one-off task that ran in the last week and is now finished with, unless the owner pressed
 * Done under it or it was closed as done (pass any = true to include those).
 */
export function firedOneOff(id: number, any = false) {
  // However long ago: one that went off stays on their list until it is closed, and can be moved from there.
  const row = get("SELECT * FROM tasks WHERE id = ? AND enabled = 0 AND cron IS NULL AND last_run IS NOT NULL", id);
  if (!row || any) return row;
  const last = String(get("SELECT result FROM task_runs WHERE task_id = ? ORDER BY id DESC LIMIT 1", id)?.result ?? "");
  return /^\[(marked done|closed as done)/.test(last) ? undefined : row;
}

/** The to-do that was written down by setting this very reminder, and has not been touched since: it goes when the reminder is taken back. */
export const madeBy = (task: number): number | undefined => {
  const row = get("SELECT i.id FROM tasks t JOIN list_items i ON i.id = t.item_id WHERE t.id = ? AND i.created_at = t.created_at AND i.done = 0", task);
  return row ? Number(row.id) : undefined;
};

// A reminder the owner could not be told about is not kept: it would arrive later out of nowhere.
setUnannounced((id) => {
  const made = madeBy(id);
  if (run("DELETE FROM tasks WHERE id = ? AND plain = 1 AND last_run IS NULL", id).changes) {
    if (made) run("DELETE FROM list_items WHERE id = ?", made);
    console.error(`[reminders] reminder ${id} was withdrawn: the notice that it was set could not be sent`);
    incident("reminder withdrawn", `reminder ${id}: the notice that it was set could not be sent`);
  }
});

/** A closure nobody was asked about still leaves its trace under "settled recently", so the thing is not raised again. */
export const settledAsDone = (key: string, note: string, outside: boolean, at = Date.now()) => {
  run("INSERT INTO settled (key, note, status, at, outside) VALUES (?, ?, 'done', ?, ?)", key, note.replace(/\s+/g, " ").slice(0, 240), at, outside ? 1 : 0);
  // A reminder that is the time on a to-do: done means the to-do is done.
  const item = /^reminder:\d+$/.test(key) ? get("SELECT i.id, i.list FROM tasks t JOIN list_items i ON i.id = t.item_id WHERE t.id = ? AND i.done = 0", Number(key.slice(9))) : undefined;
  if (item) {
    run("UPDATE list_items SET done = 1, touched_at = ? WHERE id = ?", at, item.id);
    refreshPage(`list:${item.list}`);
  }
};

export const scheduleTools: ToolDef[] = [
  {
    name: "schedule_task",
    description: `Schedule something for later: a reminder, a check-in, or a task you should carry out on your own (e.g. "every weekday at 8am summarize my calendar and unread email"). At the scheduled time you are woken up with the prompt and all your tools, and whatever you reply is sent to the user. Write the prompt as an instruction to your future self, with every detail needed, because that run will not see this conversation's wording. Give exactly one of run_at (one-off) or cron (recurring).`,
    risk: "safe",
    // What is handed over is worked on in one place: a routine for the same thing is sent back before anyone is asked.
    pin: (i) => (notTwice(`${i?.name ?? ""}\n${i?.prompt ?? ""}`, i?.separate), i),
    // Instructions the assistant will carry out by itself later: a standing change.
    standing: true,
    describe: (i) => `Schedule "${i.name}" (${i.cron ? `repeating: ${i.cron}` : `once at ${i.run_at}`}, delivered by ${i.deliver ?? "telegram"})\n\nInstructions it will run with:\n${i.prompt}`,
    input_schema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Short label, e.g. 'Call landlord reminder'." },
        prompt: { type: "string", description: "What to do when the task fires." },
        run_at: {
          type: "string",
          description: "One-off time as ISO 8601 with a UTC offset, e.g. 2026-11-13T09:00:00-08:00.",
        },
        cron: {
          type: "string",
          description: "Recurring schedule as a 5-field cron expression in the user's timezone, e.g. '0 8 * * 1-5' for weekdays at 8am.",
        },
        deliver: {
          type: "string",
          enum: ["telegram", "voice", "call"],
          description: "How to deliver the result. 'voice' leaves it in the chat as a voice note, in your voice, with the words under it; 'call' phones the user and speaks it. Use either only when they ask for it. Default telegram.",
        },
        nag_minutes: { type: "integer", description: "For a one-off reminder they must not miss (\"keep reminding me until I do it\"): send it again every this many minutes until they press Done. It comes back up to six times in a day; if they still have not pressed Done it starts again the next morning, for up to three days." },
        call_retries: { type: "integer", description: "With deliver 'call': how many more times to ring if they do not pick up (0 to 6). Use for wake-up calls and anything they said to keep calling about. A call counts as answered once they key in their PIN." },
        retry_minutes: { type: "integer", description: "Minutes between those tries. Default 10." },
        ...SEPARATE,
      },
      required: ["name", "prompt"],
    },
    run(input, ctx) {
      const name = requireString(input, "name");
      const prompt = requireString(input, "prompt");
      const deliver = input.deliver === "call" ? "call" : input.deliver === "voice" ? "voice" : "telegram";
      if (deliver === "voice" && !canSendVoice()) throw new ToolError("Voice notes are not set up on this Mac (npm run voice-setup), so deliver must be 'telegram'.");
      if (deliver === "call" && !voiceEnabled()) throw new ToolError("Phone calls are not set up, so deliver must be 'telegram'.");
      const hasRunAt = typeof input.run_at === "string" && input.run_at.trim();
      const hasCron = typeof input.cron === "string" && input.cron.trim();
      if (Boolean(hasRunAt) === Boolean(hasCron)) throw new ToolError("Give exactly one of run_at or cron.");

      let next: number | null;
      let cron: string | null = null;
      if (hasCron) {
        cron = input.cron.trim();
        try {
          next = nextCronRun(cron!);
        } catch (e) {
          throw new ToolError(`Invalid cron expression: ${(e as Error).message}`);
        }
        if (!next) throw new ToolError("That cron expression never fires.");
      } else {
        next = Date.parse(input.run_at);
        if (Number.isNaN(next)) throw new ToolError("run_at is not a valid ISO 8601 date-time.");
        if (next < Date.now() - 60_000) throw new ToolError(`run_at is in the past. It is now ${formatTime()}.`);
      }
      const nag = !cron ? Math.max(0, Math.min(24 * 60, Math.floor(Number(input.nag_minutes) || 0))) : 0;
      const retries = deliver === "call" ? Math.max(0, Math.min(6, Math.floor(Number(input.call_retries) || 0))) : 0;
      const r = run(
        "INSERT INTO tasks (name, prompt, cron, next_run, deliver, created_at, call_retries, retry_minutes, nag_minutes, nags_left, outside) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        name,
        prompt,
        cron,
        next,
        deliver,
        Date.now(),
        retries,
        Math.max(1, Math.min(60, Math.floor(Number(input.retry_minutes) || 10))),
        nag,
        nag ? NAGS_PER_DAY : 0,
        ctx.tainted || ctx.afterOutside ? 1 : 0,
      );
      return `Scheduled task [${r.lastInsertRowid}] "${name}". ${cron ? "Next run" : "Runs"}: ${formatTime(next)}.${retries ? ` If they do not answer it rings again, up to ${retries} more time${retries === 1 ? "" : "s"}.` : ""}`;
    },
  },
  {
    name: "remind_me",
    description:
      "Set a plain reminder: one line of words sent to them at a time, with Done and later buttons. When it comes due you are asked only whether it is plainly done already, and otherwise it is sent exactly as written. Nobody is asked first: the system tells them it was set, with a button to remove it, so do not ask and do not repeat it. Use this, not schedule_task, for every reminder you set from something you have read (a text, an email, a meeting note, a page) or set unasked. Write the line so it stands on its own months later: who, what, and the day or place if one was given. Web addresses are left out of it. For anything about an account, a key, a password, a sign-in or a payment, say to go to that service's own site or app, never to a link in a message; such a reminder set from something you read is shown to them on a card first. For anything that has to be carried out, repeats, or should ring their phone, use schedule_task.",
    risk: "safe",
    describe: (i) => `Set a reminder for ${Number.isNaN(Date.parse(String(i?.run_at))) ? String(i?.run_at) : formatTime(Date.parse(String(i.run_at)))}:\n${plainWords(String(i?.text ?? ""), 240)}${sourceLine(typeof i?.from === "string" ? plainWords(i.from, 80) : "", true)}`,
    // Never asked for on a card, even after outside content has been read (the owner's
    // decisions of 2026-12-03 and 2026-12-13). What makes that safe is what it cannot do: it
    // stores one line of words, with no web address, that code sends as written (the assistant
    // is only asked, when it comes due, whether it is already done); a line set from something
    // read says so when it arrives, and warns when it is about an account or a payment; code
    // tells the owner when one is set unasked, with a button that removes it; and a run can set
    // only a few, and a day only so many from things read.
    input_schema: {
      type: "object",
      properties: {
        text: { type: "string", description: "The reminder as they will read it, one line." },
        run_at: { type: "string", description: "When, as ISO 8601 with a UTC offset, e.g. 2026-11-13T09:00:00-08:00." },
        from: { type: "string", description: 'Where it came from, a few words: "a text from Sam", "Tuesday\'s planning meeting", "you said so in an email".' },
        about: { type: "string", description: "When it is about answering someone: that conversation's key, copied from open_items or needs_reply (reply:email:abc). The to-do and the conversation are then one line on their list." },
        separate: { type: "boolean", description: "Only after being told this is already on their list, and only when it truly is a different thing." },
      },
      required: ["text", "run_at"],
    },
    run(input, ctx) {
      const text = plainWords(requireString(input, "text"), 240);
      if (!text) throw new ToolError("The reminder has no words in it.");
      const from = typeof input.from === "string" ? plainWords(input.from, 80) : "";
      const at = Date.parse(requireString(input, "run_at"));
      if (Number.isNaN(at)) throw new ToolError("run_at is not a valid ISO 8601 date-time.");
      if (at < Date.now() - 60_000) throw new ToolError(`run_at is in the past. It is now ${formatTime()}.`);
      if (ctx.tainted && plainToday() >= DAILY_PLAIN) throw new ToolError(`${DAILY_PLAIN} reminders have been set from things read in the last day, which is the most allowed. Tell them what you would have set, and let them say.`);
      const n = remindersIn.get(ctx) ?? 0;
      if (n >= 4) throw new ToolError("Four reminders have been set in this run already. Tell them what else you would have set, and let them say.");
      const about = typeof input.about === "string" && /^reply:(texts|whatsapp|email):\S/i.test(input.about.trim()) ? input.about.trim().slice(6, 226) : "";
      // One thing is on the list once. What is already there gets this time; it is not written down a second time.
      const same = input.separate === true ? undefined : sameOpen(text, { about });
      if (same?.comes !== undefined) throw new ToolError(`Not set: this is already on their list with a time. ${same.key}, "${same.text.replace(/\s+/g, " ").slice(0, 120)}", comes up ${formatTime(same.comes)}. To change when, use update_task (move, id ${same.task}). If it truly is a different thing, call again with separate: true.`);
      if (same?.reminded !== undefined && same.task && get("SELECT plain FROM tasks WHERE id = ?", same.task)?.plain) {
        // It went off and was not done: it is put off to the new time, as the same thing. (One that was
        // instructions to carry out is left finished: only a line of words is set going from here.)
        run("UPDATE tasks SET enabled = 1, attempts = 0, paused = 0, next_run = ? WHERE id = ?", at, same.task);
        remindersIn.set(ctx, n + 1);
        return `This was already on their list (${same.key}, "${same.text.replace(/\s+/g, " ").slice(0, 120)}", brought up ${formatTime(same.reminded)} and not done), so it was moved to ${formatTime(at)} and not set a second time. Say so in a few words.`;
      }
      remindersIn.set(ctx, n + 1);
      const item = same?.key.startsWith("item:") ? Number(same.key.slice(5)) : null;
      const r = run("INSERT INTO tasks (name, prompt, cron, next_run, deliver, created_at, outside, plain, source, item_id, about) VALUES (?, ?, NULL, ?, 'telegram', ?, ?, 1, ?, ?, ?)", text.slice(0, 80), text, at, Date.now(), ctx.tainted || ctx.afterOutside ? 1 : 0, from || null, item, about || null);
      const id = Number(r.lastInsertRowid);
      // The thing to do and the time they are told of it are one record: a new one is due the day it comes up, until they say otherwise.
      if (item) {
        const t = get("SELECT due FROM list_items WHERE id = ?", item)!;
        const day = today(at);
        run("UPDATE list_items SET remind_days = ?, remind_time = ?, due = COALESCE(due, ?), due_why = CASE WHEN due IS NULL THEN ? ELSE due_why END WHERE id = ?", t.due ? Math.max(0, daysTo(String(t.due), day)) : 0, timeOf(at), day, REMINDER_DAY, item);
      } else adoptReminder(get("SELECT * FROM tasks WHERE id = ?", id)!, text, Date.now(), ctx.ownerWords && !ctx.unattended && !ctx.tainted ? "owner" : "assistant");
      // Told a moment later, together with any others set just now. One they cannot be told about at all is withdrawn (see below).
      announceReminder(`Reminder set for ${formatTime(at)}: ${text}${sourceLine(from, ctx.tainted || ctx.afterOutside, text)}`, id);
      if (item) return `Reminder [${id}] set for ${formatTime(at)}. It is the time on a to-do already on their list (${same!.key}, "${same!.text.replace(/\s+/g, " ").slice(0, 120)}"): one thing, not two. They have been told, with a button to remove it; do not say it again.`;
      const related = relatedOpen(text, `item:${get("SELECT item_id FROM tasks WHERE id = ?", id)?.item_id}`);
      return `Reminder [${id}] set for ${formatTime(at)}. They have been told, with a button to remove it; do not say it again.${related.length ? ` Also on their list, and possibly the same thing in other words: ${related.join("; ")}. If one is, close it with settle_item so it is there once.` : ""}`;
    },
  },
  {
    name: "update_task",
    description: "Change a reminder or a routine without ending it: move a one-off to another time (action \"move\" with run_at), change what a one-off says (action \"reword\" with prompt), pause or resume it, or run it once right now. Its number is the one in its key from open_items (reminder:57 is 57). Everything else about it is kept. To end one (done, or no longer wanted) use settle_item.",
    risk: "safe",
    // New words for something the assistant carries out by itself are a standing change; a plain reminder's line, a move or a pause is not.
    standing: (i) => i?.action === "reword" && !get("SELECT plain FROM tasks WHERE id = ?", Number(i?.id))?.plain,
    describe: (i) => {
      const row = get("SELECT name, prompt, next_run, cron FROM tasks WHERE id = ?", Number(i.id));
      const which = `scheduled item [${i.id}]${row ? ` "${String(row.name).replace(/\s+/g, " ").slice(0, 120)}"${row.cron ? `, repeating (${row.cron})` : row.next_run ? `, set for ${formatTime(Number(row.next_run))}` : ""}` : ", which matches nothing in the record"}`;
      if (i.action === "move") return `Move ${which} to ${Number.isNaN(Date.parse(String(i.run_at))) ? i.run_at : formatTime(Date.parse(String(i.run_at)))}`;
      if (i.action === "reword") return `Change what ${which} says${typeof i.name === "string" && i.name.trim() ? `, and call it "${i.name.trim()}"` : ""}\n\nIt says now:\n${String(row?.prompt ?? "(nothing)")}\n\nIt will say:\n${String(i.prompt ?? "")}`;
      return `${i.action === "run_now" ? "Run now" : i.action === "pause" ? "Pause" : i.action === "resume" ? "Resume" : String(i.action)}: ${which}`;
    },
    input_schema: {
      type: "object",
      properties: {
        id: { type: "integer" },
        action: { type: "string", enum: ["pause", "resume", "run_now", "move", "reword"] },
        run_at: { type: "string", description: "For move: the new time, as ISO 8601 with a UTC offset." },
        prompt: { type: "string", description: "For reword: the whole of what the reminder should say now, written as before as an instruction to your future self." },
        name: { type: "string", description: "For reword: a new short label, when the old one no longer fits." },
      },
      required: ["id", "action"],
    },
    run(input, ctx) {
      let row = get("SELECT * FROM tasks WHERE id = ? AND enabled = 1", Number(input.id));
      // A one-off reminder that has just gone off can still be moved: it is set going again.
      if (!row && input.action === "move") row = firedOneOff(Number(input.id));
      if (!row) throw new ToolError(`No active task with id ${input.id}.`);
      if (input.action === "pause") {
        run("UPDATE tasks SET paused = 1 WHERE id = ?", row.id);
        return `Paused task [${row.id}] "${row.name}".`;
      }
      if (input.action === "resume") {
        // A recurring task picks up at its next slot; a one-off that came due while paused runs now.
        const next = row.cron ? nextCronRun(row.cron) : row.next_run;
        run("UPDATE tasks SET paused = 0, next_run = ? WHERE id = ?", next, row.id);
        return `Resumed task [${row.id}] "${row.name}". Next run: ${formatTime(next)}.`;
      }
      if (input.action === "run_now") {
        if (!row.cron) {
          run("UPDATE tasks SET paused = 0, next_run = ? WHERE id = ?", Date.now(), row.id);
          return `Task [${row.id}] will run within a minute. It is a one-off, so that is its only run.`;
        }
        // Queue an extra one-off copy so the recurring schedule is untouched.
        run("INSERT INTO tasks (name, prompt, cron, next_run, deliver, created_at, outside) VALUES (?, ?, NULL, ?, ?, ?, ?)", `${row.name} (run now)`, row.prompt, Date.now(), row.deliver, Date.now(), row.outside ? 1 : 0);
        return `A one-off run of "${row.name}" will start within a minute. Its regular schedule is unchanged.`;
      }
      if (input.action === "move") {
        if (row.cron) throw new ToolError("That is a repeating task. Its schedule is changed by cancelling it and scheduling it again.");
        const next = Date.parse(String(input.run_at ?? ""));
        if (Number.isNaN(next)) throw new ToolError("run_at is not a valid ISO 8601 date-time.");
        if (next < Date.now() - 60_000) throw new ToolError(`run_at is in the past. It is now ${formatTime()}.`);
        // Only the time changes. A reminder that repeats until Done starts its count again.
        run("UPDATE tasks SET enabled = 1, attempts = 0, paused = 0, next_run = ?, nags_left = ?, nag_days = 0 WHERE id = ?", next, row.nag_minutes ? NAGS_PER_DAY : 0, row.id);
        return `Moved task [${row.id}] "${row.name}" to ${formatTime(next)}.${row.nag_minutes ? ` It still repeats every ${row.nag_minutes} minutes until they press Done.` : ""}`;
      }
      if (input.action === "reword") {
        if (row.cron) throw new ToolError("That is a repeating task. Its wording is changed by cancelling it and scheduling it again.");
        // A plain reminder stays one plain line, with no web address in it.
        const prompt = row.plain ? plainWords(requireString(input, "prompt"), 240) : requireString(input, "prompt");
        if (!prompt) throw new ToolError("The reminder has no words in it.");
        const name = row.plain ? prompt.slice(0, 80) : typeof input.name === "string" && input.name.trim() ? input.name.trim() : String(row.name);
        // Its words are now from this run: if this run has read outside content, the reminder runs as one that has.
        run("UPDATE tasks SET prompt = ?, name = ?, outside = ? WHERE id = ?", prompt, name, ctx.tainted || ctx.afterOutside || row.outside ? 1 : 0, row.id);
        if (row.plain && row.item_id) {
          changeTodo(Number(row.item_id), { text: prompt });
          if (ctx.tainted || ctx.afterOutside) run("UPDATE list_items SET outside = 1 WHERE id = ?", row.item_id);
        }
        return `Reworded task [${row.id}] "${name}". Its time (${formatTime(Number(row.next_run))}) and everything else about it are unchanged.`;
      }
      throw new ToolError(`"action" must be pause, resume, run_now, move or reword.`);
    },
  },
];
