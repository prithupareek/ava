import crypto from "node:crypto";
import { config } from "./config";
import { connectorTools } from "./connectors";
import { get, run } from "./db";
import type { Waiting } from "./needs-reply";
import { lookUp } from "./tools";
import { groupFor, macTools, textsIn } from "./tools/mac";
import { INVISIBLE, ToolDef, ToolError } from "./tools/types";
import { waAddress, waFind, waMessages } from "./whatsapp";

/**
 * Answering someone from the board. The conversation is read by code, and so is who an answer
 * goes to: never from the draft, or from anything a model said. The assistant only writes words
 * into a draft the owner asked for; the owner reads them, changes them, and sends them.
 */
export interface Said {
  who: string;
  at: number;
  mine: boolean;
  text: string;
}
export interface Conversation {
  /** Who the answer goes to, as shown beside it. */
  to: string;
  subject?: string;
  /** Others on a mail thread, who are copied only when the owner says so. */
  others: string[];
  messages: Said[];
  /** Changes when who it goes to changes: what is sent goes to exactly who was shown. */
  print: string;
  tool: ToolDef;
  input: (text: string, all: boolean) => Record<string, unknown>;
}

/** Reading over the internet fails for a moment now and then. A look-up is safe to repeat, so it is: twice more, a little later each time. */
export const again = { waits: [1000, 4000] };
async function patiently<T>(read: () => Promise<T>): Promise<T> {
  for (const wait of again.waits) {
    try {
      return await read();
    } catch {
      await new Promise((ok) => setTimeout(ok, wait));
    }
  }
  return read();
}

const ADDRESS = /[^\s<>"',;:()[\]]+@[^\s<>"',;:()[\]]+\.[^\s<>"',;:()[\]]+/g;
const addresses = (v: unknown) => (String(v ?? "").match(ADDRESS) ?? []).map((a) => a.toLowerCase());
const nameIn = (from: string) => from.replace(/\s*<[^>]*>\s*$/, "").replace(/^"|"$/g, "").trim() || from;
/** What they wrote this time, without the earlier mail quoted under it. */
export function withoutQuoted(text: string): string {
  const lines = text.replace(/\r/g, "").split("\n");
  const cut = lines.findIndex((l, i) => /^\s*>/.test(l) || /^\s*-{2,}\s*(original|forwarded) message/i.test(l) || (/^\s*On\b.{8,}/.test(l) && /\bwrote:\s*$/.test(`${l} ${lines[i + 1] ?? ""}`.trim())) || (/^\s*From:\s/.test(l) && /^\s*(Sent|Date|To):\s/.test(lines[i + 1] ?? "")));
  const own = (cut > 0 ? lines.slice(0, cut) : lines).join("\n").trim();
  return (own || text.trim()).replace(/\n{3,}/g, "\n\n");
}

