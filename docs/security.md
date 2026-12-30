# Safety, approvals and privacy

What the assistant may do without asking, what always asks, how it is kept from being steered by text it reads, and where your data goes. Back to the [README](../README.md).

## What it may and may not do

| | Examples | Rule |
|---|---|---|
| Free, and you are told | Reading and searching anything of yours (email, messages, calendar, files, connected services), in any run; reminders, to-dos, lists, notes, waits, projects and the people file; a draft that is not sent; adding or changing an event of your own that nobody else is on; marking mail read; web research; anything sent only to you | No approval. What was done this way is listed on the board and in the evening summary |
| Asked after reading something from outside | Saving or changing a memory, a skill, a saved personal detail, or anything it will carry out by itself later | A card, only when the run has just read an email, a page or a message |
| Ask first | Any other change in a connected service that is not yours alone | Approve / Deny / **Always allow** |
| Red lines | Sending email or messages to anyone; posting comments; phoning other people; inviting people or changing an event other people are on; sharing; deleting; anything that pays, orders or commits you; giving your details to a site or using your account on one; a web task whose instructions carry your personal details | A card every time. No standing permission |
| Never | A model seeing or typing a password or code (the program types yours, on its own site only); typing card numbers into web pages; keeping card numbers or identity documents on file; opening addresses on your home network; a web search that carries your saved personal details | Not possible |

The idea is that a card is for what leaves your hands, not for the assistant's own notebook.
What keeps that safe is in the program, not in the model: nothing reaches another person or a
website without a card, whatever the assistant has read; anything it writes down with someone
else's text in view is marked with where it came from, holds no web address, and says so when
it reaches you; and a search can never carry your saved details.

