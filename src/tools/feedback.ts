import { logFeedback } from "../feedback";
import { ToolDef, ToolError, requireString } from "./types";

export const feedbackTools: ToolDef[] = [
  {
    name: "log_feedback",
    description:
      "Write down a bug report or feature request about you, the assistant, for the engineer who maintains you. Use it when they say something like \"log a bug\", \"note this for the engineer\", \"feature request\", \"you should be able to...\", or tell you that something you did was wrong and should be fixed for next time. Their exact words are saved automatically; give a one-line summary of the problem or the wish, including what you were doing when it happened. Then reply with a few words (\"Logged.\") and carry on; do not apologise at length or promise it will be fixed.",
    risk: "safe",
    input_schema: {
      type: "object",
      properties: {
        kind: { type: "string", enum: ["bug", "idea"], description: "bug: something worked badly. idea: something they wish you could do." },
        summary: { type: "string", description: "One or two plain sentences: what went wrong or what is wanted, and the situation." },
      },
      required: ["kind", "summary"],
    },
    run(input, ctx) {
      if (input.kind !== "bug" && input.kind !== "idea") throw new ToolError('"kind" must be "bug" or "idea".');
      const id = logFeedback(input.kind, requireString(input, "summary"), { said: ctx.ownerWords, channel: ctx.channel, turn: ctx.turn, outside: ctx.tainted });
      return `Logged as ${input.kind} [${id}].`;
    },
  },
];
