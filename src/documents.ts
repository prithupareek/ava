import fs from "node:fs";
import path from "node:path";
import { config, formatTime } from "./config";
import { all, get, run } from "./db";
import { publishPage } from "./llm";

/**
 * Documents: anything too long to read comfortably as a text (a note, research results, an
 * itinerary) is laid out as a page and published privately to the owner's own claude.ai
 * account, and the owner gets the link.
 *
 * The page is built here, in code, from the text the assistant wrote. Everything in that text
 * is escaped, and the page loads nothing from anywhere: no images, scripts or fonts. So text
 * that came from outside cannot make the page fetch an address when the owner opens it.
 */

const dir = path.join(config.dataDir, "documents");

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/**
 * Where a link really goes, in plain text beside it, whenever its label is not that address
 * itself: a link that reads "your bank" or "paypal.com" cannot hide that it leads somewhere else.
 */
export function goesTo(label: string, url: string): string {
  const bare = (t: string) => t.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/^mailto:/, "").replace(/^www\./, "").replace(/\/+$/, "");
  let host: string;
  try {
    const u = new URL(url);
    host = u.protocol === "mailto:" ? decodeURIComponent(u.pathname).toLowerCase() : u.hostname.replace(/^www\./, "");
  } catch {
    host = url;
  }
  return bare(label) === bare(url) || bare(label) === host ? "" : ` (${esc(host.slice(0, 120))})`;
}

/** Bold, italics, code, links and struck-through text inside one line. */
function inline(raw: string): string {
  const kept: string[] = [];
  const keep = (html: string) => `\u0000${kept.push(html) - 1}\u0000`;
  let s = raw
    .replace(/`([^`\n]+)`/g, (_, code: string) => keep(`<code>${esc(code)}</code>`))
    .replace(/\[([^\]\n]+)\]\(((?:https?:\/\/|mailto:)[^)\s]+)\)/g, (_, label: string, url: string) => keep(`<a href="${esc(url)}" rel="noopener noreferrer">${esc(label)}</a>${goesTo(label, url)}`))
    .replace(/https?:\/\/[^\s<>()]+[^\s<>().,!?;:'"]/g, (url) => keep(`<a href="${esc(url)}" rel="noopener noreferrer">${esc(url)}</a>`));
  s = esc(s)
    .replace(/(\*\*|__)(?=\S)(.+?\S)\1/g, "<strong>$2</strong>")
    .replace(/(^|[\s(])\*(?=\S)([^*]*?\S)\*(?=[\s).,!?:;]|$)/g, "$1<em>$2</em>")
    .replace(/(^|[\s(])_(?=\S)([^_]*?\S)_(?=[\s).,!?:;]|$)/g, "$1<em>$2</em>")
    .replace(/~~(?=\S)(.+?\S)~~/g, "<s>$1</s>");
  return s.replace(/\u0000(\d+)\u0000/g, (_, i: string) => kept[Number(i)]);
}

const cells = (row: string) => row.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((c) => c.trim());
const isDivider = (line: string) => /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(line) && line.includes("-");
const ITEM = /^(\s*)([-*+•]|\d+[.)])\s+(.*)$/;
const startsBlock = (line: string) => /^\s*(#{1,6}\s|```|>|([-*_])(\s*\2){2,}\s*$)/.test(line) || ITEM.test(line);

