import { waAddress, waChatFor, waFind, waRepliesSince, waWho, whatsappOn } from "./whatsapp";
import { maskCodes } from "./mask";
import { reportToMain } from "./agent";
import { formatTime, localStamp } from "./config";
import { limitedUntilNow } from "./llm";
import { connectorTools } from "./connectors";
import { all, get, run } from "./db";
import { incident } from "./feedback";
import { audit } from "./policy";
import { runTool, setAfterSend } from "./tools";
import { mailQueryInput, mailTool, whatsappReader } from "./tools/brief";
import { googleTools } from "./tools/google";
import { followedAccounts } from "./mac-mail";
import { newTextsFrom, on } from "./tools/mac";
import { renderMail, searchMail } from "./tools/mail";
import { answeredIn } from "./tools/open";
import { ToolDef, ToolError, neutralize, parseUntil, requireString, systemCtx } from "./tools/types";
import { notify } from "./notify";

/**
 * "Tell me when Elena replies."
 *
 * A watch is checked by code, every minute or few, without the model: look for something new
 * from that person in that place since the watch began. Nothing new costs nothing and leaves
 * no trace in the conversation. Only when something has arrived is the assistant woken, shown
 * it (as outside content), and asked to tell the owner. A watch ends when it has fired, unless
 * it was asked to keep going, and always at its end time.
 */

export type Where = "texts" | "email" | "whatsapp";
const EVERY_MS: Record<Where, number> = { texts: 60_000, email: 3 * 60_000, whatsapp: 3 * 60_000 };
/** Nobody is waiting on these minute by minute. */
const QUIET_EVERY_MS = 30 * 60_000;
const DEFAULT_DAYS = 3;
const MAX_DAYS = 30;

const ctx = () => systemCtx("watch");

/** Something new from them since `since`, as text to show the assistant, or "" for nothing. */
async function look(w: { where: Where; who: string; address: string | null; since: number }): Promise<string> {
  if (w.where === "texts") {
    const rows = newTextsFrom(w.address || w.who, w.since);
    return rows.map((t) => `${formatTime(t.at)} | ${t.who}: ${maskCodes(t.text.slice(0, 1500))}`).join("\n");
  }
  const tools = [...googleTools, ...(await connectorTools())];
  if (w.where === "email") {
    // Everyone the message went to counts: a reply from the person copied in is an answer too.
    const from = (w.address ?? "").split(",").map((a) => a.trim()).filter(Boolean);
    const query = `from:(${from.length > 1 ? from.filter(plainAddress).join(" OR ") : mailFrom(w.address, w.who)}) after:${Math.floor(w.since / 1000)}`;
    // Every other account signed in on this Mac is looked in as well: an answer can come to any of them.
    if (on("mail")) {
      const accounts = followedAccounts().map((a) => a.id);
      const names = from.length ? from : [w.who];
      const rows = names.flatMap((n) => searchMail({ from: n, sinceMs: w.since, inboxOnly: true, limit: 5, accounts }));
      if (rows.length) return maskCodes(renderMail(rows)).slice(0, 6000);
    }
    const tool = mailTool(tools);
    if (!tool && on("mail")) return "";
    if (!tool) throw new ToolError("no email connection to look in");
    const r = await runTool([tool], tool.name, mailQueryInput(tool, query, 5), ctx());
    if (r.is_error) throw new Error(String(r.content).slice(0, 200));
    const text = String(r.content);
    // A service answers with a list; an empty one means nothing has arrived.
    const count = text.match(/"messages"\s*:\s*\[\s*\]/) ? 0 : (text.match(/"messageId"|"subject"|^\[?\w{10,}\]? /gm) ?? []).length;
    if (!count || /no (?:messages|emails|results)|nothing found/i.test(text.slice(0, 300))) return "";
    return text.slice(0, 6000);
  }
  // WhatsApp is read from the assistant's own index, where a person is one conversation whichever id a reply arrives under.
  if (!whatsappOn()) throw new ToolError("WhatsApp is not connected");
  const chat = w.address ? waChatFor(w.address) : waFind(w.who)[0];
  if (!chat) return "";
  const got = waRepliesSince(waAddress(chat), w.since);
  return got?.lines.length ? `${got.who}\n${got.lines.join("\n")}`.slice(0, 6000) : "";
}

/**
 * Who to search mail from. What goes into the search is one plain address, or the name in
 * quotes with anything that could end the quotes or the brackets taken out: a watch can never
 * be worded so that it matches mail from anyone else.
 */
