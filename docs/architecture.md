# How it is built

How the assistant remembers, how its code is laid out, and how it compares with other designs. Back to the [README](../README.md).

## The shape of it: an agent that is "always on"

The assistant is not running a model all day. It is a small program that sleeps, and is woken
by an event: you send a message, the phone rings, a reminder comes due, mail arrives, a
background task finishes, you tap a card. Each event starts one short run of the model, the
run does its work, and what matters from it is written down before it ends. Nothing is spent
while it sleeps.

Anthropic's article [Building always-on agents](https://claude.com/resources/articles/building-always-on-agents)
describes five parts such a system needs. This is how each is done here, and where this design
differs on purpose.

| Part | The article | Here |
|---|---|---|
| Events | Every source writes to one durable inbox; one worker starts runs from it, so two runs never compete and a crash loses nothing | One run at a time (a single queue in `src/agent.ts`); messages sent close together are answered once. The sources start their runs directly, which is simpler with one user and one process. What that leaves open is a crash mid-run, so anything that must not be lost is written down when it begins and picked up again at start-up (`src/inbox.ts`): your message, a reminder marked as run, a batch of mail marked as read |
| Timers | Follow-ups and schedules in their own store, polled by a scheduler | The same: `tasks` (reminders and routines) polled every 20 seconds, `watches` (waiting on a reply) every 30, `alerts` every minute. A timer's state is advanced before its run, so nothing fires twice |
| Memory | Its own durable store; keep only what cannot be looked up; instructions loaded every run, the rest on demand; a pass that curates it | SQLite in `data/`. Memory, the people file, projects and skills are shown every turn; notes, lists and the full record are read on demand. Before old conversation is rolled into the summary, a pass saves lasting facts from it, and a nightly tidy merges duplicates. What other people wrote is never stored: only that it was read |
| Permissions | Credentials outside the agent; classifiers to gate risky calls; the most important decisions reviewed by a person; a risky call is deferred, not blocking | Credentials are never in the model's reach (the keychain, typed by code). A risky call is deferred onto a card and runs when you tap; the chat is not blocked. **Different on purpose:** there is no classifier. What asks and what does not is a fixed rule in code (see [security](security.md)), because a rule cannot be talked round by text the model has read, and the owner would rather have a short, predictable list of things that ask than a model's judgment of risk |
| Outbox | Optional; needed to pace messages or recover from errors | A send that fails is kept and tried again for ten minutes. Pacing is done at the source: one report per request, a follow-up within 45 minutes makes no sound, quiet hours |

Other points from the article, briefly:

- **Start quiet.** It is tuned to say less: most of what arrives is sorted by a small model
  that decides whether the main one is woken at all, and a wake may end in saying nothing.
- **Report outcomes, not a stream.** A background task shows one progress message that
  changes, then the result.
- **Keep the fixed cost of a run low, and cache it.** The standing instructions and tool list
  are sent in a fixed order so they stay cached, and one small request keeps them warm in the
  daytime. This is the part with most room left: about a hundred tools are shown on every turn.
- **One agent first.** There is one assistant. Web tasks and calls to other people run as
  separate, narrower agents because they must not hold your memory or accounts, not for speed.

## How it remembers

One conversation runs across Telegram, phone calls and scheduled tasks. What the assistant
sees of it is layered:

| Layer | What it holds | When it is used |
|---|---|---|
| Live window | Recent turns, word for word (about 6,000 tokens by default, `HISTORY_CHARS`) | Every message |
| Running summary | Everything older, condensed to at most 500 words | Every message |
| Memory | Durable facts about you; skills | Every message |
| Search | The full record on disk | When you refer to something it cannot see |

When the window passes its limit, the oldest two thirds are rolled into the summary. Just
before that, the assistant reads the part that is leaving and saves any lasting facts to memory.
That pass only sees exchanges that involved no outside content. Rolling over costs two small
model requests and happens after your reply has been sent.

`/new` rolls everything into the summary and starts with an empty window. `/new forget` drops
the summary as well. Neither touches memory, notes, skills or the searchable record.

Emails, pages and files were never stored in the record in the first place, so they are not in
the summary or in search either; the assistant's own replies about them are.

## Layout

