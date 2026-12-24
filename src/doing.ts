/**
 * What the assistant is doing just now, as the chat on the board shows it while an answer is on
 * its way: one of nine small animations (src/board/orbs.js) and a few words. Both are told from
 * the name of the tool in use and nothing else, so nothing it reads or writes can show here.
 */
export type Orb = "working" | "searching" | "solving" | "listening" | "connecting" | "weaving" | "composing" | "breathing" | "shaping";
export interface Doing {
  orb: Orb;
  words: string;
}
export const THINKING: Doing = { orb: "breathing", words: "Thinking" };
export const LISTENING: Doing = { orb: "listening", words: "Listening" };
/** Between two tools, and after the last: it has something to go on, and is making sense of it. */
export const SOLVING: Doing = { orb: "solving", words: "Working it out" };

/** A connected service names its actions in its own way: these are the ones that only look. */
const LOOKS = /(?:^|_)(?:fetch|find|get|list|lists|read|search|query|recent|view|events|lookup|chat|chats|messages)(?:_|$)/i;
const CHANGES = /(?:^|_)(?:create|update|delete|insert|patch|move|remove|batch|modify|quick_add|respond|answer|trash|mark)(?:_|$)/i;

/** The first that fits. */
const KINDS: Array<[RegExp, Orb, string]> = [
  [/^web_(?:search|fetch)$/, "searching", "Searching the web"],
  [/^(?:weather|time_in|convert_currency|where_they_are)$/, "searching", "Looking that up"],
  [/^(?:catch_up|open_items|needs_reply)$/, "weaving", "Going over everything"],
  [/^meeting_notes$/, "weaving", "Going through your meeting notes"],
  [/^(?:get_task_result|list_background_tasks|job_view)$/, "connecting", "Checking on a task"],
  [/^(?:start|update|cancel)_background_task$|^job_|^answer_task_question$|^alert_when$|^follow_topic$|^connect_service$/, "connecting", "Setting it going"],
  [/^watch_for_reply$/, "shaping", "Setting that up"],
  [/^claude_code_memory$/, "searching", "Looking through your notes"],
  [/^mail_accounts$/, "searching", "Looking through your email"],
  [/^call_/, "connecting", "Placing a call"],
  [/^send_document$/, "composing", "Writing a page"],
  [/^(?:photos_send|file_to_chat)$/, "composing", "Getting a file for you"],
];

export function doingFor(tool: string): Doing {
  const named = KINDS.find(([re]) => re.test(tool));
  if (named) return { orb: named[1], words: named[2] };
  const t = tool.toLowerCase();
  // Changing comes before looking: "batch_events" and "update_event" both name what they would list.
  const changes = CHANGES.test(t) || /save|settle|close/.test(t);
  const looks = !changes && (LOOKS.test(t) || /^agenda/.test(t));
  if (!looks && /(?:^|_)(?:send|reply|draft|forward)|send_out/.test(t) && !/^sent/.test(t)) return { orb: "composing", words: "Writing a message" };
  if (/calendar|agenda/.test(t)) return looks ? { orb: "searching", words: "Checking your calendar" } : { orb: "shaping", words: "Working on your calendar" };
  if (/mail/.test(t)) return looks ? { orb: "searching", words: "Looking through your email" } : { orb: "working", words: "Sorting your email" };
  if (/whatsapp/.test(t)) return { orb: "searching", words: "Looking through WhatsApp" };
  if (/^texts_/.test(t)) return { orb: "searching", words: "Looking through your texts" };
  if (/^photos/.test(t)) return { orb: "searching", words: "Looking through your photos" };
  if (/contact|person|people/.test(t)) return looks ? { orb: "searching", words: "Checking your contacts" } : { orb: "shaping", words: "Making a note" };
  if (/drive|files?_|docs|sheets/.test(t)) return looks ? { orb: "searching", words: "Looking through your files" } : { orb: "working", words: "Working on a file" };
  if (/remind|schedule_|update_task|cancel_task|wait_until|watch_for|event_note|set_daily/.test(t)) return { orb: "shaping", words: "Setting that up" };
  if (/todo|list_|project|settle|close_as_done/.test(t)) return looks && !/^list_(?:add|update)$/.test(t) ? { orb: "weaving", words: "Going over your list" } : { orb: "shaping", words: "Updating your list" };
  if (/remember|memory|forget|note|skill|feedback/.test(t)) return looks ? { orb: "searching", words: "Looking through your notes" } : { orb: "shaping", words: "Writing that down" };
  return looks || /^search_|find/.test(t) ? { orb: "searching", words: "Looking that up" } : { orb: "working", words: "Working on it" };
}
