import { nextInProject } from "./todo";
import { createHash } from "node:crypto";
import { config, formatTime, today } from "./config";
import { all, get, kv, setKv } from "./db";
import { sendDocument } from "./documents";
import { agenda, renderAgenda } from "./tools/brief";

/**
 * One page with everything current: today, what is waiting, what is running. It is a document
 * like any other (private, one link that stays the same), put together by code from the
 * assistant's own records, and republished when its contents have changed.
 */

export async function homeBody(now = Date.now()): Promise<string> {
  const day = 24 * 3600_000;
  const startOfToday = Date.parse(`${today(now)}T00:00:00`) || now;
  const cal = await agenda(Math.min(now, startOfToday), now + 2 * day).catch(() => ({ items: [], problems: ["could not read the calendar"] }));
  const parts: string[] = [];
  parts.push(`## Today and tomorrow\n\n${renderAgenda(cal.items.filter((i) => i.end >= now - 3600_000)).split("\n").map((l) => (l.startsWith("  ") ? `- ${l.trim()}` : `**${l}**\n`)).join("\n")}`);

  const reminders = all("SELECT name, next_run, cron FROM tasks WHERE enabled = 1 AND next_run IS NOT NULL AND next_run < ? ORDER BY next_run LIMIT 15", now + 7 * day);
  if (reminders.length) parts.push(`## Coming up\n\n${reminders.map((t) => `- ${formatTime(t.next_run)}: ${t.name}${t.cron ? " (repeats)" : ""}`).join("\n")}`);

  const projects = all("SELECT id, name, goal FROM projects WHERE status = 'active' ORDER BY updated_at DESC");
  if (projects.length) parts.push(`## Projects\n\n${projects.map((p) => `- **${p.name}**: ${nextInProject(Number(p.id)) ? `next, ${nextInProject(Number(p.id))}` : p.goal}`).join("\n")}`);

  const lists = all("SELECT list, COUNT(*) AS n FROM list_items WHERE done = 0 GROUP BY list ORDER BY list");
  for (const l of lists) {
    const items = all("SELECT text FROM list_items WHERE list = ? AND done = 0 ORDER BY id LIMIT 12", l.list);
    parts.push(`## ${String(l.list)[0].toUpperCase()}${String(l.list).slice(1)} (${l.n} open)\n\n${items.map((i) => `- [ ] ${i.text}`).join("\n")}${l.n > items.length ? `\n- and ${l.n - items.length} more` : ""}`);
  }

  const waiting = [
    ...all("SELECT who, where_ AS place, about, created_at FROM watches WHERE enabled = 1 AND quiet = 1").map((w) => `No reply yet from ${w.who} to what you sent ${formatTime(w.created_at)}`),
    ...all("SELECT who, where_ AS place, until FROM watches WHERE enabled = 1 AND quiet = 0").map((w) => `Watching for ${w.who} (${w.place === "texts" ? "text" : w.place})`),
    ...all("SELECT kind, what FROM alerts WHERE enabled = 1").map((a) => `${a.kind === "digest" ? "Round-up" : "Alert"}: ${a.what}`),
    ...all("SELECT title FROM workers WHERE status = 'running'").map((w) => `Working on: ${w.title}`),
  ];
  if (waiting.length) parts.push(`## Waiting and watching\n\n${waiting.map((w) => `- ${w}`).join("\n")}`);

  const docs = all("SELECT title, url, updated_at FROM documents WHERE url IS NOT NULL AND (key IS NULL OR key != 'home') ORDER BY updated_at DESC LIMIT 8");
  if (docs.length) parts.push(`## Recent pages\n\n${docs.map((d) => `- [${String(d.title).replace(/[\[\]]/g, "")}](${d.url}), ${formatTime(d.updated_at)}`).join("\n")}`);

  return parts.join("\n\n");
}

/** Build the page and publish it; the link stays the same from one time to the next. */
export async function sendHome(): Promise<string> {
  const body = await homeBody();
  const sent = await sendDocument({ title: `${config.assistantName} home`, key: "home", body });
  // Without the times, which change every minute, so a refresh happens only when something real has.
  setKv("home_hash", hash(body));
  return sent.url;
}

const hash = (body: string) => createHash("sha1").update(body).digest("hex");

/** Called now and then: if they have a home page and what it shows has changed, publish it again. */
export async function refreshHome(): Promise<void> {
  if (!get("SELECT 1 AS x FROM documents WHERE key = 'home' AND url IS NOT NULL")) return;
  const last = Number(kv("home_at") ?? 0);
  if (Date.now() - last < 30 * 60_000) return;
  const body = await homeBody();
  if (hash(body) === kv("home_hash")) return;
  setKv("home_at", String(Date.now()));
  await sendHome();
}

/**
 * What the assistant knows, as one private page: memories, people, projects. For giving to
 * Claude on the web, where nothing on this Mac can be reached: the owner adds the page to a
 * claude.ai project, or pastes its link into a chat.
 */
export async function sendKnowledge(): Promise<string> {
  const memories = all("SELECT category, content FROM memories ORDER BY category, id");
  const byCategory = new Map<string, string[]>();
  for (const m of memories) byCategory.set(m.category, [...(byCategory.get(m.category) ?? []), m.content]);
  const people = all("SELECT name, relation, aliases, reach, notes FROM people ORDER BY name");
  const projects = all("SELECT id, name, goal, status, notes FROM projects WHERE status IN ('active', 'paused') ORDER BY updated_at DESC");
  const parts = [
    `This is what ${config.assistantName}, my personal assistant, has on file about me. It is kept up to date by ${config.assistantName}.`,
    ...[...byCategory].map(([c, items]) => `## ${c[0].toUpperCase()}${c.slice(1)}\n\n${items.map((i) => `- ${i}`).join("\n")}`),
    people.length ? `## People\n\n${people.map((p) => `- **${p.name}**${p.relation ? `, ${p.relation}` : ""}${p.aliases ? ` (also called ${p.aliases})` : ""}${p.reach ? `. Reached by ${p.reach}` : ""}${p.notes ? `. ${String(p.notes).replace(/\n/g, " ")}` : ""}`).join("\n")}` : "",
    ...projects.map((p) => `## Project: ${p.name}\n\n**Goal:** ${p.goal}\n\n**Status:** ${p.status}${nextInProject(Number(p.id)) ? `\n\n**Next:** ${nextInProject(Number(p.id))}` : ""}${p.notes ? `\n\n${p.notes}` : ""}`),
  ].filter(Boolean);
  return (await sendDocument({ title: `What ${config.assistantName} knows`, key: "knowledge", body: parts.join("\n\n") })).url;
}

/** Once a day, if that page exists, bring it up to date. */
export async function refreshKnowledge(): Promise<void> {
  if (!get("SELECT 1 AS x FROM documents WHERE key = 'knowledge' AND url IS NOT NULL")) return;
  const day = today();
  if (kv("knowledge_day") === day) return;
  setKv("knowledge_day", day);
  await sendKnowledge();
}