| File | What it does |
|---|---|
| `src/index.ts` | Starts everything |
| `src/cli.ts` | Chat in the terminal (`npm run chat`) |
| `src/agent.ts` | The main assistant: system prompt, turns, what gets stored, dry-run replay |
| `src/context.ts` | Conversation window, running summary, history search |
| `src/llm.ts` | The model layer shared by every agent, running on Claude Code via the Agent SDK; which text is spoken on a call; publishing a page |
| `src/policy.ts` | Permission rules, approvals, audit log |
| `src/tools/index.ts` | The single gate every tool call passes through |
| `src/tools/types.ts` | What a tool and a turn are; marking outside content; small helpers every tool shares |
| `src/handed.ts` | One to-do, one piece of work: what refuses a second version of something handed over |
| `src/jobs.ts` | Tasks handed over: the record of each, the lead that works on it in stretches, checked briefs for web helpers |
| `src/workers.ts` | Background tasks (web and private): questions, progress, time budgets |
| `src/tools/browser.ts` | The browser tools and their guards, the personal-details card, spending caps |
| `src/tools/extension.ts`, `extension/` | The bridge to Chrome, and the extension it talks to |
| `src/connectors/index.ts`, `composio.ts`, `mcp.ts` | Tools from connected services: Composio and MCP |
| `src/tools/google.ts`, `src/google-auth.ts` | Gmail and Google Calendar with your own Google sign-in (`npm run google-auth`) |
| `src/voice.ts` | Twilio webhook, your line, the local line for `npm run talk`, calls to other people |
| `src/speech.ts`, `src/localrelay.ts`, `src/names.ts` | Hearing and speaking on this computer; whose turn it is to talk; putting misheard names right |
| `src/speech-worker.ts`, `src/mel.ts` | On a thread of its own: judging by the sound whether someone has finished talking |
| `src/voicenote.ts` | A voice note from the assistant: its words, spoken on this computer |
| `src/board/call-audio.js` | The sound of a call made in the app: runs in the browser, beside the page |
| `src/talk.ts` | Microphone and speakers in place of a phone (`npm run talk`) |
| `src/telegram.ts` | Chat, approval cards, buttons, commands, voice notes, files |
| `src/scheduler.ts`, `src/tools/schedule.ts` | Reminders and recurring tasks |
| `src/watch.ts` | "Tell me when Elena replies": watching for one person's next message |
| `src/proactive.ts` | Inbox watch, daily messages, meeting briefs, alerts, round-ups |
| `src/health.ts` | Health checks and warnings, `/status`, backups, keeping the Mac awake |
| `src/documents.ts`, `src/home.ts`, `src/tools/documents.ts` | Pages published privately for you: documents, `/home`, `/knowledge` |
| `src/tools/brief.ts` | Catch-up and the merged calendar |
| `src/todo.ts`, `src/tools/todo.ts` | A to-do in full: due day, project, steps, notes, what happened, and the reminder that follows its due day; the tool that writes one down or changes it |
| `src/tools/open.ts` | What is open, as one list built from the records, in parts by due day; the one way anything kept for later is closed |
| `src/conversations.ts` | Every conversation and who had the last word in it. A new place to follow is one entry here |
| `src/waiting-on.ts` | Who you are waiting on: your own last words that ask for something, and when to offer a follow-up |
| `src/needs-reply.ts` | Who is waiting on you: every conversation where the last word is not yours, and unanswered invitations |
| `src/mailbox.ts` | Every email account in one form, every message in one form, and the one reader that everything which wants mail asks. An account is never handled anywhere else by how it is reached |
| `src/mac-mail.ts` | How the Mail app keeps its mail on the Mac, turned into that form |
| `src/accounts.ts` | Which accounts can be seen, found by looking, and whether each is current |
| `src/rich.ts` | What somebody wrote, with its formatting, as a small safe tree: no markup of theirs reaches a page |
| `src/tie.ts` | Ties a to-do that is really an answer owed to its conversation |
| `src/board-chat.ts`, `src/push.ts` | The chat on the board, and notifications sealed for one device |
| `src/doing.ts`, `src/board/orbs.js` | What it is doing just now, told from the tool in use, and the animations for it |
| `src/zone.ts` | Which time zone the owner is in, from their phone, and what moves with it |
| `src/links.ts` | What a link in the chat leads to: which may be asked for, and the card made of it |
| `src/chat.ts` | The chat as it passes through the bot, kept on the Mac, and the way in for a second place to use it from |
| `src/invites.ts` | Calendar invitations: finding the unanswered ones, and answering one |
| `src/replies.ts` | Answering from the board: reading one conversation, who an answer goes to, and the draft beside it |
| `src/compose.ts` | A new mail the owner writes on the board, and "Enhance with AI" on their own words |
| `src/about.ts` | "Chat about this": the card a message is about, read by code and put beside it |
| `src/board.ts`, `src/board/` | The board: what it shows, what each thing done on it does, how it is served to your own devices only, and the page itself |
| `src/whatsapp.ts`, `src/tools/whatsapp.ts` | Its own index of the WhatsApp message store, one conversation per person, and the tools that read it |
| `src/tools/apple-calendar.ts`, `native/` | Changing and deleting Calendar-app events, through a small native helper |
| `src/inbox.ts` | The record of what was begun and not finished, picked up again after a crash |
| `src/tools/life.ts` | Projects, the people file, search across everything |
| `src/profile.ts` | Your personal details for forms, kept apart from memory |
| `src/logins.ts`, `src/phone.ts` | Logins to websites (passwords in the keychain); the private page on your phone where you type them |
| `src/codes.ts`, `src/mask.ts` | Sign-in codes: read and typed by code, and taken out of anything a model is shown |
| `src/tools/mac.ts`, `src/tools/mail.ts`, `src/tools/reach.ts` | Contacts, Messages, reading and adding to Calendar; the mail tools, for every account; location, Spotify, files, photos, Claude Code's memory |
| `src/tools/pdf.ts` | Filling in PDF forms |
| `src/tools/info.ts` | Weather, exchange rates, the time elsewhere, Venmo and ride links |
| `src/tools/memory.ts`, `notes.ts`, `skills.ts`, `tasks.ts`, `calls.ts`, `feedback.ts` | Memory; notes and lists; saved procedures; background-task tools; phone tools; logging a bug or a request |
| `src/labels.ts`, `src/text.ts` | What ids on a card stand for; plain-text replies and readable or speakable actions |
| `src/feedback.ts`, `src/review.ts`, `src/report.ts`, `src/replay.ts` | Logged bugs and failures; the activity record and weekly look back; the two maintenance commands |
| `src/share-mcp.ts` | The door other Claude apps use to read what it knows |
| `src/log.ts`, `src/config.ts`, `src/db.ts`, `src/notify.ts` | The log file; settings; the database; how it reaches you |
| `src/mac-setup.ts`, `src/voice-setup.ts`, `src/browser-check.ts` | Set-up checks: what it can reach on this Mac, speech for calls, one page through the extension |
| `bin/` | `start` and `supervisor.mjs` (start everything, restart the assistant), `phone-setup`, `run` (picks the right Node), `native-setup`, `autostart`, `share-setup` |

