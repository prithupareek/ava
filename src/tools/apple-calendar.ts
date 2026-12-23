import { LEFT_OUT, isLeftOut } from "../calendars";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { config } from "../config";
import { on } from "./mac";
import { ToolDef, ToolError, requireString } from "./types";

/**
 * Changing and deleting events in the Calendar app on the owner's Mac, through a small native
 * helper (native/ava-calendar.swift, built by bin/calendar-helper) that uses Apple's own
 * calendar interface. An event is named the way a person names it: its title and its day.
 * The helper reads the event first, and what the card says about it (its time, whether it
 * repeats, who else is on it) comes from that reading, never from the assistant's words.
 */

const helperPath = () => process.env.AVA_CALENDAR_HELPER || path.resolve(".runtime/ava-calendar");
export const calendarHelperBuilt = () => fs.existsSync(helperPath());

interface Found {
  title: string;
  start: string;
  end: string;
  all_day: boolean;
  calendar: string;
  location: string;
  repeats: boolean;
  guests: number;
  guest_names: string[];
  can_change: boolean;
}

const NO_ACCESS =
  "macOS has not allowed the assistant to change the calendar yet. A question should have appeared on the Mac's screen: choose Allow (or switch it on under System Settings > Privacy & Security > Calendars for the app that runs the assistant), then ask again.";

function helper(request: Record<string, unknown>): any {
  if (!calendarHelperBuilt()) throw new ToolError("The part that changes Calendar events has not been built on this Mac yet (npm run calendar-helper builds it). Events can be added but not changed or deleted until then.");
  const r = spawnSync(helperPath(), [], { input: JSON.stringify({ timezone: config.timezone, ...request }), encoding: "utf8", timeout: 60_000, maxBuffer: 2_000_000 });
  let out: any;
  try {
    out = JSON.parse((r.stdout || "").trim().split("\n").at(-1) ?? "");
  } catch {
    throw new ToolError(r.error && (r.error as NodeJS.ErrnoException).code === "ETIMEDOUT" ? "The Mac's calendar did not answer in time. If a permission question is showing on its screen, it needs answering first." : "The calendar helper gave no answer that could be read.");
  }
  return out;
}

const day = (iso: string) => new Intl.DateTimeFormat("en-US", { timeZone: config.timezone, weekday: "short", month: "short", day: "numeric" }).format(Date.parse(iso));
const clock = (iso: string) => new Intl.DateTimeFormat("en-US", { timeZone: config.timezone, hour: "numeric", minute: "2-digit" }).format(Date.parse(iso));
const span = (e: Pick<Found, "start" | "end" | "all_day">) => (e.all_day ? `${day(e.start)}, all day` : `${day(e.start)}, ${clock(e.start)} to ${clock(e.end)}`);
const listed = (events: Found[]) => events.map((e) => `- "${e.title}", ${span(e)}, calendar "${e.calendar}"`).join("\n");

const names = (input: any) => ({ title: requireString(input, "title"), on: requireString(input, "on"), ...(input.exact_time ? { exact_time: true } : {}), ...(typeof input.calendar === "string" && input.calendar.trim() ? { calendar: input.calendar.trim() } : {}) });

/** What a problem reported by the helper means, in words for the assistant to act on. */
function problem(out: any, input: any): string | undefined {
  if (!out?.error) return undefined;
  if (out.error === "no-access") return NO_ACCESS;
  if (out.error === "not-found") return `No event called "${input.title}" on ${Number.isNaN(Date.parse(input.on)) ? input.on : day(input.on)}${input.calendar ? ` in the "${input.calendar}" calendar` : ""} in the Calendar app. Look at that day with agenda and use the title exactly as it is shown; an event in a connected Google calendar is changed there, not here.`;
  if (out.error === "several") return `More than one event matches. Say which with its exact start time (set exact_time) or its calendar:\n${listed(out.events ?? [])}`;
  if (out.error === "read-only") return `"${out.event?.title ?? input.title}" is in the "${out.event?.calendar ?? "?"}" calendar, which cannot be changed from here (a subscribed or shared calendar).`;
  return String(out.error);
}

