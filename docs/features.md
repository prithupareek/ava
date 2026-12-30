# What it can do

A tour of what you can ask for, by text and on a call. Back to the [README](../README.md).

Everything here works by text in Telegram and, unless it says otherwise, on a phone call too.

### Everyday things

- **One list of what is yours to do.** Everything is a to-do: a line of words with the day it
  is due and, when it helps, a project, steps, notes and a reminder. Say it in one breath
  ("for the garden: order the bricks, measure the wall, ring the yard, by the 10th") and it is
  written down with all of that. If you give no date it picks one, says so, and marks it as a
  guess until you agree. The list is in four parts by due date: **Today** (with anything late),
  **This week**, **Soon** (the next 30 days) and **Low / FYI**. Ask what is open and it says
  Today, who is waiting on you, and This week, then how many are in the rest.
- **Due dates and reminders are two things.** The due date is when it has to be done. The
  reminder comes the day before at 9:00 unless you say otherwise, and moves when the due date
  moves. Putting off a reminder never moves the due date. "Remind me at six to..." sets one for
  that time.
- **Nothing leaves the list by itself.** Not when a date passes, not when a reminder goes off,
  not when the last step is ticked: it asks. One thing is on the list once, and what happens on
  it (someone wrote back, a date was agreed) is added to it with where that was seen.
- **Who you are waiting on.** Texts, WhatsApps and emails where you had the last word and need
  something back, whoever sent them: you on your phone, or the assistant. Each says what you
  asked for and how long ago, and is gone when they answer. A task it is a step of says so.
  After three working days (holidays do not count, and not long before a day you named) it
  offers a follow-up, drafted for you to send. "Stop waiting on Ada" takes one off.
- **Who is waiting on you.** People who seem to need an answer are on the list, from texts,
  WhatsApp and email, and so are calendar invitations you have not answered. A thank-you or a
  bare link is counted, not listed; so is mail from someone new until it is judged to want an
  answer. A to-do about a conversation is one line with it, and closes when your reply goes out
  through the assistant. "Accept the invitation from Ada" answers the invitation itself.
- **Projects** are what you are working towards over weeks: a goal, the people, the to-dos, where
  it stands, and a dated record of what happened. You start one by asking or on the board; the
  assistant may suggest one, and never starts one unasked. A packing or shopping list is a
  checklist, and shows as one line.
- **The board** is a page on your own phone and computers with all of this: tick, swipe, move,
  edit, add in one line, join two that are the same, answer its questions, see what it did
  without asking, put back what was closed, and undo. "Send me the board" texts its link. It is served by your Mac over Tailscale
  (`npm run phone-setup`, the same step as signing in from your phone), so it is up to date the
  moment anything changes and only your devices can open it. On an iPhone, Share, then "Add to
  Home Screen", makes it an app.
- **Answering on the board.** Open a conversation to read it, and "Draft reply" has the reply
  written there, for you to change and send; the address it goes to is shown above it. When others are on
  that email, each is listed with To, Cc, Bcc or Leave out, as the draft suggests and you decide.
  Or write it yourself, and press "Enhance with AI" to have your own words, or a few rough notes,
  given back as a better message; Undo brings yours back. "New email" starts a mail to anyone: names
  come from your contacts, and it is kept on the board until you send it or throw it away.
  Invitations have Yes, Maybe and No. Send is your approval, with the usual few seconds to
  undo. Everything else that would send, spend or share still gets its card in the chat.
- **Chat about a card.** "Chat about this" on a task, a list, a conversation, an invitation or a project
  takes you to the chat with that card attached, so "what do I need for this?" or "tell them I'll
  be late" needs no explaining. It stays attached until you take it off.
- **The chat is on the board too.** The same conversation as in Telegram, both ways: text, voice
  notes, photos, files, where you are, replies to one message, reactions, every command (type a
  slash), and approval cards with their buttons. It can be searched, and begins with the last
  month. Added to a phone's Home Screen it rings and shows a count: turn that on under "Behind
  the chat", where Telegram can also be told to keep quiet. Answering a message says which.
