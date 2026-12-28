import fs from "node:fs";
import { OAuth2Client } from "google-auth-library";
import { config, googleTokenPath } from "../config";
import { ToolDef, ToolError, requireString } from "./types";

export const googleEnabled = () => Boolean(config.googleClientId && config.googleClientSecret && fs.existsSync(googleTokenPath));

let client: OAuth2Client | undefined;
function auth(): OAuth2Client {
  if (client) return client;
  client = new OAuth2Client(config.googleClientId, config.googleClientSecret);
  client.setCredentials(JSON.parse(fs.readFileSync(googleTokenPath, "utf8")));
  // Persist refreshed access tokens; Google only sends refresh_token once, so merge.
  client.on("tokens", (t) => {
    const prev = JSON.parse(fs.readFileSync(googleTokenPath, "utf8"));
    fs.writeFileSync(googleTokenPath, JSON.stringify({ ...prev, ...t }, null, 2), { mode: 0o600 });
  });
  return client;
}

async function api<T = any>(method: string, url: string, opts: { params?: Record<string, any>; data?: unknown } = {}): Promise<T> {
  try {
    const res = await auth().request<T>({ method, url, params: opts.params, data: opts.data });
    return res.data;
  } catch (e: any) {
    const msg = e?.response?.data?.error?.message ?? e?.message ?? String(e);
    throw new ToolError(`Google API error (${e?.response?.status ?? "network"}): ${msg}`);
  }
}

const GMAIL = "https://gmail.googleapis.com/gmail/v1/users/me";
const CAL = "https://www.googleapis.com/calendar/v3/calendars/primary";

const header = (msg: any, name: string): string =>
  msg.payload?.headers?.find((h: any) => h.name.toLowerCase() === name.toLowerCase())?.value ?? "";

const b64url = (s: string) => Buffer.from(s, "utf8").toString("base64url");

