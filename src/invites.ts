import { config } from "./config";
import { connectorTools } from "./connectors";
import { loadPolicy } from "./policy";
import { lookUp } from "./tools";
import { ToolDef, ToolError, neutralize, requireString } from "./tools/types";
import type { Waiting } from "./needs-reply";

/**
 * Invitations the owner has not answered, read by code from their calendar, and answering one.
 * An answer changes only the owner's own line on the event's guest list, and is read back
 * afterwards: it counts as given only when the calendar says so.
 */
export interface Invite {
  id: string;
  calendar: string;
  title: string;
  from: string;
  when: string;
  place: string;
  /** Everyone on it, the owner included. */
  guests: number;
  /** The invitation is to every date of something that repeats. */
  repeats: boolean;
}

const DAY = 24 * 3600_000;
export const ANSWERS = { yes: "accepted", no: "declined", maybe: "tentative" } as const;
export type InviteAnswer = keyof typeof ANSWERS;

const LIST = /^GOOGLECALENDAR_EVENTS_LIST_ALL_CALENDARS$/;
const GET = /^GOOGLECALENDAR_EVENTS_GET$/;
const CHANGE = /^GOOGLECALENDAR_BATCH_EVENTS$/;

type Event = Record<string, any>;
/** Every event in an answer, whatever it is wrapped in, with the calendar it was found on. */
function eventsOf(text: string): Array<{ event: Event; calendar: string }> {
  const out: Array<{ event: Event; calendar: string }> = [];
  const walk = (o: any, calendar = "", depth = 0) => {
    if (!o || typeof o !== "object" || depth > 7) return;
    if (Array.isArray(o)) return void o.forEach((x) => walk(x, calendar, depth + 1));
    const cal = typeof o.source_calendar_id === "string" ? o.source_calendar_id : calendar;
    if (typeof o.id === "string" && o.start && typeof o.start === "object") return void out.push({ event: o, calendar: cal });
    for (const v of Object.values(o)) walk(v, cal, depth + 1);
  };
  try {
    walk(JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1)));
  } catch {
    throw new Error("the calendar's answer could not be read");
  }
  return out;
}
const mineOn = (e: Event) => (Array.isArray(e.attendees) ? e.attendees.find((a: any) => a?.self === true) : undefined);

function whenOf(e: Event): string {
  const show = (ms: number, o: Intl.DateTimeFormatOptions, timeZone = config.timezone) => new Intl.DateTimeFormat("en-US", { timeZone, ...o }).format(ms);
  const day = { weekday: "short", month: "short", day: "numeric" } as const;
  if (e.start.date) {
    const first = Date.parse(`${e.start.date}T12:00:00Z`);
    const last = Date.parse(`${e.end?.date ?? e.start.date}T12:00:00Z`) - DAY;
    return last > first ? `${show(first, day, "UTC")} to ${show(last, day, "UTC")}` : `${show(first, day, "UTC")}, all day`;
  }
  const start = Date.parse(e.start.dateTime);
  const end = Date.parse(e.end?.dateTime ?? e.start.dateTime);
  const time = (ms: number) => show(ms, { hour: "numeric", minute: "2-digit" }).replace(":00", "");
  return `${show(start, day)}, ${time(start)}${end > start ? ` to ${show(start, day) === show(end, day) ? "" : `${show(end, day)}, `}${time(end)}` : ""}`;
}

/** The invitations in an answer from the calendar that the owner has not said yes, no or maybe to, soonest first. */
export function invitesIn(text: string, now = Date.now()): Waiting[] {
  const startOf = (e: Event) => Date.parse(e.start.dateTime ?? `${e.start.date}T12:00:00Z`);
  const upcoming = eventsOf(text)
    .filter(({ event: e }) => e.status !== "cancelled" && Date.parse(e.end?.dateTime ?? `${e.end?.date ?? e.start.date}T23:59:00Z`) > now)
    .sort((a, b) => startOf(a.event) - startOf(b.event));
  const open = (e: Event) => mineOn(e)?.responseStatus === "needsAction" && !e.organizer?.self;
  const series = new Map<string, Event[]>();
  for (const { event: e } of upcoming) if (e.recurringEventId) series.set(e.recurringEventId, [...(series.get(e.recurringEventId) ?? []), e]);
  const seen = new Set<string>();
  const rows: Waiting[] = [];
  for (const { event: e, calendar } of upcoming) {
    if (!open(e)) continue;
    // Not one date of something that repeats has been answered: the invitation is to all of it, and is one line.
    const dates = series.get(e.recurringEventId ?? "") ?? [];
    const whole = dates.length > 1 && dates.every(open);
    const id = String(whole ? e.recurringEventId : e.id);
    if (seen.has(id)) continue;
    seen.add(id);
    const words = (v: unknown, n: number) => String(v ?? "").replace(/\s+/g, " ").trim().slice(0, n);
    const from = words(e.organizer?.displayName || e.organizer?.email || e.creator?.email || "someone", 80);
    const invite: Invite = { id, calendar: calendar || String(mineOn(e)?.email ?? "primary"), title: words(e.summary, 160) || "(no title)", from, when: whenOf(e), place: words(e.location, 160), guests: e.attendees.length, repeats: whole };
    rows.push({ key: `invite:${id}`, where: "calendar", who: from, at: Date.parse(e.created ?? "") || now, preview: `${invite.title}, ${invite.when}${whole ? ", and it repeats" : ""}`, count: 1, known: true, need: true, invite });
  }
  return rows;
}

