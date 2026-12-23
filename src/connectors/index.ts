import { whatsappOn } from "../whatsapp";
import { config } from "../config";
import { all, setKv } from "../db";
import { notify } from "../notify";
import { loadPolicy } from "../policy";
import { humanizeToolName } from "../text";
import { ToolDef, ToolError, neutralize, untrusted } from "../tools/types";
import { checkComposio, composioEnabled, composioMetaTools, explainComposioError, loadComposio } from "./composio";
import { loadMcp, mcpConfigured } from "./mcp";

/** Tools from outside services, refreshed every few minutes so newly connected services appear. */

const REFRESH_MS = 5 * 60_000;
const NEW_SERVICE_WAIT_MS = 8_000;
let cache: { at: number; tools: ToolDef[]; composio: string[]; mcp: string[] } = { at: 0, tools: [], composio: [], mcp: [] };
let loading: Promise<void> | undefined;
let composioError = "";
// After a sign-in link has been handed out, look for the new service on every turn for a while
// instead of waiting for the regular refresh.
let expectingUntil = 0;
export const expectNewService = () => void (expectingUntil = Date.now() + 15 * 60_000);
// Every service seen since the assistant started, so the owner is told about a new one once.
const known = new Set<string>();
let loadedOnce = false;
/** "googledrive" -> "Google Drive", by the same table the approval cards use. */
const serviceName = (service: string) => humanizeToolName(`${service}_x`, service).replace(/: x$/, "");

/** Reload now, whatever the cache says. */
export async function refreshConnectors() {
  loading ??= refresh().finally(() => (loading = undefined));
  await loading;
}

/** Plain-language state of every connector, for startup and the /services command. */
export async function connectorReport(): Promise<string> {
  await refreshConnectors();
  const lines: string[] = [];
  if (composioEnabled()) {
    const c = await checkComposio();
    lines.push(`Composio: ${c.detail}`);
    if (c.ok) lines.push(`Connected through Composio: ${c.services.join(", ") || "nothing yet. Send /connect notion (or another service) to add one."}`);
    if (composioError && composioError !== c.detail) lines.push(`Last problem loading its tools: ${composioError}`);
  } else {
    lines.push("Composio: off. Put COMPOSIO_API_KEY=... in .env and restart to turn it on.");
  }
  lines.push(cache.mcp.length ? `MCP servers: ${cache.mcp.join(", ")}` : mcpConfigured() ? "MCP servers: listed in mcp.json but none connected; see the terminal for the error." : "MCP servers: none configured.");
  lines.push(`Tools available from connected services: ${cache.tools.length}`);
  return lines.join("\n");
}

async function refresh() {
  const next = { at: Date.now(), tools: [] as ToolDef[], composio: [] as string[], mcp: [] as string[] };
  if (composioEnabled()) {
    try {
      const c = await loadComposio();
      next.composio = c.services;
      next.tools.push(...c.tools);
      composioError = "";
    } catch (e) {
      composioError = explainComposioError(e);
      console.error(`[composio] ${composioError}`);
      next.composio = cache.composio; // keep what we had rather than dropping services on a blip
      next.tools.push(...cache.tools.filter((t) => !t.name.startsWith("mcp_")));
    }
  }
  if (mcpConfigured()) {
    const m = await loadMcp();
    next.mcp = m.services;
    next.tools.push(...m.tools);
  }
  // Two connectors could offer the same name; the first one wins. Some tools are never offered.
  const seen = new Set<string>(config.hiddenTools);
  // What a service says about its own actions' arguments is that service's text. It is cleaned and
  // capped here, once, so the same holds whether an action is shown outright or found on demand.
  // WhatsApp is read through the assistant's own index (src/whatsapp.ts), where each sender has been
  // tied to a person by code. The helper's own reading actions hand back bare ids, so they are not offered.
  const viaIndex = (name: string) => whatsappOn() && /whatsapp.*(list_messages|list_chats|get_chat|get_direct_chat_by_contact|get_contact_chats|get_last_interaction|get_message_context|search_contacts)$/i.test(name);
  next.tools = next.tools
    .filter((t) => !viaIndex(t.name) && !seen.has(t.name) && seen.add(t.name))
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((t) => ({ ...t, input_schema: tidy(t.input_schema) as ToolDef["input_schema"] }));
  // A service that was not there before is live now: say so once, quietly, and stop waiting for it.
  // (Not on the first load, when everything is new.)
  for (const service of [...next.composio, ...next.mcp]) {
    if (known.has(service)) continue;
    known.add(service);
    // Nothing is announced until one load has succeeded: after a blip at start-up, everything would look new.
    if (!loadedOnce) continue;
    expectingUntil = 0;
    const n = next.tools.filter((t) => t.service === service).length;
    void notify(`${serviceName(service)} is connected: ${n} action${n === 1 ? "" : "s"}.`, { quiet: true });
  }
  if (next.composio.length || next.mcp.length) loadedOnce = true;
  cache = next;
}

