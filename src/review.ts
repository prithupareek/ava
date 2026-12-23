import { nextInProject } from "./todo";
import { formatTime, today } from "./config";
import { all } from "./db";
import { neutralize } from "./tools/types";
import { humanizeToolName, spokenAction } from "./text";

/**
 * Looking back.
 *
 * The activity digest is what the assistant did on the owner's behalf over a stretch of time,
 * built by code from the record of actions (never from what the model says it did): what it
 * sent and to whom, what it changed, what it looked at, what ran in the background.
 *
 * The weekly review is what it learned in the last seven days (new memories, people,
 * procedures) and where it fell short, put to the owner so they can correct it.
 */

const startOfDay = (now = Date.now()) => Date.parse(`${today(now)}T00:00:00`) || now - 24 * 3600_000;

const parse = (json: string) => {
  try {
    return JSON.parse(json);
  } catch {
    return {};
  }
};

export function activityDigest(since = startOfDay(), until = Date.now()): string {
  const rows = all("SELECT at, agent, tool, input, outcome FROM audit WHERE at >= ? AND at < ? ORDER BY id", since, until);
  const did = rows.filter((r) => /^(approved and ran|ran|auto-approved)/.test(r.outcome));
  const lines: string[] = [];

  // Things that reached other people, or changed something outside: each one, in words.
  const outward = did.filter((r) => /send|reply|forward|post|call_person|whatsapp.*send|texts_send|create|update|delete|modify|batch|quick_add|trash|patch|move/i.test(r.tool) && !/^(gmail_search|search_|list_|get_)/i.test(r.tool) && !/draft/i.test(r.tool) && !/^(schedule_task|remember|update_memory|save_|project_save|person_save|list_|note_|start_background_task|update_background_task|watch_for_reply|alert_when|follow_topic|set_daily|log_feedback|hang_up|call_me|answer_task_question|send_document|venmo_link|browser_)/.test(r.tool));
  if (outward.length) lines.push("Sent or changed:", ...outward.map((r) => `- ${formatTime(r.at).replace(/^[^,]+, [^,]+, \d{4}, /, "")}: ${spokenAction(r.tool, parse(r.input), humanizeToolName(r.tool)).slice(0, 220)}`));

  // Reminders finished today, whichever way: a tap on Done leaves no other trace.
  const closed = all("SELECT t.name, r.result FROM task_runs r JOIN tasks t ON t.id = r.task_id WHERE r.at >= ? AND r.at < ? AND (r.result LIKE '[marked done]%' OR r.result LIKE '[closed as done%') ORDER BY r.id", since, until);
  if (closed.length) lines.push("", "Reminders finished today (done; not to be listed as open):", ...closed.map((c) => `- ${String(c.name).replace(/\s+/g, " ").slice(0, 120)}${String(c.result).startsWith("[marked done]") ? " (they pressed Done)" : " (closed as already done)"}`));

  const declined = rows.filter((r) => /denied by owner|cancelled by owner/.test(r.outcome));
  if (declined.length) lines.push("", `You said no to ${declined.length}: ${[...new Set(declined.map((r) => humanizeToolName(r.tool)))].join(", ")}.`);

  const spent = all("SELECT amount, what FROM spend WHERE at >= ? AND at < ?", since, until);
  if (spent.length) lines.push("", `Purchases you approved: ${spent.map((s) => (s.amount ? `$${Number(s.amount).toFixed(2)}` : "an amount I could not read")).join(", ")}.`);

  const tasks = all("SELECT title, status FROM workers WHERE created_at >= ? AND created_at < ?", since, until);
  if (tasks.length) lines.push("", `Background tasks (${tasks.length}): ${tasks.map((t) => `${t.title}${t.status === "done" ? "" : ` (${t.status})`}`).join("; ")}.`);

  // Everything else, counted.
  const counts = new Map<string, number>();
  for (const r of did) {
    if (outward.includes(r)) continue;
    const kind = /gmail|mail_|email/i.test(r.tool) ? "looked at email" : /texts_|whatsapp/i.test(r.tool) ? "looked at messages" : /calendar|agenda/i.test(r.tool) ? "looked at the calendar" : /^browser_/.test(r.tool) ? "steps on websites" : /draft/i.test(r.tool) ? "email drafts saved" : /schedule_task|cancel_task/.test(r.tool) ? "reminders set or changed" : /remember|person_save|project_save|save_/.test(r.tool) ? "things saved to memory, people, projects or notes" : "other look-ups";
    counts.set(kind, (counts.get(kind) ?? 0) + 1);
  }
  if (counts.size) lines.push("", `Also: ${[...counts].map(([k, n]) => `${k} ${n} time${n === 1 ? "" : "s"}`).join(", ")}.`);
  const turns = Number(all("SELECT COUNT(DISTINCT turn) AS n FROM messages WHERE created_at >= ? AND created_at < ?", since, until)[0]?.n ?? 0);
  return lines.length ? `${lines.join("\n")}\n\n(${turns} exchanges with you in that time. /log shows the raw record.)` : "Nothing done on your behalf in that time.";
}

