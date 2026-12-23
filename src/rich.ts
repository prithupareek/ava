/**
 * What somebody wrote, with its formatting, as a small tree the board's page can build element
 * by element. An email is a stranger's web page: none of its markup is ever passed on. It is
 * read here, what it says is kept with the few kinds of formatting listed below, and the rest
 * (scripts, styles, forms, hidden text, pictures fetched from elsewhere, which tell the sender
 * that and where a mail was opened) is left behind.
 */
export type Rich = string | [tag: "p" | "b" | "i" | "u" | "s" | "code" | "h" | "li" | "quote" | "hr", children: Rich[]] | [tag: "a", children: Rich[], href: string, goes: string] | [tag: "img", id: string];

const INLINE: Record<string, "b" | "i" | "u" | "s" | "code"> = { b: "b", strong: "b", i: "i", em: "i", cite: "i", u: "u", ins: "u", s: "s", strike: "s", del: "s", code: "code", kbd: "code", samp: "code", tt: "code" };
const BLOCK: Record<string, "p" | "h" | "li" | "quote"> = { p: "p", div: "p", section: "p", article: "p", header: "p", footer: "p", center: "p", address: "p", table: "p", tbody: "p", thead: "p", tr: "p", ul: "p", ol: "p", dl: "p", dt: "p", dd: "p", pre: "p", figure: "p", figcaption: "p", h1: "h", h2: "h", h3: "h", h4: "h", h5: "h", h6: "h", li: "li", blockquote: "quote" };
const VOID = new Set(["br", "img", "hr", "meta", "link", "input", "area", "base", "col", "embed", "source", "track", "wbr"]);
/** Never shown, with everything inside. */
const DROPPED = new Set(["script", "style", "head", "title", "noscript", "template", "svg", "math", "object", "iframe", "select", "textarea", "button", "form", "audio", "video", "canvas"]);
const NAMED: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", ndash: "\u2013", mdash: "\u2014", hellip: "\u2026", lsquo: "\u2018", rsquo: "\u2019", ldquo: "\u201c", rdquo: "\u201d", bull: "\u2022", middot: "\u00b7", copy: "\u00a9", reg: "\u00ae", trade: "\u2122", euro: "\u20ac", pound: "\u00a3", deg: "\u00b0", eacute: "\u00e9", egrave: "\u00e8", uuml: "\u00fc", ouml: "\u00f6", auml: "\u00e4", ntilde: "\u00f1", ccedil: "\u00e7", times: "\u00d7", rarr: "\u2192", zwnj: "", zwj: "\u200d", shy: "" };
const char = (n: number) => (n > 0 && n <= 0x10ffff && !(n >= 0xd800 && n <= 0xdfff) ? String.fromCodePoint(n) : "");
export const entities = (s: string) => s.replace(/&(?:#x([0-9a-f]{1,6})|#(\d{1,7})|([a-z]{2,8}));?/gi, (m, hex, dec, name) => (hex ? char(parseInt(hex, 16)) : dec ? char(Number(dec)) : (NAMED[name] ?? NAMED[String(name).toLowerCase()] ?? m)));

/** Where a link really goes, said beside it whenever its own words are not that address. */
function goesTo(label: string, url: URL): string {
  const bare = (t: string) => t.trim().toLowerCase().replace(/^(?:https?:\/\/|mailto:)/, "").replace(/^www\./, "").replace(/\/+$/, "");
  const host = url.protocol === "mailto:" ? decodeURIComponent(url.pathname).toLowerCase() : url.hostname.replace(/^www\./, "");
  return bare(label) === bare(url.href) || bare(label) === host ? "" : host.slice(0, 100);
}
/** The words alone. */
export const words = (nodes: Rich[]): string => nodes.map((n) => (typeof n === "string" ? n : n[0] === "img" ? "" : words(n[1] as Rich[]))).join("");
function link(children: Rich[], raw: string): Rich[] {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return children;
  }
  if (!/^(?:https?|mailto):$/.test(url.protocol) || (!words(children).trim() && !children.some((c) => Array.isArray(c) && c[0] === "img"))) return children;
  let goes = "";
  try {
    goes = goesTo(words(children), url);
  } catch {
    goes = url.hostname;
  }
  return [["a", children, url.href.slice(0, 4000), goes]];
}

interface Frame {
  name: string;
  nodes: Rich[];
  href?: string;
  drop?: boolean;
}
const MAX_NODES = 6000;

/** The rich text of an HTML mail. `picture` gives the id a picture inside the mail is shown by, or nothing when it is not one of the mail's own. `quoted` keeps earlier mail quoted under it. */
export function fromHtml(html: string, picture: (cid: string) => string | undefined = () => undefined, quoted = false): Rich[] {
  const src = html.slice(0, 600_000).replace(/<!--[\s\S]*?(?:-->|$)/g, "").replace(/<!\[CDATA\[|\]\]>/g, "").replace(/<[!?][^>]*>/g, "");
  const stack: Frame[] = [{ name: "", nodes: [] }];
  let count = 0;
  const top = () => stack[stack.length - 1];
  const close = () => {
    const f = stack.pop()!;
    const to = top().nodes;
    if (f.drop) return;
    if (f.name === "a") to.push(...link(f.nodes, f.href ?? ""));
    else if (INLINE[f.name]) f.nodes.length && to.push([INLINE[f.name], f.nodes]);
    else if (BLOCK[f.name]) to.push([BLOCK[f.name], f.nodes]);
    else if (f.name === "td" || f.name === "th") to.push(...f.nodes, " ");
    else to.push(...f.nodes);
  };
  const attr = (tag: string, name: string) => {
    const m = tag.match(new RegExp(`[\\s"'/]${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`, "i"));
    return m ? entities(m[1] ?? m[2] ?? m[3] ?? "") : "";
  };
  for (const m of src.matchAll(/<(\/?)([a-z][a-z0-9:]*)((?:"[^"]{0,20000}"|'[^']{0,20000}'|[^'"<>]{1,2000}){0,200})>|([^<]+|<)/gi)) {
    if (++count > MAX_NODES * 4) break;
    const dropping = stack.some((f) => f.drop);
    if (m[4] !== undefined) {
      if (!dropping) top().nodes.push(entities(m[4].replace(/\s+/g, " ")));
      continue;
    }
    const [, slash, name_, rest] = m;
    const name = name_.toLowerCase();
    if (slash) {
      const at = stack.findLastIndex((f) => f.name === name);
      if (at > 0) while (stack.length > at) close();
      continue;
    }
    if (name === "br") dropping || top().nodes.push("\n");
    else if (name === "hr") dropping || top().nodes.push(["hr", []]);
    else if (name === "img") {
      const cid = attr(rest, "src").match(/^cid:(.+)$/i)?.[1];
      const id = cid && !dropping ? picture(cid.trim()) : undefined;
      if (id) top().nodes.push(["img", id]);
    } else if (VOID.has(name)) continue;
    else {
      // A paragraph or an item that was never closed ends where the next begins.
      if ((name === "p" && top().name === "p") || (name === "li" && top().name === "li")) close();
      const style = attr(rest, "style").toLowerCase().replace(/\s+/g, "");
      const hidden = /display:none|visibility:hidden|font-size:0(?:px|pt|em|%)?(?:;|$)|(?:max-)?height:0(?:px)?;.*overflow:hidden|opacity:0(?:;|$)|mso-hide:all/.test(style) || /[\s"'/]hidden(?:[\s=/]|$)/i.test(rest);
      const earlier = !quoted && (/gmail_quote|yahoo_quoted|moz-cite-prefix|protonmail_quote|zmail_extra|gmail_attr/i.test(attr(rest, "class")) || /^(?:appendonsend|divRplyFwdMsg|OLK_SRC_BODY_SECTION|reply-intro)$/i.test(attr(rest, "id")) || (name === "blockquote" && /cite/i.test(attr(rest, "type"))));
      // A forwarded message is what the mail is about, though mail programs mark it the way they mark an earlier one.
      const passedOn = earlier && /^[\s\S]{0,1500}?(?:forwarded message|begin forwarded)/i.test(src.slice(m.index!, m.index! + 4000).replace(/<[^>]*>/g, " ").trimStart().slice(0, 1500).split(/\bwrote:/i)[0]);
      if (stack.length > 80) continue;
      stack.push({ name, nodes: [], ...(name === "a" ? { href: attr(rest, "href") } : {}), ...(DROPPED.has(name) || hidden || (earlier && !passedOn) ? { drop: true } : {}) });
    }
  }
  while (stack.length > 1) close();
  const out = blocks(stack[0].nodes);
  // Nothing of their own in it: then what is quoted is what there is to show.
  return out.length || quoted ? out : fromHtml(html, picture, true);
}

