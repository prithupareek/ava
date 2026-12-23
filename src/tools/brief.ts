import { nextInProject } from "../todo";
import { needsReplyText } from "../needs-reply";
import { waSince, whatsappOn } from "../whatsapp";
import { nameId } from "../labels";
import { config, formatTime, localStamp, today } from "../config";
import { connectorTools } from "../connectors";
import { all, kv, setKv } from "../db";
import { googleEnabled, googleTools } from "./google";
import { birthdaysSoon } from "./life";
import { calendarEvents, calendarNames, on, textsSentSince, textsSince } from "./mac";
import { renderMail, searchMail, sentMailLines } from "./mail";
import { lookUp } from "./index";
import { ToolDef, ToolError, firstLine } from "./types";

/**
 * Everything at once.
 *
 * "Anything interesting this morning?" used to be four questions and four waits: email, then
 * texts, then WhatsApp, then the calendar. These tools look in every place the assistant can
 * read, at the same time, and hand back one account of it. A place that cannot be read is
 * reported as such and does not hold up the rest.
 */

const clock = (ms: number) => new Intl.DateTimeFormat("en-US", { timeZone: config.timezone, hour: "numeric", minute: "2-digit" }).format(ms);

export interface AgendaItem {
  start: number;
  end: number;
  allDay: boolean;
  title: string;
  /** What the event is listed under: the Mac calendar's title, or for a connected event its organiser's name when it has one. Shown, never matched against. */
  calendar: string;
  /**
   * The calendars the event is really on: the Mac calendar's title; the connected service's
   * calendar id and that calendar's own name, when it gives them. This, and never an
   * organiser's name, is what the list of left-out calendars is matched against.
   */
  on?: string[];
  place?: string;
  /** How many people besides the owner are on it, and whether it carries a meeting link. Undefined when the source does not say. */
  people?: number;
  link?: boolean;
  /** The event's id in the connected calendar service, and its calendar's id when the service gave one: what a change to the event needs. */
  id?: string;
  calendarId?: string;
  /** The event's row in the Mac's Calendar app. */
  macId?: number;
}