/** A list, with items indented further than their parent nested inside it. */
function list(lines: string[], start: number): { html: string; next: number } {
  const first = lines[start].match(ITEM)!;
  const indent = first[1].length;
  const ordered = /\d/.test(first[2]);
  const items: string[] = [];
  let i = start;
  while (i < lines.length) {
    const m = lines[i].match(ITEM);
    if (!m || m[1].length < indent) break;
    if (m[1].length > indent) {
      const inner = list(lines, i);
      if (items.length) items[items.length - 1] += inner.html;
      else items.push(inner.html);
      i = inner.next;
      continue;
    }
    const box = m[3].match(/^\[([ xX])\]\s+(.*)$/);
    items.push(box ? `<span class="box${box[1] === " " ? "" : " done"}">${box[1] === " " ? "" : "✓"}</span>${inline(box[2])}` : inline(m[3]));
    i++;
    // A wrapped line belongs to the item above it.
    while (i < lines.length && lines[i].trim() && !startsBlock(lines[i]) && /^\s+/.test(lines[i])) items[items.length - 1] += ` ${inline(lines[i++].trim())}`;
  }
  const tag = ordered ? "ol" : "ul";
  return { html: `<${tag}>${items.map((it) => `<li>${it}</li>`).join("")}</${tag}>`, next: i };
}

/** The assistant's text (light markdown) as HTML. Anything that is not recognised stays as plain text. */
export function asHtml(text: string): string {
  return toHtml(text);
}
function toHtml(text: string): string {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const out: string[] = [];
  for (let i = 0; i < lines.length; ) {
    const line = lines[i];
    if (!line.trim()) {
      i++;
      continue;
    }
    if (/^\s*```/.test(line)) {
      const body: string[] = [];
      for (i++; i < lines.length && !/^\s*```/.test(lines[i]); i++) body.push(lines[i]);
      i++;
      out.push(`<pre><code>${esc(body.join("\n"))}</code></pre>`);
      continue;
    }
    const heading = line.match(/^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/);
    if (heading) {
      // The page title is the only top-level heading; headings in the text start one level down.
      const level = Math.min(heading[1].length + 1, 4);
      out.push(`<h${level}>${inline(heading[2])}</h${level}>`);
      i++;
      continue;
    }
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) {
      out.push("<hr>");
      i++;
      continue;
    }
    if (/^\s*>/.test(line)) {
      const body: string[] = [];
      for (; i < lines.length && /^\s*>/.test(lines[i]); i++) body.push(lines[i].replace(/^\s*>\s?/, ""));
      out.push(`<blockquote>${toHtml(body.join("\n"))}</blockquote>`);
      continue;
    }
    if (line.includes("|") && i + 1 < lines.length && isDivider(lines[i + 1])) {
      const head = cells(line);
      const rows: string[][] = [];
      for (i += 2; i < lines.length && lines[i].includes("|") && lines[i].trim(); i++) rows.push(cells(lines[i]));
      out.push(
        `<div class="table"><table><thead><tr>${head.map((c) => `<th>${inline(c)}</th>`).join("")}</tr></thead><tbody>${rows
          .map((r) => `<tr>${head.map((_, c) => `<td>${inline(r[c] ?? "")}</td>`).join("")}</tr>`)
          .join("")}</tbody></table></div>`,
      );
      continue;
    }
    if (ITEM.test(line)) {
      const l = list(lines, i);
      out.push(l.html);
      i = l.next;
      continue;
    }
    const para: string[] = [];
    for (; i < lines.length && lines[i].trim() && !(para.length && startsBlock(lines[i])); i++) para.push(inline(lines[i].trim()));
    out.push(`<p>${para.join("<br>")}</p>`);
  }
  return out.join("\n");
}

