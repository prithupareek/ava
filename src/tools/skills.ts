import { all, get, kv, run, setKv } from "../db";
import { ToolDef, ToolError, requireString } from "./types";

/** Saved procedures. Only their names and one-line descriptions are in the prompt; the steps load on demand. */

export function skillsBlock(): string {
  const rows = all("SELECT name, description FROM skills ORDER BY name");
  return rows.length ? rows.map((r) => `- ${r.name}: ${r.description}`).join("\n") : "(none yet)";
}

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 60);

export const skillTools: ToolDef[] = [
  {
    name: "save_skill",
    description:
      "Save or replace a skill: a procedure for a recurring kind of task, written so that following it produces what the user wants. Include when to use it, the steps, what to check, and when to stop and ask.",
    risk: "safe",
    standing: true, // a skill steers future behaviour, so outside content must not be able to write one
    describe: (i) => `Save skill "${i.name}": ${i.description}\n\n${i.steps}`,
    input_schema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Short name, e.g. 'expense-report'." },
        description: { type: "string", description: "One line: when this skill applies." },
        steps: { type: "string", description: "The full procedure." },
      },
      required: ["name", "description", "steps"],
    },
    run(input) {
      const name = slug(requireString(input, "name"));
      if (!name) throw new ToolError("name must contain letters or digits.");
      run(
        "INSERT INTO skills (name, description, steps, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(name) DO UPDATE SET description = excluded.description, steps = excluded.steps, updated_at = excluded.updated_at",
        name,
        requireString(input, "description").slice(0, 200),
        requireString(input, "steps"),
        Date.now(),
      );
      return `Saved skill "${name}".`;
    },
  },
  {
    name: "get_skill",
    description: "Load the full steps of a saved skill before doing a task it covers.",
    risk: "safe",
    input_schema: { type: "object", properties: { name: { type: "string" } }, required: ["name"] },
    run(input) {
      const row = get("SELECT * FROM skills WHERE name = ?", slug(requireString(input, "name")));
      if (!row) throw new ToolError(`No skill named "${input.name}".`);
      return `Skill "${row.name}" (${row.description}):\n${row.steps}`;
    },
  },
  {
    name: "delete_skill",
    description: "Delete a saved skill.",
    risk: "safe",
    standing: true,
    describe: (i) => `Delete skill "${i.name}"`,
    input_schema: { type: "object", properties: { name: { type: "string" } }, required: ["name"] },
    run(input) {
      const r = run("DELETE FROM skills WHERE name = ?", slug(requireString(input, "name")));
      if (!r.changes) throw new ToolError(`No skill named "${input.name}".`);
      return `Deleted skill "${input.name}".`;
    },
  },
];

// ---- procedures the assistant starts out with ---------------------------------------------

// Wording that has changed since the starters were first handed out. Each piece is here once, with
// what it replaced, so a stored copy can be brought up to date one piece at a time (see seedSkills).
const INBOX_STEP_1_OLD = "1. Look at unread mail in the inbox only, unless they say otherwise. Never go through the whole mailbox uninvited.";
const INBOX_STEP_1 = `1. Look at unread mail in the inbox only, unless they say otherwise. "Spam" and "junk" here mean unwanted mail sitting in the inbox, not the Spam folder: leave that folder alone unless they name it. If they have more than one mail account, look in each one you can reach and keep track of which. Never go through the whole mailbox uninvited.`;
const INBOX_STEP_4_OLD = "4. Ask for one approval to move the junk to the trash, in a single action. Tell them in two or three lines what kinds of things are going and what you are leaving, not every subject.";
const INBOX_STEP_4 = "4. Before any card goes up, read the sender and the subject of every message you propose to move; do not propose one you have not looked at. Then ask for one approval to move the junk to the trash, in a single action. Tell them in two or three lines which mail accounts you looked in, what kinds of things are going and what you are leaving, not every subject.";
const INBOX_LAST_OLD = "Finish by saying what is left that actually needs them, in a line or two.";
const INBOX_MARK_READ = "When you and they have dealt with a thread together (answered it, filed it, decided to ignore it), mark it read (mail_mark_read).";
const PROJECT_NOTES_STEP = "When the people it goes to belong to one of their active projects, read that project's latest notes first (project_view), so the message does not ask what has already been decided.";
const SIGN_IN_OLD = "It only has their account on a site if they have signed that profile in there. If it finds a sign-in page, it asks them to sign in themselves in that window; it never types passwords.";
const SIGN_IN_NOW = "The first time a site asks it to sign in, they are sent a private link and type the password on their own phone; it is then kept in the Mac's keychain. After that the system types it for them, once they approve. No model ever sees or types a password, so never ask for one in the chat and never put one in a brief.";

