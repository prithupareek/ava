import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import type { Duplex } from "node:stream";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";
import { WebSocketServer } from "ws";
import { accountsSeen, keepMailOpen, mailKeptOpen, mailStopped } from "./accounts";
import { chatAction, chatGet, chatSettings, chatShare, chatUpload, startRinging } from "./board-chat";
import { onChat } from "./chat";
import { NewMail, dropMail, enhance, keepMail, mailBegun, mailPeople, mailsBegun, putMailBack, sendingFrom, setMail, settleMails, wayOut } from "./compose";
import { config, today } from "./config";
import { all, get, run } from "./db";
import { ANSWERS, inviteTools } from "./invites";
import { couldTake, jobAction, jobBrief, jobView } from "./jobs";
import { Waiting, judgeReplies, needsReply, withNeed } from "./needs-reply";
import { judgeOwed, offerNudges, owedConversation, peopleIn, saidIn, waitsNow } from "./waiting-on";
import { notify } from "./notify";
import { phoneStatus, serveInside } from "./phone";
import { audit } from "./policy";
import { humanizeToolName, spokenAction } from "./text";
import { Conversation, Whom, conversationOf, draftAskedFor, draftOf, dropDraft, gistOf, makeGist, setDraft, settleDrafts, whoIs, whomOf, withoutQuoted, writingEnded } from "./replies";
import { fromText } from "./rich";
import { isReplyTodo } from "./tie";
import { TODO, activeProjects, addStep, adoptReminder, changeTodo, createProject, createTodo, finishProject, isDay, joinTodos, keep, logOf, momentOn, reopenTodo, restore, stepsOf } from "./todo";
import { phoneIsIn, zoneNow } from "./zone";
import { runForOwner } from "./tools";
import { answeredIn, looseReminders, openList, settle, wordsOfReminder } from "./tools/open";
import { takeAppCall } from "./tools/calls";
import { plainWords } from "./tools/schedule";
import { ToolDef, ToolError, systemCtx } from "./tools/types";

/**
 * The board: one page where the owner sees everything that is theirs to do and acts on it. It is
 * served by this Mac, to the owner's own devices and nobody else, the way the sign-in page is
 * (see phone.ts): it listens on a private socket in the data folder, Tailscale publishes that
 * inside the owner's private network, and every request has to come from the owner's own
 * Tailscale account. It is never put behind the public door that phone calls come in through.
 *
 * What it shows is built from the records when it is asked for, so it is never out of date, and
 * an open page is told the moment something changes. What the owner does on it is applied by
 * code, by kind and by key, to the assistant's own records. Two things are handed to the
 * assistant: an answer typed to one of its questions, and "Draft reply", which asks for words
 * and nothing else.
 *
 * Three things done here reach another person, and all are the owner's own doing: Send on a
 * reply they have in front of them, Send on a new mail they have written and addressed themselves
 * (see compose.ts), and Yes, No or Maybe to an invitation. Who a reply goes to is worked out by
 * code from the conversation and shown beside the words; exactly those words go to exactly
 * those people, after a moment in which it can be taken back. Every other approval is still
 * its card in the chat.
 */

const here = path.join(path.dirname(fileURLToPath(import.meta.url)), "board");
const socketPath = path.join(config.dataDir, "board.sock");
/** Its own port inside Tailscale: 443 may be the public door for calls, and 8443 is the sign-in page. */
export const BOARD_PORT = 8444;
const DAY = 24 * 3600_000;

export async function boardUrl(): Promise<string | undefined> {
  const s = await phoneStatus();
  return "problem" in s ? undefined : s.base.replace(/:\d+$/, `:${BOARD_PORT}`);
}

// ---- what the board shows ------------------------------------------------------------------------