## Tests

```bash
npm run typecheck
npm test
```

Never run two test runs at once: they use fixed ports, and the result is dozens of unrelated
timeouts.

To also run the two tests that use the real Claude Code path and a real model (a few cents'
worth of your allowance):

```bash
SDK_LIVE=1 npm test
```

They check that the assistant's tools pass through the permission gate, that a file on disk
cannot be read, and that a web search is tracked as outside content.

The other tests use a scripted stand-in for the model plus a real MCP server and, for the browser
tests, a real browser with the extension loaded. Those need Chromium or Chrome for Testing
(branded Chrome no longer loads extensions from the command line): set `BROWSER_EXECUTABLE` to
its path, or they are skipped.

## Compared with Rakazo, a hosted assistant

[Rakazo](https://github.com/elie222/rakazo) is an open-source, multi-user platform in the same
space. This project was checked against its documentation and security policy.

Adopted from it:

| Rakazo | Here |
|---|---|
| Approval cards never block the chat | Main-assistant approvals are non-blocking; the action runs when you tap |
| Ask / Auto modes with an approval model | Not offered: cards are kept to what leaves your hands, and those always come to you |
| Allow and Block lists, "what always asks" | `alwaysAllow`, `alwaysAsk`, `deny` in `data/policy.json`; red lines fixed in code |
| Connector reads treated like writes after outside content | Same rule, per service, per run |
| Runs you did not start count as outside content | Background results, call transcripts and forwarded files start a run as tainted |
| Routines: test run, pause, run history | `update_task` (pause, resume, run now) and last-run results in the task list |
| Skills | `save_skill` / `get_skill`, listed in the prompt, shown by `/skills` |
| Memory you can read and delete; kept short | `/memory`, `/forget`; a size nudge to merge and prune |
| "Take control" of the bot's browser | `browser_ask_owner` hand-off when the browser window is visible |
| Tool activity display | `SHOW_TOOL_ACTIVITY=true` |
| Audit log of tool calls, approvals and rule changes | `audit` table, `/log`; standing-permission changes are recorded |
| Files in chat | PDFs and text files in, treated as outside content; PDF forms filled in and returned |
| Spending limit | `SPEND_LIMIT_EACH` and `SPEND_LIMIT_MONTH`, read from the checkout page; every purchase still asks |
| Voice notes | Yours, recognised on this computer; its own, spoken on this computer |

Stricter here than there:

- The main assistant cannot fetch pages at all, so there is no "which sites may it fetch" list to
  get wrong. Rakazo lists shell and browser on the bot's computer as a known gap; here the agent
  with a browser holds none of your data.
- Memory and skill writes are gated when outside content is in play. Rakazo lists saved state as a
  known gap.
- Email, messages, calls and purchases can never be set to "always allow". Rakazo has a
  "Never ask" mode and lets Always allow cover sends.

Left out, and why:

| Rakazo | Why not here |
|---|---|
| Payment cards on file; one-time codes generated for you | Saved logins are here now (see "Signing in to your accounts"), with passwords in the Mac's keychain. Cards are still typed by you, and a code is always entered by you, so the second factor stays yours |
| A full computer with shell and files | A shell on your own machine can read everything you can. Worth adding only inside a sandbox |
| Encryption of stored content | On your own computer, full-disk encryption (FileVault, BitLocker) covers this. Needed when this moves to a server |
| Webhook, email and Slack triggers | Need a public endpoint and are outside-content entry points. Natural to add with hosting |
| Choice of voice provider | Speech runs on this computer, or on Twilio's service |
| Any model provider | Built on Claude only, through Claude Code |
| Multiple bots, group chats, spaces, shared pages, web/desktop/mobile apps, SSO, billing | Multi-user platform features; this is one assistant for one person |