// A tool the service itself refused, because the connection was never given permission for
// it, is not offered again for a week: offering it only earns the owner a card that then fails.
// (A week, not for ever, because they may reconnect the service with that permission.)
const REFUSED_FOR = 7 * 24 * 3600_000;
export const lacksPermission = (tool: string) => void setKv(`noperm:${tool}`, String(Date.now()));
const refused = () => new Set(all("SELECT key, value FROM kv WHERE key LIKE 'noperm:%'").filter((r) => Date.now() - Number(r.value) < REFUSED_FOR).map((r) => String(r.key).slice("noperm:".length)));

/** The services connected now, by their short names. */
export const connectedServices = (): string[] => [...cache.composio, ...cache.mcp].map((s) => s.toLowerCase());
let standIn: ToolDef[] | undefined;
/** Tests stand in for the connected services. */
export const setConnectorTools = (tools?: ToolDef[]) => void (standIn = tools);
export async function connectorTools(): Promise<ToolDef[]> {
  if (standIn) return standIn;
  if (!composioEnabled() && !mcpConfigured()) return [];
  if (Date.now() - cache.at > (Date.now() < expectingUntil ? 20_000 : REFRESH_MS)) {
    loading ??= refresh()
      .catch((e) => console.error("[connectors] refresh failed:", (e as Error).message))
      .finally(() => (loading = undefined));
    // Only the very first load is waited for. After that a turn uses the list it has while a
    // fresh one is fetched, so a reply (on a phone call especially) never stalls on it.
    if (!cache.at) await loading;
    // The other wait: the owner has been given a sign-in link, and when they say "done" the
    // answer should already know the new service. It is short and it has an end.
    else if (Date.now() < expectingUntil) await Promise.race([loading, new Promise((r) => setTimeout(r, NEW_SERVICE_WAIT_MS).unref())]);
  }
  const no = refused();
  return [...(composioEnabled() ? composioMetaTools : []), ...(no.size ? cache.tools.filter((t) => !no.has(t.name)) : cache.tools)];
}

/** One paragraph for the system prompt. */
export function connectorStatus(): string {
  if (!composioEnabled() && !mcpConfigured()) {
    return "No outside services are connected beyond the built-in ones. If they ask you to use another service, tell them it needs a Composio key or an MCP server set up first (see the README).";
  }
  if (composioError && !cache.tools.length) return `Connecting to outside services is set up but not working right now: ${composioError} Tell them this if they ask for a connected service, and that /services shows the current state.`;
  const connected = [...cache.composio, ...cache.mcp.map((s) => `${s} (MCP)`)];
  const off = [...refused()];
  return `Connected services: ${connected.join(", ") || "none yet"}.${composioEnabled() ? " To add another, use connect_service and send them the sign-in link." : ""}${off.length ? ` Not offered for now, because the connection was refused permission for them: ${off.join(", ")} (tried again after a week, or once they reconnect the service with that permission).` : ""}`;
}

