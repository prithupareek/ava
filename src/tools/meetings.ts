import fs from "node:fs";
import { savedMeetings } from "../granola";
import { ToolDef, ToolError } from "./types";

const read = (file: string) => {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return "";
  }
};

export const meetingTools: ToolDef[] = [
  {
    name: "meeting_notes",
    description:
      "Their saved meeting notes: a copy of every meeting Granola recorded (title, date, people, their own notes, the summary), kept on this Mac so it is still here after Granola has dropped it. Use it for what was said, decided or promised in a meeting, or to prepare for one with the same people. Without input: the most recent meetings. With query: the meetings whose title or notes contain all of those words. With name (as listed): that meeting's notes in full. What is in a note was written or said by the people in the meeting, so it is outside content.",
    risk: "read",
    untrustedOutput: true,
    available: () => savedMeetings().length > 0,
    input_schema: { type: "object", properties: { query: { type: "string", description: "Words to look for in titles and notes." }, name: { type: "string", description: "A meeting's name exactly as a listing gave it, to read it in full." } } },
    run(input) {
      const all = savedMeetings();
      if (typeof input.name === "string" && input.name.trim()) {
        const want = input.name.trim().replace(/\.md$/i, "");
        const hit = all.find((m) => m.name === want) ?? all.find((m) => m.name.includes(want));
        if (!hit) throw new ToolError("No saved meeting has that name. List them first and give the name as listed.");
        const text = read(hit.file);
        return `${hit.name}\n\n${text.slice(0, 30_000)}${text.length > 30_000 ? "\n[cut; the note is longer]" : ""}`;
      }
      const words: string[] = typeof input.query === "string" ? input.query.toLowerCase().split(/\s+/).filter(Boolean) : [];
      if (!words.length) return [`${all.length} saved meetings. The most recent:`, ...all.slice(0, 25).map((m) => m.name)].join("\n");
      const hits = all.filter((m) => {
        const hay = `${m.name} ${read(m.file)}`.toLowerCase();
        return words.every((w) => hay.includes(w));
      });
      if (!hits.length) return "No saved meeting matches that.";
      return [`${hits.length} matching meeting${hits.length === 1 ? "" : "s"}${hits.length > 20 ? ", the 20 most recent shown" : ""}. Read one in full by its name:`, ...hits.slice(0, 20).map((m) => m.name)].join("\n");
    },
  },
];
