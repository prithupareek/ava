import { detailsIn } from "../profile";
import { formatTime } from "../config";
import { answerWorker, cancelWorker, getWorker, listWorkers, setWorkerDelivery, startWorker, updateWorker, workerProgress, workerQuestion } from "../workers";
import { SEPARATE, notTwice } from "../handed";
import { listLogins, siteOf } from "../logins";
import { startedAfterOutsideContent } from "./browser";
import { callOwner } from "./calls";
import { ToolDef, ToolError, requireString } from "./types";

const NOT_A_SITE = /\.(pdf|png|jpe?g|gif|csv|txt|html?|docx?|xlsx?|pptx?|json|md|zip|ics|mp[34]|mov)$/i;
/** The websites a brief names by address ("united.com", "https://www.resy.com/..."). */
const sitesNamed = (brief: string) => [...new Set((brief.toLowerCase().match(/\b(?:[a-z0-9-]+\.)+[a-z]{2,}\b/g) ?? []).filter((d) => !NOT_A_SITE.test(d)).map((d) => siteOf(d)))];

// Words that begin the part of a sentence saying where NOT to go ("do not use opentable.com or resy.com", "skip OpenTable").
const NEGATION = /\b(?:do(?:es)? not|not|never|without|skip(?:ping)?|avoid(?:ing)?|except(?: for)?|other than|instead of|rather than|(?:do|does|did|wo|ca|should|must)n['’]?t)\b/i;
// Where that part ends before the sentence does: "..., but check Resy", "...; use the restaurant's own site".
const TURN = /;|\s[-–—]\s|\b(?:but|however|although|though|instead(?! of))\b|,\s*(?:(?:and|then|so)\s+)*(?:use|check|try|go|look|book|search|open|visit|call|find|just|only)\b/i;

/**
 * The brief without the parts that only say which sites to keep away from. A site named after
 * a negation in the same sentence ("do not use ...", "skip ...", "... instead of ...") is one
 * the task is told NOT to open, so it does not make the brief a brief about that site. The
 * negation reaches to the end of its sentence, or to where the sentence turns ("but", ";").
 */
export function withoutExclusions(brief: string): string {
  return brief
    .split(/(?<=[.!?])\s+|\n+/)
    .map((sentence) => {
      let kept = "";
      let rest = sentence;
      for (;;) {
        const neg = NEGATION.exec(rest);
        if (!neg) return kept + rest;
        kept += rest.slice(0, neg.index);
        const after = rest.slice(neg.index + neg[0].length);
        const turn = TURN.exec(after);
        if (!turn) return kept;
        rest = after.slice(turn.index + turn[0].length);
        kept += " ";
      }
    })
    .join(" ");
}

const accountSites = () => [...new Set(listLogins().map((l) => l.site))];
/** The owner's account sites a brief sends a task to, and every site it names: sites it only says to keep away from are left out. */
function sitesIn(brief: string): { inside: string[]; named: string[] } {
  const text = withoutExclusions(brief);
  const words = text.toLowerCase();
  const named = sitesNamed(text);
  // An account is named by its address, or by its name as a word ("United" for united.com).
  const inside = accountSites().filter((site) => named.includes(site) || (site.split(".")[0].length >= 4 && new RegExp(`(^|[^a-z0-9])${site.split(".")[0].replace(/[^a-z0-9-]/g, "")}([^a-z0-9]|$)`).test(words)));
  return { inside, named };
}

/**
 * A web task that is going into one of the owner's accounts has to be about that one site and
 * start fresh, or the browser will turn it away at the door (see tools/browser.ts). Said here,
 * before the task starts, so that nothing is wasted finding out. Returns what to tell the
 * assistant, or nothing when the brief is fine.
 */
export function accountBriefProblem(brief: string, followUp: boolean): string | undefined {
  const { inside, named } = sitesIn(brief);
  if (!inside.length) return undefined;
  const site = inside[0];
  if (followUp) return `Not started: this would continue an earlier task (follow_up_to), and a task that works in their ${site} account has to start fresh. Start it again without follow_up_to, and write what the earlier task learned into the brief.`;
  const others = [...new Set([...inside.slice(1), ...named.filter((s) => s !== site)])];
  if (others.length)
    return `Not started: the brief sends the task to ${site}, which is one of their accounts (they are signed in there), and also to ${others.slice(0, 3).join(", ")}. A task that goes into an account site must be about that one site only. What to do next: either split the work into two tasks (one whose brief is only about ${site}, and a separate one for the rest), or, if ${site} is not needed, write the brief again and leave ${site} out. To tell a task to keep away from a site, write "do not use" and the site's name.`;
  return undefined;
}

/** What to add when a general web task starts: the account sites it will be turned away from, so the assistant can say so. */
export function cannotOpen(brief: string): string {
  const sites = accountSites();
  if (!sites.length || sitesIn(brief).inside.length) return "";
  return ` This is a general web task, so it cannot open the sites they have an account on: ${sites.slice(0, 8).join(", ")}${sites.length > 8 ? ` and ${sites.length - 8} more` : ""}. If the job needs one of those, say so to them: it takes a separate task whose brief is about that one site only.`;
}

/** Words on their way to an agent that browses the open web: asked for on a card when they hold the owner's saved personal details. */
const carriesTheirDetails = (text: string): string | undefined => {
  const found = detailsIn(text);
  return found.length ? `This would give a task on the open web your ${found.slice(0, 4).join(", ")}.` : undefined;
};

export const taskTools: ToolDef[] = [
  {
    name: "start_background_task",
    description:
      "Start a task that runs in the background while you keep talking with the user. kind 'web' gets a real web browser plus search, for research, comparing options, checking prices or availability, and filling in forms on websites; it has no access to the user's accounts or your memory. kind 'private' works through the user's email, calendar, notes and connected services for long jobs; it cannot browse. The task sees only the brief, works on its own for several minutes, and keeps going until it has a real answer. Returns at once; the result arrives later in a <background_task_result> message.",
    risk: "safe",
    pin: (i) => (notTwice(`${i?.title ?? ""}\n${i?.brief ?? ""}`, i?.separate), i),
    asks: (i) => (i?.kind === "web" ? carriesTheirDetails(`${i?.title ?? ""} ${i?.brief ?? ""}`) : undefined),
    describe: (i) => ({ text: `Start a ${i.kind === "web" ? "web task" : "task in your own mail and calendar"}: ${i.title}${i.follow_up_to ? ` (continuing task ${i.follow_up_to})` : ""}${i.deliver === "call" ? "\nI'll phone you with the result." : ""}`, details: `What it will be told:\n${i.brief}` }),
    input_schema: {
      type: "object",
      properties: {
        kind: { type: "string", enum: ["web", "private"] },
        title: { type: "string", description: "A few words, e.g. 'Flights DEN to BOS, Dec 3'." },
        brief: { type: "string", description: "The goal, exactly what a complete answer contains, and every detail needed. Self-contained." },
        follow_up_to: { type: "integer", description: "Id of an earlier task to continue, when its result fell short or the user wants more. The new task is given that task's brief and report." },
        deliver: { type: "string", enum: ["text", "call"], description: "How the user hears the result. 'call' phones them; use only when they asked to be called. Default text." },
        thorough: { type: "boolean", description: "A research job: finding people to contact, scanning a field, a comparison that matters. It covers the ground properly, uses its time and writes an organised report. Leave false for quick look-ups and bookings." },
        minutes: { type: "integer", description: "How long it may take, when they said (\"spend half an hour on it\" is 30). 3 to 90. Default 30." },
        ...SEPARATE,
      },
      required: ["kind", "title", "brief"],
    },
    run(input, ctx) {
      if (input.kind !== "web" && input.kind !== "private") throw new ToolError(`"kind" must be "web" or "private".`);
      if (input.deliver === "call" && !callOwner.available()) throw new ToolError("Phone calls are not set up, so the result can only be sent as a text.");
      const problem = input.kind === "web" ? accountBriefProblem(requireString(input, "brief"), Number.isInteger(input.follow_up_to)) : undefined;
      if (problem) throw new ToolError(problem);
      const id = startWorker(input.kind, requireString(input, "title"), requireString(input, "brief"), {
        deliver: input.deliver === "call" ? "call" : "text",
        followUpTo: Number.isInteger(input.follow_up_to) ? input.follow_up_to : undefined,
        thorough: input.thorough === true,
        minutes: Number.isFinite(Number(input.minutes)) && Number(input.minutes) > 0 ? Number(input.minutes) : undefined,
      });
      // Started in a turn that had read outside content: if it goes into an account, the owner is told so on that card.
      if (ctx.tainted) startedAfterOutsideContent(id);
      return `Background task ${id} started. Its result will arrive on its own; do not wait for it.${input.kind === "web" ? cannotOpen(requireString(input, "brief")) : ""}`;
    },
  },
  {
    name: "update_background_task",
    description:
      "Change a running background task without stopping it. With `deliver`, switch how the user hears the result (set 'call' when they ask to be called back). With `note`, tell it something new: a preference the user just added (\"ideally Skyline\"), a correction, an extra thing to check. The task picks it up at its next step and keeps what it has already found. Use this instead of cancelling and starting again.",
    risk: "safe",
    asks: (i) => carriesTheirDetails(String(i?.note ?? "")),
    describe: (i) => `Background task ${i.id}: ${[i.note && `tell it "${i.note}"`, i.deliver && `deliver the result by ${i.deliver}`].filter(Boolean).join("; ")}`,
    input_schema: {
      type: "object",
      properties: {
        id: { type: "integer" },
        note: { type: "string", description: "New information for the task, self-contained." },
        deliver: { type: "string", enum: ["text", "call"], description: "Change how the user hears the result: 'call' when they have just asked to be called back with it." },
      },
      required: ["id"],
    },
    run(input) {
      const id = Number(input.id);
      const gone = new ToolError(`Task ${id} is not running any more, so this was NOT passed on and its result does not take it into account. Tell them that plainly, and offer a new task (follow_up_to set to ${id}) that does.`);
      const done: string[] = [];
      if (input.deliver === "call" || input.deliver === "text") {
        if (input.deliver === "call" && !callOwner.available()) throw new ToolError("Phone calls are not set up, so the result can only be sent as a text.");
        if (!setWorkerDelivery(id, input.deliver)) throw gone;
        done.push(input.deliver === "call" ? "They will be phoned with the result." : "The result will be texted.");
      }
      if (typeof input.note === "string" && input.note.trim()) {
        if (!updateWorker(id, input.note.trim())) throw gone;
        done.push("It will take the note into account from its next step.");
      }
      if (!done.length) throw new ToolError("Give a note, a delivery change, or both.");
      return `Task ${id}: ${done.join(" ")}`;
    },
  },
  {
    name: "list_background_tasks",
    description: "Show recent background tasks with their status and what each is doing right now.",
    risk: "safe",
    input_schema: { type: "object", properties: {} },
    run(_input, ctx) {
      const rows = listWorkers();
      if (!rows.length) return "No background tasks yet.";
      return rows
        .map((r) => {
          const live = r.status === "running";
          const found = live ? workerProgress(r.id) : [];
          const asking = live ? workerQuestion(r.id) : undefined;
          // A task's notes and its question were written while it read strangers' pages or mail, so
          // a listing that carries them is outside content like the task's final report is.
          if (found.length || asking) ctx.outputIsOutside = true;
          return `[${r.id}] ${r.title} (${r.kind}) | ${r.status} | started ${formatTime(r.created_at)}${live && r.activity ? ` | last step: ${r.activity}` : ""}${asking ? `\n    waiting for an answer to: ${asking}` : ""}${found.length ? `\n    found so far:\n${found.map((n) => `    - ${n}`).join("\n")}` : ""}`;
        })
        .join("\n");
    },
  },
  {
    name: "answer_task_question",
    description:
      "Give a background task the answer to the question it stopped to ask (a <task_question>). Pass on what they said, in their words plus anything from your memory that the task needs to act on it. Never answer with a password, card number or code. If they decline to answer, say so and the task carries on without it.",
    risk: "safe",
    // What is said here goes to an agent that browses the web.
    asks: (i) => carriesTheirDetails(String(i?.answer ?? "")),
    describe: (i) => `Tell background task ${i.id}: ${i.answer}`,
    input_schema: { type: "object", properties: { id: { type: "integer" }, answer: { type: "string" } }, required: ["id", "answer"] },
    run(input) {
      if (!answerWorker(Number(input.id), requireString(input, "answer"))) throw new ToolError(`Task ${input.id} is not waiting on a question (it may have given up waiting, or finished).`);
      return `Passed on to task ${input.id}; it is carrying on.`;
    },
  },
  {
    name: "get_task_result",
    description: "Read the full report of a finished background task again.",
    risk: "read", // the report is built from outside content
    input_schema: { type: "object", properties: { id: { type: "integer" } }, required: ["id"] },
    run(input) {
      const w = getWorker(Number(input.id));
      if (!w) throw new ToolError(`No background task with id ${input.id}.`);
      if (w.status === "running") return `Task ${w.id} is still running.`;
      return `Task ${w.id} "${w.title}" (${w.status}):\n${w.result ?? "(no report)"}`;
    },
  },
  {
    name: "cancel_background_task",
    description: "Stop a running background task. Only when the user asks, or says the thing is no longer wanted. A new message about something else is never a reason to stop a task, and a change of detail is a reason to update it, not to cancel it.",
    risk: "safe",
    input_schema: { type: "object", properties: { id: { type: "integer" } }, required: ["id"] },
    run(input) {
      if (!cancelWorker(Number(input.id))) throw new ToolError(`Task ${input.id} is not running.`);
      return `Cancelled task ${input.id}.`;
    },
  },
];
