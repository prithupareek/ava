import fs from "node:fs";
import path from "node:path";
import { ownerLastWrote, turnsUnderWay } from "./agent";
import { config } from "./config";
import { get } from "./db";
import { jobsUnderWay } from "./jobs";
import { approvalsWaiting } from "./policy";
import { actionsInFlight } from "./tools";
import { callOwner } from "./tools/calls";

/**
 * Whether this is a bad moment to restart the assistant, and why. A restart drops whatever is in
 * the air: a reply being written, a card waiting for a tap (its buttons stop working), a call.
 * `npm run restart` reads this from a small file and waits, saying why, instead of cutting in.
 */
const RECENTLY = 2 * 60_000;

export function busyReasons(now = Date.now()): string[] {
  const why: string[] = [];
  if (turnsUnderWay() > 0) why.push("a reply is being worked on");
  const cards = approvalsWaiting();
  if (actionsInFlight()) why.push("something they approved is about to go out");
  if (cards) why.push(`${cards === 1 ? "an approval card is" : `${cards} approval cards are`} waiting for an answer`);
  if (callOwner.onTheLine()) why.push("a phone call is under way");
  if (ownerLastWrote() && now - ownerLastWrote() < RECENTLY) why.push("they wrote or spoke in the last two minutes");
  const tasks = Number(get("SELECT COUNT(*) AS n FROM workers WHERE status = 'running'")?.n ?? 0);
  if (tasks) why.push(`${tasks === 1 ? "a background task is" : `${tasks} background tasks are`} running`);
  const jobs = jobsUnderWay();
  if (jobs) why.push(`${jobs === 1 ? "a task they handed over is" : `${jobs} tasks they handed over are`} being worked on`);
  return why;
}

export const busyFile = () => path.join(config.dataDir, "busy.json");

/** Keep the file up to date: every two seconds, and it says when it was written, so a stale one is not believed. */
export function startBusyFile(): NodeJS.Timeout {
  const write = () => {
    try {
      const tmp = `${busyFile()}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ at: Date.now(), why: busyReasons() }), { mode: 0o600 });
      fs.renameSync(tmp, busyFile());
    } catch {
      // a restart that cannot read it goes ahead, as before
    }
  };
  write();
  const timer = setInterval(write, 2000);
  timer.unref?.();
  return timer;
}
