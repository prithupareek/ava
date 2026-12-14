import { runTurn } from "./agent";
import { all, kv, run, setKv } from "./db";
import { incident } from "./feedback";
import { notify } from "./notify";
import { plainText } from "./text";

/**
 * A small durable record of things that started a turn and must not be lost.
 *
 * Each event source starts its turn directly, and turns run one at a time. What that leaves
 * open is a crash or a power cut in the middle of one: the message that started it has
 * already been taken from the chat service, a due reminder has already been marked as run,
 * and the batch of mail the regular look was reading has already been marked as seen. So
 * each of those is written here when it begins and marked when it ends, and at start-up
 * whatever was begun and never ended is picked up again, once.
 *
 * A second try can repeat something the first try did before it died. What limits that:
 * anything that reaches another person or changes something they see asks on a card either
 * way, and the turn is told that it is a second try.
 */

/** Note that something has begun. Returns its number, or undefined when this very thing (the same message, say) is already on record. */
export function begun(source: "owner" | "look", what: string, payload = "", now = Date.now()): number | undefined {
  const r = run("INSERT OR IGNORE INTO events (source, what, payload, status, at) VALUES (?, ?, ?, 'begun', ?)", source, what.slice(0, 200), payload.slice(0, 20_000), now);
  return r.changes ? Number(r.lastInsertRowid) : undefined;
}

/** It ended, one way or another: answered, failed with an apology, or dropped on purpose. Its words are no longer kept. */
export function ended(id: number | undefined, now = Date.now()): void {
  if (id !== undefined) run("UPDATE events SET status = 'ended', payload = '', ended_at = ? WHERE id = ?", now, id);
}

const RECENT = 45 * 60_000;

/**
 * At start-up: pick up what was begun and never ended. A message of the owner's from the last
 * while is answered now; an older one is only reported, since an answer hours late to a
 * question they have moved on from helps nobody. A look at the mail that never finished is
 * done again from where it started. Returns how many things were picked up.
 */
export async function recoverEvents(now = Date.now()): Promise<number> {
  run("DELETE FROM events WHERE status = 'ended' AND at < ?", now - 7 * 24 * 3600_000);
  const left = all("SELECT id, source, what, payload, at FROM events WHERE status = 'begun' ORDER BY id");
  let picked = 0;
  let stale = 0;
  for (const e of left) {
    run("UPDATE events SET status = 'ended', payload = '', ended_at = ? WHERE id = ?", now, e.id);
    if (e.source === "look") {
      // The mark of what has been read goes back to where that look began, so nothing in it is skipped.
      const since = Number(e.what);
      if (since && since < Number(kv("inbox_seen") ?? 0)) setKv("inbox_seen", String(since));
      picked++;
      continue;
    }
    if (now - Number(e.at) > RECENT || !String(e.payload).trim()) {
      stale++;
      continue;
    }
    picked++;
    incident("picked up after a restart", `an unanswered message from ${new Date(Number(e.at)).toISOString()}`);
    try {
      const reply = await runTurn({
        channel: "telegram",
        content: String(e.payload),
        systemNote: "[From the system, not from them: you stopped unexpectedly before this message of theirs was answered, and have been started again. Answer it now. If the records show that part of it was already done before you stopped (a reminder set, a card raised), do not do that part a second time.]",
      });
      await notify(plainText(reply));
    } catch (err) {
      console.error("[inbox] could not answer a message left over from before the restart:", (err as Error).message);
      stale++;
    }
  }
  if (stale) await notify(`I stopped unexpectedly earlier and ${stale === 1 ? "a message of yours was" : `${stale} messages of yours were`} left unanswered. Send ${stale === 1 ? "it" : "them"} again if ${stale === 1 ? "it still matters" : "they still matter"}.`, { quiet: true });
  if (picked || stale) console.log(`[inbox] after the restart: ${picked} thing(s) picked up again, ${stale} too old to answer`);
  return picked;
}
