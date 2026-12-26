import { formatTime, quietNow } from "./config";
/** How the assistant reaches the owner when it has something to say unprompted. */
let notifier: (text: string, o?: { silent?: boolean }) => Promise<void> = async (text) => console.log(`[message to owner]\n${text}`);
export const setNotifier = (fn: typeof notifier) => void (notifier = fn);
/**
 * Tell the owner something. During their quiet hours it arrives without a sound, unless it is
 * marked as something they asked to be interrupted for (a reminder they set). A line marked
 * quiet never makes a sound: it is there to be seen, not to interrupt.
 *
 * Resolves to whether it was delivered. One that could not be sent (the Mac had no internet for
 * a moment) is kept and tried again: when a later one gets through, or after a minute, three
 * tries in all and never past ten minutes, after which it is dropped. A caller that will look
 * again by itself (the health check) says `retry: false` and nothing is kept.
 */
export async function notify(text: string, o: { loud?: boolean; quiet?: boolean; retry?: boolean } = {}): Promise<boolean> {
  const silent = Boolean(o.quiet) || (!o.loud && quietNow());
  try {
    await notifier(text, { silent });
  } catch (e) {
    console.error("[notify] failed:", (e as Error)?.message ?? String(e));
    if (o.retry !== false) {
      held.push({ text, silent, tries: 1, since: Date.now() });
      arm();
    }
    return false;
  }
  if (held.length) await retryHeld();
  return true;
}

const NOTIFY_TRIES = 3;
const NOTIFY_KEEP_MS = 10 * 60_000;
/** How long after the first and the second failed try the next one is made, when nothing else gets through first. */
const NOTIFY_RETRY_MS = [60_000, 4 * 60_000];
const held: Array<{ text: string; silent: boolean; tries: number; since: number }> = [];
let retryTimer: NodeJS.Timeout | undefined;
let retrying = false;
const arm = () => {
  clearTimeout(retryTimer);
  retryTimer = undefined;
  if (!held.length) return;
  retryTimer = setTimeout(() => void retryHeld(), NOTIFY_RETRY_MS[Math.min(...held.map((h) => h.tries)) - 1] ?? NOTIFY_RETRY_MS[1]);
  retryTimer.unref?.();
};
/** One more try for each notice that did not get through, oldest first. */
async function retryHeld() {
  if (retrying) return;
  retrying = true;
  try {
    for (const h of held.splice(0)) {
      const late = Date.now() - h.since;
      if (late > NOTIFY_KEEP_MS) {
        console.error("[notify] dropped a notice that could not be sent for ten minutes");
        continue;
      }
      try {
        // Said late, it says so: "in ten minutes" read twenty minutes on would be wrong.
        await notifier(late > 2 * 60_000 ? `(This is from ${formatTime(h.since)}; it could not be sent until now.)\n${h.text}` : h.text, { silent: h.silent });
      } catch {
        if (++h.tries >= NOTIFY_TRIES) console.error(`[notify] dropped a notice after ${NOTIFY_TRIES} tries`);
        else held.push(h);
      }
    }
  } finally {
    retrying = false;
    arm();
  }
}

/**
 * The outcome of an approved action, written onto the card that asked for it, so that a small
 * thing done costs no new message. `action` is the action as the sentence the request was raised
 * with, which is how the card is found. Resolves to whether a card was found and changed; when
 * not, the caller says it in a line of its own.
 */
let cardMarker: ((action: string, line: string) => Promise<boolean>) | undefined;
export const setCardMarker = (fn: typeof cardMarker) => void (cardMarker = fn);
export const markCard = (action: string, line: string): Promise<boolean> => (cardMarker ? cardMarker(action, line).catch(() => false) : Promise.resolve(false));

/**
 * A few words from the assistant about a card that is still waiting, written above the card's
 * own text so the two are one message. The buttons stay. `id` is the approval request's.
 * Resolves to whether the card was changed; when not, the caller sends the words by themselves.
 */
let cardLeader: ((id: string, words: string) => Promise<boolean>) | undefined;
export const setCardLeader = (fn: typeof cardLeader) => void (cardLeader = fn);
export const leadCard = (id: string, words: string): Promise<boolean> => (cardLeader ? cardLeader(id, words).catch(() => false) : Promise.resolve(false));

