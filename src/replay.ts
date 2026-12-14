// Try today's assistant on moments from the real conversation, without doing anything.
//
//   npm run replay                 list recent moments worth trying: turns the owner corrected
//                                  straight afterwards, and ones they logged as bugs
//   npm run replay -- 412 438      run those turns again as a dry run and show old against new
//
// Look-ups run for real; anything that would change, send or save something is only noted.
// Nothing is stored. Each turn replayed is one request on the Claude subscription.
import { dryRun } from "./agent";
import { formatTime } from "./config";
import { all } from "./db";
import { closeMcp } from "./connectors/mcp";
import { closeWarm } from "./llm";

const CORRECTION = /^(no[,. ]|nope|that'?s not|not what|i meant|i said|wrong|why (did|do|are|aren't|didn't) you|you (didn't|did not|aren't|weren't|should|keep)|stop |wait[,. ]|actually[,. ]|this is not|try again)/i;
const words = (content: string) => {
  try {
    const c = JSON.parse(content);
    return typeof c === "string" ? c.replace(/^\[[^\]]*\]\n/, "").replace(/^\[[^\]]*\]\n/, "").trim() : "";
  } catch {
    return "";
  }
};

const ids = process.argv.slice(2).map(Number).filter(Number.isInteger);
if (!ids.length) {
  const rows = all("SELECT turn, content, created_at FROM messages WHERE role = 'user' AND content LIKE '%| via %' ORDER BY id DESC LIMIT 600").reverse();
  const real = rows.filter((r) => /\| via (telegram|voice|cli)\]/.test(r.content));
  const picks: string[] = [];
  for (let i = 1; i < real.length; i++) {
    const said = words(real[i].content);
    if (CORRECTION.test(said)) picks.push(`${String(real[i - 1].turn).padStart(5)}  ${formatTime(real[i - 1].created_at)}\n         they said: ${words(real[i - 1].content).slice(0, 110)}\n         and then:  ${said.slice(0, 110)}`);
  }
  console.log(`Turns the owner corrected straight afterwards (replay the turn number on the left):\n\n${picks.slice(-25).join("\n\n") || "none found"}`);
  const logged = all("SELECT turn, kind, text FROM feedback WHERE status = 'open' AND turn IS NOT NULL ORDER BY id");
  if (logged.length) console.log(`\nLogged by the owner:\n${logged.map((f) => `${String(f.turn).padStart(5)}  ${f.kind}: ${f.text}`).join("\n")}`);
  console.log("\nRun: npm run replay -- <turn> [<turn> ...]");
} else {
  for (const id of ids) {
    try {
      const r = await dryRun(id);
      console.log(`\n===== turn ${id} =====\nThey said:\n${r.said}\n\nIt replied then:\n${r.before}\n\nIt replies now:\n${r.now}\n\nTools it used now:\n${r.tools.map((t) => `- ${t}`).join("\n") || "(none)"}`);
    } catch (e) {
      console.error(`turn ${id}: ${(e as Error).message}`);
    }
  }
}
closeWarm();
await closeMcp().catch(() => {});
process.exit(0);
