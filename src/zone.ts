import { config, hhmm, quietNow, today } from "./config";
import { all, get, kv, run, setKv } from "./db";
import { notify } from "./notify";
import { DUE_SOURCE, daysTo, momentOn, timeOf } from "./todo";
import { nextCronRun } from "./tools/schedule";

/**
 * Where the owner is, by the clock. Their phone says which time zone it is in each time the
 * board is opened on it, and everything that goes by a clock goes by that one: the board and
 * the chat, what "today" is, quiet hours, the morning plan, whatever repeats. TIMEZONE in the
 * settings is home, and what holds until a phone has said otherwise.
 *
 * A thing that repeats, and a reminder that only comes with a due day, belong to a clock time and
 * move by themselves. A reminder set once for a certain time is a moment: nine in the morning at
 * home may have meant a call with somebody there. It is never moved without asking. Which clock
 * it was set by is written on it when the zone changes, with the moment it stood at; if it has
 * been put to another time since, that note no longer holds and it counts as set by the new clock.
 */
const MIN = 60_000;
const DAY = 24 * 60 * MIN;
/** How long a zone has to hold before anything is said or asked: a stop between two flights is not a place they are. */
const SETTLED = 30 * MIN;
/** How far ahead a reminder is asked about. Beyond it they may well be home again. */
const NEAR = 7 * DAY;

export const homeZone = config.timezone;

const wall = (ms: number, zone: string) => `${today(ms, zone)} ${timeOf(ms, zone)}`;
/** Two names for one clock ("US/Pacific" and "America/Los_Angeles") are the same place here: they agree now and through the year. */
export const sameClock = (a: string, b: string, now = Date.now()) => a === b || [0, 91, 182, 273].every((n) => wall(now + n * DAY, a) === wall(now + n * DAY, b));
/** The moment a clock in one zone shows what a clock in another showed at this moment. */
export const sameTimeIn = (ms: number, from: string, to: string) => momentOn(today(ms, from), timeOf(ms, from), to);
/** "Eastern Time", as people say it. */
export const zoneName = (zone: string, now = Date.now()) => new Intl.DateTimeFormat("en-US", { timeZone: zone, timeZoneName: "longGeneric" }).formatToParts(now).find((p) => p.type === "timeZoneName")?.value ?? zone;

export function isZone(z: unknown): z is string {
  if (typeof z !== "string" || z.length > 60 || !/^[A-Za-z]+(?:[/_+-][A-Za-z0-9]+)*$/.test(z)) return false;
  try {
    return Boolean(new Intl.DateTimeFormat("en-US", { timeZone: z }));
  } catch {
    return false;
  }
}

/** At start-up: the zone they were last in. */
export function loadZone() {
  const z = kv("zone");
  if (isZone(z)) config.timezone = z;
}
export const zoneNow = () => ({ name: zoneName(config.timezone), home: zoneName(homeZone), away: !sameClock(config.timezone, homeZone), heard: kv("zone_heard") ?? "" });

/** The clock a reminder was set by. */
const setBy = (t: Record<string, any>) => (isZone(t.zone) && Number(t.zone_run) === Number(t.next_run) ? t.zone : undefined);
const stamp = (id: unknown, zone: string, at: number) => run("UPDATE tasks SET next_run = ?, zone = ?, zone_run = ? WHERE id = ?", at, zone, at, id as number);
const oneOffs = (now: number) => all("SELECT * FROM tasks WHERE enabled = 1 AND cron IS NULL AND next_run > ? ORDER BY next_run", now);

/** A to-do carries its reminder as a time of day. For one that stays at its moment, that time is what the new clock shows then. */
function putOnItem(t: Record<string, any>) {
  const item = t.item_id ? get("SELECT id, due, remind_days FROM list_items WHERE id = ? AND done = 0", t.item_id) : undefined;
  if (!item?.due || item.remind_days == null) return;
  const days = daysTo(String(item.due), today(Number(t.next_run)));
  if (days >= 0) run("UPDATE list_items SET remind_days = ?, remind_time = ? WHERE id = ?", days, timeOf(Number(t.next_run)), item.id);
}

/** Their phone says where it is. Resolves to whether that changed anything. Only code that has made sure it is the owner may call this. */
export function phoneIsIn(zone: unknown, now = Date.now()): boolean {
  if (!isZone(zone)) return false;
  setKv("zone_heard", zone);
  const was = config.timezone;
  if (sameClock(zone, was, now)) return false;
  const to = sameClock(zone, homeZone, now) ? homeZone : zone;
  // What each one-off was set by is written down before the clock changes.
  const once = oneOffs(now);
  for (const t of once) if (!setBy(t)) stamp(t.id, was, Number(t.next_run));
  const repeating = all("SELECT id, cron, next_run FROM tasks WHERE enabled = 1 AND cron IS NOT NULL AND next_run > ?", now);
  config.timezone = to;
  setKv("zone", to);
  setKv("zone_at", String(now));
  setKv("zone_say", "yes");
  for (const t of repeating) {
    const at = Number(t.next_run);
    const next = nextCronRun(String(t.cron), new Date(now));
    const after = next && nextCronRun(String(t.cron), new Date(next));
    // The run that is due keeps its time of day; if that has gone by here, it still comes when it was going to. One that runs many times a day is only counted on.
    const moved = next && after && after - next < 12 * 60 * MIN ? next : sameTimeIn(at, was, to);
    run("UPDATE tasks SET next_run = ? WHERE id = ?", moved > now ? moved : at, t.id);
  }
  for (const t of all(`SELECT * FROM tasks WHERE id IN (${once.map((o) => Number(o.id)).join(",") || 0})`)) {
    const moved = t.source === DUE_SOURCE ? sameTimeIn(Number(t.next_run), setBy(t) ?? was, to) : 0;
    if (moved > now) stamp(t.id, to, moved);
    else putOnItem(t);
  }
  console.log(`[zone] now ${to}, from the owner's phone (was ${was})`);
  return true;
}