const line = (s: unknown, n = 240) => {
  const t = String(s ?? "").replace(/\s+/g, " ").trim();
  return t.length > n ? `${t.slice(0, n - 1).trimEnd()}\u2026` : t;
};
/** Mail previews arrive with their marks spelled out ("I&#39;m"). They are shown as text, so turning them back is safe. */
const plain = (s: string) => s.replace(/&#39;|&apos;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
const shortDay = (ms: number) => new Intl.DateTimeFormat("en-US", { timeZone: config.timezone, month: "short", day: "numeric" }).format(ms);
const clock = (ms: number) => new Intl.DateTimeFormat("en-US", { timeZone: config.timezone, hour: "numeric", minute: "2-digit" }).format(ms).replace(":00", "");
/** "7 AM" today, "tomorrow 7 AM", "Thu, Jan 7, 2 PM". */
function moment(ms: number, now: number): string {
  if (today(ms) === today(now)) return clock(ms);
  if (today(ms) === today(now + DAY)) return `tomorrow ${clock(ms)}`;
  return `${new Intl.DateTimeFormat("en-US", { timeZone: config.timezone, weekday: "short", month: "short", day: "numeric" }).format(ms)}, ${clock(ms)}`;
}
/** When somebody wrote: the time today, the weekday this week, else the date. */
const wrote = (ms: number, now: number) => (today(ms) === today(now) ? clock(ms) : now - ms < 6 * DAY ? new Intl.DateTimeFormat("en-US", { timeZone: config.timezone, weekday: "short", day: "numeric" }).format(ms).replace(/^(\d+) (\w+)$/, "$2 $1") : shortDay(ms));

let read: { at: number; rows: Waiting[]; missed: string[] } | undefined;
let reading: Promise<unknown> | undefined;
/** Who is waiting, as last read. Reading again takes a moment (mail is asked for), so the page is given what is known and told when there is more. */
function replies(now: number, fresh = 60_000) {
  if (!read || now - read.at > fresh) void refreshReplies(now);
  return read ? { rows: withNeed(read.rows.filter((w) => !dismissedSince(w))), missed: read.missed } : { rows: [], missed: [] };
}
const dismissedSince = (w: Waiting) => Boolean(get("SELECT 1 AS x FROM settled WHERE key = ? COLLATE NOCASE AND at >= ?", `reply:${w.key.slice(0, 220)}`, w.at));
/** Read the conversations again, and judge the ones not judged yet. */
export function refreshReplies(now = Date.now()): Promise<unknown> {
  reading ??= needsReply(14, now)
    .then(async (r) => {
      read = { at: Date.now(), ...r };
      changed();
      if (await judgeReplies(r.rows, now).catch((e) => void console.error("[board] could not judge the replies:", (e as Error).message))) changed();
      if (await judgeOwed(now).catch((e) => void console.error("[board] could not judge what they are waiting on:", (e as Error).message))) changed();
      void readAhead();
    })
    .catch((e) => console.error("[board] could not read the conversations:", (e as Error).message))
    .finally(() => void (reading = undefined));
  return reading;
}

/** A conversation on the board, by its key: one that waits for them, or one they are waiting on. */
const conversation = (k: string): Waiting | undefined => read?.rows.find((w) => w.key === k) ?? owedConversation(k);
const isOwed = (k: string) => !read?.rows.some((w) => w.key === k);

/** What the assistant did in the last day without asking, each in a sentence written from the record. Its keeping of this very list is left out: that shows on the board itself. */
function doneUnasked(now: number): Array<{ t: string; s: string }> {
  return all("SELECT at, tool, input FROM audit WHERE at > ? AND outcome IN ('safe: ran', 'ran, no card needed') AND tool NOT IN ('hang_up', 'call_me', 'note_progress', 'log_feedback', 'send_document', 'get_skill', 'write_draft', 'board', 'ask_later', 'todo_save', 'todo_view', 'list_add', 'list_update', 'settle_item', 'update_task', 'remind_me', 'job_new', 'job_start', 'job_say', 'job_stop') ORDER BY id DESC LIMIT 25", now - DAY).map((r) => {
    let input: unknown = {};
    try {
      input = JSON.parse(String(r.input));
    } catch {
      // cut short when it was written down
    }
    return { t: line(spokenAction(String(r.tool), input, humanizeToolName(String(r.tool))).replace(" Not all of it is said here.", ""), 200), s: moment(Number(r.at), now) };
  });
}

/** Everything the page needs, from the records as they stand. */
export async function boardState(now = Date.now(), who = replies(now)) {
  // Whatever is only a reminder becomes a to-do with that reminder, so that everything on the board can be handled the same way.
  for (const t of looseReminders(now)) adoptReminder(t, wordsOfReminder(t), now);
  const list = await openList(now, { replies: who });
  const { pendingCards } = await import("./policy");
  const said = (w: Waiting, need: boolean) => {
    const d = draftOf(w.key, now);
    return { k: w.key, who: line(w.who, 80), where: w.where, said: line(plain(w.gist ?? w.preview), 200), at: wrote(w.at, now), v: w.at, g: gistOf(w), n: w.count, need, inv: w.invite ? { title: line(w.invite.title, 160), when: w.invite.when, place: line(w.invite.place, 160), guests: w.invite.guests, repeats: w.invite.repeats } : null, draft: d ? { st: d.state, text: d.text, note: d.note, at: d.at, own: Boolean(d.own), whom: d.whom ?? null } : null };
  };
  // Who they are waiting on, in the same shape: it opens the same way, and a follow-up is written and sent the same way.
  const owed = waitsNow(now).map((w) => {
    const w_ = w.key.startsWith("owed:") ? owedConversation(w.key.slice(5)) : undefined;
    return { ...said(w_ ?? { key: w.key, where: w.where, who: w.who, at: w.at, preview: w.what, count: 1, known: true }, false), g: "", owed: true, what: line(w.what, 120), heard: line(w.heard, 80), told: Boolean(w.watch), hush: w.hush, over: Boolean(w.nudge && w.nudge <= today(now)), item: w.item ? `item:${w.item}` : "" };
  }).filter((o) => o.draft?.st !== "sending");
  const step = (key: string) => owed.find((o) => o.item === key);
  // One on its way out is off the board already; if it does not go, it is back.
  const here = (w: Waiting) => draftOf(w.key, now)?.state !== "sending";
  const rows = new Map(all("SELECT * FROM list_items WHERE done = 0").map((i) => [`item:${i.id}`, i]));
  const tasks = list.mine.filter((t) => t.lane).map((t) => {
    if (t.key.startsWith("list:")) {
      const name = t.key.slice(5);
      return { k: t.key, list: true, asked: null, job: null, can: false, title: `${name[0].toUpperCase()}${name.slice(1)} list`, due: t.due ?? null, why: "", p: 0, pin: false, fyi: false, notes: "", log: [], news: 0, rem: null, remDay: "", remTime: "", rt: "", steps: all("SELECT id, text, done FROM list_items WHERE list = ? AND done < 2 ORDER BY done, id LIMIT 200", name).map((i) => ({ i: Number(i.id), t: String(i.text), d: Boolean(i.done) })) };
    }
    const i = rows.get(t.key)!;
    const id = Number(i.id);
    const log = logOf(id);
    const told = log.find((l) => l.source && l.entry !== "Added");
    const r = t.comes ?? undefined;
    return {
      k: t.key, asked: ((o) => (o ? { k: o.k, t: `asked ${o.who.split(" ")[0]} ${o.at}` } : null))(step(t.key)), job: jobBrief(id), can: couldTake(id, String(i.text)), r: t.reply && here(t.reply) ? said(t.reply, true) : null, title: t.text, due: t.due ?? null, why: t.why ?? "", p: Number(t.project?.id ?? 0), pin: Boolean(i.pulled) && t.lane === "today", fyi: Boolean(i.fyi), notes: String(i.notes ?? ""),
      steps: stepsOf(id).map((s) => ({ i: s.id, t: s.text, d: s.done })),
      log: [...(t.reply ? [{ d: shortDay(t.reply.at), e: `${line(t.reply.who, 60)} wrote: ${line(plain(t.reply.preview), 200)}`, s: `by ${t.reply.where}, waiting for your reply` }] : []), ...log.map((l) => ({ d: shortDay(Number(l.at)), e: line(l.entry, 300), s: line(l.source, 80) }))],
      wrote: ((l) => (l ? shortDay(Number(l.at)) : ""))(log.find((l) => String(l.entry).startsWith("You wrote back"))),
      news: Math.max(told ? Number(told.at) : 0, t.reply ? t.reply.at : 0),
      rem: i.remind_days == null ? null : Number(i.remind_days), remDay: r ? today(r) : "", remTime: r ? clock(r) : "", rt: r ? moment(r, now) : t.reminded ? `reminded ${moment(t.reminded, now)}` : "",
    };
  });
  const doing = [
    ...all("SELECT id, title, created_at FROM workers WHERE status = 'running' ORDER BY id").map((w) => ({ k: "", t: line(w.title, 100), s: `working on it now, since ${clock(Number(w.created_at))}` })),
    ...list.jobs.map((t) => ({ k: `reminder:${t.id}`, t: line(t.name, 120), s: `once, ${moment(Number(t.next_run), now)}${t.paused ? " (paused)" : ""}` })),
    ...all("SELECT id, name, next_run, paused FROM tasks WHERE enabled = 1 AND cron IS NOT NULL ORDER BY id LIMIT 40").map((t) => ({ k: `routine:${t.id}`, t: line(t.name, 120), s: t.paused ? "paused" : `repeats, next ${moment(Number(t.next_run), now)}` })),
    ...all("SELECT id, kind, what, every_minutes, until FROM alerts WHERE enabled = 1 ORDER BY id LIMIT 40").map((a) => ({ k: `alert:${a.id}`, t: line(a.what, 160), s: a.kind === "digest" ? `a round-up every ${a.every_minutes >= 7 * 1440 ? "week" : "day"}` : `checked every ${a.every_minutes % 1440 === 0 ? (a.every_minutes === 1440 ? "day" : `${a.every_minutes / 1440} days`) : a.every_minutes % 60 === 0 ? `${a.every_minutes / 60} h` : `${a.every_minutes} min`} until ${shortDay(Number(a.until))}` })),
  ];
  // One line for each thing closed, the newest word on it. A to-do can be put back.
  const seen = new Set<string>();
  const closed = all("SELECT key, note, status, at FROM settled WHERE at > ? AND (key IS NULL OR (key NOT LIKE 'reply:%' AND key NOT LIKE 'owed:%')) ORDER BY id DESC LIMIT 80", now - 7 * DAY).flatMap((c) => {
    const item = String(c.key ?? "").startsWith("item:") ? Number(String(c.key).slice(5)) : String(c.key ?? "").startsWith("reminder:") ? Number(get("SELECT item_id FROM tasks WHERE id = ?", Number(String(c.key).slice(9)))?.item_id ?? 0) : 0;
    const row = item ? get("SELECT text, done FROM list_items WHERE id = ?", item) : undefined;
    const id = item ? `item:${item}` : String(c.key ?? c.note);
    if (seen.has(id) || (row && !row.done)) return [];
    seen.add(id);
    return [{ k: row?.done ? `item:${item}` : "", t: line(row?.text ?? c.note, 200), s: `${c.status === "cancelled" ? "dismissed" : String(c.status).replace("_", " ")} ${shortDay(Number(c.at))}${row && String(c.note).includes(": ") && !/on the board$/.test(String(c.note)) ? `, ${line(String(c.note).slice(String(c.note).lastIndexOf(": ") + 2), 100)}` : ""}` }];
  });
  const day = today(now);
  return {
    name: config.assistantName, page: pageNow().v, day, zone: zoneNow(), tasks,
    replies: [...list.mine.filter((t) => !t.lane && t.reply && here(t.reply)).map((t) => ({ ...said(t.reply!, true), ...(t.key.startsWith("item:") ? { task: t.key, due: t.due ?? null, title: t.text } : {}) })), ...list.quiet.filter(here).map((w) => said(w, false))],
    hold: config.undoSeconds,
    mails: mailsBegun().filter((m) => !m.sending), from: sendingFrom(),
    cards: pendingCards().map((c) => ({ t: line(c.line, 200), at: moment(c.at, now) })),
    asks: all("SELECT id, text FROM questions WHERE answered_at IS NULL ORDER BY id LIMIT 30").map((q) => ({ id: Number(q.id), t: line(q.text, 400) })),
    accounts: (await accountsSeen(now).catch(() => [])).map((a) => ({ t: line(a.name, 120), s: line(a.detail, 240), ok: a.ok })),
    chat: chatSettings(),
    mail: { kept: mailKeptOpen(), stopped: (await mailStopped(now).catch(() => undefined))?.names ?? [] },
    owed, doing, closed: closed.slice(0, 40), did: doneUnasked(now),
    doneToday: Number(get("SELECT COUNT(*) AS n FROM list_items WHERE done = 1 AND touched_at >= ? AND (list = ? OR project_id IS NOT NULL)", momentOn(day, "00:00"), TODO)?.n ?? 0),
    projects: activeProjects().map((p) => ({ id: p.id, name: p.name, goal: p.goal, notes: p.notes, target: p.target ?? "", people: p.people.join(", "), aliases: p.aliases, log: all("SELECT at, entry FROM project_log WHERE project_id = ? ORDER BY at DESC, id DESC LIMIT 20", p.id).map((l) => ({ d: shortDay(Number(l.at)), e: line(l.entry, 400), s: "" })) })),
    ideas: all("SELECT id, name, goal FROM project_ideas WHERE answered = 0 ORDER BY id LIMIT 5").map((i) => ({ id: Number(i.id), name: line(i.name, 80), goal: line(i.goal, 300) })),
  };
}

// ---- what the owner did on it ----------------------------------------------------------------------

export interface BoardAnswer {
  question: string;
  words: string;
}
let answers: ((a: BoardAnswer[]) => Promise<unknown>) | undefined;
let drafts: ((w: Waiting, said: string, followUp: boolean) => Promise<unknown>) | undefined;
let sent: ((what: string) => void) | undefined;
/** The main assistant registers how a typed answer, a wish for a draft, and word of what the owner sent, reach it. */
export const setBoardAnswers = (fn: typeof answers) => void (answers = fn);
export const setBoardDrafts = (fn: typeof drafts) => void (drafts = fn);
export const setBoardSent = (fn: typeof sent) => void (sent = fn);

/** Conversations as they were last shown on an open page: what is sent goes to who was shown there, and nobody else. */
const shown = new Map<string, Conversation>();
const current = (w: Waiting) => {
  const c = shown.get(w.key);
  return c && w.at <= (c.messages.at(-1)?.at ?? 0) + 1000 ? c : undefined;
};
const hold = (k: string, c: Conversation) => {
  shown.delete(k);
  shown.set(k, c);
  if (shown.size > 60) shown.delete(shown.keys().next().value!);
};
let ahead: Promise<void> | undefined;
/** Read every conversation that needs an answer before it is opened, and sum up the longer ones, so that opening one waits for nothing and a mail service that fails for a minute is not noticed. */
export function readAhead(): Promise<void> {
  ahead ??= (async () => {
    for (const w of withNeed(read?.rows.filter((x) => !x.invite && !dismissedSince(x)) ?? []).filter((x) => x.need).slice(0, 20)) {
      try {
        const c = current(w) ?? (await conversationOf(w));
        hold(w.key, c);
        if (await makeGist(w, c)) changed();
      } catch (e) {
        console.warn(`[board] could not read a conversation ahead of time: ${(e as Error).message.slice(0, 120)}`);
      }
    }
  })().finally(() => void (ahead = undefined));
  return ahead;
}
/** A picture in a conversation that has been shown. */
const pictures = new Map<string, Buffer>();
async function pictureFor(k: string, id: string): Promise<Buffer | undefined> {
  const key = `${k}|${id}`;
  const load = shown.get(k)?.pictures.get(id);
  if (!load) return undefined;
  const jpeg = pictures.get(key) ?? (await load());
  pictures.set(key, jpeg);
  if (pictures.size > 40) pictures.delete(pictures.keys().next().value!);
  return jpeg;
}
/** One conversation, for the page: its newest messages, and who an answer would go to. */
export async function threadFor(k: string, now = Date.now()) {
  const w = ((c) => (c && !c.invite ? c : undefined))(conversation(k)) ?? no("That conversation is no longer waiting.");
  const about = { v: w.at, gist: gistOf(w), whois: whoIs(w.who) };
  let c = current(w);
  try {
    c ??= await conversationOf(w);
  } catch (e) {
    // The thread cannot be read just now. What the inbox already gave is shown whole; only sending waits.
    const all_ = plain(withoutQuoted(w.full || w.preview));
    return { ...about, error: e instanceof ToolError ? e.message : "The rest of this conversation can't be read just now.", subject: "", m: [{ who: line(w.who, 60), mine: false, at: moment(w.at, now), b: fromText(all_), f: [] as string[] }] };
  }
  hold(k, c);
  // The short account is of what someone else wants: there is none where the last word is the owner's.
  if (!about.gist && !isOwed(k)) void makeGist(w, c).then((made) => made && changed()).catch(() => {});
  return { ...about, to: c.to, people: (c.people ?? []).map((p) => ({ a: p.address, n: line(p.name, 80) })), print: c.print, subject: line(plain(c.subject ?? ""), 200), m: c.messages.map((m) => ({ who: line(m.who, 60), mine: m.mine, at: moment(m.at, now), b: m.rich ?? fromText(m.text), f: m.files ?? [] })) };
}
/** Something the owner sent off from the board: held for the moment in which it can be taken back, then done. Returns how to take it back. */
function letGo(way: () => Promise<{ tool: ToolDef; input: Record<string, unknown> }>, o: { words: string; onBack: () => void; onFailed: (note: string) => void; onGone: () => void }): () => void {
  let settled = false;
  let answer: (back: boolean) => void = () => {};
  const cancelled = new Promise<boolean>((resolve) => (answer = resolve));
  const timer = setTimeout(() => ((settled = true), answer(false)), config.undoSeconds * 1000);
  void way()
    .then(({ tool, input }) => runForOwner(tool, input, cancelled), async (e) => ((await cancelled) ? { outcome: "cancelled" as const, said: "" } : { outcome: "failed" as const, said: (e as Error).message }))
    .then(async (r) => {
      if (r.outcome === "cancelled") return;
      if (r.outcome === "failed") {
        o.onBack();
        const why = line(r.said, 200);
        o.onFailed(`It did not go out: ${why}`);
        await notify(`${o.words} did not go out: ${why}\nIt is back on your board. If you try again, check first that it really didn't arrive.`);
        return;
      }
      o.onGone();
      sent?.(`From their board they themselves sent this: ${o.words}. It is done; do not send it again or mention it unless they ask.`);
    })
    .catch((e) => {
      console.error("[board] something sent off failed:", (e as Error).message);
      o.onFailed("Something went wrong as this went out. Check whether it arrived before sending it again.");
    })
    .finally(changed);
  return () => {
    if (settled) no("It has already gone.");
    settled = true;
    clearTimeout(timer);
    o.onBack();
    answer(true);
  };
}
/** Who the owner has set a reply to go to, if that is people on the mail it answers. */
const chosen = (c: Conversation | undefined, v: unknown): Whom | undefined => (c?.people ? whomOf(c.people.map((p) => p.address), v) : undefined);
/** An answer in a conversation. */
function sendOff(w: Waiting, tool: ToolDef, input: Record<string, unknown>, o: { words: string; from?: number; onBack: () => void }): () => void {
  const followUp = isOwed(w.key);
  return letGo(async () => ({ tool, input }), {
    ...o,
    onFailed: (note) => setDraft(w.key, { state: "ready", note }),
    onGone: () => {
      const now = Date.now();
      dropDraft(w.key);
      // A follow-up is a new message of theirs, waited on in its turn: read again in a moment. An answer is the end of it.
      if (followUp) setTimeout(() => void refreshReplies(), 5000).unref();
      else {
        settle(`reply:${w.key}`, "done", line(w.who, 120), { now });
        answeredIn([w.key], now);
      }
      if (o.from) run("INSERT INTO item_log (item_id, at, entry, source, outside) VALUES (?, ?, ?, 'from the board', 0)", o.from, now, `You answered ${line(w.who, 60)}`);
    },
  });
}

/** What the owner has written so far, in better words, for the box it came from. Nothing is kept or sent here. */
async function better(a: Record<string, unknown>): Promise<{ text: string; subject?: string }> {
  const words = String(a.text ?? "");
  if (!a.k) return enhance({ text: words, mail: true, to: String(a.to ?? ""), subject: String(a.subject ?? ""), wantsSubject: !String(a.subject ?? "").trim() });
  const w = conversation(String(a.k).slice(0, 230)) ?? no("That conversation is no longer waiting.");
  const c = current(w) ?? (await conversationOf(w).catch(() => undefined));
  return enhance({ text: words, mail: w.where === "email", to: w.who, subject: c?.subject, conversation: c ? saidIn(c) : w.full || w.preview });
}

// ---- one card, for the chat ------------------------------------------------------------------------

const idIn = (k: string, kind: string) => Number(new RegExp(`^${kind}:(\\d+)$`).exec(k)?.[1] ?? 0);
/** What a card is called, for the line over a message about it. Undefined when there is no such card. */
export function cardTitle(k: string): string | undefined {
  const name = idIn(k, "item") ? get("SELECT text FROM list_items WHERE id = ?", idIn(k, "item"))?.text : idIn(k, "project") ? get("SELECT name FROM projects WHERE id = ?", idIn(k, "project"))?.name : k.startsWith("list:") ? get("SELECT list || ' list' AS t FROM list_items WHERE list = ? LIMIT 1", k.slice(5))?.t : undefined;
  if (name) return line(name, 120);
  const w = conversation(k);
  return w ? line(w.invite?.title ?? w.who, 120) : ((x) => x && line(x.who, 120))(waitsNow(Date.now()).find((x) => x.key === k));
}
/** Everything on one card, in words, for the assistant to talk about it with the owner; and whether any of it was written by somebody else. */
export async function cardInFull(k: string, now = Date.now()): Promise<{ text: string; outside: boolean } | undefined> {
  if (!cardTitle(k)) return undefined;
  const look = async (tools: ToolDef[], name: string, input: Record<string, unknown>) => {
    const ctx = systemCtx("board");
    const text = String(await tools.find((t) => t.name === name)!.run(input, ctx));
    return { text, outside: Boolean(ctx.outputIsOutside) };
  };
  if (k.startsWith("list:")) return look((await import("./tools/notes")).notesTools, "list_view", { list: k.slice(5), include_done: true });
  if (idIn(k, "project")) return look((await import("./tools/life")).lifeTools, "project_view", { id: idIn(k, "project") });
  const item = idIn(k, "item");
  if (item) {
    const own = await look((await import("./tools/todo")).todoTools, "todo_view", { key: k });
    const job = jobBrief(item);
    if (job?.id) own.text += `\nHanded over to you as job ${job.id}: ${job.line}. job_view has the whole of it.`;
    const about = String(get("SELECT about FROM list_items WHERE id = ?", item)?.about ?? "");
    const w = about && read?.rows.find((x) => x.key.toLowerCase() === about.toLowerCase());
    return w ? { text: `${own.text}\n\nIt is about this conversation:\n${await inWords(w, now)}`, outside: true } : own;
  }
  const w = conversation(k);
  if (w) return { text: await inWords(w, now), outside: true };
  const x = waitsNow(now).find((y) => y.key === k)!;
  return { text: `They are waiting to hear from ${x.who} by ${x.where}${x.what ? `, about: ${x.what}` : ""}. They are told the moment this person writes.`, outside: true };
}
async function inWords(w: Waiting, now: number): Promise<string> {
  if (w.invite) return `An invitation they have not answered: "${w.invite.title}", ${w.invite.when}${w.invite.place ? `, at ${w.invite.place}` : ""}, from ${w.who}, with ${w.invite.guests} invited${w.invite.repeats ? ", repeating" : ""}. Its key: ${w.key}\n${w.preview}`;
  const c = current(w) ?? (await conversationOf(w).catch(() => undefined));
  const d = draftOf(w.key, now);
  return [
    `A conversation with ${w.who} by ${w.where}, ${isOwed(w.key) ? "where they are waiting for an answer" : "waiting for their reply"}. Its key: ${w.key}`,
    c?.subject ? `Subject: ${c.subject}` : "",
    c ? `Its newest messages, oldest first:\n${saidIn(c)}${peopleIn(c)}` : `It could not all be read just now. This much is known of it:\n${(w.full || w.preview).slice(0, 4000)}`,
    d?.text ? `The reply on their board that has not been sent yet${d.own ? ", which they are writing themselves" : ""}:\n${d.text}` : "",
  ].filter(Boolean).join("\n\n");
}

/** The open to-dos that are about answering in this conversation. */
const tiedTo = (k: string) => all("SELECT id, text FROM list_items WHERE done = 0 AND about = ? COLLATE NOCASE", k).filter((i) => isReplyTodo(String(i.text))).map((i) => Number(i.id));
const undos = new Map<string, () => void>();
class Refused extends Error {}
const no = (why: string): never => {
  throw new Refused(why);
};

/**
 * Apply one thing the owner did. Only the assistant's own records can be touched from here, and
 * only by a key of a kind the action is for. Returns a token that undoes it.
 */
export function applyBoardAction(a: Record<string, unknown>, now = Date.now()): { undo?: string; made?: number; hold?: number } {
  const text = (v: unknown, n: number) => String(v ?? "").replace(/[\u0000-\u0008\u000b-\u001f]/g, " ").trim().slice(0, n);
  const act = String(a.a ?? "");
  const k = String(a.k ?? "").slice(0, 230);
  const item = /^item:\d+$/.test(k) ? Number(k.slice(5)) : 0;
  const open = (id: number) => (id && get("SELECT * FROM list_items WHERE id = ? AND done = 0", id)) || no("That task is no longer open.");
  const project = (v: unknown) => (Number(v) ? (activeProjects().find((p) => p.id === Number(v)) ?? no("That project is no longer there.")) : undefined);
  const day = (v: unknown) => (isDay(v) ? v : no("That is not a day."));
  const waiting = () => conversation(k) ?? no("That conversation is no longer waiting.");
  const made = { items: [] as number[], projects: [] as number[], settled: [] as number[] };
  const canUndo = (back: () => void) => {
    const token = crypto.randomBytes(9).toString("base64url");
    undos.set(token, back);
    if (undos.size > 30) undos.delete(undos.keys().next().value!);
    return token;
  };
  // The to-do it was opened from, when it was.
  const from = Number(/^item:(\d+)$/.exec(String(a.from ?? ""))?.[1] ?? 0) || undefined;

  if (act === "undo") {
    const u = undos.get(String(a.token)) ?? no("That can no longer be undone.");
    undos.delete(String(a.token));
    u();
    return {};
  }
  const list = /^list:.{1,60}$/.test(k) ? k.slice(5) : "";
  const listIds = list ? all("SELECT id FROM list_items WHERE list = ?", list).map((r) => Number(r.id)) : [];
  const touches = act === "join" ? [item, Number(String(a.into ?? "").match(/^item:(\d+)$/)?.[1] ?? 0)] : act === "project_finish" ? all("SELECT id FROM list_items WHERE project_id = ? AND done = 0", Number(a.id)).map((r) => Number(r.id)) : act === "project_new" ? all("SELECT item_id FROM project_ideas WHERE id = ? AND item_id IS NOT NULL", Number(a.idea) || 0).map((r) => Number(r.item_id)) : list ? listIds : /^reply_(?:none|later)$/.test(act) ? tiedTo(k) : [item];
  const before = keep(touches.filter(Boolean), /^project_/.test(act) && Number(a.id) ? [Number(a.id)] : []);

  switch (act) {
    case "done":
    case "dismiss":
      if (list) {
        if (!listIds.length) no("There is no such list.");
        settle(k, act === "done" ? "done" : "cancelled", `The ${list} list`, { now });
      } else settle(`item:${open(item).id}`, act === "done" ? "done" : "cancelled", String(open(item).text), { because: act === "done" ? "ticked on the board" : "dismissed on the board", now });
      break;
    case "back":
      if (!item || !reopenTodo(item, now)) no("That can't be put back.");
      break;
    case "due":
      open(item);
      if (a.day === null) changeTodo(item, { due: null, fyi: true }, now);
      else changeTodo(item, { due: day(a.day), why: "" }, now);
      break;
    case "rem":
      open(item);
      changeTodo(item, { remindDays: a.days === null ? null : Number.isInteger(a.days) && Number(a.days) >= 0 && Number(a.days) <= 60 ? Number(a.days) : no("That is not a reminder.") }, now);
      break;
    case "project":
      open(item);
      changeTodo(item, { project: project(a.p)?.id ?? null }, now);
      break;
    case "today":
      open(item);
      changeTodo(item, { pulled: a.on ? today(now) : null }, now);
      break;
    case "title":
      open(item);
      changeTodo(item, { text: text(a.text, 240) || no("A task needs some words.") }, now);
      break;
    case "notes":
      open(item);
      changeTodo(item, { notes: text(a.text, 4000) }, now);
      break;
    case "step": {
      const id = Number(a.id);
      const done = a.done ? 1 : 0;
      if (list ? !listIds.includes(id) || !run("UPDATE list_items SET done = ?, touched_at = ? WHERE id = ?", done, now, id).changes : !run("UPDATE item_steps SET done = ? WHERE id = ? AND item_id = ?", done, id, Number(open(item).id)).changes) no("That step is no longer there.");
      break;
    }
    case "addstep": {
      const words = text(a.text, 200) || no("A step needs some words.");
      if (list) made.items.push(Number(run("INSERT INTO list_items (list, text, created_at, touched_at, outside, added_by) VALUES (?, ?, ?, ?, 0, 'owner')", listIds.length ? list : no("There is no such list."), words, now, now).lastInsertRowid));
      else if (!addStep(Number(open(item).id), words)) no("That task has all the steps it can hold.");
      break;
    }
    case "join":
      if (!joinTodos(item, touches[1], now)) no("Those two can't be joined.");
      break;
    case "add":
      made.items.push(createTodo(text(a.title, 240) || no("A task needs some words."), { due: a.due == null ? undefined : day(a.due), project: project(a.p)?.id, steps: Array.isArray(a.steps) ? a.steps.map((s) => text(s, 200)).filter(Boolean) : [], by: "owner", now }));
      break;
    case "reply_none":
      settle(`reply:${waiting().key}`, "ignore", line(waiting().who, 120), { now });
      // The to-do that said an answer was owed goes with it.
      for (const id of tiedTo(k)) settle(`item:${id}`, "cancelled", String(open(id).text), { because: "no reply needed", now });
      break;
    case "owed_drop": {
      const w = waitsNow(now).find((x) => x.key === k || x.key === `owed:${k}`) ?? no("They are not being waited on any more.");
      settle(w.key, "ignore", line(w.who, 120), { because: "not waiting any more", now });
      return { undo: canUndo(() => (run("DELETE FROM settled WHERE id > ? AND key = ? COLLATE NOCASE", before.settled, w.key), w.watch && run("UPDATE watches SET enabled = 1 WHERE id = ?", w.watch))) };
    }
    case "reply_need":
      run("INSERT INTO reply_judged (key, at, need, by_owner) VALUES (?, ?, 1, 1) ON CONFLICT(key) DO UPDATE SET at = excluded.at, need = 1, by_owner = 1", waiting().key.toLowerCase(), waiting().at);
      break;
    case "reply_later": {
      const w = waiting();
      const already = tiedTo(k);
      if (already.length) {
        for (const id of already) changeTodo(id, { due: day(a.day), why: "" }, now);
        break;
      }
      made.items.push(createTodo(w.invite ? `Answer the invitation to ${line(w.invite.title, 80)}` : `Reply to ${line(w.who, 80)}`, { due: day(a.day), remindDays: 0, notes: w.invite ? `From ${line(w.who, 80)}: ${line(w.preview, 300)}` : `They wrote: ${line(plain(w.preview), 300)}`, about: w.key, outside: true, by: "owner", now }));
      break;
    }
    case "reply_draft": {
      const w = waiting();
      if (w.invite) no("An invitation is answered with yes, no or maybe.");
      const was = draftOf(w.key);
      if (was?.state === "sending") no("That one is on its way out.");
      setDraft(w.key, { state: "writing", text: "", note: "", at: now, own: false, whom: undefined }, now);
      void (async () => {
        // As the page showed it, when nothing newer has come. If it cannot be read at all, the assistant is still asked, and told to open it itself.
        const c = current(w) ?? await conversationOf(w).catch((e) => void console.error("[board] could not read a conversation to draft from:", (e as Error).message));
        draftAskedFor(w.key, (c?.people ?? []).map((p) => p.address));
        await drafts?.(w, c ? saidIn(c) + peopleIn(c) : `(It could not be read just now. All that is known is this much of it: "${(w.full || w.preview).slice(0, 4000)}". Open the conversation yourself before writing.)`, isOwed(w.key));
      })()
        .catch((e) => console.error("[board] could not ask for a draft:", (e as Error).message))
        .finally(() => (writingEnded(w.key), changed()));
      // What was in the box before can be had back.
      return was?.text ? { undo: canUndo(() => setDraft(w.key, { ...was, state: "ready" })) } : {};
    }
    case "reply_own": {
      // They write it themselves: an empty box, unless there is something in it already.
      const w = waiting();
      if (w.invite) no("An invitation is answered with yes, no or maybe.");
      if (!draftOf(w.key)) setDraft(w.key, { state: "ready", text: "", note: "", at: now, own: true }, now);
      return {};
    }
    case "reply_text":
      // Kept as they type it, so nothing is lost if the page is closed.
      if (draftOf(waiting().key)?.state === "ready") setDraft(waiting().key, { text: text(a.text, 8000), ...(a.whom ? { whom: chosen(shown.get(waiting().key), a.whom) } : {}) });
      return {};
    case "reply_drop": {
      const w = waiting();
      const was = draftOf(w.key) ?? no("There is no draft there.");
      if (was.state === "sending") no("That one is on its way out.");
      dropDraft(w.key);
      return was.state === "ready" && was.text ? { undo: canUndo(() => setDraft(w.key, was)) } : {};
    }
    case "reply_send": {
      const w = waiting();
      const words = text(a.text, 8000) || no("There is nothing written yet.");
      const c = shown.get(w.key);
      if (!c || c.print !== a.to) return no("Who this goes to has to be read again. Close it, open it again, and send it from there.");
      if (w.at > (c.messages.at(-1)?.at ?? 0) + 1000) no("They have written again since. Read that first.");
      if (draftOf(w.key)?.state === "sending") no("It is already on its way.");
      // Who it goes to is what the page showed: people on that mail, as they were set there, or simply the one who wrote.
      const whom = a.whom ? (chosen(c, a.whom) ?? no("Somebody on that email has to be in To.")) : undefined;
      setDraft(w.key, { state: "sending", text: words, note: "", whom });
      const others = whom ? ` (${(["to", "cc", "bcc"] as const).filter((f) => whom[f].length).map((f) => `${{ to: "To", cc: "Cc", bcc: "Bcc" }[f]}: ${whom[f].join(", ")}`).join("; ")})` : "";
      const back = sendOff(w, c.tool, c.input(words, whom), { words: `Your ${isOwed(w.key) ? "follow-up" : "reply"} to ${line(w.who, 80)}${others}`, from, onBack: () => setDraft(w.key, { state: "ready" }) });
      return { undo: canUndo(back), hold: config.undoSeconds };
    }
    case "mail_keep":
      // Kept as they type it, like a reply.
      keepMail(a, now);
      return {};
    case "mail_drop": {
      const was = mailBegun(String(a.id)) ?? no("That mail is not there any more.");
      if (was.sending) no("That one is on its way out.");
      dropMail(was.id);
      return { undo: canUndo(() => putMailBack(was)) };
    }
    case "mail_send": {
      // Kept first, so that whatever is wrong with it nothing they wrote is lost.
      const m: NewMail = keepMail(a, now);
      const way = wayOut(m);
      setMail(m.id, true);
      const back = letGo(way, { words: `Your email to ${line([m.to, m.cc].filter(Boolean).join(", "), 120)}, "${line(m.subject, 80)}"`, onBack: () => setMail(m.id, false), onFailed: (note) => setMail(m.id, false, note), onGone: () => (dropMail(m.id), void setTimeout(() => void refreshReplies(), 5000).unref()) });
      return { undo: canUndo(back), hold: config.undoSeconds };
    }
    case "invite": {
      const w = waiting();
      const how = String(a.how ?? "");
      if (!w.invite || !Object.hasOwn(ANSWERS, how)) no("That is not an answer to an invitation.");
      if (draftOf(w.key)?.state === "sending") no("Your answer is already on its way.");
      setDraft(w.key, { state: "sending", text: how, note: "" });
      const back = sendOff(w, inviteTools[0], { key: w.key, answer: how }, { words: `Your ${how} to "${line(w.invite!.title, 80)}"`, from, onBack: () => dropDraft(w.key) });
      return { undo: canUndo(back), hold: config.undoSeconds };
    }
    case "project_new": {
      const name = text(a.name, 80) || no("A project needs a name.");
      const id = createProject({ name, goal: text(a.goal, 400), target: isDay(a.target) ? a.target : undefined, now });
      made.projects.push(id);
      run("UPDATE projects SET people = ? WHERE id = ?", text(a.people, 200), id);
      const idea = get("SELECT id, item_id FROM project_ideas WHERE id = ?", Number(a.idea) || 0);
      if (idea) run("UPDATE project_ideas SET answered = 1 WHERE id = ?", idea.id);
      // The to-do that was really this project becomes part of it.
      if (idea?.item_id) changeTodo(Number(idea.item_id), { project: id }, now);
      for (const t of Array.isArray(a.first) ? a.first.slice(0, 20) : []) if (text(t, 240)) made.items.push(createTodo(text(t, 240), { project: id, by: "owner", now }));
      break;
    }
    case "project_edit": {
      const p = project(a.id) ?? no("That project is no longer there.");
      run("UPDATE projects SET name = ?, goal = ?, people = ?, target = ?, updated_at = ? WHERE id = ?", text(a.name, 80) || p.name, text(a.goal, 400), text(a.people, 200), isDay(a.target) ? a.target : null, now, p.id);
      break;
    }
    case "project_notes":
      run("UPDATE projects SET notes = ?, updated_at = ? WHERE id = ?", text(a.text, 20_000), now, (project(a.id) ?? no("That project is no longer there.")).id);
      break;
    case "project_finish":
      finishProject((project(a.id) ?? no("That project is no longer there.")).id, now);
      break;
    case "idea_no":
      if (!run("UPDATE project_ideas SET answered = 1 WHERE id = ?", Number(a.id) || 0).changes) no("That is no longer there.");
      break;
    case "answer": {
      const q = get("SELECT id, text FROM questions WHERE id = ? AND answered_at IS NULL", Number(a.id) || 0) ?? no("That question is no longer open.");
      // Words for the assistant to read: they go through the same gate as anything else.
      const words = plainWords(text(a.text, 1000), 1000) || no("An answer needs some words.");
      run("UPDATE questions SET answered_at = ?, answer = ? WHERE id = ?", now, words, q.id);
      void answers?.([{ question: String(q.text), words }]).catch((e) => console.error("[board] could not hand over an answer:", (e as Error).message));
      return {};
    }
    case "drop_question":
      if (!run("UPDATE questions SET answered_at = ?, answer = '(dismissed on the board)' WHERE id = ? AND answered_at IS NULL", now, Number(a.id) || 0).changes) no("That question is no longer open.");
      return {};
    case "zone":
      // Said by the page itself, on a phone, when it is somewhere else than the last time.
      phoneIsIn(a.z, now);
      return {};
    case "keep_mail": {
      const was = mailKeptOpen();
      void keepMailOpen(a.on === true).then(changed);
      return { undo: canUndo(() => void keepMailOpen(was)) };
    }
    case "stop":
      if (!/^(routine|alert|reminder):\d+$/.test(k)) no("That can't be stopped here.");
      settle(k, "cancelled", text(a.title, 200) || k, { because: "stopped on the board", now });
      return {};
    default:
      no("The board can't do that.");
  }
  for (const s of all("SELECT id FROM settled WHERE id > ?", before.settled)) made.settled.push(Number(s.id));
  return { undo: canUndo(() => restore(before, made)), made: made.projects[0] };
}

// ---- an open page is told when something changes ----------------------------------------------------

const listeners = new Set<http.ServerResponse>();
const changed = () => {
  for (const l of listeners) l.write("data: changed\n\n");
};
// The chat's own news goes by its own name, so the board is not read again for every message.
onChat((e) => {
  for (const l of listeners) l.write(`event: chat\ndata: ${e.type === "typing" && e.doing ? `typing ${e.doing.orb} ${e.doing.words}` : e.type}\n\n`);
});
let mark = "";
let watching: NodeJS.Timeout | undefined;
/** While a page is open, the records are looked at every two seconds, and the conversations every minute. */
function watchRecords() {
  if (watching) return;
  watching = setInterval(() => {
    if (!listeners.size) return void (clearInterval(watching), (watching = undefined));
    void boardState()
      .then((s) => {
        const now = crypto.createHash("sha1").update(JSON.stringify(s)).digest("hex");
        if (mark && now !== mark) changed();
        mark = now;
      })
      .catch(() => {});
  }, 2000);
  watching.unref?.();
}

/** Every so often in the daytime, whether or not a page is open: who is waiting, and whether each needs an answer, so the board, a call and the morning plan all have it ready. */
export async function boardTick(now = Date.now()): Promise<void> {
  const hour = Number(new Intl.DateTimeFormat("en-GB", { timeZone: config.timezone, hour: "2-digit", hour12: false }).format(now));
  if (hour < 6 || hour >= 23 || (read && now - read.at < 10 * 60_000)) return;
  await refreshReplies(now);
  if (await offerNudges(now).catch((e) => void console.error("[board] could not offer to follow up:", (e as Error).message))) changed();
}

// ---- serving it --------------------------------------------------------------------------------------

const TYPES: Record<string, string> = { ".woff2": "font/woff2", ".png": "image/png" };
const COMMON = { "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer", "Cross-Origin-Resource-Policy": "same-origin", "X-Frame-Options": "DENY" };

let made: { at: number; v: string; html: string; small: Buffer; script: string } | undefined;
/**
 * The page as it is sent, made once for each version of it. `v` names the version: the phone keeps
 * its own copy and asks for a new one only when this has changed. The one script on it is allowed
 * by its fingerprint, which a kept copy carries as well.
 */
function pageNow() {
  const file = path.join(here, "page.html");
  const orbs = path.join(here, "orbs.js");
  const at = fs.statSync(file).mtimeMs + fs.statSync(orbs).mtimeMs;
  if (made?.at === at) return made;
  const raw = fs.readFileSync(file, "utf8").replaceAll("__NAME__", config.assistantName.replace(/[<>&"]/g, "")).replace("/*__ORBS__*/", () => fs.readFileSync(orbs, "utf8"));
  const v = crypto.createHash("sha256").update(raw).digest("hex").slice(0, 12);
  const html = raw.replace("__PAGE__", v);
  const script = crypto.createHash("sha256").update(html.slice(html.indexOf("<script>") + 8, html.lastIndexOf("</script>"))).digest("base64");
  return (made = { at, v, html, small: zlib.gzipSync(html, { level: 9 }), script });
}
/** Text, made small on the way: the phone may be a continent from this Mac, and every extra trip is felt. */
function sendText(req: http.IncomingMessage, res: http.ServerResponse, headers: Record<string, string>, text: string, small?: Buffer) {
  const zip = /\bgzip\b/.test(String(req.headers["accept-encoding"] ?? "")) && text.length > 1000;
  res.writeHead(200, { ...COMMON, ...headers, Vary: "Accept-Encoding", ...(zip ? { "Content-Encoding": "gzip" } : {}) }).end(zip ? (small ?? zlib.gzipSync(text)) : text);
}

/** What is sent as it is (a picture, a recording, a file), up to what the chat takes. */
function bytesOf(req: http.IncomingMessage, max: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const got: Buffer[] = [];
    let n = 0;
    req.on("data", (c: Buffer) => {
      n += c.length;
      if (n > max) return void (reject(new ToolError("That is too large: 20 MB at most.")), req.destroy());
      got.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(got)));
    req.on("error", reject);
    req.on("close", () => reject(new Error("closed")));
  });
}
function body(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let got = "";
    req.on("data", (c) => {
      got += c;
      if (got.length > 60_000) req.destroy();
    });
    req.on("end", () => resolve(got));
    req.on("error", reject);
    req.on("close", () => reject(new Error("closed")));
  });
}

