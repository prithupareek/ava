// Chat with the assistant in the terminal. Same brain, memory, tools and permission rules as
// Telegram; handy for trying things before the bot is set up. Scheduled tasks only fire under
// `npm start`.
import readline from "node:readline/promises";
import { runTurn } from "./agent";
import { config } from "./config";
import { answerApproval, setApprover } from "./policy";

const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
rl.on("close", () => process.exit(0));

// Approvals are asked right here in the terminal.
// One question at a time: the chat prompt waits while an approval question is open.
let approving: Promise<void> = Promise.resolve();
setApprover((req) => {
  approving = approving.then(() => ask(req));
});
const ask = async (req: Parameters<NonNullable<Parameters<typeof setApprover>[0]>>[0]) => {
  const a = (await rl.question(`\n--- ${req.text}\n--- ${req.labels ? `${req.labels.yes}?` : "Approve?"} [y = yes${req.canAlways ? ", a = always" : ""}, anything else = no] `)).trim().toLowerCase();
  answerApproval(req.id, a === "y" ? "approve" : a === "a" && req.canAlways ? "always" : "deny");
};

console.log(`Chatting with ${config.assistantName}. Ctrl+C to quit.\n`);
for (;;) {
  await approving;
  const line = (await rl.question("you> ")).trim();
  if (!line) continue;
  console.log(`\n${await runTurn({ channel: "cli", content: line })}\n`);
}
