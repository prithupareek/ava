import { formatTime } from "./config";

/**
 * A calendar action from a connected service, said in sentences written by code from the
 * action's own fields: what it is called, the day and time, how it repeats, every guest, whether
 * they are emailed, the video link, the place. The card used to print the raw fields (ids, the
 * time in machine form, the repeat rule as a code string), which is not something a person can
 * approve at a glance.
 *
 * A card is what the owner approves, so a sentence never leaves anything out: every guest is
 * named, a repeat rule it cannot put into words is shown as it is, and anything in the action
 * that the sentence does not cover is named as such. The raw detail still follows underneath.
 */

type Fields = Record<string, any>;
const isObj = (v: unknown): v is Fields => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const text = (v: unknown) => (typeof v === "string" ? v.replace(/\s+/g, " ").trim() : "");

const DAYS: Record<string, string> = { MO: "Monday", TU: "Tuesday", WE: "Wednesday", TH: "Thursday", FR: "Friday", SA: "Saturday", SU: "Sunday" };
const UNITS: Record<string, string> = { DAILY: "day", WEEKLY: "week", MONTHLY: "month", YEARLY: "year" };
const ORDINAL: Record<string, string> = { "1": "first", "2": "second", "3": "third", "4": "fourth", "5": "fifth", "-1": "last" };
const list = (items: string[]) => (items.length <= 1 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`);

/** A repeat rule in words. Any part of it that has no words here is shown as written, never dropped. */
export function repeatWords(rule: string): string {
  const raw = rule.trim();
  if (!/^RRULE:/i.test(raw)) return `Also, as written: ${raw}`;
  const parts = new Map(raw.replace(/^RRULE:/i, "").split(";").filter(Boolean).map((p) => [p.slice(0, p.indexOf("=")).toUpperCase(), p.slice(p.indexOf("=") + 1)] as [string, string]));
  const unit = UNITS[(parts.get("FREQ") ?? "").toUpperCase()];
  if (!unit) return `Repeats, as written: ${raw}`;
  const every = Number(parts.get("INTERVAL") ?? 1);
  let out = `Repeats every ${every > 1 ? `${every} ${unit}s` : unit}`;
  const left: string[] = [];
  const byday = parts.get("BYDAY");
  if (byday) {
    const days = byday.split(",").map((d) => {
      const m = d.trim().toUpperCase().match(/^(-?\d)?(MO|TU|WE|TH|FR|SA|SU)$/);
      return m ? `${m[1] ? `the ${ORDINAL[m[1]] ?? m[1]} ` : ""}${DAYS[m[2]]}` : "";
    });
    if (days.every(Boolean)) out += ` on ${list(days)}`;
    else left.push(`BYDAY=${byday}`);
  }
  const count = parts.get("COUNT");
  if (count) out += /^\d+$/.test(count) ? `, ${count} times in all` : "";
  if (count && !/^\d+$/.test(count)) left.push(`COUNT=${count}`);
  const until = parts.get("UNTIL");
  if (until) {
    const m = until.match(/^(\d{4})(\d{2})(\d{2})/);
    if (m) out += `, until ${new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" }).format(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])))}`;
    else left.push(`UNTIL=${until}`);
  }
  for (const [k, v] of parts) if (!["FREQ", "INTERVAL", "BYDAY", "COUNT", "UNTIL", "WKST"].includes(k)) left.push(`${k}=${v}`);
  return `${out}${count || until ? "" : ", with no end"}${left.length ? ` (and, as written: ${left.join(";")})` : ""}`;
}

/** A start or an end as a calendar service writes it: an exact time, or a whole day. */
function when(v: unknown): { at?: number; day?: string; raw: string } {
  if (typeof v === "string") return /^\d{4}-\d{2}-\d{2}$/.test(v) ? { day: v, raw: v } : Number.isNaN(Date.parse(v)) ? { raw: v } : { at: Date.parse(v), raw: v };
  if (isObj(v)) return typeof v.dateTime === "string" ? when(v.dateTime) : typeof v.date === "string" ? when(v.date) : { raw: JSON.stringify(v) };
  return { raw: "" };
}
const dayWords = (day: string) => new Intl.DateTimeFormat("en-US", { weekday: "short", month: "short", day: "numeric", year: "numeric", timeZone: "UTC" }).format(Date.parse(`${day}T12:00:00Z`));
/** "Fri, Dec 4, 2026, 12:30 PM PST to 1:30 PM PST", or both in full when they are on different days. */
function span(start: unknown, end: unknown): string {
  const a = when(start);
  const b = when(end);
  const one = (w: ReturnType<typeof when>) => (w.at !== undefined ? formatTime(w.at) : w.day ? `${dayWords(w.day)}, all day` : w.raw);
  if (!a.raw && !b.raw) return "";
  if (!b.raw) return one(a);
  if (!a.raw) return `until ${one(b)}`;
  if (a.at !== undefined && b.at !== undefined) {
    const [x, y] = [formatTime(a.at), formatTime(b.at)];
    // The same day: the day is said once.
    const cut = x.lastIndexOf(", ");
    return cut > 0 && y.startsWith(x.slice(0, cut + 2)) ? `${x} to ${y.slice(cut + 2)}` : `${x} to ${y}`;
  }
  return `${one(a)} to ${one(b)}`;
}

