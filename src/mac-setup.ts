// Checks what the assistant can reach on this Mac. Prints counts only, never the contents.
//   npm run mac-setup
//   npm run mac-setup mail    also asks the Mail app one harmless question (how many accounts it
//                             has), which is what makes macOS ask, once, whether the assistant may
//                             control Mail. Writing drafts, sending and marking read need that.
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { config } from "./config";
import { calendarEvents, calendarNames, loadContacts, macPaths, macTools, openReadOnly } from "./tools/mac";

if (process.platform !== "darwin") {
  console.log("This only applies on a Mac.");
  process.exit(0);
}
const ctx = { channel: "cli", unattended: false, turn: 0, agent: "main", label: "setup", tainted: false } as const;
const tool = (name: string) => macTools.find((t) => t.name === name)!;
const attempt = async (what: string, job: () => Promise<string> | string) => {
  try {
    console.log(`OK    ${what}: ${await job()}`);
  } catch (e) {
    console.log(`NO    ${what}: ${(e as Error).message}`);
  }
};

console.log(`MAC_APPS in .env is ${config.macApps.length ? `"${config.macApps.join(",")}"` : "not set, so none of these are switched on yet"}.\n`);
await attempt("Contacts", () => `${loadContacts().list.length} people`);
await attempt("Messages", async () => `${String(await tool("texts_recent").run({ limit: 20 }, ctx)).split("\n").length} recent lines readable`);
await attempt("Calendar", () => {
  const week = calendarEvents(Date.now(), Date.now() + 7 * 86_400_000).length;
  return `${calendarNames().length} calendars, ${week} events in the next 7 days`;
});
await attempt("Mail (reading)", () => {
  const version = fs.readdirSync(macPaths.mail).filter((d) => /^V\d+$/.test(d)).sort((a, b) => Number(b.slice(1)) - Number(a.slice(1)))[0];
  if (!version) throw new Error("the Mail app has no mail on this Mac");
  const db = openReadOnly(path.join(macPaths.mail, version, "MailData", "Envelope Index"));
  try {
    return `${Number((db.prepare("SELECT COUNT(*) AS n FROM messages WHERE deleted = 0").get() as any)?.n ?? 0)} messages in its index`;
  } finally {
    db.close();
  }
});
if (process.argv.includes("mail")) {
  // The mildest thing that can be asked of the Mail app. It changes nothing and reads no mail.
  await attempt("Mail (drafts, sending, marking read)", () =>
    new Promise<string>((resolve, reject) => {
      execFile("/usr/bin/osascript", ["-e", 'tell application "Mail" to count of accounts'], { timeout: 120_000 }, (err, stdout, stderr) => {
        if (!err) return resolve(`allowed; the Mail app has ${stdout.trim()} account${stdout.trim() === "1" ? "" : "s"}`);
        reject(new Error(/-1743|not authori[sz]ed|not allowed/i.test(String(stderr)) ? "macOS has not allowed it. Switch on Mail under this terminal app in System Settings > Privacy & Security > Automation, then run this again." : err.killed ? "no answer in two minutes. If a question is showing on the screen, choose Allow, then run this again." : String(stderr || err.message).trim().split("\n").at(-1)!.slice(0, 200)));
      });
    }),
  );
} else {
  console.log(`--    Mail (drafts, sending, marking read): not checked. Run "npm run mac-setup mail" to check it: the first time, macOS asks whether this terminal app may control Mail; choose Allow.`);
}
console.log(`
Sending a text, adding a calendar event, or writing in the Mail app asks for its own permission (to control that app) the first time one is approved.
If a line above says NO, give the terminal app Full Disk Access in System Settings > Privacy & Security.
To switch these on, put this in .env and restart the assistant:  MAC_APPS=contacts,messages,calendar,mail`);
process.exit(0);