/** Tailscale writes the account a request came from into this header and strips any copy the sender wrote. No header: not the owner's network. */
async function isOwner(req: http.IncomingMessage): Promise<boolean> {
  const status = await phoneStatus();
  const from = String(req.headers["tailscale-user-login"] ?? "").toLowerCase();
  return !("problem" in status) && Boolean(from) && from === status.login;
}

// Sound in small pieces, each far below this.
const calls = new WebSocketServer({ noServer: true, maxPayload: 256 * 1024 });
/**
 * A call made in the app. A browser lets any page open a connection like this one to any address,
 * and says which page it was: only the app's own is taken, from the owner's own account.
 */
async function answerCall(req: http.IncomingMessage, socket: Duplex, head: Buffer) {
  const refuse = () => void socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
  socket.on("error", () => {});
  const base = await boardUrl();
  if (!(await isOwner(req)) || !base || req.url !== "/call" || req.headers.origin !== base || (req.headers["sec-fetch-site"] && req.headers["sec-fetch-site"] !== "same-origin")) return refuse();
  calls.handleUpgrade(req, socket, head, takeAppCall);
}

export async function handleBoard(req: http.IncomingMessage, res: http.ServerResponse) {
  const deny = (code: number, why: string) => void res.writeHead(code, { ...COMMON, "Content-Type": "text/plain" }).end(why);
  if (!(await isOwner(req))) return deny(403, "Not allowed.");
  const base = (await boardUrl())!;
  const url = new URL(req.url ?? "/", base);
  const json = (v: unknown) => sendText(req, res, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }, JSON.stringify(v));

  if (req.method === "POST" && url.pathname === "/share") {
    // From a Shortcut, never from a browser: a web page always says where it is from, and cannot add this header without asking first, which is refused.
    if (req.headers["x-share"] !== "1" || req.headers.origin || req.headers["sec-fetch-site"]) return deny(403, "Not allowed.");
    const say = (code: number, words: string) => void res.writeHead(code, { ...COMMON, "Content-Type": "text/plain; charset=utf-8" }).end(words);
    try {
      return say(200, `${await chatShare(await bytesOf(req, 20_500_000))} ${config.assistantName}.`);
    } catch (e) {
      if (!(e instanceof ToolError)) console.error("[board] something shared could not be taken:", (e as Error).message);
      return say(200, e instanceof ToolError ? e.message : "That could not be shared just now.");
    }
  }
  if (req.method === "POST" && url.pathname === "/send") {
    // Another site cannot send this either: the origin is checked, and a request with this header is one a browser asks about first.
    if (req.headers.origin !== base || req.headers["x-board"] !== "1" || (req.headers["sec-fetch-site"] && req.headers["sec-fetch-site"] !== "same-origin")) return deny(403, "Not allowed.");
    try {
      return json(await chatUpload(url, await bytesOf(req, 20_500_000)));
    } catch (e) {
      if (!(e instanceof ToolError)) console.error("[board] something sent could not be taken:", (e as Error).message);
      return json({ error: e instanceof ToolError ? e.message : "That did not arrive whole. Try once more." });
    }
  }
  if (req.method === "POST") {
    if (url.pathname !== "/do") return deny(404, "Not found.");
    // Another site open on the same phone can make a browser send a request here, but not with this origin and this type.
    if (req.headers.origin !== base || !/^application\/json\b/.test(String(req.headers["content-type"])) || (req.headers["sec-fetch-site"] && req.headers["sec-fetch-site"] !== "same-origin")) return deny(403, "Not allowed.");
    let a: Record<string, unknown>;
    try {
      a = JSON.parse(await body(req));
      if (!a || typeof a !== "object" || Array.isArray(a)) throw new Error("not an object");
    } catch {
      return deny(400, "Not understood.");
    }
    try {
      const chat = await chatAction(a);
      if (chat) return json(chat);
      if (a.a === "enhance") return json(await better(a));
      const done = /^job_/.test(String(a.a)) ? jobAction(a) : applyBoardAction(a);
      audit({ label: "board" }, "board_action", { action: String(a.a ?? "").slice(0, 20), key: String(a.k ?? a.id ?? "").slice(0, 80) }, "applied, from the owner's board");
      changed();
      return json({ ...done, state: await boardState() });
    } catch (e) {
      const why = e instanceof Refused || e instanceof ToolError ? e.message : "That did not work, so nothing was changed.";
      if (!(e instanceof Refused || e instanceof ToolError)) console.error("[board] an action failed:", (e as Error).message);
      audit({ label: "board" }, "board_action", { action: String(a.a ?? "").slice(0, 20), key: String(a.k ?? a.id ?? "").slice(0, 80) }, `refused: ${why}`.slice(0, 200));
      return json({ error: why });
    }
  }
  if (req.method !== "GET") return deny(405, "Not allowed.");
  if (url.pathname === "/") {
    const page = pageNow();
    const csp = `default-src 'none'; script-src 'sha256-${page.script}' ${base}/call-audio.js; style-src 'unsafe-inline'; font-src 'self'; img-src 'self' blob:; media-src 'self' blob:; worker-src 'self'; connect-src 'self' ${base.replace(/^http/, "ws")}/call; manifest-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`;
    const tag = `"${page.v}"`;
    if (req.headers["if-none-match"] === tag) return void res.writeHead(304, { ...COMMON, ETag: tag, "Cache-Control": "no-store" }).end();
    return sendText(req, res, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", ETag: tag, "Content-Security-Policy": csp }, page.html, page.small);
  }
  if (url.pathname === "/state") return json(await boardState());
  if (await chatGet(req, url, res, json)) return;
  if (url.pathname === "/people") return json({ people: mailPeople(String(url.searchParams.get("q") ?? "").slice(0, 80)) });
  // What runs on the phone beside the page: it opens the kept copy, and shows a notification when the app is not open.
  if (url.pathname === "/sw.js") return void res.writeHead(200, { ...COMMON, "Content-Type": "text/javascript; charset=utf-8", "Cache-Control": "no-cache", "Content-Security-Policy": "default-src 'none'; connect-src 'self'" }).end(fs.readFileSync(path.join(here, "sw.js"), "utf8"));
  // What runs beside the page during a call: it takes the microphone's sound and plays the assistant's.
  if (url.pathname === "/call-audio.js") return void res.writeHead(200, { ...COMMON, "Content-Type": "text/javascript; charset=utf-8", "Cache-Control": "no-cache" }).end(fs.readFileSync(path.join(here, "call-audio.js"), "utf8"));
  if (url.pathname === "/thread") {
    try {
      return json(await threadFor(String(url.searchParams.get("k") ?? "").slice(0, 230)));
    } catch (e) {
      if (!(e instanceof Refused || e instanceof ToolError)) console.error("[board] could not read a conversation:", (e as Error).message);
      return json({ error: e instanceof Refused || e instanceof ToolError ? e.message : "That conversation could not be read just now." });
    }
  }
  // A task handed over, whole: its plan, what was found, what it asks, what came of it.
  if (url.pathname === "/job") return json(jobView(Number(/^item:(\d+)$/.exec(String(url.searchParams.get("k") ?? ""))?.[1] ?? 0)) ?? { error: "That work is no longer there." });
  if (url.pathname === "/picture") {
    const jpeg = await pictureFor(String(url.searchParams.get("k") ?? "").slice(0, 230), String(url.searchParams.get("i") ?? "").slice(0, 200)).catch((e) => void console.warn(`[board] could not show a picture: ${(e as Error).message.slice(0, 120)}`));
    if (!jpeg) return deny(404, "Not found.");
    return void res.writeHead(200, { ...COMMON, "Content-Type": "image/jpeg", "Cache-Control": "private, max-age=86400" }).end(jpeg);
  }
  if (url.pathname === "/events") {
    res.writeHead(200, { ...COMMON, "Content-Type": "text/event-stream", "Cache-Control": "no-store", Connection: "keep-alive" });
    res.write(": open\n\n");
    listeners.add(res);
    const beat = setInterval(() => res.write(": still here\n\n"), 25_000);
    beat.unref?.();
    res.on("close", () => void (listeners.delete(res), clearInterval(beat)));
    return watchRecords();
  }
  if (url.pathname === "/manifest.json") return json({ name: config.assistantName, short_name: config.assistantName, id: "/", start_url: "/", display: "standalone", background_color: "#eeeeeb", theme_color: "#eeeeeb", icons: [{ src: "/icon-192.png", sizes: "192x192", type: "image/png" }, { src: "/icon-512.png", sizes: "512x512", type: "image/png" }, { src: "/icon-512.png", sizes: "512x512", type: "image/png", purpose: "maskable" }] });
  const file = url.pathname.match(/^\/(icon(?:-192|-512)?\.png|fonts\/[a-z0-9-]+\.woff2)$/)?.[1];
  if (file && fs.existsSync(path.join(here, file))) return void res.writeHead(200, { ...COMMON, "Content-Type": TYPES[path.extname(file)], "Cache-Control": "private, max-age=604800" }).end(fs.readFileSync(path.join(here, file)));
  return deny(404, "Not found.");
}

