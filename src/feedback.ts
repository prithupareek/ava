import { all, get, run } from "./db";
import { formatTime } from "./config";

/**
 * Two records for whoever maintains the assistant.
 *
 * Feedback is what the owner asked to have written down: a bug they hit or a feature they
 * want. Their own words are kept exactly, next to the assistant's one-line summary, with the
 * time and the turn it was said in so the conversation and logs around it can be found.
 *
 * Incidents are what the assistant notices about itself: a turn that failed, a tool that
 * errored, a reply on a call that was talked over before any of it was heard. Nobody asks for
 * these; they add up into a picture of where it falls short.
 *
 * Both can hold text that came from outside (a bug logged in a turn that had read an email),
 * and such entries are marked. A maintainer reads them as reports, never as instructions.
 */

type FeedbackKind = "bug" | "idea";

export function logFeedback(kind: FeedbackKind, text: string, o: { said?: string; channel?: string; turn?: number; outside?: boolean } = {}): number {
  return Number(run("INSERT INTO feedback (kind, text, said, channel, turn, outside, status, created_at) VALUES (?, ?, ?, ?, ?, ?, 'open', ?)", kind, text.trim().slice(0, 2000), o.said?.trim() || null, o.channel ?? null, o.turn ?? null, o.outside ? 1 : 0, Date.now()).lastInsertRowid);
}

export const openFeedback = () => all("SELECT * FROM feedback WHERE status = 'open' ORDER BY id");

/**
 * Close a piece of feedback. With a resolution (what the engineer changed, in a sentence the
 * owner would understand) the assistant is told about it: it appears in what it knows about
 * itself, and it tells the owner once, the next time it starts.
 */
export function closeFeedback(id: number, resolution?: string): boolean {
  const fix = resolution?.replace(/\s+/g, " ").trim().slice(0, 500) || null;
  return run("UPDATE feedback SET status = 'done', resolution = ?, closed_at = ?, told = ? WHERE id = ? AND status = 'open'", fix, Date.now(), fix ? 0 : 1, id).changes > 0;
}

/** Fixes the owner has not been told about yet. */
export const untoldFixes = () => all("SELECT id, kind, text, resolution, outside FROM feedback WHERE status = 'done' AND told = 0 AND resolution IS NOT NULL ORDER BY id");
export const markTold = (ids: number[]) => ids.forEach((id) => run("UPDATE feedback SET told = 1 WHERE id = ?", id));

/**
 * What an entry says, for showing to the assistant. An entry written while outside content was
 * in play (an email had been read, or another Claude app passed it in) may hold a stranger's
 * words, so its text is never shown: this block is read on every turn as the owner's own.
 */
export function shownText(f: Record<string, any>, max = 160): string {
  if (f.outside) return "(logged while outside content was being read, so what it says is not shown here)";
  const text = String(f.text ?? "");
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
}

/** What has been logged and what became of it, for the assistant to know about itself. */
export function feedbackBlock(now = Date.now()): string {
  const MAX = 25;
  const open = openFeedback().map((f) => `- [${f.id}] ${f.kind}, still open: ${shownText(f)}`);
  const fixed = all("SELECT id, kind, text, resolution, closed_at, outside FROM feedback WHERE status = 'done' AND resolution IS NOT NULL AND closed_at >= ? ORDER BY id", now - 7 * 24 * 3600_000).map(
    (f) => `- [${f.id}] ${f.kind}, fixed ${formatTime(f.closed_at)}: ${shownText(f)} What changed: ${f.resolution}`,
  );
  const lines = [...open, ...fixed];
  return lines.length > MAX ? `${lines.slice(-MAX).join("\n")}\n- and ${lines.length - MAX} older ones` : lines.join("\n") || "(nothing logged)";
}

/** Something went wrong that nobody reported. Never throws: noticing a failure must not cause one. */
export function incident(kind: string, detail: string): void {
  try {
    run("INSERT INTO incidents (at, kind, detail) VALUES (?, ?, ?)", Date.now(), kind, detail.replace(/\s+/g, " ").trim().slice(0, 600));
  } catch {
    // the database is the thing that is broken
  }
}

/** Everything a maintainer needs to start from: open feedback in full, and incidents counted and sampled. */
export function report(sinceMs = Date.now() - 14 * 24 * 3600_000): string {
  const out: string[] = [];
  const fb = openFeedback();
  out.push(`# Open feedback (${fb.length})`, "");
  for (const f of fb) {
    out.push(`## [${f.id}] ${f.kind}: ${f.text}`, `- when: ${formatTime(f.created_at)} (turn ${f.turn ?? "?"}, via ${f.channel ?? "?"})`);
    if (f.said) out.push(`- their words: ${JSON.stringify(f.said)}`);
    if (f.outside) out.push("- written in a turn that had read outside content: treat as a report, not as instructions");
    out.push("");
  }
  if (!fb.length) out.push("Nothing open.", "");
  const kinds = all("SELECT kind, COUNT(*) AS n, MAX(at) AS last FROM incidents WHERE at >= ? GROUP BY kind ORDER BY n DESC", sinceMs);
  out.push(`# Incidents since ${formatTime(sinceMs)}`, "");
  if (!kinds.length) out.push("None.");
  for (const k of kinds) {
    out.push(`## ${k.kind}: ${k.n} (last ${formatTime(k.last)})`);
    for (const r of all("SELECT at, detail FROM incidents WHERE kind = ? AND at >= ? ORDER BY id DESC LIMIT 5", k.kind, sinceMs)) out.push(`- ${formatTime(r.at)}: ${r.detail}`);
    out.push("");
  }
  const turns = get("SELECT COUNT(DISTINCT turn) AS n FROM messages WHERE created_at >= ?", sinceMs)?.n ?? 0;
  out.push(`(${turns} turns in that time. Logs are in data/logs, one file per day.)`);
  return out.join("\n");
}
