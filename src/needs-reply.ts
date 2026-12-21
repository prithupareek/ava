import { formatTime } from "./config";
import { all } from "./db";
import { connectorTools } from "./connectors";
import { lookUp } from "./tools";
import { mailQueryInput, mailTool } from "./tools/brief";
import { googleTools } from "./tools/google";
import { on, textsUnanswered } from "./tools/mac";
import { ToolDef, neutralize } from "./tools/types";
import { waUnanswered, whatsappOn } from "./whatsapp";

/**
 * Who is waiting on the owner: every conversation, by text, WhatsApp or email, where the last
 * word is not theirs. Worked out by code from the messages themselves each time it is asked
 * for, so it never depends on what the assistant happened to read earlier or remembers.
 * What other people wrote is outside content, here as anywhere.
 */
export interface Waiting {
  /** "texts:<chat>", "whatsapp:<key>" or "email:<thread id>". */
  key: string;
  where: "text" | "WhatsApp" | "email";
  who: string;
  at: number;
  preview: string;
  count: number;
  /** Someone in their contacts, or a mail thread they have written in before. */
  known: boolean;
}

const AUTOMATED = /no-?reply|do-?not-?reply|notification|mailer|newsletter|digest|receipts?|billing|invoice|alerts?@|updates?@|news@|info@|hello@|team@|support@|marketing|bounce|calendar-notification|@.*\.(?:substack|mailchimp|sendgrid)\./i;

interface Mail {
  thread: string;
  from: string;
  subject: string;
  at: number;
  preview: string;
}
function mailsIn(json: unknown, out: Mail[] = [], depth = 0): Mail[] {
  if (!json || typeof json !== "object" || depth > 5) return out;
  if (Array.isArray(json)) {
    for (const x of json) mailsIn(x, out, depth + 1);
    return out;
  }
  const o = json as Record<string, any>;
  if (typeof o.subject === "string" && (o.sender || o.from || o.to)) {
    const when = o.messageTimestamp || o.internalDate || o.date;
    const at = when ? (Number.isFinite(Number(when)) ? Number(when) : Date.parse(String(when))) : 0;
    out.push({ thread: String(o.threadId ?? o.thread_id ?? o.messageId ?? o.id ?? ""), from: String(o.sender ?? o.from ?? ""), subject: o.subject, at: Number.isNaN(at) ? 0 : at, preview: String(o.preview?.body ?? o.snippet ?? o.messageText ?? "").replace(/\s+/g, " ").slice(0, 100) });
    return out;
  }
  for (const v of Object.values(o)) mailsIn(v, out, depth + 1);
  return out;
}
const parse = (text: string): Mail[] => {
  const start = text.indexOf("{");
  if (start < 0) return [];
  try {
    return mailsIn(JSON.parse(text.slice(start, text.lastIndexOf("}") + 1)));
  } catch {
    return [];
  }
};

let mailCache: { at: number; days: number; rows: Waiting[] } | undefined;
/** Mail threads from a person, in the inbox, that the owner has not written back in since the newest message arrived. */
async function mailWaiting(days: number, now: number): Promise<Waiting[]> {
  if (mailCache && mailCache.days === days && now - mailCache.at < 5 * 60_000) return mailCache.rows;
  const tool = mailTool([...googleTools, ...(await connectorTools())]);
  if (!tool) return [];
  const inbox = parse(await lookUp(tool, mailQueryInput(tool, `in:inbox -category:promotions -category:social -category:updates -category:forums newer_than:${days}d`, 60), "needs a reply"));
  const sent = parse(await lookUp(tool, mailQueryInput(tool, `in:sent newer_than:${days}d`, 80), "needs a reply"));
  const answered = new Map<string, number>();
  for (const m of sent) if (m.thread) answered.set(m.thread, Math.max(answered.get(m.thread) ?? 0, m.at));
  const newest = new Map<string, Mail & { count: number }>();
  for (const m of inbox) {
    if (!m.thread || AUTOMATED.test(m.from)) continue;
    const had = newest.get(m.thread);
    if (!had || m.at > had.at) newest.set(m.thread, { ...m, count: (had?.count ?? 0) + 1 });
    else had.count++;
  }
  const rows: Waiting[] = [];
  for (const m of newest.values()) {
    const mine = answered.get(m.thread);
    if (mine !== undefined && mine >= m.at) continue;
    rows.push({ key: `email:${m.thread}`, where: "email", who: m.from.replace(/\s*<[^>]*>\s*$/, "").replace(/^"|"$/g, "").trim() || m.from, at: m.at, preview: `${m.subject}${m.preview ? `: ${m.preview}` : ""}`.slice(0, 140), count: m.count, known: mine !== undefined });
  }
  mailCache = { at: now, days, rows };
  return rows;
}