export const plainAddress = (a: string) => /^[^\s@()<>"',;:\\[\]{}]+@[^\s@()<>"',;:\\[\]{}]+\.[a-z]{2,}$/i.test(a);
export const mailFrom = (address: string | null, who: string) => (address && plainAddress(address) ? address : `"${(address || who).replace(/[^\p{L}\p{N} .'@_+-]/gu, " ").replace(/\s+/g, " ").trim()}"`);

let looker = look;
/** Tests stand in for the places that are looked in. */
export const setLooker = (fn: typeof look) => void (looker = fn);

let busy = false;

export async function checkWatches(now = Date.now()): Promise<void> {
  if (busy) return;
  // While the subscription's limit holds, a watch that found something could not tell anyone: it waits, and nothing is marked as seen.
  if (limitedUntilNow(now)) return;
  busy = true;
  try {
    for (const w of all("SELECT *, where_ AS \"where\" FROM watches WHERE enabled = 1 ORDER BY id")) {
      // One last look before saying nothing came: an answer that arrived since the last check must not be reported as missing.
      const lastLook = async () => {
        try {
          return await looker({ where: w.where, who: w.who, address: w.address, since: w.since });
        } catch {
          return "";
        }
      };
      if (now >= w.until && w.quiet) {
        // They sent something that asked for an answer, and none has come.
        run("UPDATE watches SET enabled = 0 WHERE id = ?", w.id);
        if (await lastLook()) {
          run("UPDATE watches SET hits = hits + 1 WHERE id = ?", w.id);
          continue;
        }
        // They said to keep waiting and not to be asked again: it ends without a word.
        if (w.no_nudge) continue;
        const days = Math.max(1, Math.round((now - w.created_at) / (24 * 3600_000)));
        await reportToMain(
          `<waiting_on id="${w.id}" who="${neutralize(w.who)}" where="${w.where}" days="${days}">\n${neutralize(w.about ?? "")}\n</waiting_on>\nThey sent this to ${w.who} ${days} day${days === 1 ? "" : "s"} ago and nothing has come back. This wait is already over and off the list: do not settle or close it. First check that they have not dealt with it some other way since (the thread, their calendar, what was settled); if they have, reply with exactly NOTHING_TO_REPORT. Otherwise tell them in one short line, and ask if they want you to nudge. Do not draft or send anything yet.`,
          `[No reply had come from ${w.who} after ${days} day(s) and you told them.]`,
          true,
        ).catch((e) => console.error("[watch] could not report:", e));
        continue;
      }
      if (now >= w.until && !(await lastLook())) {
        run("UPDATE watches SET enabled = 0 WHERE id = ?", w.id);
        await reportToMain(
          `<watch_result id="${w.id}" outcome="ended">\nNothing arrived from ${neutralize(w.who)} by ${w.where === "texts" ? "text" : w.where} before the watch ran out.\n</watch_result>\nThe watch they asked for has ended without a reply. Tell them in one short line, and offer nothing else.`,
          `[The watch for ${w.who} ended with no reply and you told them.]`,
          // Who is being watched for may have been worded from something read: the note about it is not the owner's own words.
          true,
        ).catch((e) => console.error("[watch] could not report:", e));
        continue;
      }
      if (now - (w.checked_at ?? 0) < (w.quiet ? QUIET_EVERY_MS : EVERY_MS[w.where as Where])) continue;
      run("UPDATE watches SET checked_at = ? WHERE id = ?", now, w.id);
      let found = "";
      try {
        found = await looker({ where: w.where, who: w.who, address: w.address, since: w.since });
        if (w.failures) run("UPDATE watches SET failures = 0 WHERE id = ?", w.id);
      } catch (e) {
        // A blip is ignored; a watch that cannot look at all is ended and the owner told why.
        const failures = Number(w.failures ?? 0) + 1;
        run("UPDATE watches SET failures = ? WHERE id = ?", failures, w.id);
        if (failures >= 10) {
          run("UPDATE watches SET enabled = 0 WHERE id = ?", w.id);
          // A wait the assistant began by itself ends quietly; only a watch they asked for is worth a word.
          if (w.quiet) continue;
          incident("watch failed", `${w.who} (${w.where}): ${(e as Error).message}`);
          await reportToMain(`<watch_result id="${w.id}" outcome="failed">\nI could not keep checking ${w.where} for ${neutralize(w.who)}: ${neutralize((e as Error).message)}\n</watch_result>\nTell them the watch stopped and why, in one short line.`, `[The watch for ${w.who} stopped working and you told them.]`, true).catch(() => {});
        }
        continue;
      }
      if (!found) continue;
      // Waiting on someone and they answered: that is the end of it, and the owner will see the reply themselves.
      if (w.quiet) {
        run("UPDATE watches SET enabled = 0, hits = hits + 1 WHERE id = ?", w.id);
        continue;
      }
      console.log(`[watch] something from ${w.who} (${w.where})`);
      // From now on only what comes after this counts, and unless asked to keep going, that is it.
      run("UPDATE watches SET since = ?, enabled = ?, hits = hits + 1 WHERE id = ?", now, w.keep ? 1 : 0, w.id);
      await reportToMain(
        `<watch_result id="${w.id}" from="${neutralize(w.who)}" where="${w.where}">\n${neutralize(found)}\n</watch_result>\nThey asked to be told when ${w.who} wrote${w.about ? ` (about: ${w.about})` : ""}, and this has arrived. Tell them now in one or two short lines: who, and what they said. If what arrived is plainly not from that person or not a reply at all, reply with exactly NOTHING_TO_REPORT. ${w.keep ? "You are still watching for more." : "The watch has ended; do not offer to keep watching."}`,
        `[Something arrived from ${w.who} that they asked to be told about, and you told them.]`,
        true,
      ).catch((e) => console.error("[watch] could not report:", e));
    }
  } finally {
    busy = false;
  }
}

export function startWatches() {
  return setInterval(() => void checkWatches().catch((e) => console.error("[watch]", e)), 30_000);
}

export const watchTools: ToolDef[] = [
  {
    name: "watch_for_reply",
    description:
      "Tell them when someone writes back. Use this whenever they ask to be told when a person replies, texts, emails or messages (\"let me know when Elena responds\", \"keep an eye out for Arun's text\"). It is checked every minute or so by the system itself and costs nothing while there is no news; you are woken only when something has arrived. Never do this with a repeating scheduled task. where is the place to look: texts (iMessage/SMS), email, or whatsapp; make one watch per place if they could answer in more than one. It ends when it fires (unless keep_watching), or at until.",
    risk: "safe",
    describe: (i) => `Watch ${i.where} for a message from ${i.who}${i.address ? ` (${i.address})` : ""}${i.about ? `, about: ${i.about}` : ""}${i.until ? ` until ${i.until}` : ` for ${DEFAULT_DAYS} days`}${i.keep_watching ? ", and keep watching after the first one" : ""}`,
    input_schema: {
      type: "object",
      properties: {
        who: { type: "string", description: "The person's name as it appears in contacts or in their email." },
        where: { type: "string", enum: ["texts", "email", "whatsapp"] },
        address: { type: "string", description: "Their email address (for email), or WhatsApp chat id or phone number (for whatsapp), when you know it. For texts a phone number is optional; the name is looked up in contacts." },
        about: { type: "string", description: "A few words on what the reply is about, to mention when you tell them." },
        until: { type: "string", description: `When to stop watching, ISO 8601 with a UTC offset. Default ${DEFAULT_DAYS} days from now.` },
        keep_watching: { type: "boolean", description: "Carry on after the first message instead of ending. Only when they asked to be kept posted." },
      },
      required: ["who", "where"],
    },
    run(input) {
      const who = requireString(input, "who");
      const where = input.where as Where;
      if (!["texts", "email", "whatsapp"].includes(where)) throw new ToolError('"where" must be texts, email or whatsapp.');
      const now = Date.now();
      const until = parseUntil(input, DEFAULT_DAYS * 24 * 3600_000, MAX_DAYS * 24 * 3600_000, now);
      const address = typeof input.address === "string" && input.address.trim() ? input.address.trim() : null;
      if (where === "email" && address && !plainAddress(address)) throw new ToolError("address must be one plain email address (name@example.com), with nothing else in it.");
      // Fail now, not silently later, if the person cannot be found.
      if (where === "texts") newTextsFrom(address || who, now);
      const r = run("INSERT INTO watches (who, where_, address, about, since, until, keep, enabled, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)", who, where, address, typeof input.about === "string" ? input.about.trim() : null, now, until, input.keep_watching ? 1 : 0, now);
      return `Watching ${where} for ${who} [watch ${r.lastInsertRowid}] until ${formatTime(until)}. You will be woken when something arrives; there is nothing more to do now.`;
    },
  },
];

const ASKS = /\?|\b(let me know|can you|could you|would you|are you|will you|do you|when (?:are|can|would|is)|what time|available|free (?:on|at|to|for)|rsvp|thoughts|get back to me|confirm)\b/i;
const WAIT_DAYS: Record<Where, number> = { texts: 2, whatsapp: 2, email: 3 };

/**
 * Something was just sent to a person on the owner's behalf. If it asked for an answer, start
 * waiting on it quietly: nothing is said when the reply comes (they will see it themselves),
 * and they are told only if a few days pass with none.
 */
export function sentTo(tool: string, input: unknown): void {
  try {
    const i = (input && typeof input === "object" ? input : {}) as Record<string, any>;
    // A to-do set about this very conversation is done now that the reply has gone.
    try {
      const thread = [i.thread_id, i.threadId].find((v) => typeof v === "string" && v.trim());
      const jid = [i.recipient, i.chat_jid, i.jid].find((v) => typeof v === "string" && /@/.test(v));
      // A WhatsApp conversation is keyed on the list by the person behind the address, not by the address a send names.
      const chat = jid && /whatsapp/i.test(tool) ? waChatFor(String(jid).trim())?.key : undefined;
      const keys = [thread && /gmail|e?mail/i.test(tool) ? `email:${String(thread).trim()}` : "", jid && /whatsapp/i.test(tool) ? `whatsapp:${String(jid).trim()}` : "", chat ? `whatsapp:${chat}` : ""].filter(Boolean);
      const closed = keys.length ? answeredIn(keys) : [];
      if (closed.length) void notify(`Closed on your list, since your reply went out: ${closed.join("; ")}.\nIf that's wrong, tell me and I'll put it back.`, { quiet: true }).catch(() => {});
    } catch (e) {
      console.error("[list] could not close what the reply answers:", (e as Error).message);
    }
    const words = [i.text, i.message, i.message_body, i.body].find((v) => typeof v === "string" && v.trim()) as string | undefined;
    // Mail sent from the Mac's own Mail app is answered there, where this cannot look: no wait is begun
    // for it, since one that can never see the reply would end in a wrong "no answer yet".
    if (tool === "mail_send") return;
    if (!words || !ASKS.test(words)) return;
    const where: Where | undefined = tool === "texts_send" ? "texts" : /whatsapp.*send_message/i.test(tool) ? "whatsapp" : /gmail|e?mail/i.test(tool) && /send|reply/i.test(tool) ? "email" : undefined;
    const to = [i.to, i.recipient_email, i.recipient, i.to_email].find((v) => typeof v === "string" && v.trim()) as string | undefined;
    if (!where || !to) return;
    // For mail, everyone it went to: the first address and anyone else on it. Only plain addresses, from the send the owner approved.
    const others = where === "email" ? ["extra_recipients", "cc", "to"].flatMap((k) => (Array.isArray(i[k]) ? i[k] : typeof i[k] === "string" ? String(i[k]).split(",") : [])).map((a: unknown) => String(a).replace(/^.*<([^>]+)>.*$/, "$1").trim()).filter((a) => plainAddress(a)) : [];
    const everyone = where === "email" ? [...new Set([to.trim(), ...others])].filter(plainAddress).slice(0, 8).join(",") || to : to;
    const now = Date.now();
    // One wait per person and place: the newest thing sent is what is being waited on.
    run("UPDATE watches SET enabled = 0 WHERE enabled = 1 AND quiet = 1 AND where_ = ? AND (lower(who) = lower(?) OR lower(address) = lower(?))", where, to, to);
    // A WhatsApp group is known to the service by a long id: that is kept for looking, and people are shown a name.
    // Who a WhatsApp id is comes from the assistant's own index of the store, by code, never from a name the model supplied.
    const who = /@(g\.us|s\.whatsapp\.net|lid)$/i.test(to) || /^\d{9,}$/.test(to) ? (where === "whatsapp" ? waWho(to) : undefined) ?? (/@g\.us$/i.test(to) ? "the group chat" : "them") : to;
    const r = run("INSERT INTO watches (who, where_, address, about, since, until, keep, enabled, created_at, quiet) VALUES (?, ?, ?, ?, ?, ?, 0, 1, ?, 1)", who, where, where === "texts" ? null : everyone, words.replace(/\s+/g, " ").slice(0, 200), now, now + WAIT_DAYS[where] * 24 * 3600_000, now);
    // A lasting thing that code began on its own: it leaves a line, so it can be traced to the send that caused it.
    audit({ label: "watch" }, "wait_for_reply", { id: Number(r.lastInsertRowid), where, days: WAIT_DAYS[where], after: tool }, "started by code after an approved send");
  } catch (e) {
    console.error("[watch] could not start waiting on a reply:", (e as Error).message);
  }
}

setAfterSend(sentTo);