/** Loose words and nested boxes as a flat run of paragraphs, headings, items and quotes, without the empty space mail is full of. */
function blocks(nodes: Rich[]): Rich[] {
  const out: Rich[] = [];
  let line: Rich[] = [];
  const empty = (n: Rich[]): boolean => n.every((x) => (typeof x === "string" ? !/[^\s\u200b-\u200f\u034f\u00ad\ufeff\u2007]/.test(x) : x[0] !== "img" && empty(x[1] as Rich[])));
  const flush = () => {
    const l = trim(line);
    if (!empty(l)) out.push(["p", l]);
    line = [];
  };
  for (const n of nodes) {
    if (typeof n === "string" || !["p", "h", "li", "quote", "hr"].includes(n[0])) {
      // Formatting put around whole paragraphs is put inside each of them instead.
      if (typeof n !== "string" && n[0] !== "img" && (n[1] as Rich[]).some(isBlock)) {
        flush();
        for (const b of blocks(n[1] as Rich[])) out.push(typeof b !== "string" && b[0] !== "hr" && b[0] !== "img" && !(b[1] as Rich[]).some(isBlock) ? ([b[0], [[n[0], b[1], ...n.slice(2)] as unknown as Rich]] as Rich) : b);
      } else line.push(n);
      continue;
    }
    flush();
    const inner = n[1] as Rich[];
    if (n[0] === "hr") out.at(-1)?.[0] !== "hr" && out.length && out.push(n);
    else if (n[0] === "p") out.push(...(inner.some(isBlock) ? blocks(inner) : empty(inner) ? [] : [["p", trim(inner)] as Rich]));
    else if (n[0] === "quote") {
      // Worked out once: a long thread is quotes inside quotes, and twice at each level doubles with every one.
      const within = blocks(inner);
      if (within.length) out.push(["quote", within]);
    }
    else if (!empty(inner)) out.push([n[0] as "h" | "li", inner.some(isBlock) ? blocks(inner).flatMap((b, i) => (typeof b !== "string" && b[0] === "p" ? [...(i ? ["\n"] : []), ...(b[1] as Rich[])] : [b])) : trim(inner)]);
  }
  flush();
  while (out.length && Array.isArray(out.at(-1)) && out.at(-1)![0] === "hr") out.pop();
  return out.slice(0, 600);
}
const known = new WeakMap<object, boolean>();
function isBlock(n: Rich): boolean {
  if (typeof n === "string") return false;
  const was = known.get(n);
  if (was !== undefined) return was;
  const is = ["p", "h", "li", "quote", "hr"].includes(n[0]) || (n[0] !== "img" && Array.isArray(n[1]) && (n[1] as Rich[]).some(isBlock));
  known.set(n, is);
  return is;
}
function trim(nodes: Rich[]): Rich[] {
  const joined: Rich[] = [];
  for (const n of nodes) {
    if (typeof n === "string" && typeof joined.at(-1) === "string") joined[joined.length - 1] = joined.at(-1) + n;
    else joined.push(n);
  }
  const all = joined.map((n) => (typeof n === "string" ? n.replace(/[ \t]*\n[ \t]*/g, "\n").replace(/\n{3,}/g, "\n\n").replace(/ {2,}/g, " ") : n));
  if (typeof all[0] === "string") all[0] = all[0].replace(/^\s+/, "");
  if (typeof all.at(-1) === "string") all[all.length - 1] = (all.at(-1) as string).replace(/\s+$/, "");
  return all.filter((n) => n !== "");
}