let cache: { at: number; rows: Waiting[] } | undefined;
/** Unanswered invitations to anything in the next 60 days. Undefined when no connected calendar can say. */
export async function invitesWaiting(now = Date.now()): Promise<Waiting[] | undefined> {
  if (cache && now - cache.at < 5 * 60_000) return cache.rows;
  const tool = (await connectorTools()).find((t) => LIST.test(t.name));
  if (!tool) return undefined;
  const text = await lookUp(tool, { time_min: new Date(now).toISOString(), time_max: new Date(now + 60 * DAY).toISOString(), single_events: true, response_detail: "full" }, "invitations");
  cache = { at: now, rows: invitesIn(text, now) };
  return cache.rows;
}
/** Tests stand in for the calendar. */
export const setInvites = (rows?: Waiting[]) => void (cache = rows && { at: Date.now(), rows });

const inviteFor = (key: string): Invite | undefined => {
  const k = key.trim().replace(/^reply:/i, "").toLowerCase();
  return cache?.rows.find((w) => w.key.toLowerCase() === k)?.invite;
};
const answerOf = (v: unknown): InviteAnswer => {
  const a = String(v ?? "").trim().toLowerCase();
  if (!Object.hasOwn(ANSWERS, a)) throw new ToolError('"answer" is yes, no or maybe.');
  return a as InviteAnswer;
};
const guestList = (i: Invite) => `${i.guests} ${i.guests === 1 ? "person" : "people"} on it`;

export const inviteTools: ToolDef[] = [
  {
    name: "invite_answer",
    description:
      "Answer a calendar invitation they have been sent: yes, no or maybe, on the invitation itself, so the person who sent it sees the answer. Use it whenever they say to accept, decline or tentatively accept something they were invited to; never make a new event for that. `key` is the invitation's key from open_items or needs_reply (reply:invite:...): look there first.",
    risk: "redline",
    describe(i) {
      const invite = inviteFor(String(i?.key ?? ""));
      if (!invite) throw new ToolError("That is not an invitation waiting for an answer. Take the key from open_items, just as it stands there.");
      const answer = answerOf(i.answer);
      return `Answer ${answer} to the invitation "${neutralize(invite.title)}" from ${neutralize(invite.from)}. They will see it.\n\n${[invite.when, invite.place && neutralize(invite.place), guestList(invite), invite.repeats ? "It repeats, and this answers every date" : ""].filter(Boolean).join("\n")}`;
    },
    input_schema: { type: "object", properties: { key: { type: "string" }, answer: { type: "string", enum: ["yes", "no", "maybe"] } }, required: ["key", "answer"] },
    async run(input, ctx) {
      const invite = inviteFor(requireString(input, "key"));
      if (!invite) throw new ToolError("That invitation is no longer waiting for an answer. Nothing was sent.");
      const want = ANSWERS[answerOf(input.answer)];
      const tools = await connectorTools();
      const getter = tools.find((t) => GET.test(t.name));
      const change = tools.find((t) => CHANGE.test(t.name));
      if (!getter || !change || loadPolicy().deny.includes(change.name)) throw new ToolError("The connected calendar has no way to answer an invitation. Nothing was sent; they can answer it in their calendar.");
      const read = async () => eventsOf(await lookUp(getter, { event_id: invite.id, calendar_id: invite.calendar }, "invitation"))[0]?.event;
      const event = await read();
      if (!event || event.status === "cancelled") throw new ToolError("That event is no longer on the calendar. Nothing was sent.");
      // The guest list goes back whole, with only the owner's own answer changed. A cut-off list is never written back.
      if (!mineOn(event) || event.attendeesOmitted) throw new ToolError("Their own line on the guest list could not be read, so nothing was changed. They can answer it in their calendar.");
      const attendees = event.attendees.map((a: any) => (a.self === true ? { ...a, responseStatus: want } : a));
      await change.run({ operations: [{ op_id: "answer", method: "PATCH", calendar_id: invite.calendar, event_id: invite.id, body: { attendees }, query_params: { sendUpdates: "all" } }] }, ctx);
      cache = undefined;
      if (mineOn((await read()) ?? {})?.responseStatus !== want) throw new ToolError("The calendar did not take the answer: it still shows the old one. Nothing should be taken as sent; they can answer it in their calendar.");
      return `Answered: ${want}. The calendar shows it.`;
    },
  },
];