- **From another app's share menu.** An iPhone web app cannot be in that menu, but a Shortcut can.
  In Shortcuts, make a new one with "Show in Share Sheet" on, and one action, "Get Contents of
  URL": your board's address followed by `/share`, method POST, a header `X-Share` with the value
  `1`, and as request body File, the Shortcut Input. Pictures, PDFs, links and text can be shared.
- **You can see what it is doing.** While an answer is on its way, the app's chat shows a small
  animation and a few words for each step: thinking, looking through your email, writing a message.
- **It keeps your time when you travel.** Opening the board on your phone tells it which time zone
  you are in, and everything that goes by a clock follows. A reminder you set for a certain time
  is not moved until you say so: it asks. A computer or a tablet left at home changes nothing, and
  if you only use Telegram it stays on the time zone in `.env`.
- **Links are shown as cards** in the app's chat: the picture, the title and the site. Those the
  assistant wrote by itself show only the address until you press "Show preview".
- On WhatsApp it reads whole conversations by the person's name, finds messages by who wrote
  them, and names people only from your contacts: a number nobody has a name for is called an
  unknown number, never guessed at.
- It can change or delete an event in the Mac's Calendar app (iCloud and the like), including
  one date of a repeating event. An event of your own is changed without asking; one with
  other people on it, and any delete, asks first.
- "Catch me up" (or "anything interesting this morning?") checks email, texts, WhatsApp and
  your calendar in one go and tells you what needs you.
- Send a voice note in Telegram and it is answered like a typed message. The words are
  recognised on your Mac (needs `ffmpeg`, which `brew install ffmpeg` provides).
- It can leave you a voice note, in the voice it has on calls, with the words written under it:
  when you ask for one ("send me that as a voice note"), for a reminder or a morning plan you want
  spoken, and when it calls and you do not pick up. Everything else stays in writing, and it sends
  voice notes to nobody but you. Needs the speech models (`npm run voice-setup`) and `ffmpeg`.
- Reminders arrive with buttons: Done, In an hour, Tomorrow. Say "keep reminding me until I do
  it" and it comes back every so often until you press Done.
- After it sends something for you that asks a question, it quietly waits. If the answer comes
  it says nothing; if a few days pass without one, it asks whether to nudge.
  `WAITING_ON=off` switches this off.
- Between 11 pm and 7 am, anything that is not a reminder you set arrives silently, and
  call-backs become texts. Change the hours with `QUIET_HOURS=22:00-08:00`, or `QUIET_HOURS=off`.
- "Send me my packing list as a page" gives you a link that stays current as the list changes.
  The same goes for a note you ask to see as a document.
- Every email account works the same way, whether it is connected as a service or only signed in
  on your Mac (iCloud and any other in the Mail app; add `mail` to `MAC_APPS` in `.env`). Who is
  waiting on you, the catch-up, searches, watches and sign-in codes cover them all, and it can
  draft, send and reply from any of them (each send asks first; a draft does not).
- It makes a Venmo link with the person, amount and note filled in, for you to confirm in the app.
- Names nearly right ("Annalise" for a contact saved as Annelise) are matched.
- It starts with a few saved procedures (inbox clean-up, booking an appointment, finding a
  restaurant, writing a message as you). `/skills` shows them; change or delete any.

### Everyday lookups

Weather, exchange rates and the time in another timezone are answered from public data
services (the US National Weather Service, Open-Meteo, wttr.in, Frankfurter) with no key and
no browser. Only the place name or currency codes are sent.

### Handing over a task

Open a task on the board and press **Get a plan**, or say "take the hall task" in the chat. It
answers with a short plan, what you would get, and a question if one matters. Nothing starts
until you press **Start**.