let server: http.Server | undefined;
/** Publish the board inside the owner's private network. Said again now and then, so a cleared Tailscale setting mends itself. */
async function publish(socket: string, quiet = false): Promise<void> {
  if (socket !== socketPath || !fs.existsSync(config.tailscaleSocket)) return;
  const url = await boardUrl();
  if (!url) return void (quiet || console.log("[board] off until this Mac is on the owner's private network: run `npm run phone-setup`"));
  await serveInside(BOARD_PORT, socket)
    .then(() => quiet || console.log(`[board] at ${url}, reachable only from the owner's own devices`))
    .catch((e) => console.error(`[board] could not be published inside Tailscale: ${(e as Error).message}`));
}

export function startBoard(socket = socketPath): http.Server {
  if (server) return server;
  settleDrafts();
  settleMails();
  startRinging();
  fs.rmSync(socket, { force: true });
  server = http.createServer((req, res) => {
    handleBoard(req, res).catch((e) => {
      console.error("[board] a request failed:", (e as Error).message);
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
  });
  server.on("upgrade", (req, socket, head) => void answerCall(req, socket, head).catch((e) => (console.error("[board] a call could not be taken:", (e as Error).message), socket.destroy())));
  // Created closed to everyone but the owner from its first moment.
  const umask = process.umask(0o077);
  server.on("error", (e) => (process.umask(umask), console.error("[board] could not start:", e.message)));
  server.listen(socket, () => {
    process.umask(umask);
    fs.chmodSync(socket, 0o600);
    void publish(socket);
  });
  setInterval(() => void publish(socket, true), 3600_000).unref();
  return server;
}
export function stopBoard() {
  for (const l of listeners) l.end();
  for (const c of calls.clients) c.terminate();
  server?.close();
  server = undefined;
}
/** Tests stand in for the conversations. */
export const setBoardReplies = (rows: Waiting[]) => void (read = { at: Date.now(), rows, missed: [] });

export const boardTools: ToolDef[] = [
  {
    name: "board",
    description:
      "Text them the link to their board: a page on their own devices with everything that is theirs to do (tasks by due date, projects, who is waiting on them, your questions for them, what was closed), where they can add, tick, move and edit. It is always up to date, and what they do on it is applied at once, so never offer to update or read it. Use it when they ask for the board or to see everything.",
    risk: "safe",
    input_schema: { type: "object", properties: {} },
    async run() {
      const url = await boardUrl();
      if (!url) throw new ToolError("The board needs this Mac to be on their private network (Tailscale), and it is not: `npm run phone-setup` on the Mac sets it up. Tell them, and answer from open_items in a few lines instead.");
      await notify(`Your board (Tailscale has to be on)\n${url}`);
      return "Its link was texted to them. Do not repeat the link; reply with one short line.";
    },
  },
  {
    name: "ask_later",
    description:
      "Put a question you have for them on their board, to be answered when they get to it: something you need from them that is not urgent (which of two options, whether a list is still wanted, a detail only they know). One question per call, written so it stands on its own. Use this, not a message, when you have several questions or it can wait; they answer on the board and the answer comes back to you. For anything that cannot wait, ask in your reply as usual.",
    risk: "safe",
    input_schema: { type: "object", properties: { question: { type: "string" } }, required: ["question"] },
    run(input, ctx) {
      const text = plainWords(String(input.question ?? ""), 400);
      if (!text) throw new ToolError('"question" is required.');
      if (Number(get("SELECT COUNT(*) AS n FROM questions WHERE answered_at IS NULL")?.n ?? 0) >= 30) throw new ToolError("Thirty questions are already waiting on their board. Ask the most important one in your reply instead.");
      const r = run("INSERT INTO questions (text, asked_at, outside) VALUES (?, ?, ?)", text, Date.now(), ctx.tainted || ctx.afterOutside ? 1 : 0);
      return `Question [${r.lastInsertRowid}] is on their board. When they answer there, it comes back to you. Mention in a few words that it is on the board.`;
    },
  },
];
