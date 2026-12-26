import { execFile } from "node:child_process";
import { createRequire } from "node:module";
import { calendarHelperBuilt } from "./tools/apple-calendar";
import { accountsTick } from "./accounts";
import { boardTick, startBoard, stopBoard } from "./board";
import { moveToTodosOnce } from "./todo";
import { joinDuplicatesOnce } from "./tools/open";
import fs from "node:fs";
import path from "node:path";
import { config, voiceEnabled } from "./config";
import { connectorReport } from "./connectors";
import { closeMcp } from "./connectors/mcp";
import { sendVoice, setCardMarker, setFileNotifier, setReminderAnnouncer, setNotifier, setPhotoNotifier, setProgressSink, setVoiceNotifier } from "./notify";
import { canLeaveNotes } from "./voicenote";
import { Delivery, recoverLostRuns, startScheduler } from "./scheduler";
import { recoverEvents } from "./inbox";
import { startTelegram } from "./telegram";
import { closeWarm } from "./llm";
import { startExtensionBridge, stopExtensionBridge } from "./tools/extension";
import { googleEnabled } from "./tools/google";
import { startVoice } from "./voice";
import { startLog } from "./log";
import { incident } from "./feedback";
import { startHealth } from "./health";
import { startWatches } from "./watch";
import { loadZone, setZoneAsker, zoneTick } from "./zone";
import { startJobs } from "./jobs";
import { recoverWorkers } from "./workers";
import { seedSkills } from "./tools/skills";
import { startProactive } from "./proactive";
import { startPhone, stopPhone } from "./phone";
import { announceFixes, keepPromptWarm } from "./agent";
import { startGranola } from "./granola";
import { notify } from "./notify";
import { busyFile, startBusyFile } from "./busy";

loadZone();
startLog();

// The release this is, as package.json has it: said at start-up, so a log always shows which code was running.
const version = String(createRequire(import.meta.url)("../package.json").version ?? "");
console.log(`${config.assistantName} ${version} starting. Timezone ${config.timezone}, model ${config.model} (web tasks: ${config.workerModel}).`);

// Keys live in .env; warn if other accounts on this computer can read it.
try {
  const envFile = path.join(config.root, ".env");
  if (process.platform !== "win32" && fs.statSync(envFile).mode & 0o077) console.warn(`[security] ${envFile} is readable by other users on this computer. Fix with: chmod 600 .env`);
} catch {
  // no .env file
}

if (config.useApiKey) console.log(`[model] USE_API_KEY is on: usage is billed per token to ANTHROPIC_API_KEY${process.env.ANTHROPIC_API_KEY ? "" : " (which is NOT set, so replies will fail)"}.`);
else console.log(`[model] running on the Claude subscription this computer is signed in to${process.env.ANTHROPIC_API_KEY ? " (the ANTHROPIC_API_KEY in .env is ignored)" : ""}. If replies fail with a sign-in error, run \`claude\` in a terminal and sign in.`);

if (process.platform === "darwin" && process.arch === "x64") {
  try {
    const { execFileSync } = await import("node:child_process");
    if (execFileSync("sysctl", ["-n", "hw.optional.arm64"]).toString().trim() === "1") console.warn("[speed] This is an Apple Silicon Mac but Node is the Intel build, so speech on calls runs under emulation, two to four times slower. Run: npm run native-setup");
  } catch {
    // not an Apple Silicon Mac
  }
}

const telegram = config.telegramToken ? startTelegram() : undefined;
if (telegram) {
  setNotifier(telegram.send);
  setPhotoNotifier(telegram.sendPhoto);
  if (canLeaveNotes()) setVoiceNotifier(telegram.sendVoiceNote);
  setFileNotifier(telegram.sendFile);
  setProgressSink(telegram.showProgress);
  setCardMarker(telegram.markCard);
  setReminderAnnouncer(telegram.announceReminder);
  setZoneAsker(telegram.askZone);
}
else console.log("[telegram] off: set TELEGRAM_BOT_TOKEN in .env. Without it there is no way to approve actions, so anything needing approval is refused.");