Work then goes on by itself, under "With" its name on the board: you can look in, add
something, pause or stop. It reads your mail, calendar, notes and files itself and sends
helpers to look things up on the web. If only you can decide something it asks and waits, for
days if need be, and a restart does not lose its place. Work that belongs to a later day waits
for that day and looks again then, or sooner if the person you were waiting on answers. It rings
only when it needs you or has finished. A task has one piece of work on it: what you say about
it in the chat goes there. What comes back is something to use: options with a button, a message to send, or a
page to read, change and share. Buying, booking and sending still ask on a card.

Tasks it thinks it could mostly do are marked. It never starts one by itself.

### On a call

- It waits until you have plainly finished before doing anything, and gives you longer
  pauses if you tend to think out loud.
- Approvals are asked in plain words ("Send a text to Arun. It says: ... Yes or no?"). Say
  "yes", "approve", "go ahead" or "no" as the next thing you say, or press 1 or 2. If you
  go on to something else first, it asks once more; after that use the keypad or the card.
- "Hold on" and "say that again" work without waiting on the model.
- Ask to be rung until you answer ("wake me at 8 and keep calling every ten minutes"). A call
  counts as answered when you key in your PIN.
- After a call it texts you what is hard to keep by ear: names and spellings, addresses,
  what was agreed. Set `CALL_RECAP=off` in `.env` to stop that.

### What it does without being asked

After a restart it starts doing these. Each can be switched off in `.env`, and the daily
messages can be moved or stopped just by telling it.

- **Mail and messages as they happen:** every 10 minutes (sooner when a text conversation
  goes quiet) it reads the mail, texts and WhatsApp that came in and that you sent. A reminder
  or list item that is plainly done is closed, with one quiet line saying why. A plan that was
  made or changed, or something you took on, comes to you as a card to add to the calendar or
  set a reminder. It tells you when someone needs your reply. Most rounds say nothing.
  `INBOX_WATCH=off` stops this; `INBOX_WATCH_MINUTES` changes how often.
- **Morning plan and evening wrap:** at 8:30 am, your day and what most needs you; at 9 pm,
  what is still open. "Move my morning plan to 9" or "stop the evening wrap" changes them, as
  do `MORNING_PLAN=09:00` and `EVENING_WRAP=off`.
- **Before a meeting:** about 40 minutes ahead of a calendar event with someone, a few lines
  on who it is and where things stood. Routine blocks are skipped. `MEETING_PREP=off` stops this.
- **Alerts:** "tell me when a 7:30 table opens at Piccino", "tell me if it drops under $400".
  It checks at an interval until it happens, then tells you.
- **Round-ups:** "keep me posted on cycling news" sends a daily or weekly digest of what is new.
- Anything it judges cannot wait an hour arrives with sound even at night, and as a call in
  the daytime. Everything else unprompted is silent during your quiet hours.

### Projects, people and finding things