/** Prefer text/plain; fall back to HTML with the tags stripped. */
function bodyText(payload: any): string {
  const found: Record<string, string> = {};
  const walk = (p: any) => {
    if (!p) return;
    if (p.body?.data && (p.mimeType === "text/plain" || p.mimeType === "text/html") && !found[p.mimeType]) {
      found[p.mimeType] = Buffer.from(p.body.data, "base64url").toString("utf8");
    }
    p.parts?.forEach(walk);
  };
  walk(payload);
  if (found["text/plain"]) return found["text/plain"];
  return (found["text/html"] ?? "")
    .replace(/<(style|script)[\s\S]*?<\/\1>/gi, "")
    .replace(/<br\s*\/?>|<\/p>|<\/div>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

const encodeHeader = (s: string) => (/^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${Buffer.from(s, "utf8").toString("base64")}?=`);
const noNewlines = (s: string) => s.replace(/[\r\n]+/g, " ");

const available = () => googleEnabled();

const emailSchema = {
  type: "object" as const,
  properties: {
    to: { type: "string", description: "Comma-separated recipient addresses." },
    subject: { type: "string" },
    body: { type: "string", description: "Plain-text body." },
    cc: { type: "string" },
    reply_to_message_id: { type: "string", description: "Message id being replied to, so it lands in the same thread." },
  },
  required: ["to", "subject", "body"],
};

/** Build the Gmail API message (RFC 2822, base64url) for a new email or a reply. */
async function buildMessage(input: any): Promise<{ raw: string; threadId?: string }> {
  const to = requireString(input, "to");
  const subject = requireString(input, "subject");
  const body = requireString(input, "body");
  const headers = [`To: ${noNewlines(to)}`, `Subject: ${encodeHeader(noNewlines(subject))}`];
  if (typeof input.cc === "string" && input.cc.trim()) headers.push(`Cc: ${noNewlines(input.cc)}`);
  let threadId: string | undefined;
  if (typeof input.reply_to_message_id === "string" && input.reply_to_message_id.trim()) {
    const orig = await api("GET", `${GMAIL}/messages/${encodeURIComponent(input.reply_to_message_id.trim())}`, {
      params: { format: "metadata", metadataHeaders: ["Message-ID", "References"] },
    });
    threadId = orig.threadId;
    const mid = header(orig, "Message-ID");
    if (mid) headers.push(`In-Reply-To: ${mid}`, `References: ${`${header(orig, "References")} ${mid}`.trim()}`);
  }
  headers.push("MIME-Version: 1.0", "Content-Type: text/plain; charset=UTF-8", "Content-Transfer-Encoding: base64");
  return { raw: b64url(`${headers.join("\r\n")}\r\n\r\n${Buffer.from(body, "utf8").toString("base64")}`), threadId };
}

export const googleTools: ToolDef[] = [
  {
    name: "gmail_search",
    risk: "read",
    description:
      "Search the user's Gmail using Gmail search syntax (e.g. 'is:unread newer_than:2d', 'from:alex subject:invoice'). Returns message ids with sender, subject, date and a snippet.",
    available,
    input_schema: {
      type: "object",
      properties: {
        query: { type: "string" },
        max_results: { type: "integer", description: "Default 10, max 25." },
      },
      required: ["query"],
    },
    async run(input) {
      const q = requireString(input, "query");
      const maxResults = Math.min(Math.max(Number(input.max_results) || 10, 1), 25);
      const list = await api("GET", `${GMAIL}/messages`, { params: { q, maxResults } });
      if (!list.messages?.length) return "No messages match.";
      const msgs = await Promise.all(
        list.messages.map((m: any) =>
          api("GET", `${GMAIL}/messages/${m.id}`, { params: { format: "metadata", metadataHeaders: ["From", "To", "Subject", "Date"] } }),
        ),
      );
      return msgs
        .map(
          (m: any) =>
            `id: ${m.id}${m.labelIds?.includes("UNREAD") ? " (unread)" : ""}\nthread: ${m.threadId ?? m.id}${m.labelIds?.includes("SENT") ? "\nsent: yes" : ""}\nfrom: ${header(m, "From")}\nto: ${header(m, "To")}\nsubject: ${header(m, "Subject")}\ndate: ${header(m, "Date")}\nsnippet: ${m.snippet}`,
        )
        .join("\n\n");
    },
  },
  {
    name: "gmail_read",
    risk: "read",
    description: "Read the full text of one email by message id.",
    available,
    input_schema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
    async run(input) {
      const m = await api("GET", `${GMAIL}/messages/${encodeURIComponent(requireString(input, "id"))}`, { params: { format: "full" } });
      return `from: ${header(m, "From")}\nto: ${header(m, "To")}\ncc: ${header(m, "Cc")}\nsubject: ${header(m, "Subject")}\ndate: ${header(m, "Date")}\n\n${bodyText(m.payload) || "(no text body)"}`;
    },
  },
  {
    name: "gmail_create_draft",
    risk: "safe", // a draft goes nowhere until it is sent
    description:
      "Save an email draft in the user's Gmail for them to review or send themselves. It is not sent.",
    available,
    input_schema: emailSchema,
    async run(input) {
      const draft = await api("POST", `${GMAIL}/drafts`, { data: { message: await buildMessage(input) } });
      return `Draft created. draft_id: ${draft.id}. It has NOT been sent.`;
    },
  },
  {
    name: "gmail_send",
    risk: "redline",
    description:
      "Send an email from the user's Gmail. The user is shown the exact recipients, subject and body and must approve before anything is sent, so call this directly when they ask you to send something; do not ask for confirmation in chat first.",
    available,
    describe: (i) => `Send email\nTo: ${i.to}${i.cc ? `\nCc: ${i.cc}` : ""}\nSubject: ${i.subject}${i.reply_to_message_id ? "\n(as a reply in an existing thread)" : ""}\n\n${i.body}`,
    input_schema: emailSchema,
    async run(input) {
      await api("POST", `${GMAIL}/messages/send`, { data: await buildMessage(input) });
      return "Email sent.";
    },
  },
  {
    name: "calendar_list_events",
    risk: "read",
    description: "List events on the user's primary Google Calendar between two times.",
    available,
    input_schema: {
      type: "object",
      properties: {
        time_min: { type: "string", description: "ISO 8601 with UTC offset." },
        time_max: { type: "string", description: "ISO 8601 with UTC offset." },
        query: { type: "string", description: "Optional free-text filter." },
      },
      required: ["time_min", "time_max"],
    },
    async run(input) {
      const data = await api("GET", `${CAL}/events`, {
        params: {
          timeMin: new Date(requireString(input, "time_min")).toISOString(),
          timeMax: new Date(requireString(input, "time_max")).toISOString(),
          q: typeof input.query === "string" ? input.query : undefined,
          singleEvents: true,
          orderBy: "startTime",
          maxResults: 50,
          timeZone: config.timezone,
        },
      });
      if (!data.items?.length) return "No events in that range.";
      return data.items
        .map((e: any) => {
          const lines = [`id: ${e.id}`, `title: ${e.summary ?? "(no title)"}`, `start: ${e.start?.dateTime ?? e.start?.date}`, `end: ${e.end?.dateTime ?? e.end?.date}`];
          if (e.location) lines.push(`location: ${e.location}`);
          if (e.attendees?.length) lines.push(`attendees: ${e.attendees.map((a: any) => a.email).join(", ")}`);
          if (e.hangoutLink) lines.push(`meet: ${e.hangoutLink}`);
          if (e.description) lines.push(`description: ${e.description}`);
          return lines.join("\n");
        })
        .join("\n\n");
    },
  },
  {
    name: "calendar_create_event",
    // Inviting people emails them, which is a red line. A private event is an ordinary change.
    risk: (i) => (Array.isArray(i?.attendees) && i.attendees.length ? "redline" : "write"),
    describe: (i) =>
      `Create calendar event: ${i.title}\nFrom: ${i.start}\nTo: ${i.end}${i.location ? `\nWhere: ${i.location}` : ""}${i.attendees?.length ? `\nInvites will be emailed to: ${i.attendees.join(", ")}` : ""}${i.description ? `\n\n${i.description}` : ""}`,
    description:
      "Create an event on the user's primary calendar. Adding attendees emails them an invitation.",
    available,
    input_schema: {
      type: "object",
      properties: {
        title: { type: "string" },
        start: { type: "string", description: "ISO 8601 with UTC offset, or YYYY-MM-DD for an all-day event." },
        end: { type: "string", description: "Same format as start. For all-day events, the day after the last day." },
        description: { type: "string" },
        location: { type: "string" },
        attendees: { type: "array", items: { type: "string" }, description: "Email addresses to invite." },
      },
      required: ["title", "start", "end"],
    },
    async run(input) {
      const when = (s: string) => (/^\d{4}-\d{2}-\d{2}$/.test(s) ? { date: s } : { dateTime: new Date(s).toISOString(), timeZone: config.timezone });
      const attendees: string[] = Array.isArray(input.attendees) ? input.attendees.filter((a: unknown) => typeof a === "string") : [];
      const e = await api("POST", `${CAL}/events`, {
        params: { sendUpdates: attendees.length ? "all" : "none" },
        data: {
          summary: requireString(input, "title"),
          start: when(requireString(input, "start")),
          end: when(requireString(input, "end")),
          description: input.description,
          location: input.location,
          attendees: attendees.map((email) => ({ email })),
        },
      });
      return `Event created. id: ${e.id}. ${e.htmlLink ?? ""}`;
    },
  },
  {
    name: "calendar_delete_event",
    risk: "redline", // cancelling notifies every attendee by email
    describe: (i) => `Delete calendar event ${i.id} (any attendees are notified by email)`,
    description: "Delete an event from the user's primary calendar by id.",
    available,
    input_schema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
    async run(input) {
      await api("DELETE", `${CAL}/events/${encodeURIComponent(requireString(input, "id"))}`, { params: { sendUpdates: "all" } });
      return "Event deleted.";
    },
  },
];