/** A mail thread, from the service's answer: its messages, and who an answer to the newest one from someone else goes to. */
export function mailThread(text: string, own: string[] = config.ownerEmails): Pick<Conversation, "subject" | "messages"> & { to: string; address: string; others: string[] } {
  const raw = JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1));
  const list: any[] = [];
  const walk = (o: any, depth = 0) => {
    if (!o || typeof o !== "object" || depth > 5) return;
    if (Array.isArray(o)) return void o.forEach((x) => walk(x, depth + 1));
    if (o.messageId && (o.sender || o.from)) return void list.push(o);
    Object.values(o).forEach((x) => walk(x, depth + 1));
  };
  walk(raw);
  const header = (m: any, name: string) => String((m.payload?.headers ?? []).find((h: any) => String(h?.name).toLowerCase() === name)?.value ?? "");
  const time = (m: any) => (Number.isFinite(Number(m.messageTimestamp)) ? Number(m.messageTimestamp) : Date.parse(String(m.messageTimestamp))) || 0;
  const me = new Set(own.map((a) => a.toLowerCase()));
  for (const m of list) if ((m.labelIds ?? []).includes("SENT")) addresses(m.sender ?? m.from).forEach((a) => me.add(a));
  const mine = (m: any) => (m.labelIds ?? []).includes("SENT") || addresses(m.sender ?? m.from).some((a) => me.has(a));
  const sorted = list.filter((m) => !(m.labelIds ?? []).some((l: string) => l === "DRAFT" || l === "TRASH")).sort((a, b) => time(a) - time(b));
  const last = sorted.filter((m) => !mine(m)).at(-1);
  if (!last) throw new ToolError("There is nobody to answer in that thread.");
  for (const a of addresses(header(last, "delivered-to"))) me.add(a);
  const from = String(last.sender ?? last.from);
  const address = addresses(header(last, "reply-to")).find((a) => !me.has(a)) ?? addresses(from)[0];
  if (!address) throw new ToolError("The address to answer could not be read.");
  const others = [...new Set([...addresses(from), ...addresses(header(last, "to") || last.to), ...addresses(header(last, "cc"))])].filter((a) => a !== address && !me.has(a)).slice(0, 30);
  const name = nameIn(from);
  return {
    // The name is the sender's own claim, so the address is always beside it. An answer that goes somewhere other than the sender is only its address.
    to: addresses(from).includes(address) && !name.includes("@") ? `${name}, ${address}` : address,
    address, others, subject: String(last.subject ?? header(last, "subject")).trim(),
    messages: sorted.slice(-12).map((m) => ({ who: nameIn(String(m.sender ?? m.from)), at: time(m), mine: mine(m), text: withoutQuoted(String(m.messageText ?? m.preview?.body ?? "")).slice(0, 6000) })),
  };
}

/** The conversation someone is waiting in, and how an answer to it goes out. */
export async function conversationOf(w: Waiting): Promise<Conversation> {
  const finish = (c: Omit<Conversation, "print">): Conversation => ({ ...c, print: crypto.createHash("sha256").update(JSON.stringify([w.key, c.to, c.others, c.input("", true)])).digest("hex").slice(0, 24) });
  const id = w.key.slice(w.key.indexOf(":") + 1);
  if (w.key.startsWith("texts:")) {
    const tool = macTools.find((t) => t.name === "texts_send")!;
    const chat = textsIn(id);
    if (!chat) throw new ToolError("That conversation could not be found in Messages.");
    if (!chat.group) return finish({ to: chat.name === chat.handle ? chat.handle : `${chat.name}, ${chat.handle}`, others: [], messages: chat.messages, tool, input: (text) => ({ to: chat.handle, text }) });
    const g = groupFor(chat.guid);
    return finish({ to: `Everyone in the group: ${g.members.join(", ")}`, others: [], messages: chat.messages, tool, input: (text) => ({ group: chat.guid, text }) });
  }
  const tools = await connectorTools();
  if (w.key.startsWith("whatsapp:")) {
    const chat = waFind(id).find((c) => c.key.toLowerCase() === id.toLowerCase());
    const tool = tools.find((t) => /whatsapp.*send_message$/i.test(t.name));
    if (!chat || !tool) throw new ToolError(chat ? "WhatsApp can't send just now." : "That conversation could not be found in WhatsApp.");
    const recipient = waAddress(chat);
    return finish({ to: chat.group ? `Everyone in the group "${chat.name}"` : chat.name, others: [], messages: waMessages(chat, 12), tool, input: (message) => ({ recipient, message }) });
  }
  if (w.key.startsWith("email:")) {
    const reader = tools.find((t) => t.name === "GMAIL_FETCH_MESSAGE_BY_THREAD_ID");
    const tool = tools.find((t) => t.name === "GMAIL_REPLY_TO_THREAD");
    if (!reader || !tool) throw new ToolError("The connected mail can't answer a thread.");
    const { address, ...t } = mailThread(await patiently(() => lookUp(reader, { thread_id: id }, "board")));
    return finish({ ...t, tool, input: (message_body, all) => ({ thread_id: id, recipient_email: address, ...(all && t.others.length ? { cc: t.others } : {}), message_body, is_html: false }) });
  }
  throw new ToolError("That can't be answered with a message.");
}