// ---- which connected-service actions the model is shown ------------------------------------
//
// A connected service brings dozens of actions, and every one shown to the model is sent with
// every request. So the model is shown the ones the assistant has really been using, and two
// tools of its own for the rest: find_tool searches them, use_tool runs one. use_tool is not a
// way round anything: the gate in tools/index.ts unwraps it before its first check.

const MAX_PINNED = 40;
// Worked out once and kept: a list that changed between requests would make the model service
// throw away what it has kept of the whole prompt.
let inUse: { used: string[]; allowed: string[] } | undefined;
/** Tests start over. */
export const resetPinned = () => void (inUse = undefined);

/** How often the main assistant must really have run an action, in 30 days, for it to be shown outright. */
const PIN_AFTER = 5;
/**
 * Connected-service actions shown outright: the ones the main assistant itself ran at least five
 * times in the last 30 days (most used first, at most 40), and the ones the owner allowed for
 * good. A call that was declined, refused or failed is not use, and neither is a look-up made by
 * the assistant's own code or by a background task: those do not need the model to be shown it.
 */
function pinnedAmong(names: Set<string>): Set<string> {
  const first = !inUse;
  inUse ??= {
    used: all(
      "SELECT tool, COUNT(*) AS n FROM audit WHERE at > ? AND agent = 'main assistant' AND (outcome IN ('ran', 'approved and ran', 'safe: ran') OR outcome LIKE 'auto-approved%') GROUP BY tool HAVING COUNT(*) >= ? ORDER BY n DESC, tool",
      Date.now() - 30 * 24 * 3600_000,
      PIN_AFTER,
    ).map((r) => String(r.tool)),
    allowed: loadPolicy().alwaysAllow,
  };
  const pinned = new Set([...inUse.used.filter((n) => names.has(n)).slice(0, MAX_PINNED), ...inUse.allowed.filter((n) => names.has(n))]);
  // Once per start, how the list divides: names only.
  if (first && names.size) console.log(`[tools] ${names.size} connected actions: ${pinned.size} shown outright (${[...pinned].join(", ") || "none"}), ${names.size - pinned.size} behind find_tool`);
  return pinned;
}

/**
 * A connector's schema is its own text: nothing in it may pose as one of the system's messages,
 * and nothing in it runs long. A description or a title is one short line; any other piece of
 * text (a default, an example, a pattern) is kept whole up to a length no real one reaches.
 */
function tidy(v: unknown, key = ""): unknown {
  if (typeof v === "string") return /^(description|title|\$comment)$/.test(key) ? neutralize(v).replace(/\s+/g, " ").slice(0, 200) : neutralize(v).slice(0, 500);
  if (Array.isArray(v)) return v.map((x) => tidy(x, key === "examples" ? "description" : ""));
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [neutralize(k).slice(0, 100), tidy(x, k)]));
  return v;
}
const MAX_SCHEMA = 3000;
const schemaText = (t: ToolDef) => {
  const text = JSON.stringify(tidy(t.input_schema));
  return text.length > MAX_SCHEMA ? `${text.slice(0, MAX_SCHEMA)} [cut here: the rest of the arguments are not shown]` : text;
};