- Tell it about something you are working towards over weeks ("I'm hiring a founding
  engineer") and it keeps a project: the goal, where it stands, the next step and a log. It
  updates the project as things happen, and "send me the project" gives you a page that
  follows it.
- It keeps a file of who is who: your roommate, your trainer, how you usually reach each
  person, nicknames, birthdays. Tell it once.
- "What did Lena say about tomatoes?" searches email, texts, WhatsApp, your notes and your
  past conversations with it at once.
- "Spend an hour tonight on the trip plan" has the work done while you are away and the
  result waiting as a document.

### Web tasks and your personal details

- A web task does not know your email, phone, birthday or address. When a form needs them, you
  get one card naming the site and listing exactly what it would be given. One tap covers that
  site for that task; nothing carries over to other sites or later tasks.
- Even then the task is not told the details. It writes a marker where each belongs, and the
  detail is typed in by code, only into a field that belongs to the site you agreed to (a form
  embedded from another company counts as that other company, and asks separately). What the
  task reads back off the page shows the markers again.
- Once a task has been given details for a site it stays there: it can no longer search, fetch
  pages, or open other sites, so there is nowhere else for them to go. It does its looking
  around first and asks for details last.
- Tell it a detail once ("my birthday is ...") and it keeps it on file for forms, apart from
  its memory. Passwords, card numbers and identity documents are never kept.
- A task that needs a decision from you asks and waits ("2:30 or 3:10?") instead of giving up.
- While a task works, one message in the chat shows what it has found so far.
- After it books or submits something it sends you a picture of the confirmation page.
- Ask for research with a time ("spend half an hour finding ...") and it asks a couple of
  questions first, uses the time, and sends the result as a document.
- After updating, press the reload button on "Assistant bridge" at `chrome://extensions` in the
  assistant's Chrome profile. `/status` says if Chrome is still running the old copy.

### Signing in to your accounts

A web task can sign in to a website as you, without you being at the Mac.

- **The first time on a site**, you get a message in the chat with a private link. It opens a
  page on your phone that names the site and asks for your username and password. What you type
  is typed into that site by the program, and the password is then kept in your Mac's keychain.
- **After that**, signing in to that site needs only your tap on a card. Nothing is typed by you.
- **Sites with no password** (Resy, OpenTable and others that ask for a phone number or
  email and then text you a code): the first time, the private page asks only for that number
  or email, and it is remembered. There is no password to keep. The code it texts you is
  read and typed in for you.
- **If the site texts or emails you a code**, the program reads it and types it in, and sends
  you one quiet line saying so. It takes a code only from a message that arrived after the
  sign-in began and that names that site: a text must carry the site's name or the standard
  "@site.com #123456" ending, and an email must come from an address at that site. So a code
  your bank sends is never typed into anything but your bank. No model reads the message.
  `AUTO_CODES=off` in `.env` switches this off.
- **If no such message turns up** in half a minute, or the code comes from an authenticator
  app, you get another private link and type the code there.
- **No model ever sees a password or a code.** The task only points at the form. What is typed
  is taken back out of everything the task reads, and no screenshot is taken while one is
  sitting in a field. Never type a password into the chat itself; it would not be used.
- **A password goes only to its own site.** It is typed only into a field on the exact `https`
  address you entered it for, checked by the extension at the moment of typing. A look-alike
  site, or a form embedded from somewhere else, gets nothing.
- **An account is worked in by a task that does nothing else.** The browser stays signed in,
  so each site you have a login for is fenced off: a task may go there only if it has been on
  no other site and has not searched or fetched anything, you approve it each time ("Use your
  example.com account?"), and from then on it cannot search, fetch or open other sites. If a
  link takes it off the site it can only go back. Something a task read elsewhere therefore
  cannot be steering it inside your account. Research and account work are separate tasks.
- **"Sign in with Spotify"** and the like: when a site sends the task to another of your
  accounts to be signed in through it, you get a card naming both ("Sign in to Music League
  through your Spotify account?"). If you allow it, the task may be on that account's site
  only to finish signing in: a few steps, typing nothing itself, and no wandering. Once it is
  back on the first site, the way through is shut, and the first site is fenced from then on
  like any other account. Only a task that has been on that one site and nowhere else is
  offered this.
- `/logins` lists the sites and usernames (never a password); `/logins forget example.com`
  removes one from the keychain and takes the fence down. You can also see and delete the
  entries in Keychain Access, under `assistant-website-login`.

**The private link.** The page is not on the internet. Your Mac and your phone are joined by
[Tailscale](https://tailscale.com), a private network of your own devices, and the page exists
only inside it, at an `https` address nothing else can reach (port 8443 of the Mac's Tailscale
name; port 443 of the same name is the public door for phone calls, and is never pointed at
this page). What you type is encrypted from
the phone to this Mac; Tailscale cannot read it. The
page also checks that each request comes from your own Tailscale account, and each link works
once and for 15 minutes. `npm start` runs a copy of Tailscale that belongs to the assistant
alone (no administrator rights, no change to the Mac's own networking). To set it up, once:

```bash
brew install tailscale
npm start                 # in one terminal
npm run phone-setup       # in another: joins the Mac to your Tailscale account
```

Then install the Tailscale app on your phone, sign in to the same account, and open the
address the setup printed. `npm run phone-setup -- off` undoes it.

What this does not protect against, so you can decide which accounts to use it for:

- Hostile content inside the site itself (a message in your inbox there) can still mislead a
  task that is working in that account. Buttons that pay, send, post or submit still ask you,
  but that check goes by the button's wording.
- A program already running as you on this Mac can read these keychain entries, as it could
  read everything else the assistant holds.
- With codes read automatically, both the password and the texted or emailed code for a site
  are within the assistant's reach, so that second step no longer depends on you. You still
  approve every sign-in on a card. A code from an authenticator app stays with you.
- "Sign in with Google" in particular is not supported: Google's sign-in pages are fenced one
  exact address at a time, because the name google.com also covers a search engine.
- Start with accounts where a mistake is cheap. Keep your bank and your main email out of it.

### Whole errands

- **Forms:** send a PDF form in the chat and ask it to fill it in. It sends back a filled copy
  for you to check and sign. Your own details are put in from what is on file.
- **Ordering and accounts:** a web task can fill a basket or work in a site where you have an
  account. It signs in as described under "Signing in to your accounts" (or uses a site you
  have signed the assistant's Chrome profile in to yourself). It stops at anything that pays
  and shows you the total.
- **Getting a person on the phone:** "call Amex and get me a person" has it work through the
  menus and the hold, then ring you and join you to the call. Like every call to someone
  else, it asks first. This has not yet been tried on a real call.
- **Rides:** it makes an Uber link with the trip filled in for you to confirm.
- It has saved procedures for scheduling with someone, planning a trip, and going through
  subscriptions and bills. `/skills` shows them.

### Documents

When something is too long to read as a text (a note, research results, a comparison, an
itinerary), the assistant lays it out as a page and texts you the link. Ask for it ("send me
that as a document", "show me my packing note"), or it does so on its own when a reply would
run long. `/notes` lists your notes; `/notes 12` sends one as a page and `/notes all` sends
them all.

- The page is published to your own claude.ai account as a private artifact. Open the link
  in a browser where you are signed in to claude.ai. Nobody else can open it unless you
  share it from the page.
- A note keeps one link: send it again after it changes and the same page shows the new
  version. Your pages are listed at claude.ai/code/artifacts, where you can also delete them.
- This puts a copy of that content on claude.ai, not only in `data/` on this computer.
- The page is built by code from escaped text and loads nothing (no images, scripts or
  fonts), so opening it cannot send anything anywhere.
- It depends on a setting in Claude Code that is not documented. If an update breaks it,
  the assistant tells you the page did not go through and answers in a message instead.

### More ways to reach it

- **A call in the app:** the phone button in the app's chat calls it from there, with clearer sound
  than a phone line, at no cost, and with no PIN, since the app opens on your own devices only. You
  can mute, end the call, and use the chat meanwhile. Keep the app open: an iPhone takes the
  microphone away from a web app that is in the background or on a locked phone, and a call that
  hears nothing for twenty seconds ends. It cannot ring you in the app, so its calls to you, and
  yours from the car, stay on the phone number.
- **Out loud at your Mac:** `npm run talk` uses your microphone and speakers in place of a
  phone call (no PIN; it only works from this computer). With speakers it listens when it is
  not speaking; `npm run talk -- --headphones` lets you talk over it. Needs `ffmpeg`.
- **From any app on your phone:** use the share sheet to send a link, photo, file or voice
  note to the Telegram chat.
- **`/home`:** one private page with today, what is coming up, your lists and projects, and
  what it is waiting on. The link stays the same and the page keeps itself current.
- **Where you are:** share your location in the chat (attach, Location, Share My Live
  Location) and "near me" works while you are sharing. It knows nothing otherwise.

Switched off until you turn them on in `.env`:

- `MAC_APPS=...,music` lets it play, pause and skip Spotify on the Mac.
- `MAC_APPS=...,photos` lets it search your Photos library by what is in a picture and send
  you one.
- `FILE_FOLDERS=~/Downloads,~/Documents` lets it find and read files in those folders. It can
  never change, move or delete a file.

### Sharing with your other Claude apps

There is no way for a program to read or write claude.ai's own memory, so the assistant
shares in three other ways.

**The Claude desktop app and Claude Code can read what the assistant knows.** Run one of:

```bash
npm run share-setup               # shows what it would do, changes nothing
npm run share-setup -- desktop    # the Claude desktop app (quit and reopen it afterwards)
npm run share-setup -- code       # Claude Code, in every project
npm run share-setup -- remove
```

After that, any chat in that app can ask the assistant's records for what it has saved about
you, your projects, the people in your life, and your notes and lists. It can also pass
things back: "share what you know about me with Ava" offers facts, which you approve on a
card before they are saved; "leave Ava a note about this" puts a note in her notes. It cannot
read your conversation with the assistant, your messages or email, or the details kept for
forms, and it cannot make the assistant do anything. Know what you are switching on: every
chat in that app gains the ability to read those records.

**Claude on the web** cannot reach your Mac. `/knowledge` in Telegram publishes a private
page of what the assistant knows (memories, people, projects), refreshed daily. Add it to a
claude.ai project, or paste its link into a chat.

**The assistant can read what Claude Code has saved** to its memory files on this Mac, if you
set `CLAUDE_MEMORY=on` in `.env`. With `FILE_FOLDERS` naming the folder your Claude projects are in, it
can read those as well, in the chat and when it works on a task you handed over.

To bring over what claude.ai itself remembers, as a one-time copy: in claude.ai ask "Write
out everything you remember about me, as a list of facts", and paste the answer to the bot
with "import this".

## Things to try

- "Catch me up." / "Anything interesting this morning?"
- "Remind me tomorrow at 9 to call the landlord, and keep reminding me until I do."
- "Tell me when Elena replies." / "Tell me when a 7:30 table opens at Piccino on Saturday."
- "Book me a flu shot Sunday afternoon at the Walgreens on Fillmore."
- "Spend half an hour finding people I could hire as a spring trip." It asks a couple of
  questions first and sends the result as a page.
- "I'm hiring a spring trip; keep track of it." Later: "Where does the hiring stand?"
- "Arun is my roommate." / "What did Lena say about tomatoes?"
- "Text Arun that I'm running late." You get a card with the exact text; tap Approve.
- "Wake me at 8 and keep calling every ten minutes until I answer."
- "Send me my packing list as a page."
- "Keep me posted on cycling news, weekly."
- "Send me the morning plan as a voice note from now on."
- "Move my morning plan to 9." / "Stop the evening wrap."
- "Log a bug: you asked me twice for the same approval."
- Send a voice note, a photo, a PDF form to fill in, or your location.

Telegram commands (handled by the program, not the model):

| Command | What it shows or does |
|---|---|
| `/logins`, `/logins forget site` | The websites it can sign in to as you (never the passwords); remove one |
| `/policy` | The rules in force and what you have allowed for good |
| `/revoke action_name` | Withdraw a standing permission |
| `/tasks` | Background tasks and scheduled tasks |
| `/memory`, `/forget id` | Everything it has stored about you; delete an entry |
| `/notes`, `/notes id`, `/notes all` | Your notes; one, or all, as a page to read |
| `/status` | Whether everything it depends on is working, checked now |
| `/home` | One page with everything current |
| `/today` | What it did for you today, from its record of actions |
| `/knowledge` | A private page of what it knows about you, for giving to Claude on the web |
| `/skills` | Saved skills, in full |
| `/bug ...`, `/idea ...`, `/feedback` | Log a bug or a wish for whoever maintains the assistant; list them; `/feedback done id` closes one |
| `/new`, `/new forget` | Start a fresh conversation, keeping a short summary of the old one (or not) |
| `/log` | The last 20 outside actions and what was decided |
| `/usage` | Today's usage, how close your Claude plan is to its limit, and the split by chat, web tasks, phone and housekeeping |
| `/services`, `/connect name` | Check connected services live; get a sign-in link for a new one |