/** Plain words with their links made into links and, for WhatsApp, its own marks (*bold*, _italic_, ~struck~, ```code```). */
export function fromText(text: string, marks = false): Rich[] {
  const inline = (s: string, depth = 0): Rich[] => {
    const out: Rich[] = [];
    let rest = s;
    while (rest) {
      const url = rest.match(/https?:\/\/[^\s<>"]+[^\s<>".,!?;:')\]}]/i);
      const mark = marks && depth < 4 ? rest.match(/```([\s\S]+?)```|(?<![\p{L}\p{N}])([*_~])(?=\S)([^\n]*?\S)\2(?![\p{L}\p{N}])/u) : null;
      const first = [url, mark].filter((m): m is RegExpMatchArray => Boolean(m)).sort((a, b) => a.index! - b.index!)[0];
      if (!first) return out.push(rest), out;
      if (first.index) out.push(rest.slice(0, first.index));
      if (first === url) out.push(...link([first[0]], first[0]));
      else if (first[1] !== undefined) out.push(["code", [first[1]]]);
      else out.push([first[2] === "*" ? "b" : first[2] === "_" ? "i" : "s", inline(first[3], depth + 1)]);
      rest = rest.slice(first.index! + first[0].length);
    }
    return out;
  };
  return text.replace(/\r/g, "").split(/\n{2,}/).map((p) => p.replace(/^\n+|\s+$/g, "")).filter((p) => p.trim()).slice(0, 400).map((p) => ["p", inline(p)]);
}
