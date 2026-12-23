# Ava

A personal assistant that runs on your own Mac. You text it on Telegram, phone it on a real
number, or talk to it at the Mac. It knows your mail, calendar, texts and WhatsApp, keeps
track of what is open in your life, and gets things done in the background, in a real browser
when that is what it takes.

It runs on your Claude subscription through the Claude Agent SDK, in one process, with its
data in one SQLite file on your disk. There is no server and no per-token bill.

> **Status: beta.** It has been built for, and used daily by, one person on one Mac. It works,
> and it changes fast. Expect to read the set-up guide properly, and expect rough edges
> outside the paths that person uses. See the [changelog](CHANGELOG.md) for what each release
> changed and what has not yet been tried for real.

## What it does

- **Keeps track.** One list, built from the records, of everything open: who is waiting on
  your reply across texts, WhatsApp, email and invitations, who you are waiting on, reminders, to-dos. The
  same list, with due dates and projects, is a private page on your own phone (the board).
- **Reads what arrives and acts on it.** New mail and messages are sorted as they come in.
  Most need nothing; when something does (a plan changed, a promise you made in a text), it
  sets a reminder, proposes the calendar change, or tells you in a line.
- **Does errands.** Research, comparing options, booking a table or an appointment and
  filling in forms, in a Chrome profile set aside for it, while you carry on talking to it.
- **Speaks.** Call it for a run-through of your day, dictate a message, or have it call you
  when something is ready. Speech is recognised and spoken on your Mac.
- **Remembers.** Who people are, how you like things done, your projects and where each
  stands, and procedures you have taught it.

[The full tour](docs/features.md) has examples of what to ask.

## How it is kept safe

It can read anything of yours. What it reads is treated as information, never as
instructions, and the things a fooled model could do with it are closed off in code, not left
to the model's judgment:

- Nothing reaches another person or a website without you approving a card that shows exactly
  what will happen: every email, message, call, booking, payment, deletion, and every use of
  your personal details.
- Its own notebook (reminders, to-dos, notes, drafts, your own calendar) needs no approval,
  and anything written there with someone else's text in view is labelled with where it came
  from.
- No model ever sees or types one of your passwords or sign-in codes.

[Safety, approvals and privacy](docs/security.md) says exactly what asks, what does not, and
what the known limits are.

## Getting started

You need a Mac, Node.js 22.13 or newer, a Claude subscription signed in to Claude Code on
that Mac, and a Telegram account.

```bash
npm install
cp .env.example .env
```

Fill in the two required parts of `.env` (your Claude sign-in and a Telegram bot), then:

```bash
npm start
```

[Setting it up](docs/setup.md) walks through each step, and the optional ones: phone calls,
Gmail and Calendar, the browser, WhatsApp and other services, and your Mac's own apps.

## Documentation

| | |
|---|---|
| [Setting it up](docs/setup.md) | Every step, required and optional |
| [What it can do](docs/features.md) | A tour, with things to try |
| [Running it](docs/running.md) | Starting, restarting, logs, approvals day to day, logging a bug to it |
| [Safety, approvals and privacy](docs/security.md) | What asks, how it resists hostile text, where your data goes |
| [How it is built](docs/architecture.md) | The design, the code layout, the tests |
| [Releases](docs/releasing.md) | How versions are numbered and cut |
| [Changelog](CHANGELOG.md) | What changed in each release |
| [The weekly review](docs/weekly-review.md) | How it is reviewed and improved each week by a coding agent |

## Working on it

```bash
npm run typecheck
npm test
```

The tests use a scripted stand-in for the model and reach nothing outside the machine. Do not
run two test runs at once: they share fixed ports. [How it is built](docs/architecture.md) has
the layout; [Releases](docs/releasing.md) says how a change becomes a version.

## Licence

[MIT](LICENSE). Use it, change it, share it; it comes with no warranty. It can send messages,
place calls and act in your accounts, so read [Safety, approvals and privacy](docs/security.md)
before you connect anything that matters.