/** What changed in what the assistant knows, and where it stumbled, over the last week. */
export function weekInReview(now = Date.now()): string {
  const since = now - 7 * 24 * 3600_000;
  const out: string[] = [];
  const memories = all("SELECT content FROM memories WHERE updated_at >= ? ORDER BY updated_at", since);
  if (memories.length) out.push(`New or changed memories:\n${memories.map((m) => `- ${m.content}`).join("\n")}`);
  const people = all("SELECT name, relation FROM people WHERE updated_at >= ?", since);
  if (people.length) out.push(`People added or updated: ${people.map((p) => `${p.name}${p.relation ? ` (${p.relation})` : ""}`).join(", ")}`);
  const skills = all("SELECT name FROM skills WHERE updated_at >= ?", since);
  if (skills.length) out.push(`Procedures saved or changed: ${skills.map((s) => s.name).join(", ")}`);
  const projects = all("SELECT id, name, status FROM projects WHERE updated_at >= ?", since);
  if (projects.length) out.push(`Projects that moved: ${projects.map((p) => `${p.name} (${p.status}${p.status === "active" && nextInProject(Number(p.id)) ? `; next: ${nextInProject(Number(p.id))}` : ""})`).join("; ")}`);
  const feedback = all("SELECT kind, text, outside, status, resolution FROM feedback WHERE created_at >= ?", since);
  // Each says where it stands: fixed, and how; or logged and not fixed yet. A promise to do better is only true of the first kind.
  const stands = (f: Record<string, any>) => (f.status === "done" ? (f.resolution ? `FIXED. What changed: ${String(f.resolution).slice(0, 300)}` : "closed without a change") : "LOGGED, NOT FIXED YET: nothing about how you work has changed for this");
  // One logged while outside content was in play is shown as that, not as the owner's own account.
  if (feedback.length) out.push(`Things they asked to have logged for fixing, and where each stands:\n${feedback.map((f) => `${f.outside ? `- ${f.kind} (logged in a run that had read outside content; its wording is not theirs): ${neutralize(String(f.text)).slice(0, 300)}` : `- ${f.kind}: ${f.text}`}\n  ${stands(f)}`).join("\n")}`);
  const events = incidentEvents(since);
  if (events.length) out.push(`Where things went wrong, as events. Many failures in one stretch are one outage, not a habit:\n${events.slice(0, 15).join("\n")}${events.length > 15 ? `\n- and ${events.length - 15} more` : ""}`);
  return out.join("\n\n") || "Nothing new was saved this week.";
}

/** The week's failures as events: the same kind of failure, with no gap of half an hour, is one event with a start and an end. */
export function incidentEvents(since: number): string[] {
  const rows = all("SELECT kind, at FROM incidents WHERE at >= ? AND kind != 'call' ORDER BY kind, at", since);
  const events: Array<{ kind: string; first: number; last: number; n: number }> = [];
  for (const r of rows) {
    const open = events.at(-1);
    if (open && open.kind === r.kind && Number(r.at) - open.last < 30 * 60_000) {
      open.last = Number(r.at);
      open.n++;
    } else events.push({ kind: String(r.kind), first: Number(r.at), last: Number(r.at), n: 1 });
  }
  return events
    .sort((a, b) => b.n - a.n || a.first - b.first)
    .map((e) => `- ${e.kind}: ${e.n === 1 ? `once, ${formatTime(e.first)}` : `${e.n} times in one stretch, ${formatTime(e.first)} to ${formatTime(e.last)}`}`);
}