// ---- saying so, and asking -------------------------------------------------------------------------

type Ask = (words: string, id: number) => Promise<unknown>;
let ask: Ask | undefined;
/** The chat registers how a question with its two buttons is put. */
export const setZoneAsker = (fn: Ask | undefined) => void (ask = fn);

const shown = (ms: number, zone: string) => new Intl.DateTimeFormat("en-US", { timeZone: zone, weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }).format(ms);
const clock = (ms: number, zone: string) => new Intl.DateTimeFormat("en-US", { timeZone: zone, hour: "numeric", minute: "2-digit" }).format(ms);
/** Reminders soon to come that were set by another clock, and have not been asked about here. */
const toAsk = (now: number) =>
  oneOffs(now).filter((t) => {
    const by = setBy(t);
    return by && !t.paused && t.source !== DUE_SOURCE && t.zone_asked !== config.timezone && Number(t.next_run) < now + NEAR && !sameClock(by, config.timezone, now) && sameTimeIn(Number(t.next_run), by, config.timezone) > now + 5 * MIN;
  });

/** Every minute: once a new zone has held for a while, say so, and ask about the reminders set by the old clock. */
export async function zoneTick(now = Date.now()): Promise<void> {
  if (now - Number(kv("zone_at") ?? now) < SETTLED) return;
  const fresh = kv("zone_say") === "yes";
  // Away for longer: those that have come near since are asked about too, once a day and not at night.
  if (!fresh && (kv("zone_day") === today(now) || quietNow(now) || hhmm(now) < "09:00")) return;
  setKv("zone_say", "");
  setKv("zone_day", today(now));
  const here = config.timezone;
  const list = ask ? toAsk(now).slice(0, 12) : [];
  const name = zoneName(here, now);
  const said = !fresh ? "" : sameClock(here, homeZone, now) ? `You're back on ${name}, so I am too.` : `Your phone is on ${name}, so I am too now: the board, your morning plan, quiet hours and anything that repeats.`;
  if (!list.length) return void (said && (await notify(said, { quiet: true })));
  for (const t of list) run("UPDATE tasks SET zone_asked = ? WHERE id = ?", here, t.id);
  const id = Number(kv("zone_ask_n") ?? 0) + 1;
  setKv("zone_ask_n", String(id));
  setKv(`zone_ask:${id}`, JSON.stringify({ zone: here, tasks: list.map((t) => [Number(t.id), Number(t.next_run)]) }));
  const one = list.length === 1;
  const lines = list.map((t) => `- ${String(t.name).replace(/\s+/g, " ").slice(0, 100)}: ${shown(Number(t.next_run), setBy(t)!)} ${zoneName(setBy(t)!, now)}, which is ${today(Number(t.next_run), setBy(t)!) === today(Number(t.next_run)) ? clock(Number(t.next_run), here) : shown(Number(t.next_run), here)} here`);
  await ask!(`${said ? `${said}\n\n` : ""}${one ? "This reminder was" : "These reminders were"} set in another time zone:\n${lines.join("\n")}\n\nMove ${one ? "it" : "them"} to the same time of day here, or leave ${one ? "it" : "them"} at that moment?`, id);
}

/** The answer. Only what was on the question is moved, and only what still stands where it stood then. */
export function answerZone(id: number, move: boolean, now = Date.now()): string {
  let q: { zone: string; tasks: Array<[number, number]> } | undefined;
  try {
    q = JSON.parse(kv(`zone_ask:${id}`) || "null") ?? undefined;
  } catch {
    // nothing that can be read
  }
  setKv(`zone_ask:${id}`, "");
  if (!q) return "Already answered.";
  if (!move) return "Left as they were.";
  if (q.zone !== config.timezone) return "You're on another clock by now, so nothing was moved.";
  let n = 0;
  for (const [task, at] of q.tasks) {
    const t = get("SELECT * FROM tasks WHERE id = ? AND enabled = 1 AND next_run = ?", task, at);
    const by = t && setBy(t);
    const moved = by ? sameTimeIn(at, by, q.zone) : 0;
    if (!t || moved <= now) continue;
    stamp(task, q.zone, moved);
    putOnItem({ ...t, next_run: moved });
    n++;
  }
  const left = q.tasks.length - n;
  return `${n ? `Moved ${n} reminder${n === 1 ? "" : "s"} to the same time of day here.` : "Nothing was moved."}${left ? ` ${left} had already come, changed or gone past.` : ""}`;
}