/** A new step put in after step `after`, with the numbers of the later steps moved up by one. Anything the owner wrote in the steps stays. */
function insertStep(steps: string, after: number, text: string): string {
  const lines = steps.split("\n");
  const numbered = (l: string) => Number(l.match(/^(\d+)\. /)?.[1] ?? 0);
  const next = lines.findIndex((l) => numbered(l) === after + 1);
  const moved = lines.map((l) => (numbered(l) > after ? l.replace(/^\d+/, String(numbered(l) + 1)) : l));
  moved.splice(next < 0 ? moved.length : next, 0, `${after + 1}. ${text}`);
  return moved.join("\n");
}

const STARTERS: Array<{ name: string; description: string; steps: string }> = [
  {
    name: "inbox-cleanup",
    description: "Use when they ask to clear junk, promos or newsletters out of their email, or to tidy their inbox.",
    steps: `${INBOX_STEP_1}
2. Check the note called "Junk senders" (search_notes) for senders they have already agreed are junk.
3. Sort what you find. Junk: marketing, newsletters, fundraising, automated promos, and anything from a sender in that note. Never junk: anything written by a person, receipts, statements, bookings, security alerts, anything about money, health, travel or their work.
${INBOX_STEP_4}
5. Once they approve, add any senders that were new to the "Junk senders" note, so next time is quicker.
6. ${INBOX_LAST_OLD} ${INBOX_MARK_READ}`,
  },
  {
    name: "booking-an-appointment",
    description: "Use when they ask you to book or schedule something on a website: a vaccination, a class, a service appointment, a table.",
    steps: `1. Make sure you know: what, where (or near where), the day, a time or time window, and what to do if that time is gone. Ask one question if something essential is missing; take the rest from memory.
2. Start one web task whose brief says to go all the way through with the booking, gives the choice and the fallback ("2:30, or the next time after it at the same place"), and says to ask the owner (ask_owner) only for a real decision. Do not put their contact details in the brief; the task asks for permission to use them when the form needs them.
3. When it reports back, tell them in one or two lines: what is booked, when, where, and the confirmation number. The task will have sent a picture of the confirmation.
4. Check their calendar for that time, then add the appointment with full start and end times, and mention anything they need to bring or do beforehand.
5. If it could not finish, say exactly which step stopped it and what you need from them.`,
  },
  {
    name: "finding-a-restaurant",
    description: "Use when they ask for somewhere to eat or drink, or for a reservation.",
    steps: `1. You need the party size, the day and time, and roughly where. Take food preferences and places they have liked or ruled out from memory. "Good vegetarian options" means an ordinary restaurant with strong vegetarian dishes, not a vegetarian or vegan one.
2. Start one web task for a shortlist: three or four places that fit, the price range, one line on why each, and which site each takes bookings on. Its brief must not name a booking site or tell it to check tables: a task that goes looking across the web is kept off sites where they have an account.
3. To check tables, start one more web task for each booking site on the shortlist, on its own: that site alone, the places from the shortlist that book there, the party size, day and time. Until that task has reported, never say or imply that a place has a table; say "not checked yet". For a party of more than about eight, say up front that most places take that size by phone or email only, and offer the numbers.
4. Give them your pick first with the reason in a few words, then the others in a short line each, each marked as having a table, not having one, or not checked. On a call, give the pick and one backup, and text the rest.
5. If they choose one and want it booked, follow booking-an-appointment.
6. When they tell you what they thought of a place, save that to memory.`,
  },
  {
    name: "writing-a-message-for-them",
    description: "Use whenever you write a text, WhatsApp or other chat message that will go out under their name.",
    steps: `1. Read the recent thread with that person first (texts_recent, or the WhatsApp chat). Look at how THEY write to this person, the lines marked as theirs: length, capitals or none, punctuation, emoji, greetings, sign-offs.
2. ${PROJECT_NOTES_STEP}
3. Write the message the way they would to that person. Match their length and tone; do not tidy it up, and never sound like an assistant. No sign-off unless they use one.
4. Say what they asked you to say and nothing more. Do not add plans, questions or facts they did not ask for.
5. Check the time where the other person is before something that could wake them, and mention it if it is the middle of their night.
6. If they change the wording, send the new version for approval; the old card is withdrawn by itself.`,
  },
  {
    name: "scheduling-with-someone",
    description: "Use when they ask you to find a time with another person, set up a meeting or call, or reschedule one.",
    steps: `1. Look at their calendar for the days in question (agenda) and pick two or three slots that are really free, allowing for travel and for how they like their days from memory. Give times in their zone, and in the other person's as well if you know it differs.
2. Write the message offering those slots, in their voice, in the place they usually talk to that person, and send it for approval. Do not send a calendar invite before the other person has agreed to a time. Once it is sent the system waits for the reply by itself; do not start a watch.
3. When a time is agreed, add the event with full start and end times and the place or link, and ask before adding the other person as a guest, since that emails them an invitation.
4. If nothing they offered works, go back with new slots rather than asking them to choose from scratch.`,
  },
  {
    name: "planning-a-trip",
    description: "Use when they are going somewhere: planning it, booking it, or asking what is arranged.",
    steps: `1. Start or update a project for the trip, so everything about it is in one place.
2. Find what is already booked: search their email for confirmations (flights, stays, cars, tickets) and put dates, times, confirmation numbers and addresses in the project notes as an itinerary, day by day.
3. Say what is still missing (a way from the airport, a night with nowhere to stay, a dinner) and offer to look into each; for anything to book, follow booking-an-appointment.
4. Set reminders that matter: check-in the day before each flight, leaving for the airport, anything with a deadline. Set an alert for a flight whose time might move.
5. Check their calendar for clashes with the travel days and mention them.
6. Send the itinerary as a page (send_document with the project), so they have one link for the whole trip.`,
  },
  {
    name: "money-housekeeping",
    description: "Use when they ask about subscriptions, recurring charges, bills, what something cost them, or to go through their spending.",
    steps: `1. Use a private background task for anything that means reading a lot of email: receipts, statements, renewal notices. Tell it exactly what to pull out (merchant, amount, date, which card, how often) and to list what it could not confirm.
2. Report the total and the three or four things worth a decision (a subscription they may not use, a price that went up, a charge that looks doubled), not the whole list. Send the full list as a document.
3. For anything to cancel or change, say where it is done. Offer to do it on the website; that is a web task and each step that commits them asks first.
4. For money someone owes them or they owe, work out the amount and make a Venmo link.
5. Set a reminder for any bill or renewal with a date.
6. Never read out or pass on full card or account numbers; the last four digits are enough to say which card.`,
  },
  {
    name: "ordering-and-signed-in-sites",
    description: "Use when they ask you to order, buy or reorder something, or to do something on a site where they have an account.",
    steps: `1. A web task does this in the Chrome profile set aside for you. ${SIGN_IN_NOW}
2. Brief the task with exactly what to get (item, size, quantity, a price ceiling, delivery address by name such as "home"), and what to do if it is out of stock.
3. The task fills the basket and goes as far as the final button. Pressing anything that pays asks them first and shows the total. If they set a spending limit, anything over it is refused outright.
4. When it is placed, tell them the total, the confirmation number and when it arrives; the task sends a picture of the confirmation page.
5. For a ride, make a ride_link instead: they confirm in the app.
6. On their account pages, do only what they asked. Never change saved cards, addresses, passwords or settings.`,
  },
];