// The same event is read for the risk, for the card and then for the change itself, a moment apart: read once.
const seen = new Map<string, { at: number; out: any }>();
function find(input: any): { one?: Found; out: any } {
  const key = JSON.stringify(names(input));
  const hit = seen.get(key);
  const out = hit && Date.now() - hit.at < 20_000 ? hit.out : helper({ do: "find", ...names(input) });
  seen.set(key, { at: Date.now(), out });
  if (seen.size > 50) seen.delete(seen.keys().next().value!);
  // An event on a calendar they have left out is not found.
  const events: Found[] = (Array.isArray(out?.events) ? out.events : []).filter((e: Found) => !isLeftOut(e.calendar));
  return { one: events.length === 1 ? events[0] : undefined, out: events.length > 1 ? { error: "several", events } : events.length === 0 && !out?.error ? { error: "not-found" } : out };
}
/** The one event meant, or a readable error saying why there is not exactly one. */
function theOne(input: any): Found {
  const { one, out } = find(input);
  if (one) return one;
  throw new ToolError(problem(out, input) ?? "That event could not be found.");
}

const scopeOf = (input: any): "this" | "future" | "all" => (input?.scope === "all" || input?.scope === "future" ? input.scope : "this");
const scopeLine = (e: Found, scope: string) => (!e.repeats ? "" : scope === "all" ? "It repeats: this covers every date in the series." : scope === "future" ? "It repeats: this covers this date and every later one." : "It repeats: this covers this one date only.");
const guestLine = (e: Found, verb: string) => (e.guests ? `${e.guests} other ${e.guests === 1 ? "person is" : "people are"} on it (${e.guest_names.slice(0, 4).join(", ")}${e.guests > 4 ? ", and more" : ""}) and ${verb}.` : "");

const WHICH = {
  title: { type: "string", description: "The event's title as the agenda shows it." },
  on: { type: "string", description: "When it is: its start time, or any time on its day, as ISO 8601 with a UTC offset. For a repeating event, the date you mean." },
  exact_time: { type: "boolean", description: "Set when two events that day share the title: then `on` must be the exact start time." },
  calendar: { type: "string", description: "Only when the same title is in two calendars that day: the calendar's exact name." },
  scope: { type: "string", enum: ["this", "future", "all"], description: "For a repeating event: this one date (the default), this date and all later ones, or the whole series." },
};