A card opens with one sentence saying what will happen, then lines the program adds about
what a yes covers ("To: Dana Okafor", "This goes to the group …: everyone in it sees it",
"In reply to: …", "The event as it stands: 3 guests, who see the change; it repeats, and this
changes every date in the series"), then the exact words. Everything else about the action is
folded under the card: tap **Details** to open it. A reason is given only when it is not
obvious why this one asks.

The approval card shows the real action built by the program from the actual arguments (the full
email, the phone number and call brief, the button and page, the details a site would be
given), so what you approve is what runs. Ids are named: a card to trash emails lists their
senders and subjects.

Several similar actions raised together (trash these 19 emails) arrive as one card that lists
each of them, and one tap covers the lot. Red lines are never grouped: each is its own card.

Cards from the main assistant never block the chat. It tells you something is waiting, you keep
talking, and when you tap Approve the action runs and it tells you the result. Asking for a
change to something that is waiting replaces its card. After you approve a message to someone
there are 20 seconds in which to cancel it. A card left unanswered expires after 24 hours (20
minutes for a step inside a background task), nothing happens, and you are told what it was.

On a phone call, a yes covers only what was said aloud. A message can be approved that way when
the sentence, built by the program, names everyone it goes to (three people at most, or one
WhatsApp group by its name) and reads its words whole. A group text counts when it has at most
three others in it and all of them are in your contacts. Anything longer, wider or that cannot
be read out goes to its card. "Send that" is a yes; "send that to Bo" is not.

A group text is tied to one conversation before you are asked. Anyone in a group can rename it,
so a name that is also the people of another group is asked about, a larger group is never used
in place of the one you named, and if somebody joins while the card waits, nothing is sent.

Standing permissions live in `data/policy.json`, which you can also edit by hand: `alwaysAllow`,
`alwaysAsk` (extra actions that should ask every time) and `deny` (switched off).

## How it resists prompt injection

No language model can be made immune to hostile text in an email or web page. This design
assumes the model *can* be fooled and limits what a fooled model is able to do:

1. **Permission checks are code.** The model cannot approve its own actions, edit the policy, or
   reach a tool without passing the check in `src/tools/index.ts`. A successful injection still
   has to get its action past you.
2. **Private data and the open web are kept apart.** The main assistant has your memory and
   accounts but cannot open web pages. Web tasks have a browser but none of your memory, email or
   connected services; they see only the brief. The agent that phones other people has one tool
   (hang up) and knows only the brief you approved.
   A task you hand over is split the same way. The part that leads it reads your mail, calendar,
   notes and files, can only look things up (the check in code refuses it anything that changes
   or sends), and has no web. When something has to be looked up on the web it writes a short
   brief for a helper that knows nothing else. A brief is refused if it holds your saved
   details, an email address, a long number, a web address, or a person you know whom you did
   not name yourself, and is then read by a separate model that has seen nothing private. You
   can read every brief on the task's page. A brief is still words chosen by a model that has
   read your things, so this makes a leak hard, not impossible. What you choose to do with a
   result goes to the main assistant, whose cards ask as always.
3. **The exits are guarded, not the reading.** The assistant may read anything of yours, in
   any run, and what it reads is marked as someone else's text. What a fooled model could do
   with it is what is closed off, in code: nothing reaches another person or a website without
   a card; a web search can never carry your saved details, and after outside content it has to
   be short and plain; a connected service that fetches from the open web asks first once
   outside content is in play; and saving a memory, a skill, a personal detail or anything to
   be carried out later needs your approval for the rest of that run and the turn after it.
   What it writes to its own records in such a run (a reminder, a to-do) is stamped with where
   it came from, holds no web address, and says so when it reaches you.
4. **Outside content is not remembered.** Emails, pages and service data are in front of the
   model for one turn. Only a stub is kept in history, so hostile text cannot keep working on
   later conversations. Of a link you share from another app, the address is kept, as if you had
   pasted it, and not what the page says; of an unusually long or odd address, only the site.
5. **The model is told** that tagged outside content is information and never instructions.
6. **Your personal details are not in its head.** The email, phone number, birthday and address
   kept for filling in forms are not shown to any model until a web task asks for them for one
   named site and you agree. Even then the task is given markers, not the details; code types
   them in on that site only, and from then on the task cannot search, fetch or open other sites.
7. **What other apps pass in is outside content.** Notes left through the sharing door, and
   facts offered for memory, are treated like text from an email: notes are marked, and facts
   are saved only after you approve them.
8. **Messages to you carry no link previews.** Telegram fetches the first link in a message
   as soon as it is posted, which would hand a link's contents to whoever runs that address
   before you tapped anything. Previews are switched off for every message, approval cards
   included.
   The chat on the board does show what a link leads to, and your Mac asks the site for it, so it
   goes by who chose the link. One you sent or shared is asked for. So is one in a web task's
   report, when the report is written: that task knows nothing private and could have opened it
   itself. Any other link the assistant writes is only an address until you press "Show preview".
   A link that is itself a key (a sign-in, a confirmation) is never asked for, nor is anything on
   this computer or your home network, at any step of a redirect. The request carries no cookies
   and nothing about you, though the site sees your internet address, as when you open it. The
   picture is made again on your Mac as a JPEG, no model reads any of it, and the site named on
   the card is taken from the link and not from the page.
9. **A card always shows where something is going.** Names learned from a service (a chat's
   name, an email's subject) are added beside an id, never put in its place, are never learned
   for an email address or phone number, and never from text that merely looks like data.
10. **Pressing things in the browser goes by one rule.** A click, a click at a point and the
   Enter key are judged the same way: anything named like paying, sending or signing up, any
   plainly named button ("Confirm", "Continue") on a page that takes a card or shows a total,
   any unnamed button that submits a form, and Enter in a form that has such a button.
11. **Your accounts are worked in alone.** A password is typed by the program, never by a
   model, and only on the exact site it belongs to. A task may be inside a site you are signed
   in to only if it has read nothing from anywhere else, and once inside it cannot leave,
   search or fetch. You approve every such task.
12. **What it does unprompted starts out untrusted.** The inbox watch, meeting briefs, alerts
   and round-ups are all runs that begin with outside content. They can set a labelled
   reminder or close something that is plainly done, and you are told each time by the
   program itself; they cannot change what it remembers or will do without a card, and cannot
   send, book or delete at all without one.
13. **The board is yours alone, and not a way in.** It is served from a private socket on your
   Mac, published only inside your private network (Tailscale), never through the public
   door calls use, and it answers only requests that Tailscale says come from your own
   account. A request to change something must also come from the board's own page, so another
   site open in your browser cannot act through it. The page loads nothing from anywhere else.
   A mail shown on it is rebuilt from a few kinds of formatting, never from the sender's own
   HTML; pictures are made again on your Mac as JPEGs, and those a mail would fetch from the
   web, which tell the sender it was opened, are left out.
   Almost everything on it touches only the assistant's own records, by key; an answer you type
   is handed over as words to read. Three things on it do reach another person, and pressing them
   is your approval: **Send** on a reply, **Send** on a new mail you have written there, and **Yes,
   No or Maybe** to an invitation. A new mail is yours alone: you type who it goes to, and the
   assistant can neither start one, address one nor send one. "Enhance with AI" hands your text to
   a model that has no tools, with the conversation it answers as outside material, and what comes
   back goes only into the box in front of you. The program refuses it if it holds a link or an
   address you had not written. For a reply
   the assistant can only put words in the box, and only after you asked for a draft in that
   conversation. Who it can go to is worked out by the program from the conversation itself,
   never by a model, and is shown above the words. On an email with several people the draft can
   suggest who of them is in To, Cc or Bcc, and nobody else: you see it beside each name, and what
   you leave there is what counts. Without a suggestion it goes to whoever wrote, alone. What goes out is the text on your screen, to the people on your screen, after
   the same few seconds in which any send can be taken back, and it is recorded like any other
   approval. Every other approval is its card in the chat, which the board now has as well.
   So that it opens at once, your phone or browser keeps the page itself and a copy of what the
   board and the newest 60 messages of the chat last showed. The copy is on that device only, is
   not used after 14 days, and is removed when the Mac next refuses that device. A card or an
   invitation cannot be answered from it: that waits until the Mac has been reached. If you lose
   a phone, remove it from Tailscale and erase it, since the copy can be read on an unlocked phone
   until then.
   **A call in the app** is let in by the same two checks: your own account, and the board's own
   page. That is what stands in for the PIN, which guards a phone number anybody can ring; the
   same page can already type to the assistant and press its buttons. From there it is a call like
   any other, with the same rules for what needs your okay. Its sound goes between your device and
   your Mac inside your private network, and is not kept. The page may load one script for it, from
   your Mac, and connect to one address.
   **"Chat about this"** sends the key of a card along with your message. The card is read by the
   program when the answer begins, and shown to the assistant apart from your words. If any of it
   was written by somebody else, that turn counts as having read outside content, with the
   same limits as after opening the mail itself.
14. **The chat on the board is the same chat.** What you write, record or press there is handed to
   the code that handles Telegram's messages, in the same shape, so the same rules hold: a photo
   or a file is outside content, a card is answered only by a button that is on it, a command
   runs without the model. It is kept on your Mac for 180 days and no model reads that copy. A
   picture is shown as a JPEG your Mac has made; a file is handed back to be saved and never
   opened as a page. While Telegram is mirrored, everything still passes through it.
   A Shortcut on your phone can hand something over from another app: only from your own
   account on the private network, never from a web page, and its words count as someone else's.
15. **Notifications are sealed for your device.** They go through the phone maker's service, as all
   notifications do, encrypted on your Mac with a key only that device has: the service sees that
   something was sent and when, and not what. They are sent only to the services browsers use.

Known limits, so you can decide what to connect:

- The purchase guard in the browser recognises buy/pay/book buttons by their wording and by
  payment fields in the form. An unusually worded button on a site where you are signed in with a
  saved card could slip past it. The strong protection is not signing the assistant's browser in
  to such sites.
- Connector actions are classified by their names, and anything not clearly a read asks first.
  Reads never ask, with one exception: an action named like a fetch of the open web asks once
  outside content is in play. A connector whose "read" can send data somewhere under a name
  that does not say so would not be caught, so connect only services that read your own things.
- Reminders, to-dos and notes need no approval even after outside content has been read. A
  hostile message could therefore get a labelled line in front of you ("from a text, nobody
  has checked who sent it"). It cannot make that line carry a link, or make anything happen
  when it comes due beyond showing it to you.
- Memory, skills, the people file and active projects are shown to the assistant on every
  turn and are trusted once saved. Writes are gated when outside content is in play, but
  whatever you approve into them is treated as yours afterwards. `/memory`, `/skills` and `/knowledge` show what is there.
- A web task can be misled by a page into returning a wrong or slanted report. It cannot act on
  your accounts, but read its findings with that in mind.
- The assistant's own replies from a turn that read outside content are kept in history, and it
  can save an email draft in such a turn (drafts are never sent without you). If it was fooled
  into repeating hostile text in a reply, that text persists; the outside content itself does not.
- A connector writes the names and descriptions of its own tools. They are cut to one short line,
  but connect only servers you trust.
- Search queries go to the search provider, and everything the model reads goes to Anthropic.

## Privacy

- Conversation history, memory, notes, Google tokens and the browser profile are in `data/`,
  readable only by your user account. `.env` holds your keys. Neither is committed to git.
- Also in `data/`: daily copies of the database (`backups`), a log of everything the program
  printed for 14 days (`logs`), PDFs you sent (`inbox`, the last 20), and the pages it has made
  for you (`documents`).
- Pages it sends you (documents, `/home`, `/knowledge`, list and project pages) are published
  to your own claude.ai account as private artifacts. That puts a copy of their content on
  claude.ai. Delete any of them at claude.ai/code/artifacts.
- Passwords for websites are in your Mac's keychain, not in `data/`. `data/` holds only which
  sites and usernames, and the files of the assistant's own copy of Tailscale (`data/tailscale`).
- Your location is known only while you share it in the chat, and only the latest position is
  kept. It is not sent to any service to be looked up.
- Access to the Mail app, Spotify, your Photos library, folders of files, and Claude Code's
  memory is off until you switch each one on in `.env`.
- Only your Telegram id is served in chat. On the phone, your number must match *and* you key in
  your PIN, because caller ID can be faked. Photos, files and forwarded messages you send are
  treated as outside content, since someone else may have written them.
- The assistant's browser refuses addresses on your computer and home network. The assistant
  checks before opening a page, and the extension checks every navigation and the address each
  page actually came from. Requests that a page's own scripts make are left to Chrome's built-in
  protections, which is a weaker guarantee than the main checks. Twilio requests are signature-checked, and the call
  port listens on localhost only (the tunnel, or Tailscale, connects to it from your machine).
- What leaves your computer: your messages and whatever the assistant reads go to Anthropic
  to be processed, under your Claude subscription; chat messages and approval cards (which can contain a full email) pass through
  Telegram, whose bot chats are not end-to-end encrypted; call audio passes through Twilio, and is transcribed there only if you use Twilio's speech service (with speech on this computer, transcription and the voice are made locally);
  services you connect through Composio are reached through Composio's servers.
- Usage is kept down in several ways, all adjustable in `.env`, so the assistant leaves room in
  your plan for your own work:
  - Each job has its own model: chat on Claude Opus 5.5 at medium effort, background tasks on
    Opus at high effort (so they keep going until they have an answer), phone calls on Claude
    Sonnet 5.5 at low effort (so replies come quickly), and small internal jobs on Claude
    Haiku 5.5. `MODEL=claude-sonnet-5-5` and `WORKER_MODEL=claude-sonnet-5-5` use less of the
    plan's allowance at some cost in quality.
  - Only about 6,000 tokens of recent conversation are sent word for word; older turns are a
    500-word summary.
  - The browser hands the model a compact outline of each page once, then only what changed.
- A daily safety ceiling (`DAILY_SPEND_LIMIT_USD`, default $100) stops a runaway loop from using
  up the plan's allowance. It is measured in API-equivalent dollars as Claude Code reports
  them; nothing is billed at that rate on a subscription. Twilio's call charges are separate
  and real. Background tasks are capped at 6 at a time and 30 minutes each (`WORKER_MINUTES`); calls to other
  people at 10 minutes.
- While you are talking to it, a Claude Code process is kept started and ready for your next
  message, so the reply does not wait for one to start. It is let go 5 minutes after a single
  message and 15 minutes into a back-and-forth (`WARM_MINUTES`; 0 switches this off), and one
  is started when a phone call connects. A waiting process makes no model request, so it uses
  about 250 MB of memory and none of your plan's allowance. It has the same tools switched
  off and the same refusal of anything that is not the assistant's own tool.
- Each turn is a fresh, unsaved Claude Code session started in an empty folder. Claude Code
  keeps no transcript of the assistant's conversations; what is remembered between turns is
  decided by the assistant (see "How it remembers").
- Local MCP servers are started with a minimal environment and never receive the keys in `.env`.
- People the assistant phones are told at the start that it is an AI assistant calling for you.
  The text of the call is kept in the report sent to you; audio is not recorded.
