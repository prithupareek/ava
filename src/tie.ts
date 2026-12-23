import { connectorTools } from "./connectors";
import { all, get, run } from "./db";
import type { Waiting } from "./needs-reply";
import { notify } from "./notify";
import { conversationOf } from "./replies";
import { logOn } from "./todo";
import { lookUp } from "./tools";
import { mailQueryInput, mailTool } from "./tools/brief";
import { googleTools } from "./tools/google";
import { settle } from "./tools/open";

/**
 * A to-do that is really an answer someone is waiting for ("Reply to Ada with times") and the
 * conversation it is about are one thing. Here the two are tied together, by code: the to-do is
 * then shown with who is waiting, with the message itself, and it is known when the owner has
 * written back, wherever they did that.
 */
const WRITES = /^(?:reply|respond|answer|get back|write back|write to|e-?mail|text|message|whatsapp)\b/i;
const ANSWERS = /^(?:reply|respond|answer|get back|write back)\b/i;
/** Whether these words are about writing to someone, and not a task that only mentions them. */
export const isReplyTodo = (text: string) => WRITES.test(text.trim());

/** Who it is to, by first and last name: from its own words, or, when they give only one name, from the notes kept with it. */
export function personIn(text: string, notes = ""): string {
  const rest = text.trim().match(/^(?:reply|respond|answer|get back|write back|write|e-?mail|text|message|whatsapp)(?:\s+back)?(?:\s+to)?\s+(.+)$/i)?.[1] ?? "";
  // A name begins with a capital, which is looked for only after the verb.
  const m = rest.match(/^(\p{Lu}[\p{L}'\u2019-]+(?:\s+(?:(?:de|da|van|von|del|bin|al)\s+)?\p{Lu}[\p{L}'\u2019-]+){0,2})/u);
  if (!m) return "";
  const name = m[1].trim().replace(/['\u2019]s$/, "");
  if (/\s/.test(name)) return name;
  return notes.match(new RegExp(`(?<![\\p{L}])${name}\\s+\\p{Lu}[\\p{L}'\\u2019-]+`, "u"))?.[0].replace(/['\u2019]s$/, "") ?? "";
}
const wordsOf = (s: string) => s.toLowerCase().normalize("NFD").replace(/\p{M}/gu, "").split(/[^\p{L}\p{N}]+/u).filter(Boolean);
const isThem = (who: string, name: string) => {
  const have = wordsOf(who);
  return wordsOf(name).every((w) => have.includes(w));
};

/** The newest mail conversation with someone of that name, wherever it is filed: one they put away or threw away by mistake is still owed an answer. */
async function mailWith(name: string): Promise<string | undefined> {
  const tool = mailTool([...googleTools, ...(await connectorTools())]);
  if (!tool) return undefined;
  const answer = await lookUp(tool, mailQueryInput(tool, `from:(${wordsOf(name).join(" ")}) in:anywhere -in:spam newer_than:45d`, 15), "whose reply is owed");
  let best: { at: number; thread: string } | undefined;
  const walk = (o: any, depth = 0) => {
    if (!o || typeof o !== "object" || depth > 6) return;
    if (Array.isArray(o)) return void o.forEach((x) => walk(x, depth + 1));
    if (typeof o.threadId === "string" && (o.sender || o.from)) {
      const at = Number.isFinite(Number(o.messageTimestamp)) ? Number(o.messageTimestamp) : Date.parse(String(o.messageTimestamp ?? "")) || 0;
      if (isThem(String(o.sender ?? o.from), name) && at > (best?.at ?? 0)) best = { at, thread: o.threadId };
      return;
    }
    Object.values(o).forEach((x) => walk(x, depth + 1));
  };
  try {
    walk(JSON.parse(answer.slice(answer.indexOf("{"), answer.lastIndexOf("}") + 1)));
  } catch {
    return undefined;
  }
  return best && `email:${best.thread}`;
}

const looked = new Map<number, number>();
let cache: { at: number; rows: Waiting[]; keys: string } | undefined;
/** Tests start over. */
export const forgetTies = () => (looked.clear(), void (cache = undefined));

/**
 * Tie the open to-dos to their conversations, and give the ones that are waiting but were not
 * among those just read (put away, or older than is looked at): the to-do says an answer is owed.
 */
export async function tieTodos(rows: Waiting[], now = Date.now()): Promise<Waiting[]> {
  const todos = all("SELECT id, text, notes, about, created_at FROM list_items WHERE done = 0 AND (list = 'to-do' OR project_id IS NOT NULL) ORDER BY id LIMIT 300").filter((t) => t.about || isReplyTodo(String(t.text)));
  for (const t of todos) {
    if (t.about) continue;
    const name = personIn(String(t.text), String(t.notes ?? ""));
    if (!name || now - (looked.get(Number(t.id)) ?? 0) < 6 * 3600_000) continue;
    const here = rows.filter((w) => !w.invite && isThem(w.who.replace(/ in (?:the group )?".*$/, ""), name));
    let key: string | undefined = here.length === 1 ? here[0].key : undefined;
    try {
      if (!key && !/^(?:text|message|whatsapp)\b/i.test(String(t.text))) key = await mailWith(name);
      looked.set(Number(t.id), now);
    } catch (e) {
      console.warn(`[list] could not look for the conversation a to-do is about: ${(e as Error).message.slice(0, 120)}`);
    }
    if (key) run("UPDATE list_items SET about = ? WHERE id = ?", (t.about = key), t.id);
  }

  const have = new Set(rows.map((w) => w.key.toLowerCase()));
  const missing = todos.filter((t) => t.about && /^(?:email|texts|whatsapp):/.test(String(t.about)) && !have.has(String(t.about).toLowerCase())).slice(0, 12);
  const keys = missing.map((t) => `${t.id}=${t.about}`).join("|");
  if (cache && cache.keys === keys && now - cache.at < 5 * 60_000) return cache.rows;
  const out: Waiting[] = [];
  for (const t of missing) {
    const key = String(t.about);
    if (out.some((w) => w.key === key)) continue;
    try {
      const c = await conversationOf({ key, where: "email", who: "", at: 0, preview: "", count: 1, known: true, tied: true });
      const last = c.messages.at(-1);
      const theirs = c.messages.filter((m) => !m.mine).at(-1);
      if (!last || !theirs) continue;
      if (last.mine) wroteBack(Number(t.id), String(t.text), theirs.who, last.at, Number(t.created_at), now);
      else out.push({ key, where: key.startsWith("texts:") ? "text" : key.startsWith("whatsapp:") ? "WhatsApp" : "email", who: theirs.who, at: last.at, preview: `${c.subject ? `${c.subject}: ` : ""}${last.text}`.replace(/\s+/g, " ").slice(0, 200), count: 1, known: true, need: true, tied: true, full: last.text });
    } catch (e) {
      console.warn(`[list] could not read the conversation a to-do is about: ${(e as Error).message.slice(0, 120)}`);
      // What was known a little while ago is better than dropping someone off the list.
      const was = cache?.rows.find((w) => w.key === key);
      if (was) out.push(was);
    }
  }
  cache = { at: now, rows: out, keys: todos.length ? keys : "" };
  return out;
}

/** The owner has written since the to-do was made. When answering was all it asked, it is done, and they are told; otherwise that is noted on it, and theirs to close. */
function wroteBack(id: number, text: string, who: string, at: number, made: number, now: number) {
  if (at <= made || get("SELECT 1 FROM item_log WHERE item_id = ? AND entry LIKE 'You wrote back%' AND at >= ?", id, at)) return;
  logOn(id, `You wrote back to ${who.slice(0, 60)}`, "seen in the conversation", false, at);
  if (!ANSWERS.test(text)) return;
  settle(`item:${id}`, "done", text.slice(0, 160), { because: "you answered them", now });
  void notify(`Closed on your list, since you wrote back to ${who.slice(0, 60)}: ${text.slice(0, 120)}.\nIf that's wrong, tell me and I'll put it back.`, { quiet: true }).catch(() => {});
}
