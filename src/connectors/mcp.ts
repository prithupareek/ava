import fs from "node:fs";
import { learnLabels } from "../labels";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport, getDefaultEnvironment } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { config, forWhatsApp } from "../config";
import { connectorRisk } from "../policy";
import { ToolDef, ToolError, describeTool } from "../tools/types";

/**
 * MCP servers: the open standard for giving an assistant tools. Listed in mcp.json:
 *
 *   { "servers": {
 *       "files":  { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-filesystem", "/Users/me/Documents"] },
 *       "linear": { "url": "https://mcp.linear.app/mcp", "headers": { "Authorization": "Bearer ..." } }
 *   } }
 *
 * Local (command) servers keep their credentials on this computer.
 */

type ServerConfig = { command: string; args?: string[]; env?: Record<string, string> } | { url: string; headers?: Record<string, string> };

const clients = new Map<string, Client>();
const MAX_OUTPUT = 20_000;

function readConfig(): Record<string, ServerConfig> {
  if (!fs.existsSync(config.mcpConfigPath)) return {};
  const parsed = JSON.parse(fs.readFileSync(config.mcpConfigPath, "utf8"));
  return parsed.servers ?? parsed.mcpServers ?? {};
}

export const mcpConfigured = () => {
  try {
    return Object.keys(readConfig()).length > 0;
  } catch {
    return true; // a broken file should surface as an error on load, not be silently skipped
  }
};

async function connect(name: string, cfg: ServerConfig): Promise<Client> {
  const existing = clients.get(name);
  if (existing) return existing;
  const client = new Client({ name: "personal-assistant", version: "0.2.0" });
  const transport =
    "command" in cfg
      ? // The server process gets a minimal environment plus what mcp.json lists, never our own secrets.
        new StdioClientTransport({ command: cfg.command, args: cfg.args ?? [], env: { ...getDefaultEnvironment(), ...cfg.env } })
      : new StreamableHTTPClientTransport(new URL(cfg.url), { requestInit: { headers: cfg.headers ?? {} } });
  await client.connect(transport);
  client.onclose = () => clients.delete(name);
  clients.set(name, client);
  return client;
}

export async function loadMcp(): Promise<{ services: string[]; tools: ToolDef[] }> {
  const services: string[] = [];
  const tools: ToolDef[] = [];
  for (const [server, cfg] of Object.entries(readConfig())) {
    try {
      const client = await connect(server, cfg);
      const listed = await client.listTools();
      services.push(server);
      for (const t of listed.tools) {
        if (JSON.stringify(t.inputSchema).length > 8000) continue; // an oversized schema is not worth the room or the risk
        const name = `mcp_${server}_${t.name}`.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64);
        tools.push({
          name,
          description: describeTool(server, t.description ?? t.name),
          input_schema: { ...t.inputSchema, type: "object" },
          // Classified on the tool's own name. A server's "read only" hint can only lower "write" to "read".
          risk: connectorRisk(t.name, { readOnly: t.annotations?.readOnlyHint === true }),
          service: server,
          untrustedOutput: true,
          deferred: true,
          async run(input, ctx) {
            const c = await connect(server, cfg);
            // The WhatsApp helper compares times as text, in this computer's local form: one written any other way is put into it.
            if (/whatsapp/i.test(server) && input && typeof input === "object") input = { ...input, ...Object.fromEntries(["after", "before"].filter((k) => k in input).map((k) => [k, forWhatsApp(input[k])])) };
            const res = await c.callTool({ name: t.name, arguments: input }, undefined, { signal: ctx.signal, timeout: 120_000 });
            const parts = Array.isArray(res.content) ? res.content : [];
            const text = parts.map((p: any) => (p.type === "text" ? p.text : `[${p.type} content not shown]`)).join("\n") || JSON.stringify(res.structuredContent ?? "");
            if (res.isError) throw new ToolError(`${t.name} failed: ${text.slice(0, 2000)}`);
            // Names are learned from the whole answer, before it is cut down for the model.
            for (const p of parts) if ((p as any).type === "text") learnLabels(String((p as any).text ?? ""));
            return text.length > MAX_OUTPUT && !ctx.whole ? `${text.slice(0, MAX_OUTPUT)}\n[output cut at ${MAX_OUTPUT} characters; ask for less at a time]` : text;
          },
        });
      }
    } catch (e) {
      console.error(`[mcp] ${server}: ${(e as Error).message}`);
    }
  }
  return { services, tools };
}

export async function closeMcp() {
  await Promise.all([...clients.values()].map((c) => c.close().catch(() => {})));
}
