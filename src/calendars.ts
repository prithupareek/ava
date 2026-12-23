import { kv, setKv } from "./db";
import { ToolError } from "./tools/types";

/**
 * Calendars the owner has said are not theirs to follow. They are dropped where a calendar is
 * read, on this Mac and in a connected service alike, so nothing further on (the agenda, the
 * morning plan, a raw look-up, an invitation, a brief) can see them, and it never rests on a
 * model remembering to leave them out.
 */
const list = (key: string): string[] => {
  try {
    const v = JSON.parse(kv(key) ?? "[]");
    return Array.isArray(v) ? v.filter((n) => typeof n === "string" && n.trim()) : [];
  } catch {
    return [];
  }
};
const same = (a: unknown, b: string) => typeof a === "string" && a.trim().toLowerCase() === b.trim().toLowerCase();
/** Their names, as the owner's calendars are called. */
export const leftOut = () => list("agenda_skip");
export const isLeftOut = (name: unknown) => leftOut().some((n) => same(name, n));

/** A connected service names a calendar by an id as well. Which id goes with a left-out name is learned from the service's own answers, and kept. */
function idsOf(names: string[], data?: unknown): string[] {
  const kept = list("agenda_skip_ids").map((x) => x.split("\n")).filter((x) => x.length === 2);
  const found = [...kept];
  const walk = (o: any, depth = 0) => {
    if (!o || typeof o !== "object" || depth > 7) return;
    if (Array.isArray(o)) return void o.forEach((x) => walk(x, depth + 1));
    // A calendar, not an event: it has a name and an id, and no time.
    if (typeof o.id === "string" && !o.start && !o.end) for (const n of names) if ((same(o.summary, n) || same(o.summaryOverride, n)) && !found.some(([, id]) => id === o.id)) found.push([n, o.id]);
    Object.values(o).forEach((x) => walk(x, depth + 1));
  };
  walk(data);
  if (found.length > kept.length) setKv("agenda_skip_ids", JSON.stringify(found.map((x) => x.join("\n"))));
  return found.filter(([n]) => names.some((x) => same(n, x))).map(([, id]) => id);
}

const GONE = Symbol("left out");
/** An answer from a connected calendar without anything from a left-out one: its events, its own entry, its busy times. */
export function withoutLeftOut<T>(data: T): T {
  const names = leftOut();
  if (!names.length) return data;
  const ids = idsOf(names, data);
  const out = (v: unknown) => ids.some((id) => same(v, id));
  const named = (v: unknown) => out(v) || names.some((n) => same(v, n));
  const from = (o: Record<string, any>) => out(o.id) || out(o.source_calendar_id) || out(o.calendar_id) || out(o.calendarId) || named(o.calendar) || named(o.source_calendar_summary) || out(o.organizer?.email) || ((o.summaryOverride !== undefined || o.accessRole !== undefined) && named(o.summary));
  const prune = (v: any, depth = 0): any => {
    if (typeof v === "string") return out(v) ? GONE : v;
    if (!v || typeof v !== "object" || depth > 12) return v;
    if (Array.isArray(v)) return v.map((x) => prune(x, depth + 1)).filter((x) => x !== GONE);
    if (from(v)) return GONE;
    return Object.fromEntries(Object.entries(v).filter(([k]) => !out(k)).map(([k, x]) => [k, prune(x, depth + 1)]).filter(([, x]) => x !== GONE));
  };
  const kept = prune(data);
  return (kept === GONE ? {} : kept) as T;
}

/** A request that names a left-out calendar is not made. */
export function refuseLeftOut(input: unknown): void {
  const names = leftOut();
  if (!names.length) return;
  const ids = idsOf(names);
  const hit = (v: any, key = "", depth = 0): boolean =>
    typeof v === "string" ? ids.some((id) => same(v, id)) || (/calendar/i.test(key) && names.some((n) => same(v, n))) : Boolean(v) && typeof v === "object" && depth < 8 && Object.entries(v).some(([k, x]) => hit(x, Array.isArray(v) ? key : k, depth + 1));
  if (hit(input)) throw new ToolError(LEFT_OUT);
}
export const LEFT_OUT = "They asked for that calendar to be left out of everything, so it is not read or changed. If they now ask for it themselves, agenda_calendars brings it back.";