/** One "Reminder set" notice to show: its words, and the reminder its Remove button takes away. */
export interface ReminderNotice {
  text: string;
  taskId: number;
}
let reminderAnnouncer: ((items: ReminderNotice[]) => Promise<void>) | undefined;
export const setReminderAnnouncer = (fn: typeof reminderAnnouncer) => void (reminderAnnouncer = fn);
let unannounced: (taskId: number) => void = () => {};
/** Told about a reminder the owner could not be told of in any way: it is withdrawn, since it would otherwise arrive out of nowhere. */
export const setUnannounced = (fn: typeof unannounced) => void (unannounced = fn);
/** How long reminders set one after another are gathered before they are announced together. A test shortens it. */
export const announceTiming = { waitMs: 1500 };
const toAnnounce: ReminderNotice[] = [];
let announceTimer: NodeJS.Timeout | undefined;
let announcing: Promise<void> = Promise.resolve();

async function announceNow() {
  const batch = toAnnounce.splice(0);
  if (!batch.length) return;
  try {
    if (!reminderAnnouncer) throw new Error("no chat to show a button in");
    await reminderAnnouncer(batch);
  } catch {
    // Without the buttons, each is still said, as a plain quiet line. One that cannot be said at all is withdrawn.
    for (const item of batch) if (!(await notify(item.text, { quiet: true, retry: false }))) unannounced(item.taskId);
  }
}

/**
 * Tell the owner a reminder was set for them, quietly, with a button that removes it. Several
 * set within a moment of each other (a meeting's next steps, a busy look at the mail) are told
 * in one message with a button each, not one message apiece. Without a chat it is a plain line.
 */
export function announceReminder(text: string, taskId: number): void {
  toAnnounce.push({ text, taskId });
  clearTimeout(announceTimer);
  announceTimer = setTimeout(() => void (announcing = announcing.then(announceNow)), announceTiming.waitMs);
  announceTimer.unref?.();
}
/** Resolves once everything waiting to be announced has been. */
export const remindersAnnounced = async () => {
  clearTimeout(announceTimer);
  announcing = announcing.then(announceNow);
  await announcing;
};

/**
 * Something said to the owner as a voice note, with its words under it. When one cannot be made
 * or sent, or there is no chat to put it in, the words go as an ordinary message instead.
 */
let speaker: ((text: string, o?: VoiceNoteOptions) => Promise<void>) | undefined;
export interface VoiceNoteOptions {
  silent?: boolean;
  /** A reminder, which has its buttons under it. */
  taskId?: number;
  /** What is written under it, when that is not simply what it says. */
  caption?: string;
}
export const setVoiceNotifier = (fn: typeof speaker) => void (speaker = fn);
export const canSendVoice = () => Boolean(speaker);
/** Resolves to whether it went as a voice note. */
export const sendVoice = (text: string, o?: VoiceNoteOptions): Promise<boolean> =>
  speaker
    ? speaker(text, o).then(
        () => true,
        (e) => (console.error("[notify] could not leave a voice note, so it is sent in writing:", (e as Error)?.message ?? String(e)), false),
      )
    : Promise.resolve(false);
export async function notifyVoice(text: string, o: { loud?: boolean; quiet?: boolean; caption?: string } = {}): Promise<boolean> {
  return (await sendVoice(text, { silent: Boolean(o.quiet) || (!o.loud && quietNow()), caption: o.caption })) || notify(o.caption ?? text, { loud: o.loud, quiet: o.quiet });
}

/** A picture for the owner (a confirmation page, say). Falls back to saying there was one. */
let photographer: ((jpeg: Buffer, caption: string) => Promise<void>) | undefined;
export const setPhotoNotifier = (fn: typeof photographer) => void (photographer = fn);
export const notifyPhoto = (jpeg: Buffer, caption: string) => (photographer ? photographer(jpeg, caption).catch((e) => console.error("[notify] could not send a picture:", e)) : notify(`${caption}\n(There is a screenshot, but no way to send pictures is set up.)`));

/**
 * A running task's progress, shown to the owner as one message that changes rather than a
 * stream of new ones. `state` is "running" while it works and the final status when it ends.
 */
let progressSink: ((taskId: number, title: string, notes: string[], state: string) => void) | undefined;
export const setProgressSink = (fn: typeof progressSink) => void (progressSink = fn);
export const showProgress = (taskId: number, title: string, notes: string[], state: string) => {
  try {
    progressSink?.(taskId, title, notes, state);
  } catch (e) {
    console.error("[notify] could not show progress:", e);
  }
};

/** A file for the owner (a filled-in form). */
let filer: ((bytes: Buffer, name: string, caption: string) => Promise<void>) | undefined;
export const setFileNotifier = (fn: typeof filer) => void (filer = fn);
export const notifyFile = (bytes: Buffer, name: string, caption: string) => (filer ? filer(bytes, name, caption) : Promise.reject(new Error("there is no way set up to send them a file")));