const voice = voiceEnabled() ? startVoice() : undefined;
if (voice) void voice.syncWebhook().catch((e) => console.error("[voice] could not update the Twilio webhook:", e.message));
if (voice && !config.voicePin) console.warn("[voice] VOICE_PIN is not set, so calls TO the assistant are refused (caller ID can be faked). Calls it places to you still work.");
if (!voice) console.log("[voice] off: needs PUBLIC_URL, TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, TWILIO_PHONE_NUMBER and OWNER_PHONE_NUMBER");

console.log(googleEnabled() ? "[google] Gmail and Calendar connected" : "[google] off: run `npm run google-auth`");
void connectorReport().then((r) => console.log(r.split("\n").map((l) => `[connectors] ${l}`).join("\n")));

startExtensionBridge();
// The page the owner types a password or a code into, reachable only from their own phone.
startPhone();
// Their board, on their own devices only.
startBoard();
console.log(`[browser] waiting for the Chrome extension to connect. If it never does, open the Chrome profile it is installed in, or load the "extension" folder at chrome://extensions.`);

const deliver: Delivery = {
  text: async (m, o) => (telegram ? telegram.send(m, o) : console.log(`[scheduled message]\n${m}`)),
  reminder: telegram ? telegram.sendReminder : undefined,
  call: voice?.call,
  voice: sendVoice,
};
// Before anything new is started: what was begun before a crash and never finished is picked up again (see inbox.ts).
recoverLostRuns();
// Once: a reminder and a to-do that were set for the same thing become one line on the list.
try {
  const joined = joinDuplicatesOnce();
  if (joined.length) console.log(`[list] joined what was kept twice: ${joined.join("; ")}`);
  // Once: to-dos became full records, with a due day, a project and steps.
  const moved = moveToTodosOnce();
  if (moved) console.log(`[list] ${moved}`);
} catch (e) {
  console.error("[list] could not join duplicates:", (e as Error).message);
}
startScheduler(deliver);
setTimeout(() => void recoverEvents().catch((e) => console.error("[inbox] could not pick up after the restart:", (e as Error).message)), 20_000);
console.log("[scheduler] running");
recoverWorkers();
// Tasks handed over go on where they were (see jobs.ts).
startJobs();
startWatches();
startHealth();
seedSkills();
startProactive();
startGranola((m) => void notify(m).catch(() => {}));
// Anything the engineer fixed since the last start: tell the owner once, when everything is up.
setTimeout(() => void announceFixes().catch((e) => console.error("[feedback] could not announce fixes:", (e as Error).message)), 15_000);

startBusyFile();
// The part that changes Calendar events is built once, in the background, when it is missing and this Mac has what is needed to build it.
if (process.platform === "darwin" && config.macApps.includes("calendar") && !calendarHelperBuilt()) {
  execFile("bin/calendar-helper", [], { timeout: 300_000 }, (err, out) => console.log(`[calendar] ${err ? `the calendar helper was not built: ${String(out || err.message).trim().split("\n").at(-1)}` : "built the calendar helper"}`));
}
// The accounts signed in on this Mac are looked for, not listed anywhere (see accounts.ts).
setTimeout(() => void accountsTick().catch((e) => console.error("[accounts]", (e as Error).message)), 20_000).unref();
setInterval(() => void accountsTick().catch((e) => console.error("[accounts]", (e as Error).message)), 5 * 60_000).unref();
// Who is waiting on the owner is read every so often in the daytime, so the board has it ready (see board.ts).
// Their phone may be in another time zone (see zone.ts).
setInterval(() => void zoneTick().catch((e) => console.error("[zone]", (e as Error).message)), 60_000).unref();
setInterval(() => void boardTick().catch(() => {}), 60_000).unref();
// See keepPromptWarm: one tiny request when nearly an hour has passed in the daytime with nothing asked.
if (config.keepWarmMinutes) setInterval(() => void keepPromptWarm().catch(() => {}), 60_000).unref();

const shutdown = async () => {
  fs.rmSync(busyFile(), { force: true });
  void telegram?.stop();
  voice?.server.close();
  stopExtensionBridge();
  stopPhone();
  stopBoard();
  closeWarm();
  await closeMcp();
  process.exit(0);
};
// One stray failure in the background must not take the assistant down with it.
process.on("unhandledRejection", (e) => {
  console.error("[unhandled]", e);
  incident("unhandled error", String((e as Error)?.message ?? e));
});
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