// One look for every page the assistant sends, shared with the board: a clear sans face for
// reading, a display face for headings, cool neutrals, and one blue for links and ticks.
const FONTS = `<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600&family=Space+Grotesk:wght@500;600&family=JetBrains+Mono:wght@400&display=swap">`;
const STYLE = `
:root{--bg:#f6f7f9;--surface:#ffffff;--fg:#1b2230;--muted:#606b7b;--line:#e1e5eb;--soft:#eceff4;--accent:#2c5fd6;--display:"Space Grotesk",system-ui,sans-serif;--body:"Inter",system-ui,-apple-system,"Segoe UI",sans-serif;--mono:"JetBrains Mono",ui-monospace,SFMono-Regular,Menlo,monospace}
@media (prefers-color-scheme: dark){:root:not([data-theme="light"]){--bg:#11141a;--surface:#191d25;--fg:#e7eaf0;--muted:#98a2b2;--line:#2a303b;--soft:#1f242d;--accent:#8fb0ff;color-scheme:dark}}
:root[data-theme="dark"]{--bg:#11141a;--surface:#191d25;--fg:#e7eaf0;--muted:#98a2b2;--line:#2a303b;--soft:#1f242d;--accent:#8fb0ff;color-scheme:dark}
*{box-sizing:border-box}
html{-webkit-text-size-adjust:100%}
body{background:var(--bg);color:var(--fg);font:16.5px/1.6 var(--body)}
main{max-width:42rem;margin:0 auto;padding-block:2rem 4.5rem;padding-left:max(16px,env(safe-area-inset-left,0px));padding-right:max(16px,env(safe-area-inset-right,0px))}
header{margin-bottom:1.6rem;padding-bottom:1rem;border-bottom:2px solid var(--fg)}
h1,h2,h3{font-family:var(--display);text-wrap:balance}
h1{font-size:1.8rem;line-height:1.15;margin:0 0 .4rem}
.when{color:var(--muted);font-size:.82rem;margin:0}
h2{font-size:1.25rem;line-height:1.25;margin:2.2em 0 .5em}
h3{font-size:1.05rem;margin:1.8em 0 .4em}
h4{font-size:.76rem;text-transform:uppercase;letter-spacing:.07em;color:var(--muted);margin:1.6em 0 .4em}
p{margin:0 0 1em}
a{color:var(--accent);text-underline-offset:2px;overflow-wrap:anywhere}
ul,ol{margin:0 0 1em;padding-left:1.4em}
li{margin:.25em 0}
li>ul,li>ol{margin:.25em 0 0}
.box{display:inline-block;width:1em;height:1em;margin-right:.5em;border:1.5px solid var(--muted);border-radius:50%;vertical-align:-.12em;font:700 .8em/1 var(--body);text-align:center;color:var(--surface)}
.box.done{background:var(--accent);border-color:var(--accent)}
li:has(>.box){list-style:none;margin-left:-1.4em}
li:has(>.box)>ul,li:has(>.box)>ol{margin-left:1.5em}
code{font:.85em var(--mono);background:var(--soft);padding:.1em .35em;border-radius:4px}
pre{background:var(--soft);padding:14px;border-radius:8px;overflow-x:auto;margin:0 0 1em}
pre code{background:none;padding:0}
blockquote{margin:0 0 1em;padding:.1em 0 .1em 14px;border-left:3px solid var(--accent);color:var(--muted)}
blockquote>:last-child{margin-bottom:0}
hr{border:0;border-top:1px solid var(--line);margin:2em 0}
.table{overflow-x:auto;margin:0 0 1.2em;background:var(--surface);border:1px solid var(--line);border-radius:10px;padding:2px 14px}
table{border-collapse:collapse;width:max-content;min-width:100%;font-size:.92rem;font-variant-numeric:tabular-nums}
th,td{max-width:20rem;text-align:left;padding:9px 14px 9px 0;border-bottom:1px solid var(--line);vertical-align:top}
tr:last-child td{border-bottom:0}
th{font-size:.72rem;text-transform:uppercase;letter-spacing:.06em;color:var(--muted);font-weight:600;white-space:nowrap}
`.trim();

/** A whole page: the title, when it was written, and the text. */
export function renderPage(title: string, body: string): string {
  const name = title.replace(/\s+/g, " ").trim().slice(0, 80) || "Document";
  return `<title>${esc(name)}</title>\n<meta name="claude:viewport-fit-sides" content="cover">\n${FONTS}\n<style>${STYLE}</style>\n<main>\n<header><h1>${esc(name)}</h1><p class="when">${esc(config.assistantName)} · ${esc(formatTime())}</p></header>\n${toHtml(body)}\n</main>\n`;
}

/** Only one page is published at a time, so two updates to the same document cannot cross. */
let queue: Promise<unknown> = Promise.resolve();

