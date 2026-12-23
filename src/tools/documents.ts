import { listName } from "../todo";
import { formatTime } from "../config";
import { all, get } from "../db";
import { listBody, sendDocument } from "../documents";
import { notify } from "../notify";
import { plainText } from "../text";
import { projectBody } from "./life";
import { ToolDef, ToolError, requireString } from "./types";

export const documentTools: ToolDef[] = [
  {
    name: "send_document",
    description:
      "Send them something to read as a properly laid-out page, in place of a long message. Use it when what you have to give them will not fit in a few short lines: a note or list they asked to see, research results, a comparison of options, an itinerary, a plan, a draft. Also whenever they ask for something \"as a document\" or \"as a page\". The page is private to them and its link is texted to them automatically, so do not repeat the link; reply with one short line saying what you sent and the headline (your pick, the total, the answer). Write the content as a finished document, not a chat reply: here, and only here, use markdown (## headings, bullet and numbered lists, tables for comparisons, **bold** sparingly, [links](https://...)). No title line at the top; the title goes in its own field. To send a saved note as it is, pass note_id and leave content out; to send a list, pass list. A note or list sent this way keeps one link, and its page updates by itself whenever the note or list changes, so it works as a living page (a to-do list, a tracker of people and their status). To change a document you sent earlier, pass its link as replaces and the full new content; the link stays the same.",
    // Goes only to the owner, like a reply.
    risk: "safe",
    input_schema: {
      type: "object",
      properties: {
        title: { type: "string", description: "A short name for the page, a few words. Not needed with note_id." },
        content: { type: "string", description: "The whole document, in markdown." },
        note_id: { type: "integer", description: "Send this saved note instead of content." },
        list: { type: "string", description: "Send this list (its name) as a page of tick-boxes instead of content. The page keeps up with the list as it changes." },
        project_id: { type: "integer", description: "Send this project (goal, state, next step, log) as a page instead of content. The page keeps up with the project." },
        replaces: { type: "string", description: "The link of a document sent earlier, to update it in place." },
      },
    },
    async run(input, ctx) {
      let title: string;
      let body: string;
      let key: string | undefined;
      if (input.note_id != null) {
        const note = get("SELECT id, title, body, outside FROM notes WHERE id = ?", Number(input.note_id));
        if (!note) throw new ToolError(`No note with id ${input.note_id}.`);
        if (note.outside) ctx.outputIsOutside = true;
        title = typeof input.title === "string" && input.title.trim() ? input.title.trim() : note.title;
        body = note.body;
        key = `note:${note.id}`;
      } else if (input.project_id != null) {
        const p = get("SELECT name, outside FROM projects WHERE id = ?", Number(input.project_id));
        if (!p) throw new ToolError(`No project with id ${input.project_id}.`);
        if (p.outside) ctx.outputIsOutside = true;
        title = p.name;
        body = projectBody(Number(input.project_id))!;
        key = `project:${Number(input.project_id)}`;
      } else if (typeof input.list === "string" && input.list.trim()) {
        const list = listName(input.list);
        if (!get("SELECT 1 AS x FROM list_items WHERE list = ?", list)) throw new ToolError(`There is no list called "${list}".`);
        title = typeof input.title === "string" && input.title.trim() ? input.title.trim() : `${list[0].toUpperCase()}${list.slice(1)} list`;
        body = listBody(list);
        key = `list:${list}`;
      } else {
        title = requireString(input, "title");
        body = requireString(input, "content");
      }
      // A few lines are a message, not a page: a number, an address, a short list go straight into the chat, where they can be read and copied at once.
      const replaces = typeof input.replaces === "string" && input.replaces.trim();
      const lines = body.trim().split("\n").filter((l) => l.trim());
      if (!key && !replaces && body.trim().length <= 400 && lines.length <= 8 && !/^\s*\|.*\|\s*$/m.test(body) && !/^#{1,6}\s/m.test(body)) {
        const plain = plainText(body.trim());
        await notify(/^[\s\S]{0,60}$/.test(title) && !plain.toLowerCase().startsWith(title.toLowerCase()) ? `${title}\n${plain}` : plain);
        return "Sent to them as a plain message in the chat (it was only a few lines, so no page was made). Do not repeat it. Reply with one short line.";
      }
      let sent: { url: string; updated: boolean };
      try {
        sent = await sendDocument({ title, body, key, replaces: replaces ? String(input.replaces) : undefined, outside: Boolean(ctx.tainted || ctx.outputIsOutside) });
      } catch (e) {
        throw new ToolError(`Could not send the document: ${(e as Error).message}. Give them the short version as a normal reply and tell them the page did not go through.`);
      }
      await notify(`${title}${sent.updated ? " (updated)" : ""}\n${sent.url}`);
      return `${sent.updated ? "Updated; the link is the same as before and was texted to them again" : "Sent; the link was texted to them"}: ${sent.url}\nDo not repeat the link. Reply with one short line.`;
    },
  },
  {
    name: "sent_pages",
    // A page's words were written with whatever was in view at the time, and its list or note may hold what others wrote: read back, it is outside content, always.
    untrustedOutput: true,
    description:
      "The pages you have sent them with send_document: the last ten with their titles, links and dates, or one in full by its number. Use it when they ask for a link again, when they ask you to read back or change something you sent as a page, or when you need its exact words: never retype a page from memory. A page sent before this was kept has its link but not its words.",
    risk: "safe",
    input_schema: { type: "object", properties: { id: { type: "integer", description: "A page's number from the list, to get its words in full." } } },
    run(input, ctx) {
      if (input?.id != null) {
        const d = get("SELECT id, title, url, updated_at, body, outside FROM documents WHERE id = ?", Number(input.id));
        if (!d) throw new ToolError(`No page with number ${input.id}. Call sent_pages with no number for the list.`);
        // Words written with someone else's text in view are outside content when they are read back.
        if (d.outside) ctx.outputIsOutside = true;
        const body = String(d.body ?? "");
        return `Page [${d.id}] "${d.title}", last sent ${formatTime(Number(d.updated_at))}\nLink: ${d.url ?? "(it was never published)"}\n\n${body ? `${body.slice(0, 30_000)}${body.length > 30_000 ? "\n[cut; the page is longer]" : ""}` : "(Its words were not kept: it was sent before pages were kept. The link still works.)"}`;
      }
      const rows = all("SELECT id, title, url, updated_at, outside, body IS NOT NULL AS kept FROM documents WHERE url IS NOT NULL ORDER BY updated_at DESC LIMIT 10");
      if (!rows.length) return "No page has been sent yet.";
      if (rows.some((d) => d.outside)) ctx.outputIsOutside = true;
      return `The last ${rows.length === 1 ? "page" : `${rows.length} pages`} sent, newest first. Give a number to read one in full.\n${rows.map((d) => `[${d.id}] ${String(d.title).replace(/\s+/g, " ").slice(0, 120)} | ${formatTime(Number(d.updated_at))} | ${d.url}${d.kept ? "" : " | words not kept"}`).join("\n")}`;
    },
  },
];