/** Events an email or calendar service returned as JSON, whatever its exact shape. `listing` is the name of the calendar they were listed from, when the answer gives it. */
export function eventsIn(json: unknown, out: AgendaItem[] = [], depth = 0, listing?: string): AgendaItem[] {
  if (!json || typeof json !== "object" || depth > 6) return out;
  if (Array.isArray(json)) {
    for (const x of json) eventsIn(x, out, depth + 1, listing);
    return out;
  }
  const o = json as Record<string, any>;
  const when = (v: any) => (v && typeof v === "object" ? (v.dateTime ?? v.date) : v);
  const s = Date.parse(String(when(o.start) ?? ""));
  if (typeof o.summary === "string" && !Number.isNaN(s)) {
    const e = Date.parse(String(when(o.end) ?? ""));
    const allDay = Boolean(o.start?.date && !o.start?.dateTime);
    nameId(o.id, o.summary);
    const calendarId = [o.calendar_id, o.calendarId].find((v) => typeof v === "string" && v);
    const on = [calendarId, listing].filter((v): v is string => typeof v === "string" && Boolean(v.trim()));
    // Who else is on it can be told only from an event given whole: a list of guests, or the
    // service's own full record of an event that has none.
    const whole = Array.isArray(o.attendees) || typeof o.htmlLink === "string" || o.kind === "calendar#event";
    const mine = (p: any) => !p || p.self === true || (typeof p.email === "string" && config.ownerEmails.includes(p.email.toLowerCase()));
    const guests = Array.isArray(o.attendees) ? o.attendees.filter((a: any) => a && !a.resource && !mine(a)).length : 0;
    const people = whole ? Math.max(guests, mine(o.organizer) || /@group\.calendar\.google\.com$/i.test(String(o.organizer?.email ?? "")) ? 0 : 1) : undefined;
    const link = whole ? Boolean(o.hangoutLink || o.conferenceData || /https?:\/\//i.test(`${typeof o.location === "string" ? o.location : ""} ${typeof o.description === "string" ? o.description : ""}`)) : undefined;
    out.push({ start: s, end: Number.isNaN(e) ? s : e, allDay, title: o.summary, calendar: String(o.organizer?.displayName ?? o.calendar_id ?? "Google"), ...(on.length ? { on } : {}), place: typeof o.location === "string" ? o.location : undefined, people, link, id: typeof o.id === "string" && o.id ? o.id : undefined, calendarId });
    return out;
  }
  // A calendar's own listing: its name, and its events under "items".
  const from = typeof o.summary === "string" && Array.isArray(o.items) ? o.summary : listing;
  for (const x of Object.values(o)) eventsIn(x, out, depth + 1, from);
  return out;
}

/** Calendars the owner asked to have left out of everything (a shared family calendar that is not theirs to follow), by name. */
function agendaSkip(): string[] {
  try {
    const list = JSON.parse(kv("agenda_skip") ?? "[]");
    return Array.isArray(list) ? list.filter((n) => typeof n === "string" && n.trim()) : [];
  } catch {
    return [];
  }
}

/** The one line that says which calendars are being left out, so it is never a silent omission. Empty when none are. */
const leftOutLine = (names = agendaSkip()) => (names.length ? `(Left out because they asked: the ${names.map((n) => `"${n}"`).join(", ")} calendar${names.length === 1 ? "" : "s"}. agenda_calendars changes that.)` : "");

/**
 * One calendar: the Mac's Calendar app (which shows every account added to it) together with
 * the connected Google Calendar, with events that appear in both listed once. Calendars the
 * owner has asked to leave out are dropped here, so every user of this honours it; pass
 * everything = true to see them too.
 */
export async function agenda(from: number, to: number, everything = false): Promise<{ items: AgendaItem[]; problems: string[] }> {
  const items: AgendaItem[] = [];
  const problems: string[] = [];
  if (on("calendar")) {
    try {
      for (const e of calendarEvents(from, to)) items.push({ start: e.start, end: e.end, allDay: e.allDay, title: e.title, calendar: e.calendar, on: [e.calendar], place: e.where || undefined, macId: e.id });
    } catch (e) {
      problems.push(`Mac calendar: ${(e as Error).message}`);
    }
  }
  try {
    const tools = [...(googleEnabled() ? googleTools : []), ...(await connectorTools())];
    const tool = tools.find((t) => t.name === "calendar_list_events") ?? tools.find((t) => /^GOOGLECALENDAR_EVENTS_LIST(_ALL_CALENDARS)?$/i.test(t.name));
    if (tool) {
      const input = tool.name === "calendar_list_events" ? { time_min: new Date(from).toISOString(), time_max: new Date(to).toISOString() } : { time_min: new Date(from).toISOString(), time_max: new Date(to).toISOString(), single_events: true };
      const text = await lookUp(tool, input, "catch-up");
      const start = text.indexOf("{");
      if (start >= 0) eventsIn(JSON.parse(text.slice(start, text.lastIndexOf("}") + 1)), items);
    }
  } catch (e) {
    problems.push(`Google calendar: ${(e as Error).message.slice(0, 160)}`);
  }
  return { items: mergeAgenda(items, from, to, everything ? [] : agendaSkip()), problems };
}

/** The events of every source as one list in order of time, each once, without those on a left-out calendar. */
export function mergeAgenda(items: AgendaItem[], from: number, to: number, leftOut: string[]): AgendaItem[] {
  const skip = leftOut.map((n) => n.trim().toLowerCase());
  // The same event from two sources: same title, same start to the minute. The one kept takes on the other's ids.
  const seen = new Map<string, AgendaItem>();
  return items
    .filter((i) => i.end >= from && i.start <= to)
    .sort((a, b) => a.start - b.start)
    .filter((i) => {
      const key = `${i.title.trim().toLowerCase()}|${i.allDay ? today(i.start) : Math.round(i.start / 60_000)}`;
      const first = seen.get(key);
      if (!first) return seen.set(key, i), true;
      first.id ??= i.id;
      first.calendarId ??= i.calendarId;
      first.macId ??= i.macId;
      first.place ??= i.place;
      first.people ??= i.people;
      first.link ??= i.link;
      if (i.on) first.on = [...(first.on ?? []), ...i.on];
      return false;
    })
    // Left out by the calendar an event is really on (in either source), after the two sources
    // are joined. Never by the organiser's name: an invitation from someone who happens to be
    // called "Family" is not an event on the "Family" calendar.
    .filter((i) => !(i.on ?? []).some((n) => skip.includes(n.trim().toLowerCase())));
}

/**
 * The agenda as lines. With ids, each line ends with the event's id in brackets, for the
 * assistant to change the event without looking it up again; never for anything shown to the
 * owner as it is.
 */
export function renderAgenda(items: AgendaItem[], withIds = false): string {
  if (!items.length) return "Nothing on the calendar.";
  const lines: string[] = [];
  let current = "";
  for (const i of items) {
    const d = new Intl.DateTimeFormat("en-US", { timeZone: config.timezone, weekday: "long", month: "short", day: "numeric" }).format(i.start);
    if (d !== current) lines.push((current = d));
    lines.push(`  ${i.allDay ? "all day" : `${clock(i.start)} to ${clock(i.end)}`}: ${i.title}${i.place ? ` (${i.place.split("\n")[0].slice(0, 80)})` : ""} [${i.calendar}]${withIds && (i.id || i.macId) ? ` [${[i.id && `event id ${i.id}`, i.calendarId && `calendar id ${i.calendarId}`, !i.id && i.macId && `Mac Calendar event ${i.macId}`].filter(Boolean).join(", ")}]` : ""}`);
  }
  return lines.join("\n");
}

/** Sender, subject and a line of each message in whatever a mail service returned. */
export const mailTool = (tools: ToolDef[]) => (googleEnabled() ? googleTools.find((t) => t.name === "gmail_search") : undefined) ?? tools.find((t) => /^GMAIL_FETCH_EMAILS$/i.test(t.name));

/** What a mail search is asked, in the shape that tool takes. */
export const mailQueryInput = (tool: ToolDef, query: string, max: number) => (tool.name === "gmail_search" ? { query, max_results: max } : { query, max_results: max, verbose: false, include_payload: false });

/** The tool that reads WhatsApp messages, when WhatsApp is connected. */
export const WHATSAPP_MESSAGES = /whatsapp.*list_messages/i;
export const whatsappReader = (tools: ToolDef[]) => tools.find((t) => WHATSAPP_MESSAGES.test(t.name));

/** One search of their mail, as a line per message. For sent mail the line says who it went to. */
export async function mailLines(tool: ToolDef, query: string, max: number, sent = false): Promise<string[]> {
  const text = await lookUp(tool, mailQueryInput(tool, query, max), "catch-up");
  const start = text.indexOf("{");
  if (start < 0) return text.trim() ? [text.slice(0, 4000)] : [];
  return mailIn(JSON.parse(text.slice(start, text.lastIndexOf("}") + 1)), [], 0, sent);
}

function mailIn(json: unknown, out: string[] = [], depth = 0, sent = false): string[] {
  if (!json || typeof json !== "object" || depth > 5) return out;
  if (Array.isArray(json)) {
    for (const x of json) mailIn(x, out, depth + 1, sent);
    return out;
  }
  const o = json as Record<string, any>;
  if (typeof o.subject === "string" && (o.sender || o.from)) {
    const unread = Array.isArray(o.labelIds) && o.labelIds.includes("UNREAD");
    const preview = String(o.preview?.body ?? o.snippet ?? o.messageText ?? "").replace(/\s+/g, " ").slice(0, 200);
    const when = o.messageTimestamp || o.internalDate || o.date;
    const at = when ? formatTime(Number.isFinite(Number(when)) ? Number(when) : Date.parse(String(when))) : "";
    if (sent) out.push(`${at ? `${at} | ` : ""}to ${String(o.to ?? "").replace(/\s*<[^>]*>/g, "").slice(0, 120) || "(unknown)"}: ${o.subject}${preview ? `\n    ${preview}` : ""}`);
    else out.push(`${unread ? "unread | " : ""}${at ? `${at} | ` : ""}${String(o.sender ?? o.from).replace(/\s*<[^>]*>/, "")}: ${o.subject}${preview ? `\n    ${preview}` : ""}`);
    return out;
  }
  for (const x of Object.values(o)) mailIn(x, out, depth + 1, sent);
  return out;
}

const DAY = 24 * 3600_000;

export const briefTools: ToolDef[] = [
  {
    name: "catch_up",
    description:
      "Everything new, from everywhere, in one go: email, texts, WhatsApp, today's and tomorrow's calendar, and what is due. Use it whenever they ask what they have missed or whether anything needs them (\"catch me up\", \"anything interesting this morning?\", \"any important emails or texts?\"), in place of checking each place separately. By default it covers the time since the last catch-up. Then tell them only what matters: what needs a reply or a decision, who wrote, what is on today. Lump the junk into a phrase.",
    risk: "read",
    input_schema: {
      type: "object",
      properties: { since: { type: "string", description: "Look back to this time instead, ISO 8601 with a UTC offset. At most a week." } },
    },
    async run(input, ctx) {
      const now = Date.now();
      const last = Number(kv("last_catch_up") ?? 0);
      let since = last > now - 3 * DAY ? last : now - DAY;
      if (typeof input.since === "string" && input.since.trim()) {
        since = Date.parse(input.since);
        if (Number.isNaN(since)) throw new ToolError("since is not a valid ISO 8601 date-time.");
      }
      since = Math.max(since, now - 7 * DAY);
      const tools = await connectorTools();
      const section = async (title: string, job: () => Promise<string> | string) => {
        try {
          return `## ${title}\n${(await job()) || "Nothing new."}`;
        } catch (e) {
          return `## ${title}\n(Could not check: ${firstLine(e, 200)})`;
        }
      };
      const parts = await Promise.all([
        section("Calendar, today and tomorrow", async () => {
          const startOfToday = Date.parse(`${today(now)}T00:00:00`) || now;
          const a = await agenda(Math.min(now, startOfToday), now + 2 * DAY);
          return renderAgenda(a.items.filter((i) => i.end >= now - 3600_000)) + (a.problems.length ? `\n(${a.problems.join("; ")})` : "") + (leftOutLine() ? `\n${leftOutLine()}` : "");
        }),
        section("Email received (connected account; advertising and social-network mail left out)", async () => {
          const tool = mailTool(tools);
          if (!tool) return "(No email service is connected.)";
          // Left out by Gmail's own sorting, so the look fits what matters: a busy inbox is mostly advertising.
          const lines = await mailLines(tool, `in:inbox -category:promotions -category:social after:${Math.floor(since / 1000)}`, 40);
          return lines.join("\n");
        }),
        // What they have already answered, so nothing they dealt with is reported as still waiting on them.
        section("Email they sent", async () => {
          const tool = mailTool(tools);
          if (!tool) return "";
          return (await mailLines(tool, `in:sent after:${Math.floor(since / 1000)}`, 25, true)).join("\n");
        }),
        ...(on("mail") ? [section("Email (Mail app on the Mac: iCloud and other accounts)", () => renderMail(searchMail({ sinceMs: since, inboxOnly: true, limit: 30 })))] : []),
        ...(on("mail") ? [section("Email they sent from the Mail app (what is here they have already answered)", () => sentMailLines(since, 20).join("\n"))] : []),
        ...(on("messages")
          ? [
              section("Texts received", () => {
                // One they have already answered is marked, as the regular look does, so it is not offered as waiting on them.
                const answered = new Map<string, number>();
                for (const t of textsSentSince(since, 80)) answered.set(t.chat, Math.max(answered.get(t.chat) ?? 0, t.at));
                return textsSince(since, 40)
                  .map((t) => `${formatTime(t.at)} | ${t.chat !== t.who ? `${t.chat} | ` : ""}${t.who}: ${t.text.slice(0, 400)}${(answered.get(t.chat) ?? 0) > t.at ? " (they have answered since)" : ""}`)
                  .join("\n");
              }),
            ]
          : []),
        ...(on("messages") ? [section("Texts they sent", () => textsSentSince(since, 40).map((t) => `${formatTime(t.at)} | to ${t.chat}: ${t.text.slice(0, 200)}`).join("\n"))] : []),
        ...(whatsappOn() ? [section("WhatsApp, both sides of each conversation", () => waSince(since, { maxChars: 6000 }))] : []),
        section("Who is waiting on them", async () => (await needsReplyText(14, 10, now)).text),
        section("Due and under way", () => {
          const due = all("SELECT name, next_run FROM tasks WHERE enabled = 1 AND next_run IS NOT NULL AND next_run < ? ORDER BY next_run", now + DAY).map((t) => `reminder ${formatTime(t.next_run)}: ${t.name}`);
          const watching = all("SELECT who, where_ AS place FROM watches WHERE enabled = 1 AND quiet = 0").map((w) => `watching for ${w.who} (${w.place})`);
          const waiting = all("SELECT who, where_ AS place, about, created_at FROM watches WHERE enabled = 1 AND quiet = 1").map((w) => `no reply yet from ${w.who} (${w.place}) to what you sent ${formatTime(w.created_at)}${w.about ? `: "${w.about}"` : ""}`);
          const running = all("SELECT title FROM workers WHERE status = 'running'").map((w) => `background task running: ${w.title}`);
          const open = all("SELECT list, COUNT(*) AS n FROM list_items WHERE done = 0 AND list NOT IN (SELECT name FROM lists WHERE relevant_until IS NOT NULL AND relevant_until < ?) GROUP BY list", now).map((l) => `list "${l.list}": ${l.n} open`);
          const projects = all("SELECT id, name FROM projects WHERE status = 'active'").filter((p) => nextInProject(Number(p.id))).map((p) => `project "${p.name}", next: ${nextInProject(Number(p.id))}`);
          return [...birthdaysSoon(now), ...due, ...waiting, ...projects, ...watching, ...running, ...open].join("\n");
        }),
      ]);
      // Only a catch-up they asked for moves the mark: the morning plan and the evening summary must not use up what they have not been told.
      if (!ctx.unattended && !(typeof input.since === "string" && input.since.trim())) setKv("last_catch_up", String(now));
      ctx.outputIsOutside = true;
      return `Since ${formatTime(since)} (it is now ${formatTime(now)}).\n\n${parts.join("\n\n")}`;
    },
  },
  {
    name: "agenda",
    description:
      "Their calendar between two times, as one list: the Mac's Calendar app (every account on it, iCloud included) merged with the connected Google Calendar, each event once. Use this for \"what's on today\", \"am I free Thursday afternoon\", or before adding or moving anything, rather than asking each calendar separately. A line ends with the event's id in brackets when it has one, so changing the event needs no second look-up; never show ids to them.",
    risk: "read",
    input_schema: {
      type: "object",
      properties: { from: { type: "string", description: "ISO 8601 with a UTC offset." }, to: { type: "string", description: "ISO 8601 with a UTC offset. At most 60 days after from." } },
      required: ["from", "to"],
    },
    async run(input) {
      const from = Date.parse(String(input.from));
      const to = Date.parse(String(input.to));
      if (Number.isNaN(from) || Number.isNaN(to) || to <= from) throw new ToolError("from and to must be ISO 8601 times, with to after from.");
      const a = await agenda(from, Math.min(to, from + 60 * DAY));
      return renderAgenda(a.items, true) + (a.problems.length ? `\n\n(Could not read: ${a.problems.join("; ")})` : "") + (leftOutLine() ? `\n\n${leftOutLine()}` : "");
    },
  },
  {
    name: "agenda_calendars",
    description:
      "Which of their calendars count. With no arguments: every calendar name seen, and which are being left out. With leave_out: stop showing those calendars anywhere (the agenda, the morning plan, meeting briefs), for when they say a calendar is not theirs to follow, such as a shared family one. With include: bring them back. Names are the calendars' own, as listed.",
    risk: "safe",
    describe: (i) => [Array.isArray(i.leave_out) && i.leave_out.length ? `Leave these calendars out of everything: ${i.leave_out.join(", ")}` : "", Array.isArray(i.include) && i.include.length ? `Show these calendars again: ${i.include.join(", ")}` : ""].filter(Boolean).join("\n") || "List the calendars and which are left out",
    input_schema: {
      type: "object",
      properties: { leave_out: { type: "array", items: { type: "string" } }, include: { type: "array", items: { type: "string" } } },
    },
    async run(input, ctx) {
      const strings = (v: unknown) => (Array.isArray(v) ? v.filter((n): n is string => typeof n === "string" && Boolean(n.trim())).map((n) => n.trim()) : []);
      const [out, back] = [strings(input.leave_out), strings(input.include)];
      // The names that exist: the Mac's calendars, and whatever the connected calendar's events name.
      const names: string[] = [];
      const add = (n: string) => void (n.trim() && !names.some((x) => x.toLowerCase() === n.trim().toLowerCase()) && names.push(n.trim()));
      if (on("calendar")) {
        try {
          calendarNames().forEach(add);
        } catch {
          // The agenda below reports what could not be read.
        }
      }
      const now = Date.now();
      const seen = await agenda(now - 7 * DAY, now + 30 * DAY, true);
      // Only what a calendar is really called: an organiser's name is not a calendar.
      seen.items.forEach((i) => (i.on ?? []).forEach(add));
      let skip = agendaSkip();
      const has = (list: string[], n: string) => list.some((x) => x.toLowerCase() === n.toLowerCase());
      const unknown = [...out.filter((n) => !has(names, n)), ...back.filter((n) => !has(names, n) && !has(skip, n))];
      if (unknown.length) throw new ToolError(`There is no calendar called ${unknown.map((n) => `"${n}"`).join(" or ")}. Nothing was changed. The calendars are: ${names.join(", ") || "(none could be read)"}.`);
      if (out.length || back.length) {
        skip = skip.filter((n) => !has(back, n));
        for (const n of out) if (!has(skip, n)) skip.push(names.find((x) => x.toLowerCase() === n.toLowerCase())!);
        setKv("agenda_skip", JSON.stringify(skip));
      }
      // Calendar names are set by whoever made or shared the calendar.
      ctx.outputIsOutside = true;
      const all_ = [...names, ...skip.filter((n) => !has(names, n))];
      return `${out.length || back.length ? "Saved. " : ""}Calendars:\n${all_.map((n) => `- ${n}${has(skip, n) ? " (left out)" : ""}`).join("\n") || "(none found)"}${seen.problems.length ? `\n\n(Could not read: ${seen.problems.join("; ")})` : ""}`;
    },
  },
];