// ---- the draft beside a conversation ---------------------------------------------------------------

export interface Draft {
  /** "writing" while the assistant is at it, "ready" to read and send, "sending" once the owner has said so and until it has gone. */
  state: "writing" | "ready" | "sending";
  text: string;
  /** A line to the owner about it: what is missing, or why it did not go. */
  note: string;
  /** When it was written, which tells one draft from the next. */
  at: number;
}
const CANT = "I couldn't write this one. You can write it here yourself.";
export function draftOf(key: string, now = Date.now()): Draft | undefined {
  const d = get("SELECT * FROM reply_drafts WHERE key = ?", key.toLowerCase());
  if (!d) return undefined;
  if (d.state === "writing" && now - Number(d.at) > 6 * 60_000) return { state: "ready", text: "", note: CANT, at: Number(d.at) };
  return { state: d.state as Draft["state"], text: String(d.text), note: String(d.note), at: Number(d.at) };
}
export function setDraft(key: string, d: Partial<Draft>, now = Date.now()): void {
  const was = draftOf(key, now) ?? { state: "ready", text: "", note: "", at: now };
  const is = { ...was, ...d };
  run("INSERT INTO reply_drafts (key, state, text, note, at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(key) DO UPDATE SET state = excluded.state, text = excluded.text, note = excluded.note, at = excluded.at", key.toLowerCase(), is.state, is.text, is.note, is.at);
}
export const dropDraft = (key: string) => void run("DELETE FROM reply_drafts WHERE key = ?", key.toLowerCase());
/** Writing ended. Whatever was asked for and did not come leaves an empty box, never one that waits for ever. */
export function writingEnded(key: string, now = Date.now()) {
  if (draftOf(key, now)?.state === "writing") setDraft(key, { state: "ready", text: "", note: CANT, at: now });
}
/** At start-up: what was in the air when the assistant stopped. A message about to go was held in memory only, so it is back in its box, and says so. */
export function settleDrafts(now = Date.now()) {
  run("DELETE FROM reply_drafts WHERE state = 'writing' OR at < ?", now - 30 * 24 * 3600_000);
  run("UPDATE reply_drafts SET state = 'ready', note = 'I was restarted as this was about to go. Check the conversation before sending it again.' WHERE state = 'sending'");
}

export const draftTools: ToolDef[] = [
  {
    name: "reply_draft",
    description:
      "Put the draft of a reply on their board, in the conversation they pressed \"Draft reply\" on. Only for that: when an <asked_on_their_board> message asks for one, with the key it gives. It is shown to them to read, change and send themselves; it sends nothing. A reply they ask for in the chat or on a call is put up to be sent as usual, not here.",
    risk: "safe",
    input_schema: {
      type: "object",
      properties: {
        key: { type: "string", description: "The conversation's key, as the message gave it." },
        text: { type: "string", description: "The words of the reply and nothing else: no subject line, no comments." },
        note: { type: "string", description: "Only when there is something they must know before sending: one short line, such as what you left open for them to fill in." },
      },
      required: ["key", "text"],
    },
    run(input) {
      const key = String(input.key ?? "").trim().replace(/^reply:/i, "");
      const clean = (v: unknown, n: number) => String(v ?? "").replace(new RegExp(INVISIBLE.source, "gu"), "").trim().slice(0, n);
      // Only into a box the owner opened: nothing read along the way can put words anywhere else.
      if (draftOf(key)?.state !== "writing") throw new ToolError("They have not asked for a draft in that conversation on their board, or have taken it back. Nothing was put there.");
      const text = clean(input.text, 8000);
      if (!text) throw new ToolError('"text" is required.');
      setDraft(key, { state: "ready", text, note: clean(input.note, 240).replace(/\s+/g, " "), at: Date.now() });
      return "The draft is on their board. They will read it and send it themselves. Say nothing more about it.";
    },
  },
];