function findTool(rest: ToolDef[]): ToolDef {
  const services = () => {
    const count = new Map<string, number>();
    for (const t of rest) count.set(t.service ?? "other", (count.get(t.service ?? "other") ?? 0) + 1);
    return [...count].sort(([a], [b]) => a.localeCompare(b)).map(([s, n]) => `${neutralize(s)} (${n})`).join(", ");
  };
  return {
    name: "find_tool",
    description:
      'Search the actions of the connected services that are not among your tools: each connected service has more actions than the ones you are shown. Give a few plain words for what you want to do ("search files", "create folder"), and the service if you know it. Returns the matching actions with their arguments; run one with use_tool. With a service and an empty query, lists that service\'s actions by name.',
    risk: "safe",
    input_schema: {
      type: "object",
      properties: { query: { type: "string", description: "Words that describe the action. Every word has to appear in its name or description." }, service: { type: "string", description: "Only this connected service, by its name as listed (for example googledrive)." } },
      required: ["query"],
    },
    run(input) {
      const words = String(input?.query ?? "").toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
      const service = typeof input?.service === "string" ? input.service.trim().toLowerCase() : "";
      const pool = service ? rest.filter((t) => (t.service ?? "").toLowerCase() === service) : rest;
      const counts = `Connected services, and how many more actions each has: ${services()}.`;
      if (!words.length && !service) return `Give a few words for what you want to do. ${counts}`;
      // What a service says about its own actions is that service's text, and is marked as such.
      if (!words.length && pool.length) return `${untrusted("find_tool", pool.slice(0, 80).map((t) => `${t.name}: ${t.description}`).join("\n"))}\n${pool.length > 80 ? `(${pool.length - 80} more are not listed; search with a few words.) ` : ""}Search with a few words to see an action's arguments.`;
      const hits = pool
        .map((t) => ({ t, name: t.name.toLowerCase(), text: `${t.name} ${t.description}`.toLowerCase() }))
        .filter((c) => words.every((w) => c.text.includes(w)))
        // An action named for what was asked comes before one that only mentions it.
        .sort((a, b) => words.filter((w) => b.name.includes(w)).length - words.filter((w) => a.name.includes(w)).length || a.t.name.localeCompare(b.t.name));
      if (!hits.length) return `No action matches${words.length ? ` "${words.join(" ")}"` : ""}${service ? ` in a connected service called "${service.replace(/[^a-z0-9_-]/g, "")}"` : ""}. Try fewer or different words. ${counts}`;
      const shown = hits.slice(0, 8).map(({ t }) => `${t.name}: ${t.description}\narguments: ${schemaText(t)}`);
      return `${untrusted("find_tool", shown.join("\n\n"))}\n${hits.length > 8 ? `(${hits.length - 8} more matched; add a word to narrow it down.) ` : ""}Run one with use_tool: its exact name, and its arguments in input.`;
    },
  };
}

const useTool: ToolDef = {
  name: "use_tool",
  description: "Run a connected-service action that find_tool found: give its exact name, and its own arguments in input. It is checked, and where needed put to them for approval, exactly as if you had called that action yourself.",
  // Never consulted: the gate puts the real action in this call's place before it looks at anything.
  risk: "redline",
  input_schema: { type: "object", properties: { name: { type: "string", description: "The action's exact name, as find_tool gave it." }, input: { type: "object", description: "The action's own arguments." } }, required: ["name", "input"] },
  run() {
    throw new ToolError("use_tool was reached without the real action being put in its place. Nothing was done.");
  },
};

/**
 * From everything an agent may run, what its model is shown. `run` is the list the gate works
 * from (every tool, and the two above); `shown` is what goes out as definitions, in an order
 * that does not change. The same tools in give the same lists out, for a real turn and for a
 * process started ahead of one alike.
 */
export function offerTools(tools: ToolDef[]): { run: ToolDef[]; shown: ToolDef[] } {
  const deferred = tools.filter((t) => t.deferred);
  if (!deferred.length) return { run: tools, shown: tools };
  const pinned = pinnedAmong(new Set(deferred.map((t) => t.name)));
  const rest = deferred.filter((t) => !pinned.has(t.name));
  if (!rest.length) return { run: tools, shown: tools };
  const extra = [findTool(rest), useTool];
  return { run: [...tools, ...extra], shown: [...tools.filter((t) => !t.deferred || pinned.has(t.name)), ...extra] };
}
