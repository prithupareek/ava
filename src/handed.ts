import { all } from "./db";
import { sameThing, tellingWords } from "./similar";
import { ToolError } from "./tools/types";

/**
 * One to-do, one piece of work. What is handed over (see jobs.ts) is worked on in one place, and
 * anything else that would work on the same thing asks here first. Only the records are read, so
 * every part of the program can use this.
 */
const HOW: Record<string, string> = { planning: "a plan is being made", planned: "its plan waits for their Start", working: "it is under way", waiting: "it goes on by itself on a later day", asking: "it waits for their answer", paused: "it is paused", ready: "its result is on their board", failed: "it stopped before the end" };
const open = () => all("SELECT j.id, j.item_id AS item, j.status, l.text FROM jobs j JOIN list_items l ON l.id = j.item_id AND l.done = 0 WHERE j.status != 'stopped'").map((j) => ({ id: Number(j.id), item: Number(j.item), status: String(j.status), title: String(j.text) }));
/** The to-dos that are handed over. */
export const handedOver = (): Set<number> => new Set(open().map((j) => j.item));
/** The job a text is about: by its number or the to-do's, or because it says most of what the to-do says. */
export function jobAbout(text: string) {
  const jobs = open();
  const has = tellingWords(text);
  return jobs.find((j) => new RegExp(`\\bitem:${j.item}\\b|\\bjob ${j.id}\\b`, "i").test(text)) ?? jobs.find((j) => {
    const words = [...tellingWords(j.title)];
    return sameThing(j.title, text) || (words.length >= 2 && words.filter((w) => has.has(w)).length >= Math.max(2, Math.ceil(words.length * 0.6)));
  });
}
/** For a tool that would set the main assistant itself to work on something: sent back when a job already has it. */
export function notTwice(text: string, separate: unknown): void {
  const j = separate === true ? undefined : jobAbout(text);
  if (j) throw new ToolError(`NOT DONE: "${j.title.slice(0, 100)}" is handed over, and job ${j.id} is the one place it is worked on (${HOW[j.status] ?? j.status}). Pass on what they want with job_say, in their words: it can wait until a day and look again then, change what it made, or go on. Do not set up anything of your own for it. Only if this is truly about something else, call again with separate: true.`);
}
export const SEPARATE = { separate: { type: "boolean", description: "Only after being told that a handed-over job already has this, when it is truly about something else." } };
