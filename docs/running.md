# Running it

Starting, stopping, keeping it up, logs, and how to report a bug to it. Back to the [README](../README.md).

```bash
npm start
```

This one command starts everything and keeps it running, in one terminal: the assistant,
Tailscale (the private network your phone signs in through, and the way phone calls come in
once the Mac has joined it), a Cloudflare tunnel for calls when Tailscale is not set up, and
the WhatsApp bridge (when the WhatsApp server is listed in `mcp.json`). If one of them stops
it is started again, and the assistant is restarted by itself if the address for calls changes. Lines from
the bridge are marked `[whatsapp]`; that is where its QR code appears when it needs scanning.
Ctrl+C stops all three.

```bash
npm run restart
```

Run from any other terminal, this restarts the assistant alone, which is what a change to its
code or to `.env` needs. The tunnel and the bridge stay up, so the address for phone calls
does not change. It says when the assistant is back.

`WHATSAPP_BRIDGE=off` or `TUNNEL=off` in `.env` leaves that part to you; `WHATSAPP_BRIDGE_DIR`
says where the bridge is if it is not next to the WhatsApp server. `npm run ava` starts the
assistant by itself, with none of the rest.

Reminders, watches, alerts and the daily messages only happen while this is running. Things
that came due while the computer was off or asleep run once, late, when it starts again.
While it runs, the Mac will not go to sleep on its own (closing the lid still sleeps it).

To have it start when you log in and come back if it ever stops:

```bash
npm run autostart          # npm run autostart -- off undoes it
```

Stop any copy running in a terminal first, or two will answer you.

Other commands:

| Command | What it does |
|---|---|
| `npm run restart` | Restart the assistant after a change, leaving the tunnel and the WhatsApp bridge up |
| `npm run ava` | The assistant by itself, without the tunnel or the bridge |
| `npm run phone-setup` | Once: let your phone reach the private page where you type a website's password |
| `npm run talk` | Talk to it out loud at this Mac (`-- --headphones` to be able to talk over it) |
| `npm run chat` | Type to a separate copy in the terminal, for trying things when the main one is off |
| `npm run report` | The bugs and wishes you logged, and the failures it logged itself |
| `npm run replay` | Moments where you corrected it; `-- 437` re-runs a past turn as a dry run |
| `npm run share-setup` | Connect it to the Claude desktop app or Claude Code |
| `npm run native-setup` | Use the Apple Silicon build of Node (run again after any `npm install`) |
| `npm run voice-setup`, `mac-setup`, `browser-check`, `google-auth` | Set up and check speech, Mac apps, the browser, Google |

Everything it knows is in the `data/` folder, and a copy of its database is made there every
day (`data/backups`, seven kept). Copy the folder to move the assistant to another machine.

Protect the keys file:

```bash
chmod 600 .env
```

## Approvals, and keeping watch on it

### Approval cards

- A card that names things by id (emails to trash, an event to move) lists what they are:
  sender and subject, or title and time.
- Ask for a change to something that is waiting ("shorter", "drop the last line") and the new
  card replaces the old one; the old card loses its buttons.
- A card answered on the phone, replaced or expired says so and can no longer be tapped.
- Mail sent only to your own address (`OWNER_EMAIL` in `.env`) and texts to your own number
  need no card.
- A card still waiting is withdrawn when the same thing gets done another way (you asked for
  a different wording and that one went out).

### Keeping an eye on what it does

- After you approve a message to someone, it waits 20 seconds with a Cancel button before it
  goes. `UNDO_SECONDS=0` removes the wait.
- `/today` lists what it did for you today, built from its record of actions: what went out
  and to whom, what it changed, what ran in the background. The evening wrap mentions it too.
- Set `SPEND_LIMIT_EACH=200` and `SPEND_LIMIT_MONTH=1000` and it refuses any purchase over
  those, reading the total from the checkout page, before it even asks. Every purchase still
  needs your approval.
- On Sunday evening it tells you what it learned about you that week so you can correct it.
  `WEEKLY_REVIEW=off` stops that.

### Keeping it running

- `/status` in Telegram checks, right then, everything it depends on: disk space, the Claude
  sign-in, the browser extension, the public address for calls, the WhatsApp bridge.
- It texts you when one of those breaks, once, in plain words with what to do, and again when
  it is fixed.
- A reminder that fails to run is tried again a few minutes later, twice. If it still fails
  you get the reminder as you wrote it.
- "Tell me when Elena replies" is checked every minute or so by the system and costs nothing
  until something arrives. `/tasks` lists who it is watching for.
- While it runs, the Mac does not go to sleep on its own (the screen still can; closing the
  lid still sleeps it). Set `KEEP_AWAKE=off` in `.env` to leave that alone.
- `npm run autostart` starts it whenever you log in and restarts it if it stops;
  `npm run autostart -- off` undoes that. Stop any copy running in a terminal first.
- The database is copied once a day to `data/backups` (seven days kept).

### Logging bugs and wishes

While you use it, tell it "log a bug: ..." or "feature idea: ..." (by text or on a call), or
use `/bug ...` and `/idea ...` in Telegram. Each entry keeps your exact words, the time and
the turn, so the conversation and logs around it can be found later. The assistant also keeps
its own list of things that went wrong without being asked: failed turns, tool errors, failed
tasks, expired approval cards. `npm run report` prints both for whoever is fixing it.

When something you logged is fixed, whoever fixed it closes it with a line about what changed
(`npm run report -- done 3 "..."`). The assistant then knows it is fixed, stops describing it
as broken, and tells you once, the next time it starts.

It also carries an exact list of what is switched on (files, Mail, photos, music, Claude
Code's memory) and of what runs by itself (the inbox check, the morning plan and the rest),
so "can you see my files?" and "do you check my email?" are answered from the settings and
not from a guess.

A reminder that is already done is not sent. When a one-off reminder comes due and it is about
something that leaves a trace (a reply to someone, a thing to send, a booking), the assistant
looks first at what you have sent and at your calendar. If it is plainly done it closes the
reminder and sends one quiet line saying what it saw, so you can tell it if it got that wrong.
Errands and chores, which it cannot see, are reminded as usual. The same goes for "what do I
still need to do?", the morning plan and the evening wrap: it looks at your mail and messages
now, including what you have sent, and leaves out what you have dealt with.

`npm run replay` lists moments where you corrected it, and `npm run replay -- 437` runs any
past turn again as the assistant is now, as a dry run: it looks things up but changes and
sends nothing. This is how a change is checked against what really happened.