/**
 * Publish a document and return its link. With a key (a note's, say) or the link of a document
 * sent earlier, that page is updated where it is and the link stays the same.
 */
export function sendDocument(doc: { title: string; body: string; key?: string; replaces?: string; outside?: boolean }): Promise<{ url: string; updated: boolean }> {
  const job = queue.then(async () => {
    const existing = doc.key ? get("SELECT id, url FROM documents WHERE key = ?", doc.key) : doc.replaces ? get("SELECT id, url FROM documents WHERE url = ?", doc.replaces.trim()) : undefined;
    if (doc.replaces && !existing) throw new Error("That link is not a document sent earlier, so there is nothing to update. Leave it out to send a new one.");
    const now = Date.now();
    const id = existing ? Number(existing.id) : Number(run("INSERT INTO documents (key, title, url, updated_at) VALUES (?, ?, NULL, ?)", doc.key ?? null, doc.title, now).lastInsertRowid);
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${id}.html`);
    fs.writeFileSync(file, renderPage(doc.title, doc.body), { mode: 0o600 });
    try {
      const url = await publishPage(file, existing?.url ?? undefined);
      // The words are kept beside the link: the finished page alone cannot be read back.
      // The mark that a page was written with outside text in view is never taken off by a later version of it.
      run("UPDATE documents SET title = ?, url = ?, updated_at = ?, body = ?, outside = MAX(COALESCE(outside, 0), ?) WHERE id = ?", doc.title, url, now, doc.body.slice(0, 200_000), doc.outside ? 1 : 0, id);
      return { url, updated: Boolean(existing?.url) };
    } catch (e) {
      if (!existing) run("DELETE FROM documents WHERE id = ?", id);
      throw e;
    }
  });
  queue = job.catch(() => {});
  return job;
}

// ---- pages that keep up with what they show ------------------------------------------------

/** A list as a document: open items as boxes to tick, finished ones below. */
export function listBody(list: string): string {
  const rows = all("SELECT text, done FROM list_items WHERE list = ? AND done < 2 ORDER BY done, id", list);
  if (!rows.length) return "Nothing on this list.";
  const open = rows.filter((r) => !r.done);
  const done = rows.filter((r) => r.done);
  return [open.length ? open.map((r) => `- [ ] ${r.text}`).join("\n") : "Everything is done.", done.length ? `## Done\n\n${done.map((r) => `- [x] ${r.text}`).join("\n")}` : ""].filter(Boolean).join("\n\n");
}

const pendingRefresh = new Map<string, NodeJS.Timeout>();

/**
 * A list or note changed. If it has a page, publish the page again shortly (a burst of changes
 * becomes one update), so the link they already have always shows the current state.
 */
export function refreshPage(key: string, delayMs = 20_000): void {
  if (!get("SELECT 1 AS x FROM documents WHERE key = ? AND url IS NOT NULL", key)) return;
  clearTimeout(pendingRefresh.get(key));
  const timer = setTimeout(() => {
    pendingRefresh.delete(key);
    const doc = get("SELECT title FROM documents WHERE key = ?", key);
    if (!doc) return;
    let body: string | undefined;
    if (key.startsWith("list:")) body = listBody(key.slice(5));
    else if (key.startsWith("note:")) body = get("SELECT body FROM notes WHERE id = ?", Number(key.slice(5)))?.body;
    else if (key.startsWith("project:")) body = projectPage?.(Number(key.slice(8)));
    if (body === undefined) return;
    void sendDocument({ title: doc.title, body, key }).catch((e) => console.error(`[documents] could not refresh the page for ${key}:`, (e as Error).message));
  }, delayMs);
  timer.unref();
  pendingRefresh.set(key, timer);
}

/** Set by the projects module, which knows how a project is laid out as a page. */
let projectPage: ((id: number) => string | undefined) | undefined;
export const setProjectPage = (fn: typeof projectPage) => void (projectPage = fn);