export const appleCalendarTools: ToolDef[] = [
  {
    name: "mac_calendar_update_event",
    description:
      "Change an event in the Calendar app on the user's Mac (iCloud and the other accounts the Mac shows; an event in a connected Google calendar is changed with that service's own action): its time, title, place, notes, or which calendar it is in. Name the event by its title and its day. For a repeating event say which dates with scope. It cannot add or remove guests. After changing an event, check the agenda by its time, not by its old title.",
    risk: (i) => {
      // An event other people are on is not theirs alone: the guests are told of the change.
      try {
        return (find(i).one?.guests ?? 0) > 0 ? "redline" : "write";
      } catch {
        return "write";
      }
    },
    own: true,
    available: () => on("calendar") && calendarHelperBuilt(),
    describe(i) {
      const e = theOne(i);
      const changes = [
        typeof i.new_title === "string" && i.new_title.trim() ? `its title becomes "${i.new_title.trim()}"` : "",
        i.new_start || i.new_end ? `its time becomes ${span({ start: i.new_start ?? e.start, end: i.new_end ?? new Date(Date.parse(i.new_start ?? e.start) + (Date.parse(e.end) - Date.parse(e.start))).toISOString(), all_day: i.all_day ?? e.all_day })}` : "",
        typeof i.all_day === "boolean" && i.all_day !== e.all_day ? (i.all_day ? "it becomes an all-day event" : "it stops being all day") : "",
        typeof i.location === "string" ? (i.location.trim() ? `its place becomes "${i.location.trim()}"` : "its place is cleared") : "",
        typeof i.notes === "string" ? "its notes are replaced" : "",
        typeof i.move_to_calendar === "string" && i.move_to_calendar.trim() ? `it moves to the "${i.move_to_calendar.trim()}" calendar` : "",
      ].filter(Boolean);
      return [`Change "${e.title}" (${span(e)}, in your "${e.calendar}" calendar): ${changes.join("; ") || "nothing"}.`, scopeLine(e, scopeOf(i)), guestLine(e, "will be told of the change"), typeof i.notes === "string" && i.notes.trim() ? `New notes:\n${i.notes.trim()}` : ""].filter(Boolean).join("\n");
    },
    input_schema: {
      type: "object",
      properties: {
        ...WHICH,
        new_title: { type: "string" },
        new_start: { type: "string", description: "ISO 8601 with a UTC offset. For a whole series, the new start on the date named by `on`; every date moves by the same amount." },
        new_end: { type: "string", description: "ISO 8601 with a UTC offset. Left out, the event keeps its length." },
        all_day: { type: "boolean" },
        location: { type: "string", description: "The new place; an empty string clears it." },
        notes: { type: "string", description: "Replaces the event's notes." },
        move_to_calendar: { type: "string", description: "Another calendar's exact name." },
      },
      required: ["title", "on"],
    },
    run(input) {
      const e = theOne(input);
      for (const k of ["new_start", "new_end"]) if (input[k] !== undefined && Number.isNaN(Date.parse(String(input[k])))) throw new ToolError(`"${k}" must be an ISO 8601 date-time with a UTC offset.`);
      const set: Record<string, unknown> = {};
      if (typeof input.new_title === "string" && input.new_title.trim()) set.title = input.new_title.trim();
      if (input.new_start) set.start = new Date(Date.parse(input.new_start)).toISOString().replace(/\.\d{3}Z$/, "Z");
      if (input.new_end) set.end = new Date(Date.parse(input.new_end)).toISOString().replace(/\.\d{3}Z$/, "Z");
      if (typeof input.all_day === "boolean") set.all_day = input.all_day;
      if (typeof input.location === "string") set.location = input.location.trim();
      if (typeof input.notes === "string") set.notes = input.notes;
      if (typeof input.move_to_calendar === "string" && input.move_to_calendar.trim()) set.calendar = input.move_to_calendar.trim();
      if (isLeftOut(set.calendar)) throw new ToolError(LEFT_OUT);
      if (!Object.keys(set).length) throw new ToolError("Nothing to change was given.");
      seen.clear();
      const out = helper({ do: "update", ...names(input), exact_time: true, on: e.start, calendar: e.calendar, scope: scopeOf(input), set });
      const wrong = problem(out, input);
      if (wrong) throw new ToolError(wrong);
      const now: Found = out.now;
      return `Changed "${e.title}"${e.repeats ? ` (${scopeOf(input) === "all" ? "the whole series" : scopeOf(input) === "future" ? "this date and later ones" : "this one date"})` : ""}. It is now "${now.title}", ${span(now)}, in the "${now.calendar}" calendar${now.location ? `, at ${now.location}` : ""}. Before: ${span(e)}.`;
    },
  },
  {
    name: "mac_calendar_delete_event",
    description:
      "Delete an event from the Calendar app on the user's Mac. Name it by its title and its day; for a repeating event say which dates with scope (one date by default). They are always asked first. An event in a connected Google calendar is deleted with that service's own action.",
    risk: "redline",
    available: () => on("calendar") && calendarHelperBuilt(),
    describe(i) {
      const e = theOne(i);
      return [`Delete "${e.title}" (${span(e)}) from your "${e.calendar}" calendar.`, scopeLine(e, scopeOf(i)).replace("this covers", "this deletes"), guestLine(e, "will be told it is cancelled")].filter(Boolean).join("\n");
    },
    input_schema: { type: "object", properties: WHICH, required: ["title", "on"] },
    run(input) {
      const e = theOne(input);
      seen.clear();
      const out = helper({ do: "delete", ...names(input), exact_time: true, on: e.start, calendar: e.calendar, scope: scopeOf(input) });
      const wrong = problem(out, input);
      if (wrong) throw new ToolError(wrong);
      return `Deleted "${e.title}" (${span(e)}) from the "${e.calendar}" calendar${e.repeats ? `: ${scopeOf(input) === "all" ? "the whole series" : scopeOf(input) === "future" ? "this date and every later one" : "this one date only"}` : ""}.`;
    },
  },
];
