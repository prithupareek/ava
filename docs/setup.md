# Setting it up

Everything needed to get the assistant running on your own Mac, in the order to do it. Only the first two steps are required; the rest switch on more of what it can do. Back to the [README](../README.md).

Requires Node.js 22.13 or newer.

```bash
npm install
```

```bash
cp .env.example .env
```

Fill in `.env` as you go through the steps below. Only steps 1 and 2 are needed to start texting.
Telegram is also where approval requests appear, so without it any action that needs approval is refused.

### 1. Claude sign-in

The assistant runs on your Claude subscription through Claude Code, not on a pay-per-token API
key. This computer needs to be signed in to Claude Code with that subscription. If you already
use Claude Code here, you are. Otherwise:

```bash
npm install -g @anthropic-ai/claude-code
```

```bash
claude
```

Sign in when it asks, then quit it. Nothing else is needed: the assistant brings its own copy
of Claude Code and uses the same sign-in.

What this means in practice:

- **No per-token bill.** Usage comes out of your plan's five-hour and weekly limits.
- **Those limits are shared** with your own Claude and Claude Code use. A day of heavy
  browsing tasks can leave you with less for your own work. `/usage` in Telegram shows how
  close the plan is to its limit, as last reported.
- **When the limit is reached the assistant stops thinking** until it resets, and says so. To
  have it bill an API key instead, set `ANTHROPIC_API_KEY` and `USE_API_KEY=true`. Without
  `USE_API_KEY`, a key in `.env` is ignored.
- **It cannot touch your files.** Claude Code normally has tools that read files and run
  commands. The assistant switches all of them off and refuses any tool call that is not one
  of its own; none of your Claude Code settings, memory files, hooks or plugins are loaded.
  The one exception is sending you a document (see "Documents" below): a separate session
  that can do nothing except publish one finished page.
- Anthropic's terms describe subscription limits as assuming "ordinary, individual usage".
  A personal assistant on your own computer is individual use, but an always-on one is a
  heavier pattern than a person at a keyboard, and the rules here have changed before.

You can already try it in the terminal:

```bash
npm run chat
```

### 2. Telegram

1. In Telegram, message **@BotFather**, send `/newbot`, and follow the prompts. Put the token in `TELEGRAM_BOT_TOKEN`.
2. Start the assistant with `npm start` and send your new bot any message. It replies with your user id.
3. Put that id in `TELEGRAM_OWNER_ID` and restart. The bot ignores everyone except that id.

### 3. Phone calls (optional)

1. Create a Twilio account and buy a voice-capable phone number.
2. Set up speech on this computer (recommended; see "Speech on this computer" below):

   ```bash
   npm run voice-setup
   ```

   If you would rather use Twilio's speech service, skip this and instead turn on the **Predictive and Generative AI/ML Features Addendum** in the Twilio console (Voice > Settings > General).
3. Set `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_PHONE_NUMBER`, and `OWNER_PHONE_NUMBER` (your mobile). Calls from any other number are rejected.
4. Set `VOICE_PIN` to 4 to 12 digits. When you call in, you key it in (or say it one digit at a time, if key presses do not come through on your phone) before the assistant listens to anything. Caller ID can be faked, so without a PIN calls *to* the assistant are refused. When it calls *you*, it speaks its message and then needs the PIN before it will take instructions, so a voicemail or someone else picking up cannot direct it. Three wrong PINs end the call, and nothing keyed after that is looked at. Six in a row switch calling in off for an hour (four hours the next time, then a day), and during that time not even the right PIN opens the line. You get a text at the first wrong PIN and at each lockout. Use a long PIN: caller ID can be faked, so the PIN is the real lock on the phone line.
5. Twilio has to reach your computer from the internet. `npm start` arranges that and points
   your Twilio number's voice webhook at the address, every time, so there is nothing to copy
   into `.env`. It uses one of two ways:

   - **Tailscale**, when this Mac has joined your Tailscale account (`npm run phone-setup`,
     see "Signing in to your accounts"). The address is fixed, and the encryption ends on this
     Mac. Tailscale's "Funnel" has to be allowed for your account; if it is not, `npm start`
     prints the link Tailscale gives for switching it on.
   - **A Cloudflare quick tunnel** otherwise (`brew install cloudflared`). Its address is new
     each time it starts.

   `TUNNEL=cloudflare` or `TUNNEL=tailscale` in `.env` picks one. To use a fixed address of
   your own (a named Cloudflare tunnel, ngrok), run that yourself, put its address in
   `PUBLIC_URL` and set `TUNNEL=off`.