/** Every address in a guest list, whatever shape the list is in. One that has no address is shown as it is. */
function guests(v: unknown): string[] {
  const out: string[] = [];
  const take = (g: unknown) => {
    if (typeof g === "string") out.push(...(g.match(/[^\s"',;<>]+@[^\s"',;<>]+/g) ?? [g.trim()].filter(Boolean)));
    else if (isObj(g)) out.push(text(g.email) || text(g.address) || text(g.displayName) || text(g.name) || JSON.stringify(g));
  };
  if (Array.isArray(v)) v.forEach(take);
  else take(v);
  return [...new Set(out)];
}

interface Said {
  text: string;
  /** Whether the sentence covers everything in the action, so nothing rides along unsaid. */
  whole: boolean;
}

const EVENT_KEYS = ["summary", "title", "start", "end", "attendees", "recurrence", "conferenceData", "location", "description"];
const GUEST_KEYS = ["email", "displayName", "responseStatus", "organizer", "self", "optional"];

/** One event's fields in sentences. `method` is how the calendar service is asked: add, change or delete. */
function eventSaid(method: string, body: Fields, o: { emails?: unknown; named?: boolean } = {}): Said {
  const m = method.toUpperCase();
  const title = text(body.summary) || text(body.title);
  const lines: string[] = [];
  const time = span(body.start, body.end);
  if (m === "DELETE") lines.push("Delete an event from the calendar. Its guests, if it has any, are told.");
  else if (m === "POST") lines.push(`Add to the calendar: ${title ? `"${title}"` : "an event with no title"}${time ? `, ${time}` : ", with no time given"}.`);
  else {
    const changes = [title ? `its title becomes "${title}"` : "", time ? `its time becomes ${time}` : ""].filter(Boolean);
    lines.push(`Change an event on the calendar${changes.length ? `: ${changes.join("; ")}` : ""}.`);
  }
  const zones = [...new Set([body.start, body.end].map((v) => (isObj(v) ? text(v.timeZone) : "")).filter(Boolean))];
  if (zones.length > 1) lines.push(`Its start and end are given in different time zones (${zones.join(" and ")}).`);
  const rules = body.recurrence === undefined || body.recurrence === null ? [] : (Array.isArray(body.recurrence) ? body.recurrence : [body.recurrence]).map((r) => (typeof r === "string" ? r : JSON.stringify(r)));
  for (const r of rules) lines.push(`${repeatWords(r)}.`);
  const people = body.attendees === undefined ? undefined : guests(body.attendees);
  if (people) lines.push(people.length ? `${m === "POST" ? "Guests" : "The guest list becomes"} (${people.length}): ${people.join(", ")}.` : "The guest list becomes empty.");
  const send = typeof o.emails === "boolean" ? String(o.emails) : text(o.emails).toLowerCase();
  if (people?.length || m === "DELETE" || send) lines.push(send === "all" || send === "true" ? "Invitations and updates are emailed to the guests." : send === "externalonly" ? "Guests outside your organisation are emailed about it." : send === "none" || send === "false" ? "Nobody is emailed about it." : "Whether guests are emailed is left to the calendar's own default.");
  if (body.conferenceData !== undefined) lines.push(isObj(body.conferenceData) && body.conferenceData.createRequest ? "A video link is added." : "Its video link is changed.");
  if (text(body.location)) lines.push(`Where: ${text(body.location)}.`);
  const notes = text(body.description);
  if (notes) lines.push(`Notes: ${notes.slice(0, 200)}${notes.length > 200 ? " [and more, in full below]" : ""}`);
  // Anything else the action carries is named, so it is never approved unseen.
  const other = Object.keys(body).filter((k) => !EVENT_KEYS.includes(k) && body[k] !== undefined && body[k] !== null && body[k] !== "");
  if (other.length) lines.push(`It also sets: ${other.join(", ")} (shown below).`);
  const plainGuests = !Array.isArray(body.attendees) || body.attendees.every((g: unknown) => typeof g === "string" || (isObj(g) && Object.keys(g).every((k) => GUEST_KEYS.includes(k))));
  return { text: lines.join(" "), whole: m === "POST" && !o.named && !other.length && plainGuests && notes.length <= 200 && zones.length <= 1 && Boolean(time) };
}

/**
 * A calendar action in sentences, or undefined when this is not one this file knows how to
 * read (the card then shows the fields as before). Two shapes are known: a list of operations,
 * each with a method and an event (the batch action), and one event's fields laid flat.
 */
export function calendarSaid(name: string, input: unknown): Said | undefined {
  if (!/calendar/i.test(name) || !isObj(input)) return undefined;
  if (Array.isArray(input.operations) && input.operations.length && input.operations.every(isObj)) {
    const ops = input.operations as Fields[];
    const said = ops.map((op) => {
      const q = isObj(op.query_params) ? op.query_params : {};
      const s = eventSaid(text(op.method) || "POST", isObj(op.body) ? op.body : {}, { emails: q.sendUpdates ?? op.sendUpdates ?? op.send_updates, named: Boolean(op.event_id) });
      const calendar = text(op.calendar_id) || text(op.calendarId);
      const extra = Object.keys(op).filter((k) => !["method", "body", "calendar_id", "calendarId", "event_id", "op_id", "query_params"].includes(k));
      const extraQuery = Object.keys(q).filter((k) => !["sendUpdates", "conferenceDataVersion"].includes(k));
      return { text: `${s.text}${calendar && calendar !== "primary" ? ` On the calendar "${calendar}".` : ""}`, whole: s.whole && !extra.length && !extraQuery.length };
    });
    const other = Object.keys(input).filter((k) => k !== "operations");
    return { text: ops.length === 1 ? said[0].text : said.map((s, i) => `${i + 1} of ${ops.length}: ${s.text}`).join("\n"), whole: ops.length === 1 && said[0].whole && !other.length };
  }
  if (typeof input.text === "string" && /quick/i.test(name)) {
    const other = Object.keys(input).filter((k) => k !== "text" && input[k] !== undefined && input[k] !== "" && !(k === "calendar_id" && input[k] === "primary"));
    return { text: `Add to the calendar, from these words (the calendar works out the time itself): ${text(input.text)}.`, whole: !other.length && text(input.text).length <= 280 };
  }
  // One event, its fields laid flat under whatever names the service uses.
  const start = input.start_datetime ?? input.start_time ?? input.startTime ?? input.start;
  if (start === undefined && input.summary === undefined && input.attendees === undefined) return undefined;
  if (!/create|insert|add|update|patch|event/i.test(name) || /list|find|get|search|free|busy/i.test(name)) return undefined;
  const end = input.end_datetime ?? input.end_time ?? input.endTime ?? input.end;
  const body: Fields = { summary: input.summary ?? input.title, start, end, attendees: input.attendees ?? input.attendee_emails ?? input.guests, recurrence: input.recurrence ?? input.rrule, location: input.location, description: input.description };
  if (input.create_meeting_room || input.add_google_meet || input.conferenceData) body.conferenceData = { createRequest: true };
  for (const k of Object.keys(body)) if (body[k] === undefined) delete body[k];
  const s = eventSaid(/update|patch/i.test(name) ? "PATCH" : "POST", body, { emails: input.send_updates ?? input.sendUpdates ?? input.send_notifications, named: Boolean(input.event_id) });
  const known = ["summary", "title", "start_datetime", "start_time", "startTime", "start", "end_datetime", "end_time", "endTime", "end", "attendees", "attendee_emails", "guests", "recurrence", "rrule", "location", "description", "create_meeting_room", "add_google_meet", "conferenceData", "send_updates", "sendUpdates", "send_notifications", "event_id"];
  const other = Object.keys(input).filter((k) => !known.includes(k) && input[k] !== undefined && input[k] !== null && input[k] !== "" && input[k] !== false && !(k === "calendar_id" && input[k] === "primary"));
  // A length given in place of an end, a time zone, and the like: named, and shown below.
  return { text: `${s.text}${other.length ? ` It is also given: ${other.join(", ")} (shown below).` : ""}`, whole: s.whole && !other.length && end !== undefined };
}