/** Everyone waiting on the owner, people they know first, then newest first. A place that cannot be read just now is left out and named in `missed`. */
export async function needsReply(days = 14, now = Date.now()): Promise<{ rows: Waiting[]; missed: string[] }> {
  const rows: Waiting[] = [];
  const missed: string[] = [];
  const attempt = async (name: string, fn: () => Waiting[] | Promise<Waiting[]>) => {
    try {
      rows.push(...(await fn()));
    } catch (e) {
      console.warn(`[needs a reply] could not read ${name}: ${(e as Error).message.slice(0, 120)}`);
      missed.push(name);
    }
  };
  if (on("messages")) await attempt("texts", () => textsUnanswered(days, now).map((t) => ({ key: `texts:${t.chat}`, where: "text" as const, who: t.who, at: t.at, preview: t.preview, count: t.count, known: t.known })));
  if (whatsappOn()) await attempt("WhatsApp", () => waUnanswered(days, now).map((u) => ({ key: `whatsapp:${u.key}`, where: "WhatsApp" as const, who: u.who, at: u.at, preview: u.preview, count: u.count, known: !/^an unknown number|^someone not in your contacts|not in your contacts\)/.test(u.who) })));
  await attempt("email", () => mailWaiting(days, now));
  // A conversation they ticked as needing no answer stays off the list until something newer arrives in it.
  // Keys are compared without regard to case: the assistant gives them back in lower case.
  const dismissed = new Map<string, number>();
  for (const s of all("SELECT key, at FROM settled WHERE key LIKE 'reply:%' AND at > ? ORDER BY at", now - 45 * 24 * 3600_000)) dismissed.set(String(s.key).slice(6).toLowerCase(), Number(s.at));
  const open = rows.filter((w) => !((dismissed.get(w.key.slice(0, 220).toLowerCase()) ?? 0) >= w.at));
  open.sort((a, b) => Number(b.known) - Number(a.known) || b.at - a.at);
  return { rows: open, missed };
}

/** The same, as lines for the assistant: who, where, when, and the start of what they wrote. */
export async function needsReplyText(days = 14, limit = 12, now = Date.now()): Promise<{ text: string; any: boolean }> {
  const { rows, missed } = await needsReply(days, now);
  const line = (w: Waiting) => `- reply:${neutralize(w.key).slice(0, 120)} | ${neutralize(w.who).slice(0, 80)} | by ${w.where} | ${formatTime(w.at)}${w.count > 1 ? ` | ${w.count} messages` : ""}${w.known ? "" : " | not someone they have written to before"} | ${neutralize(w.preview)}`;
  const shown = rows.slice(0, limit);
  const head = `Conversations where the last word is not theirs, in the last ${days} days, worked out from the messages themselves just now (people they know first, then newest first). Not every one needs an answer: a thank-you, a sign-off or a notice does not. Before saying they owe someone a reply, open that conversation and read it.`;
  const text = [head, shown.length ? shown.map(line).join("\n") : "None: in every conversation the last word is theirs.", rows.length > shown.length ? `(and ${rows.length - shown.length} more, older or from people they do not know)` : "", missed.length ? `Could not be read just now, so not counted: ${missed.join(", ")}.` : ""].filter(Boolean).join("\n");
  return { text, any: rows.length > 0 };
}

export const replyTools: ToolDef[] = [
  {
    name: "needs_reply",
    description:
      "Who is waiting on them: every conversation by text, WhatsApp and email where the last word is not theirs, worked out from the messages themselves at this moment, people they know first. Use it whenever they ask what needs a reply, who they owe an answer, or what they have not responded to; never answer that from memory or from what you read earlier. It lists conversations, not verdicts: open one (texts_recent, whatsapp_chat, the mail thread) before saying it needs an answer.",
    risk: "read",
    untrustedOutput: true,
    input_schema: { type: "object", properties: { days: { type: "integer", description: "How far back. Default 14, at most 45." } } },
    async run(input) {
      return (await needsReplyText(Math.min(45, Math.max(1, Number(input.days) || 14)), 20)).text;
    },
  },
];