/** The restaurant steps as they were first handed out. Replaced below unless the owner has changed them. */
const OLD_RESTAURANT_STEPS = '1. You need the party size, the day and time, and roughly where. Take food preferences and places they have liked or ruled out from memory. "Good vegetarian options" means an ordinary restaurant with strong vegetarian dishes, not a vegetarian or vegan one.\n2. Start one web task: three or four places that fit, each with a table actually available at that time (checked on the booking site, not assumed), the price range, one line on why, and the link to book.\n3. Give them your pick first with the reason in a few words, then the others in a short line each. On a call, give the pick and one backup, and text the rest.\n4. If they choose one and want it booked, follow booking-an-appointment.\n5. When they tell you what they thought of a place, save that to memory.';

/** The scheduling steps as first handed out: they told the assistant to start a watch after every send, which the system already does quietly. */
const OLD_SCHEDULING_STEP = "\n3. Watch for the reply (watch_for_reply).\n4. When a time is agreed,";

/** Put the starting procedures in place once. Ones the owner later changes or deletes are left alone. */
export function seedSkills(): void {
  // Only that one step is taken out, so anything the owner has added to the skill stays.
  const sched = get("SELECT steps FROM skills WHERE name = 'scheduling-with-someone'")?.steps as string | undefined;
  if (sched?.includes(OLD_SCHEDULING_STEP)) run("UPDATE skills SET steps = ?, updated_at = ? WHERE name = 'scheduling-with-someone'", sched.replace(OLD_SCHEDULING_STEP, " Once it is sent the system waits for the reply by itself; do not start a watch.\n3. When a time is agreed,").replace("\n5. If nothing they offered works", "\n4. If nothing they offered works"), Date.now());
  // The first restaurant steps told one web task to check the booking site, which the rule
  // about sites they have an account on no longer lets a search task do.
  const fresh0 = STARTERS.find((s) => s.name === "finding-a-restaurant")!;
  run("UPDATE skills SET steps = ?, updated_at = ? WHERE name = 'finding-a-restaurant' AND steps = ?", fresh0.steps, Date.now(), OLD_RESTAURANT_STEPS);
  // Version 2 wording. Each is one piece of a stored skill changed where it still reads as it
  // was handed out; a step the owner has rewritten no longer matches and is left as they have it.
  const stored = (name: string) => get("SELECT steps FROM skills WHERE name = ?", name)?.steps as string | undefined;
  const store = (name: string, steps: string) => run("UPDATE skills SET steps = ?, updated_at = ? WHERE name = ?", steps, Date.now(), name);
  const inbox = stored("inbox-cleanup");
  if (inbox?.includes(INBOX_STEP_1_OLD) || inbox?.includes(INBOX_STEP_4_OLD)) store("inbox-cleanup", inbox.replace(INBOX_STEP_1_OLD, INBOX_STEP_1).replace(INBOX_STEP_4_OLD, INBOX_STEP_4));
  // Once only: if they later take the sentence out again, it stays out.
  if (!kv("skills_v21_inbox_read")) {
    if (inbox?.includes(INBOX_LAST_OLD) && !inbox.includes("mail_mark_read")) store("inbox-cleanup", stored("inbox-cleanup")!.replace(INBOX_LAST_OLD, `${INBOX_LAST_OLD} ${INBOX_MARK_READ}`));
    setKv("skills_v21_inbox_read", "1");
  }
  const ordering = stored("ordering-and-signed-in-sites");
  if (ordering?.includes(SIGN_IN_OLD)) store("ordering-and-signed-in-sites", ordering.replace(SIGN_IN_OLD, SIGN_IN_NOW));
  const writing = stored("writing-a-message-for-them");
  // Once only: if they later take the step out again, it stays out.
  if (!kv("skills_v2_writing")) {
    if (writing && /^1\. /.test(writing) && !writing.includes("project_view")) store("writing-a-message-for-them", insertStep(writing, 1, PROJECT_NOTES_STEP));
    setKv("skills_v2_writing", "1");
  }
  const done = new Set((kv("skills_seeded") ?? "").split(",").filter(Boolean));
  const fresh = STARTERS.filter((s) => !done.has(s.name));
  if (!fresh.length) return;
  for (const s of fresh) run("INSERT OR IGNORE INTO skills (name, description, steps, updated_at) VALUES (?, ?, ?, ?)", s.name, s.description, s.steps, Date.now());
  setKv("skills_seeded", [...done, ...fresh.map((s) => s.name)].join(","));
}
