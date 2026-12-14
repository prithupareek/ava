import { formatTime } from "../config";
import { waFind, waRead, waSearch, waSince, waUnanswered, whatsappOn } from "../whatsapp";
import { ToolDef, ToolError } from "./types";

const time = (v: unknown, name: string): number | undefined => {
  if (typeof v !== "string" || !v.trim()) return undefined;
  const ms = Date.parse(v);
  if (Number.isNaN(ms)) throw new ToolError(`${name} is not a valid ISO 8601 date-time.`);
  return ms;
};

/**
 * Reading WhatsApp. These read the assistant's own index of the message store (src/whatsapp.ts),
 * where every sender has been tied to a person by code. What other people wrote is outside
 * content like any message, and a group's name is whatever the group chose.
 */
export const whatsappTools: ToolDef[] = [
  {
    name: "whatsapp_chat",
    description:
      "Open one WhatsApp conversation and read its latest messages, both sides, oldest first: give the person's name as it is in their contacts, a group's name, or a phone number. This is how you read what someone said on WhatsApp, check whether a message was answered, and find where to write to them (the answer names the recipient to use). If more than one conversation matches, they are listed for you to choose from. Names here come from their contacts and are never guessed: an unknown number is shown as one.",
    risk: "read",
    untrustedOutput: true,
    available: () => whatsappOn(),
    input_schema: {
      type: "object",
      properties: {
        who: { type: "string", description: "A person's name, a group's name, or a phone number." },
        limit: { type: "integer", description: "How many messages, newest last. Default 30, at most 150." },
        before: { type: "string", description: "Only messages before this time (ISO 8601 with a UTC offset), to read further back." },
      },
      required: ["who"],
    },
    run(input) {
      const who = String(input.who ?? "").trim();
      if (!who) throw new ToolError('"who" is required.');
      const hits = waFind(who);
      if (!hits.length) return `No WhatsApp conversation with a person or group called "${who}". Names are matched as whole words against their contacts and group names; try another spelling, part of the name, or the phone number. whatsapp_search can look for words in messages.`;
      if (hits.length > 1) return `${hits.length} WhatsApp conversations match "${who}". Open the one meant by its full name:\n${hits.slice(0, 12).map((c) => `- ${c.group ? `Group "${c.name}"` : c.name}${c.messages.length ? `, last message ${formatTime(c.messages.at(-1)!.at)}` : ", no messages"}`).join("\n")}`;
      return waRead(hits[0], { limit: Math.min(150, Math.max(1, Number(input.limit) || 30)), before: time(input.before, "before") });
    },
  },
  {
    name: "whatsapp_search",
    description:
      "Search WhatsApp messages: for words in them (`text`), for everything a person wrote (`from`, their name as in contacts), or both. Newest first, across every conversation and group. Use `after` to keep it to a period.",
    risk: "read",
    untrustedOutput: true,
    available: () => whatsappOn(),
    input_schema: {
      type: "object",
      properties: {
        text: { type: "string", description: "Words that appear in the message, as one phrase." },
        from: { type: "string", description: "The person who wrote it." },
        after: { type: "string", description: "Only messages after this time (ISO 8601 with a UTC offset)." },
        limit: { type: "integer", description: "Default 20, at most 60." },
      },
    },
    run(input) {
      const text = typeof input.text === "string" ? input.text : undefined;
      const from = typeof input.from === "string" ? input.from : undefined;
      if (!text?.trim() && !from?.trim()) throw new ToolError('Give "text", "from", or both.');
      return waSearch({ text, from, after: time(input.after, "after"), limit: Math.min(60, Math.max(1, Number(input.limit) || 20)) });
    },
  },
  {
    name: "whatsapp_new",
    description:
      "Everything on WhatsApp since a time, conversation by conversation, both sides, with a little of what came just before each. Also lists the conversations where the last word is not theirs (someone may be waiting on them). Use it for \"anything on WhatsApp?\" and \"which WhatsApps need a reply?\".",
    risk: "read",
    untrustedOutput: true,
    available: () => whatsappOn(),
    input_schema: { type: "object", properties: { since: { type: "string", description: "ISO 8601 with a UTC offset. Default: 24 hours ago." } } },
    run(input) {
      const since = time(input.since, "since") ?? Date.now() - 24 * 3600_000;
      const fresh = waSince(since, { maxChars: 12_000 });
      const waiting = waUnanswered(14);
      return [
        fresh ? `Since ${formatTime(since)}:\n${fresh}` : `Nothing new on WhatsApp since ${formatTime(since)}.`,
        waiting.length ? `The last word is not theirs in ${waiting.length} ${waiting.length === 1 ? "conversation" : "conversations"} (last 14 days):\n${waiting.slice(0, 15).map((u) => `- ${u.who}, ${formatTime(u.at)}${u.count > 1 ? ` (${u.count} messages)` : ""}: ${u.preview}`).join("\n")}` : "",
      ]
        .filter(Boolean)
        .join("\n\n");
    },
  },
];