On a Twilio trial account, outbound calls only go to verified numbers and play a trial message first.

#### Speech on this computer

A call needs three things besides the thinking: hearing what is said, speaking the reply, and
noticing when someone starts and stops talking. These can be done in two places.

| | On this computer (`VOICE_ENGINE=local`) | Twilio's service (`VOICE_ENGINE=twilio`) |
|---|---|---|
| What Twilio carries | The call's audio only | The call, plus speech to text and text to speech |
| Twilio's charge | About 1 to 2 cents a minute | About 8 cents a minute |
| Hearing | Parakeet TDT 0.6b (English) | Twilio's provider |
| Speaking | Phonon 31M, six English voices | Twilio's provider |
| Where call audio goes | Twilio and this computer | Twilio and its speech providers |

`npm run voice-setup` downloads the open models once (about 550 MB, into
`data/speech-models`), then speaks a test sentence through your speakers twice: at full quality,
and as it will sound over a phone line. It listens back to the second one to check it is
understood. Once the models are there, calls use them; `VOICE_ENGINE` forces one way or the other.

```bash
npm run voice-setup -- voices
```

plays every voice: Everly, Hadley, Harper, Delia, Maeve and Preston. Put the one you like in
`VOICE_NAME` (unset, it is Everly). `VOICE_SPEED`
changes how fast it talks (1 is normal).

How a call runs: the reply is spoken sentence by sentence as it is written, and each sentence
starts playing within a few hundredths of a second, while the rest of it is still being made. The PIN, the lock on the line, and the isolation of calls
to other people are the same code for both ways of doing speech.

Taking turns on a call:

- **It waits for you to finish.** After each breath a small model
  ([Smart Turn](https://huggingface.co/pipecat-ai/smart-turn-v3), on this computer) judges from
  the sound of your voice whether that was the end. If so, a pause of `VOICE_TURN_MS` (default
  1200) ends your turn, or `VOICE_PAUSE_MS` (default 650) after a plain "yes" or "no". If you
  sound mid-thought, it waits `VOICE_HOLD_MS` (default 1700) instead. Raise the first or the last
  if it still answers before you are done. Without that model (`npm run voice-setup` adds it,
  9 MB), the words decide between the last two.
- **It starts on the answer while the pause runs.** If you go on, that answer is dropped: none
  of it is said or kept, and no action is taken until you have finished.
- **A sentence split by a pause is one message.** If you carry on while it is still thinking
  about the first half, the halves are put together and answered once.
- **Talking over it stops it at once.** If that turns out to be a cough, an "mm-hm", or its own
  voice coming back through a speakerphone, it picks up from the sentence it was on. If you
  really cut in, the rest of its reply is dropped and it is told how much of it you had heard,
  so its next answer follows on from there instead of starting again.
- **Say goodbye and it hangs up.**

Call-backs: if what you ask on a call will take a while, the assistant says it will call you
back, hangs up, and phones you when it has the answer. If you do not pick up and give your
PIN, what it was going to say is left in the chat as a voice note, with its words under it.

Approving on a call: once you have given your PIN, an action that needs approval is read out
on the call as well as sent to the chat as a card. Say "approve" or "decline", or press 1 or
2. The answer is taken by the program, not the model, and only a plain yes or no counts:
anything else is treated as conversation, and so is anything said while the assistant's own
voice is on the line. Long actions are read out in part, with the full text on the card.

On an Apple Silicon Mac, check that Node is the Apple Silicon build: `node -p process.arch`
should print `arm64`. If it prints `x64`, Node is the Intel build running under emulation and
speech is two to four times slower, which you hear as a pause before every reply. Fix it with

```bash
npm run native-setup
```

which downloads the Apple Silicon build of Node into `.runtime/` in this folder (checked
against its published checksum) and uses it for `npm start` from then on. Nothing outside the
folder changes; delete `.runtime` to undo it.

While it works on something during a call it says what it is doing ("Let me look at your
calendar."), and says so again if it is taking long.

Things to know:

- The models use about 1.5 GB of memory while the assistant is running, and are loaded at
  startup so the first call does not wait.
- It is English only. Unusual names can be misheard or mispronounced.
- A phone line carries narrow, low-quality audio, so any voice sounds like a phone call.
- On a speakerphone or in a car its own voice can leak back into the microphone. It recognises
  that and carries on, and after a few such false alarms on a call it stops pausing for sound
  and only yields to actual words, so cutting in is a little slower on a line like that.
- `VOICE_DEBUG=1` prints what it heard to the terminal, for working out a misunderstanding.
  That detail is always kept in the day's log file either way (`data/logs/`, two weeks' worth,
  never committed). `VOICE_DEBUG=2` also saves the audio of what it heard to `data/voice-clips`.

### 4. Gmail and Calendar (optional)

1. In https://console.cloud.google.com create a project and enable the **Gmail API** and **Google Calendar API**.
2. Configure the OAuth consent screen (External), add yourself as a test user, then set the publishing status to **In production**. While it is in "Testing", Google expires the sign-in every 7 days.
3. Create credentials: OAuth client ID, application type **Desktop app**. Set `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`.
4. Sign in once:

   ```bash
   npm run google-auth
   ```

### 5. Web browser for background tasks (optional)

The assistant browses through a small extension that you install in a Chrome profile set aside
for it. The extension opens tabs in a window of its own and reads and acts on them from inside
the browser. Nothing launches or remote-controls a browser from outside, so sites see an
ordinary Chrome.

1. In Chrome, create a separate profile for the assistant (profile menu > Add). Do not use the
   profile you browse with yourself.
2. Start the assistant once (`npm start`) so it writes the extension's pairing file.
3. In the assistant's Chrome profile, open `chrome://extensions`, turn on **Developer mode**,
   choose **Load unpacked**, and select the `extension` folder in this project.
4. The terminal prints "the Chrome extension is connected".

After updating the project, press the reload button on the extension's card at
`chrome://extensions` so Chrome picks up the new version.

What to know:

- **That Chrome profile has to be open** for the assistant to browse. If it is closed, web
  tasks say so and fall back to web search and page fetch.
- **Whatever that profile is signed in to, the assistant can act on.** A fresh profile has no
  sign-ins. Sign in there only to sites you want it to use as you, and keep your email, bank
  and saved payment methods out of it.
- **A brand-new profile is a stranger to websites.** Sites with heavy bot defences (OpenTable
  is one) can be slow or show checks to a profile with no history, whoever is driving it. Using
  the profile normally and signing in to those sites builds that history up.
- It only touches tabs it opened itself, in its own window.
- Addresses on your computer or home network are refused, both by the assistant before opening
  and by the extension, which also checks the address each page really came from.
- Buttons that buy, pay, book or cancel need your tap, and no model ever types into a password
  or card field. Signing in is done for it by the program (see "Signing in to your accounts");
  for a captcha or a card number it brings the tab forward and asks you to step in.
- It clicks and types by sending the page the same events a person's actions produce, which a
  small number of sites ignore.
- Pages built from custom components, including ones that keep their contents closed off, are
  read the way they are displayed, and things you would click that are not marked up as links
  or buttons are listed too.
- Content inside embedded frames (seat maps, booking widgets) is read in place and can be
  clicked and filled. Frames served from your home network are never read. Anything drawn as
  a picture or canvas, as some seat maps are, has no text to read; the assistant can take a
  screenshot of it but cannot click a particular spot.
- The extension only talks to the assistant on your own computer. The two share a pairing
  secret kept in the extension's folder, and neither ever sends it: each proves to the other
  that it holds it before anything is asked or done. Web pages cannot connect in the
  extension's place, and another program that takes the port learns nothing and can ask for
  nothing. After an update that changes the extension (its version is in `/status`), press
  reload on "Assistant bridge" at `chrome://extensions`; an old copy cannot connect.

To see why a particular site is not working, without spending anything on the model, stop the
assistant and run:

```bash
npm run browser-check -- https://www.opentable.com
```

It reports whether the extension connected, how long the page took to become readable, and the
first lines it read.

### 6. Other services (optional)

**Composio** (easiest, hundreds of services):

1. Create an account at https://composio.dev and copy an API key from its dashboard.
2. Put it in `.env` as `COMPOSIO_API_KEY=...` with no quotes or spaces, and restart.
3. In Telegram, send `/services`. It checks the key live and says "Key accepted" or tells you
   exactly what is wrong.
4. Send `/connect notion` (or slack, github, linear, todoist...). You get a sign-in link straight
   from the program. Open it and approve.
5. Send `/services` again. The service should be listed, and usable within a minute.

To connect Granola (meeting notes), send `/connect granola` and open the link.

You can also just ask the assistant to "connect notion"; the commands exist so you can set up and
check connections without going through the model. Composio's servers hold the sign-in tokens
for services connected this way.

**MCP servers** (open standard, credentials stay on your computer for local servers): copy
`mcp.example.json` to `mcp.json`, list your servers, and restart.

Either way, new actions are sorted automatically: reads run freely, changes ask first, and
anything that messages people or moves money asks every time.

### 7. Your Mac's own apps (optional)

On a Mac the assistant can use Contacts, Messages and Calendar directly, with nothing leaving
the computer except what the model reads.

| In `MAC_APPS` | What it adds | What macOS needs |
|---|---|---|
| `contacts` | Look people up by name, so "text Arun" finds the number | Full Disk Access for the terminal app |
| `messages` | Read and search iMessage and SMS, group texts included; send a text to one person or into an existing group | Full Disk Access to read; a one-time question to let it control Messages to send |
| `calendar` | Events from the Calendar app, iCloud included, with repeating events; add events | Full Disk Access to read; a one-time question to let it control Calendar to add an event |
| `mail` | Search and read the Mail app (iCloud and any other account added there); write drafts, send and reply from those accounts; mark mail read | Full Disk Access to read; a one-time question to let it control Mail to write, send or mark read |

```bash
npm run mac-setup
```

checks each one and prints how much it can see (counts only). Then list the ones you want in `.env`, for example
`MAC_APPS=contacts,messages,calendar`, and restart.

**Writing mail, from any account.** One set of actions covers the connected Gmail and the accounts
in the Mail app (iCloud and others). "Draft a reply to Dana's email in
iCloud" saves a draft in that account's Drafts, quoted and in the thread, and sends nothing;
"send it" sends. Sending is a red line: every message gets a card showing the account it leaves
from, everyone it goes to, the subject and the whole text, and then 20 seconds to cancel. A
draft needs no approval. A new message goes from the connected account unless you name another
(with none connected and several in Mail, it asks which); a reply always leaves from the account
the message arrived in. Plain text only, no attachments yet. The first time, macOS asks whether the terminal app
may control Mail: choose Allow (`npm run mac-setup mail` asks that question and checks the
answer; it is under System Settings > Privacy & Security > Automation afterwards).

**Marking mail read.** When a thread has been dealt with, the assistant can take the unread
mark off it: in Gmail through the connected service, and in the Mail app. That is all the
action can do. It asks the first time; "Always allow" stops it asking, except in a run that has
read outside content. Texts and WhatsApp are never marked read.

Sending a text is a red line: you get a card with the person's name, the number and the exact
words, every time. Texts and invitations other people wrote are outside content, like email.
Web tasks never get these tools.

**WhatsApp** works through an MCP server (step 6). With the open-source `whatsapp-mcp` server
installed, add it to `mcp.json`; its read actions run freely and every send asks first. Its
bridge program has to be running for new messages to arrive and for sends to go out; `npm start`
runs it for you.
