# Changelog

What changed in each release, in plain terms. The format follows
[Keep a Changelog](https://keepachangelog.com), and version numbers follow the rules in
[docs/releasing.md](docs/releasing.md). The project is in beta: a release may change behaviour
in ways worth reading about before you take it.

Each release ends with what in it has **not been tried for real**. Most of this project is
tested against stand-ins (a scripted model, a stand-in for the Mail app, for a phone line),
because the real things belong to one person. Those notes say where the first real use is
still ahead.

## [Unreleased]

### Added

- **You can write mail and replies yourself on the board, and have them enhanced.** Open a
  conversation and write the reply in your own words, or start a mail with "New email", with names from
  your contacts. "Enhance with AI" gives your text back in better words, in the same box, with Undo.
  What it gives back is checked by the program: with a link or an address you did not write, it is
  refused. Send on a mail you wrote yourself is your approval, as it is on a reply.
- **A reply on the board can go to anyone on that email, in To, Cc or Bcc.** Each person on it is
  listed with where they are, for you to change. A draft can suggest it: after an introduction, the
  person introduced in To and the one who introduced you in Bcc. It can name nobody who is not on that
  email, and the program checks this again when you press Send. Before, everyone else could only be
  copied or left out, whatever the draft said.
- **"Chat about this" on every card of the board**: a task, a list, a conversation, an invitation
  or a project. It opens the chat with that card beside what you write, read as it stands at that moment, until you
  take it off. Tapping its name in the chat opens the card.
- **It can leave you a voice note**, in the voice it has on calls, with the words written under it.
  Ask for one ("send me that as a voice note"), or have a reminder or the morning plan come as one.
  A call you do not pick up now leaves one, where it used to become a text. It is spoken on this
  computer and goes to you alone. If one cannot be made, the words arrive in writing.
- **You can call it from the app.** A phone button in the app's chat starts a call with the same
  hearing, turn-taking and voice as on the phone, in clearer sound, without a phone line and what it
  costs. The app has to stay open during the call; it cannot ring you there. Not yet tried on a
  phone for real.

### Changed

- **Every email account is one kind of thing.** Gmail through a connected service and the accounts in
  the Mac's Mail app (iCloud, work) used to be read, sorted and written from by separate code in each
  place that wanted mail, and the second kind came off worse in several. There is now one form for
  an account, one for a message, and one reader. Who is waiting, the regular look, the catch-up,
  "search everything", watches, sign-in codes and to-dos about a reply all ask it. `mail_search`
  looks in every account at once, sent mail included, without regard to accents; `mail_read`,
  `mail_draft`, `mail_send` and `mail_mark_read` work on any of them, by the id it gives. What needs
  your approval has not changed. Sending from Gmail through `mail_send` has not been tried for real.
- **Calls have a new voice, which starts speaking almost at once.** Kokoro is replaced by
  [Phonon](https://huggingface.co/gradium/phonon-31m-en) (Gradium, Apache 2.0), still on this
  computer. A sentence plays while the rest of it is being made, so what took half a second to
  a second now takes a few hundredths. Six voices to choose from: `VOICE_NAME` takes Everly
  (the usual one), Hadley, Harper, Delia, Maeve or Preston, and an old Kokoro name falls back to Everly.
  **After updating, run `npm run voice-setup`** (about 75 MB): until the new voice is there,
  calls use Twilio's speech service, which costs more.
- **Calls: it is better at knowing when you have finished, and answers sooner.** A small open
  model (Smart Turn, 9 MB, run on this computer) now judges the end of a turn from the sound of
  the voice instead of the words. On 812 public recordings played through the call's own ears,
  a turn was ended too early on 7 in 100, against 20 before. While the pause that ends a turn runs, the answer is
  already being worked out; if the caller goes on, that answer is dropped, with nothing said,
  done or kept. Murmurs ("Hmm.", "Okay.") now cover only answers that are really slow. To get
  the model, run `npm run voice-setup` after updating; without it calls work as before.
- **The app's chat shows what the assistant is doing** while an answer is on its way: one of nine
  small dotted animations and a few words, such as "Looking through your email" or "Writing a
  message". Both come from the name of the tool in use, never from what it reads. The drawings
  are the engine of [thinking-orbs](https://github.com/Jakubantalik/Libraries.dev) by Jakub
  Antalik (MIT), kept in `src/board/orbs.js`.
- **Times follow the owner's phone.** `TIMEZONE` is now only home. When the board is opened on a
  phone in another time zone, the board, the chat, quiet hours, the morning plan and everything
  that repeats go by that one, and the board says so. Reminders that come with a due day move
  along. A reminder set for a certain time stays at its moment, and the assistant asks once, with
  two buttons, whether those of the coming week should move to the same time of day.
- **Links in the app's chat are shown as cards**, with the page's picture, its title and the site
  the link really names. The Mac makes one for a link the owner sends and for those a web task
  reports. For any other link the assistant writes, the card gives the address and a "Show
  preview" button, and the site hears nothing until it is pressed (`docs/security.md`, item 8).
- **A link shared from a phone arrives as the link.** The phone's Shortcut sends the source of the
  page instead of its address, and all of that landed in the chat. Now the chat shows the link,
  and the assistant is given the page's title, description and words. Later in the conversation
  it still knows which link that was, and no longer says that none came through.
- **The board opens at once.** The phone keeps the page and what it last showed, draws that
  first, and then catches up with the Mac; it says so if that takes more than a moment, and what
  time the copy is from if the Mac cannot be reached. Before, every opening waited for the
  private network, the whole page and the records, one after the other. What is sent is also
  about a third of the size. No card or invitation can be answered from the kept copy.
- **Approval cards are laid out.** In the app a card shows what will happen, the facts about it,
  and the exact words on their own ground, with everything else folded underneath. It is taken
  apart by code from the same card Telegram prints, and holds everything that one says.
- **On a call, a yes covers a message to up to three people**, or to a WhatsApp group said by its
  name, when all of them and the whole message are read out. "Send that" and "let's send it" are
  taken as a yes. At the owner's word: this loosens a rule.
- **One frame for every page of the board.** A compact header stays at the top with where you are
  and what that page is for; the tabs are only tabs; and while a keyboard is up the page is the
  size of what can be seen, whichever way the phone makes room for it. Before, on some phones,
  the tabs floated in the middle and a new task's box was out of sight. A new icon.
- **An answer owed is shown with who is waiting, not as a task.** A to-do such as "Reply to Ada" is
  tied to its conversation by code, even one that was filed or thrown away, and sits there with
  the message and its due date. When the owner writes back, from anywhere, a to-do that only asked
  for an answer is closed and said so; one that may ask for more notes it and asks. `todo_save`
  takes the conversation it is about.
- **A message on the board is read in full, with its background.** A sentence or two on what it
  says and wants, who the person is, then the whole message with its formatting, links that say
  where they go, and the photos sent in it (mail, texts, WhatsApp). It stays in view while the
  reply is written. Conversations are read ahead, so one opens at once and is still there when
  the mail service fails for a while. A sender's HTML is never passed to the page, and pictures
  a mail would load from elsewhere are not loaded.
- **To-dos are full records.** Each has a due date, and can have a project, steps, notes, a
  dated record of what happened, and a reminder set by how long before the due date it comes.
  One the owner gave no date gets a guess, shown as one until they agree. The list is in four
  parts by due date, and a question about what is open is answered with Today, who is waiting
  and This week, with the rest counted. `todo_save` writes one down or changes it; `list_add`
  is for checklists, which show as one line. A reminder set by itself is a to-do as well.
- **The board is served by the Mac** to the owner's own devices over Tailscale, and is no longer
  a page on claude.ai. It is up to date the moment anything changes, what is done on it applies
  at once, and everything can be undone. It needs `npm run phone-setup`. The settings
  `BOARD_SYNC` and `BOARD_SYNC_MINUTES` are gone.
- **Only messages that seem to need an answer are listed** as waiting on the owner. The rest are
  counted, one tap away. A small model answers yes or no once for each new message, from its
  first words; it can do no more than move a message between the two groups.
- **A project holds its to-dos**, and is started only by the owner. The assistant can suggest one,
  on the board. A project's "next step" is now its next to-do.
- **Something taken off a list is kept as dropped**, so it can be put back.
- **A reply is drafted, changed and sent on the board.** "Draft reply" puts the words beside the
  conversation, where they can be edited; Send is the approval. Who it goes to is worked out by
  code and shown above the words, and it can be taken back for as long as any other send. This
  changes an earlier rule, at the owner's request: until now nothing on the board was an approval.
- **Any email that wants an answer is on the list**, not only threads the owner had written in.
  Mail from someone new has to be judged to need one first; the rest is one tap away.
- **Orange on the board means now**: today, what is late, a draft to read, where you are, and the
  one button a screen is for. Before, it showed only when something was late.

Not tried for real: a call through the new list, an invitation's answer really going out from
the board, a reply sent from it through the Mail app, a voice note from a real phone, and the
Shortcut for sharing.

- **One list of what is yours to do.** Reminders, to-do lists and "who needs a reply" were
  kept and shown as separate things, each with its own rules, and the assistant chose which
  to consult. A question about replies was answered from reminders, and things fell between.
  Now there is one numbered list, built by code and read the same way by the chat, a call,
  the board, the morning plan and the evening summary.
- **A reminder that goes off stays on the list until it is closed.** It used to be set aside
  three days after it went off, with an instruction not to raise it, so anything not ticked
  in time was lost. The "probably stale" handling of lists is gone for the same reason.
- **One thing is on the list once.** A reminder for something already on a list becomes that
  to-do's time; words already there are not added again; a reminder that went off and is
  asked for again is moved, not copied. At start-up, once, an existing reminder and to-do for
  the same thing are joined.
- **A date passing takes nothing off the list.** A list made for a trip or an event used to
  drop out of sight, unticked to-dos included, once its end date passed. Now what is still
  unticked stays on the list, marked as left over from something that ended. A general to-do
  list takes no end date. Closing a whole list is still possible, by saying so, and ticks
  what was on it.
- **Conversations are on the list.** Someone you know waiting for your reply is a line on it.
  A to-do about that conversation is the same line, and closes when your reply goes out
  through the assistant. Strangers are counted, not listed.
- **On a call the list comes a few at a time**, with how many are left, and "anything else"
  continues until it ends.

Not tried for real: all of it beyond the tests and a read-only run against a copy of one
person's records. Conversations were tested through a stand-in for WhatsApp only.

### Added

- **Who you are waiting on** is read from the conversations themselves, so it holds for what you
  typed on your own phone. It is on the board, on the list, on a call, and in the plans, each
  with what you asked for, and a follow-up is offered with a draft after three working days.
  It takes the place of the waits the assistant began only for what it had sent itself.
- **A task can be handed over.** It makes a plan, and once you press Start it works until there
  is something to use: options, a message, or a page. The work is a record on the task: it
  survives a restart, can wait days for an answer, and can be changed while it runs. The part
  that reads your things has no web, and what is looked up on the web goes through checked
  briefs. Not tried for real yet. New: `src/jobs.ts`.
- **A note can be pinned to an event** (`event_note`), and is brought up before it whatever kind of
  event it is, even if the event is moved or taken off. The assistant may not promise that
  something will come up beforehand in any other way.
- **Every account on the Mac is followed, with nothing to set up.** Mail from each account signed
  in there (iCloud, work, any added later) feeds who is waiting, the regular look, the catch-up
  and "tell me when they write", and can be answered on the board from the account it came to.
  The assistant's page on the board lists what it can see and says when an account has stopped.
  The Mail app brings mail in only while it is open: a button keeps it open in the background.
- **The chat is on the board.** The same conversation as in Telegram, mirrored both ways: text,
  voice notes, photos, files, a place, replies to one message, reactions, commands and approval
  cards. It has search, the last month of conversation, and notifications on a phone that has the
  board on its Home Screen, sealed for that device. Telegram can be told to stay silent. The chat
  is kept on the Mac for 180 days, readable only by the owner's account.
- A picture, a PDF, a link or text can be shared to the chat from another app on a phone, with a
  Shortcut (`docs/features.md`). Words shared that way count as somebody else's.
- Answering one particular message now tells the assistant which one, in both places.
- **Calendar invitations.** Those not answered are on the list with who is waiting, and are
  answered yes, no or maybe on the invitation itself: on the board, or by saying so
  (`invite_answer`, which asks first). The answer is read back from the calendar before it is
  called done.
- **A text can go into a group.** `texts_send` could only reach one person, so a reply in a
  group text was impossible. It now takes a group, named by its own name or by the people in
  it, and sends into that existing conversation. The approval card names everyone in the group,
  from Contacts and by code, and says that all of them see it; a group message is never taken
  as a yes on the phone. Two groups that both fit are asked about, never guessed between.
  `texts_recent` reads one group the same way, and a group with no name is now called by who is
  in it instead of "group chat".

Not tried for real: the send itself. The Messages app on one Mac was asked whether it knows
group conversations by the ids used, and it does; no message was sent to a real group.

### Fixed

- **What you sent from an account in the Mac's Mail app is read with its words.** The app's index keeps
  no text for sent mail, so an email that asked for something looked empty and was missing under
  "Waiting on them". The words now come from the message itself, and what was judged without them is
  judged again.
- **Mail sent through the Mac's Mail app could go out empty.** The Mail app lost the words of a reply
  and still answered that they were there, so the reply left with nothing but the signature and was
  reported as sent. A new mail from such an account did not go out at all. The words are now put in
  another way, and what was really saved is read back before anything is sent: if it does not begin
  with the whole text, or is not addressed to exactly the right people, it is thrown away and you are
  told. Tried for real on macOS 15.6, with a reply, a copy, a blind copy and a new mail. Your own
  signature in the Mail app goes under the words, as plain text. The earlier message is quoted
  when everyone it goes to has it already.
- **Mail from a person could be taken for a machine's.** Anyone writing from an address like hello@ or
  info@ their own name was left off the list of who is waiting, and out of the regular look when it came
  to an account in the Mail app. Now only addresses that are plainly a machine's are left out; mail
  sent to a list is told by its own headings; and the rest is judged by what it says.
- Mail sent from an account in the Mail app is found by who it went to, and a reply sent from there
  closes the to-do about it, as in Gmail. A name written to look like someone else's address is no
  longer read as the address.
- **A task that is handed over is worked on in one place.** Asked in the chat about work that
  belongs to a later day, the assistant scheduled a second version of it. The work can now wait
  for a day by itself and look again then, the chat passes on what is said about it, and a
  routine or a background task for the same thing is refused by code.
- Steps of handed-over work are ticked when they are done, not all at the end; its messages say
  where the result is and what happens next; a weekday that does not fit its date is sent back.
- **A group text cannot be steered by a group's name.** It is tied to one conversation before the
  card. A name that is also the people of another group is asked about, a larger group is never
  taken for a smaller one, and nothing is sent if who is in it changed while the card waited.
- **What was held back is not recorded as done.** When the owner spoke over the assistant on a
  call, an action that had been held back was noted as if it had happened. The note now says
  what was done, what was not, and what is waiting on a card.
- A morning plan or evening summary that could not be written is tried again when the model
  answers again, for up to three hours.
- A mail that comes only formatted, with no plain version, showed an empty first line on the board.
- **Silence was taken for "no mail".** With the Mail app closed, accounts read through it stood
  still and nothing said so. And the inbox of a Google account in the Mail app was never found,
  because it is marked there by a label and not kept as a mailbox of its own.
- The names of the people texted most, which help a call hear a name right, came back empty.
- **A draft survives a hiccup in the mail connection.** Reading the conversation was tried once;
  a failure of a few seconds meant no draft. It is tried again, and if it still cannot be read
  the assistant is asked all the same and opens it itself.
- **A calendar left out is left out everywhere.** The setting covered the agenda and what is
  built from it, but a direct look-up of the Mac's calendars or the connected one still showed
  it. Now its events are dropped where a calendar is read, and nothing is added to it.
- **A tap that ends typing is not lost.** Pressing a button on the board straight from a text field
  could rebuild the page under the finger, so the button never took the press.
- **A restart waits for something approved that is about to go out**, instead of losing it.
- **Picking a day on the board waits for you.** An iPhone reports today as chosen the moment its
  calendar opens, and the board took that as the answer. A day picked there now counts once you
  confirm it.
- **Setting a reminder cannot restart an old job.** A finished one-off whose name held the word
  "remind", but which was instructions to carry out, could be set going again by a reminder in
  similar words, with no card. Now only a plain line of words is ever set going that way.
- **A group text always asks.** The check that lets a text to your own number through as a
  note to self looked at `to`, while the send looked at `group`. A recipient given as a list
  or a number, beside a group, could have passed as that note and gone into the group with no
  card. Now only a plain `to` that is your own number, with no group, is a note to self, and
  an argument that should be words and is not is refused before any tool or rule reads it.
  Found in the weekly review; it was not used.


## [2.1.2] - 2026-12-13

The first public release. The history before it was not published.

### Changed
- The project is open source, under the MIT licence.
- The review routine runs weekly, not nightly (`docs/weekly-review.md`).
- Every example in the code, tests and documents uses invented names and subjects.

### Removed
- `HANDOFF.md`, the maintainer's working notes for one installation. They are kept on that
  machine, outside the repository.

### Fixed
- Times on approval cards are shown in your time zone even when the machine is set to another.

## 2.1.1 - 2026-12-13

### Added
- **Nothing is lost in a crash.** A message of yours, a reminder that has come due and a
  batch of mail being read are each written down when work on them begins. If the assistant
  stops in the middle (a crash, a power cut), they are picked up again when it starts: a
  recent message is answered, an old one is reported as missed, a reminder is sent late
  rather than never, and the mail is read again.
- The assistant says which version it is when it starts.
- `CHANGELOG.md`, and a check of every push (type check and tests).
- `CLAUDE.md`, a short note for a coding agent working in the repository.

### Changed
- The documentation is reorganised for someone meeting the project for the first time: a
  short README, and the set-up guide, the tour, running it, the security design and the code
  layout as separate documents under `docs/`.
- A connected service whose "read" fetches from the open web asks first once text from
  outside has been read. Reading your own mail, calendar, messages and files still never asks.
- The security document describes the rules as they have been since 2.1.0.

### Removed
- Two long planning documents from before 2.0.

### Not tried for real
- Recovery after a real crash. It is tested against the records, not by killing the process.

## 2.1.0 - 2026-12-13

A large release, approved by the owner in one go. It reverses an earlier rule: until now
almost everything done after reading a message asked for approval.

### Changed
- **Approvals are for what leaves your hands.** A card is raised for sending to another
  person, calling anyone but you, spending or committing you, giving your details to a third
  party, deleting, changing what other people see, and for saving a memory, a skill or a
  routine while text from outside is in view. Reminders, to-dos, notes, waits, drafts, your
  own calendar when nobody else is on the event, marking mail read, and every look-up of your
  own things need no card.
- **Cards read as sentences.** One sentence saying what will happen, lines written by the
  program about what a yes covers (who a message really goes to, that it is a group, that an
  event has guests or repeats), the exact words, and everything else folded underneath.
- **One shape for things kept for later.** Reminders, routines, waiting on someone, and
  to-dos: one list of all of them, and one way to close any of them, including a reminder
  that has already gone off.
- **WhatsApp is read from the assistant's own index** of the message store: one conversation
  per person whichever of WhatsApp's two ids a message came under, and names only from your
  contacts. An unknown number is called that, never guessed at.
- Fewer and shorter messages: one line when several approved things finish, a follow-up
  within 45 minutes makes no sound, replies of three short lines unless more was asked for.
- On calls: questions about places start a maps task instead of guessing; a run-through
  carries on without being prompted; a card that needs a tap says so.
- One design for every page it sends. A few lines are sent as a message, not a page.

### Added
- **The board**: one page with everything open, where you can tick things off, put them off,
  edit them, add a to-do and answer the assistant's questions.
- **Who is waiting on you**, worked out from your texts, WhatsApp and email each time.
- Changing and deleting events in the Mac's Calendar app, through a small native helper.
- A fingerprint of every answered card in the record.

### Removed
- The second model that could wave some actions through without a card. What asks is now a
  fixed rule in code.
- Seven tools for listing and closing reminders, waits and alerts, replaced by one of each.

### Fixed
- A card stayed live after its action had been done another way.
- A wait on an email only counted a reply from the first person it went to.
- A reminder about a purchase or an account now warns, when it arrives, to go to that
  service's own site and never to a link in a message.
- The fake-label cleaner missed look-alike letters and coded brackets, and altered ordinary
  quoted words in French and Russian and joined characters in Hindi, Persian and emoji.
- A "limit reached" pause could hold for a day; it now ends when the model answers again.
- Logs were readable by other accounts on the Mac, and kept what was said on calls
  indefinitely. They are private, and call speech is removed after two days.

### Not tried for real
- The patched WhatsApp helper (it takes effect when `npm start` is next run).
- The calendar helper against a real calendar. Its first use makes macOS ask for access.
- Every change to calls, the new cards in Telegram, and Mail-app sending.
- Verified for real: the board's page and its store.

## 2.0.1 - 2026-12-07

Work between 2.0.0 and 2.1.0, most of it one night's build of 37 items from the nightly
reviews. It was never given a number at the time; the tag marks where it ended.

### Added
- Meeting notes pulled from Granola every half hour and used by the regular look at mail.
- Reminders set without a card from something read, labelled with where they came from.
- A restart that waits while the assistant is busy, and marks a card lost in one.
- Calls: drafts written by the main model; a line that cuts at ten minutes is handled.

### Changed
- A spoken yes covers only what was said aloud. Calendar cards say what will happen in
  sentences. What is open comes from the records, not from memory.

## 2.0.0 - 2026-12-02

The first release with a number. Everything before it was built between 2026-11-12 and
2026-12-01: the assistant on Telegram and the phone, memory, reminders and watches, the
permission gate, web tasks through a Chrome extension, signing in without a model ever
seeing a password, speech on the Mac, connected services through Composio and MCP, the
Mac's own apps, pages as Claude artifacts, and a regular review routine.

[Unreleased]: https://github.com/prithupareek/ava/compare/v2.1.2...HEAD
[2.1.2]: https://github.com/prithupareek/ava/releases/tag/v2.1.2
