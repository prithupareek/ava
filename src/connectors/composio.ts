import { Composio } from "@composio/core";
import { learnLabels } from "../labels";
import { refuseLeftOut, withoutLeftOut } from "../calendars";
import { config } from "../config";
import { connectorRisk } from "../policy";
import { ToolDef, ToolError, describeTool, requireString } from "../tools/types";

/**
 * Composio: one account that brokers sign-in to hundreds of services. The owner connects a
 * service by opening a link; its actions then show up here as tools. Composio's servers hold
 * the login tokens for those services, which is the trade for the convenience.
 */

let client: Composio | undefined;
const composio = () => (client ??= new Composio({ apiKey: config.composioApiKey, allowTracking: false }));
export const composioEnabled = () => Boolean(config.composioApiKey);

const MAX_OUTPUT = 20_000;

export async function loadComposio(): Promise<{ services: string[]; tools: ToolDef[] }> {
  const accounts = await composio().connectedAccounts.list({ userIds: [config.composioUserId], statuses: ["ACTIVE"] });
  const services = [...new Set(accounts.items.filter((a) => !a.isDisabled).map((a) => a.toolkit.slug.toLowerCase()))].sort();

  const tools: ToolDef[] = [];
  for (const service of services) {
    // As many as the service has, up to the limit; if the service refuses a number that large, the old smaller one still works.
    const list = await composio().tools.getRawComposioTools({ toolkits: [service], limit: config.composioToolsPerService }).catch((e) => {
      if (config.composioToolsPerService <= 60) throw e;
      console.error(`[composio] could not list ${config.composioToolsPerService} actions for ${service} (${String((e as Error)?.message ?? e).split("\n")[0].slice(0, 120)}); asking for 60`);
      return composio().tools.getRawComposioTools({ toolkits: [service], limit: 60 });
    });
    for (const t of list) {
      if (t.isDeprecated || !/^[a-zA-Z0-9_-]{1,64}$/.test(t.slug) || JSON.stringify(t.inputParameters ?? {}).length > 8000) continue;
      const schema = (t.inputParameters ?? {}) as Record<string, unknown>;
      tools.push({
        name: t.slug,
        description: describeTool(service, t.description ?? t.name),
        input_schema: { ...schema, type: "object", properties: (schema.properties as Record<string, unknown>) ?? {} },
        risk: connectorRisk(t.slug, { readOnly: t.tags?.includes("readOnlyHint") }),
        service,
        untrustedOutput: true, // whatever a service returns may contain other people's text
        deferred: true,
        async run(input, ctx) {
          // A calendar they have left out is neither asked about nor passed on, whichever action it is.
          const calendar = /calendar/i.test(service);
          if (calendar) refuseLeftOut(input);
          const res = await composio().tools.execute(t.slug, {
            userId: config.composioUserId,
            arguments: input,
            ...(t.version ? { version: t.version } : { dangerouslySkipVersionCheck: true }),
          });
          if (!res.successful) throw new ToolError(`${t.slug} failed: ${res.error ?? "unknown error"}`);
          const out = JSON.stringify(calendar ? withoutLeftOut(res.data) : res.data);
          // Names are learned from the whole answer, before it is cut down for the model.
          learnLabels(out);
          // A search of this one account must not be taken for a search of all their mail.
          const oneOf = !ctx?.whole && /^GMAIL_(?:FETCH_EMAILS|LIST_THREADS)$/.test(t.slug) ? "\n[This looked in one email account only. mail_search looks in every account they have.]" : "";
          return oneOf ? `${out.slice(0, MAX_OUTPUT)}${out.length > MAX_OUTPUT ? `\n[output cut at ${MAX_OUTPUT} characters; ask for less at a time]` : ""}${oneOf}` : out.length > MAX_OUTPUT && !ctx?.whole ? `${out.slice(0, MAX_OUTPUT)}\n[output cut at ${MAX_OUTPUT} characters; ask for less at a time]` : out;
        },
      });
    }
  }
  return { services, tools };
}

/** Turn whatever the SDK threw into one line that says what to fix. */
export function explainComposioError(e: unknown): string {
  const text = `${(e as Error)?.message ?? e} ${JSON.stringify((e as any)?.cause?.message ?? "")}`;
  if (/401|Invalid API key|APIKey_/i.test(text)) return "Composio rejected the API key. Check COMPOSIO_API_KEY in .env: no quotes, no spaces, the whole key. Restart after changing it.";
  if (/ENOTFOUND|ECONNREFUSED|fetch failed|network|timed? ?out/i.test(text)) return "Could not reach Composio (network problem). Try again in a minute.";
  return String((e as Error)?.message ?? e).slice(0, 300);
}

/** Is the key good, and what is connected? Used at startup and by /services. */
export async function checkComposio(): Promise<{ ok: boolean; detail: string; services: string[] }> {
  if (!composioEnabled()) return { ok: false, detail: "COMPOSIO_API_KEY is not set in .env.", services: [] };
  try {
    const accounts = await composio().connectedAccounts.list({ userIds: [config.composioUserId] });
    const active = [...new Set(accounts.items.filter((a) => a.status === "ACTIVE" && !a.isDisabled).map((a) => a.toolkit.slug.toLowerCase()))].sort();
    const pending = [...new Set(accounts.items.filter((a) => a.status !== "ACTIVE").map((a) => `${a.toolkit.slug.toLowerCase()} (${String(a.status).toLowerCase()})`))];
    return { ok: true, detail: `Key accepted.${pending.length ? ` Sign-in not finished for: ${pending.join(", ")}.` : ""}`, services: active };
  } catch (e) {
    return { ok: false, detail: explainComposioError(e), services: [] };
  }
}

/**
 * Start connecting a service. Returns the sign-in link, or a message saying what went wrong.
 *
 * This deliberately does not use the SDK's `toolkits.authorize()` helper: that helper still calls
 * a sign-in endpoint Composio has retired. The steps are done here with the current "link" call.
 */
/** The name Composio knows a service by, from what was typed. */
export const serviceSlug = (typed: string) => typed.toLowerCase().replace(/[^a-z0-9_-]/g, "");

export async function startConnect(service: string): Promise<{ link?: string; message: string }> {
  service = serviceSlug(service);
  // Granola is not connected through Composio (it has no sign-in for it there). Its notes are saved by src/granola.ts.
  if (/^granola/.test(service)) return { message: "Granola is not connected this way. Its meeting notes are saved straight onto the Mac: run `npm run granola-setup` there once and sign in." };
  if (!service) return { message: "Give the service's name, for example: notion" };
  let step = "looking up the service";
  try {
    // 1. An auth config says how sign-in to this service works. Reuse one if the account has it.
    const existing = await composio().authConfigs.list({ toolkit: service });
    let authConfigId = existing.items[0]?.id;
    // 2. Otherwise create one that uses Composio's own app for that service.
    if (!authConfigId) {
      step = "setting up sign-in for the service";
      const created = await composio().authConfigs.create(service, { type: "use_composio_managed_auth", name: `${service} (assistant)` });
      authConfigId = created.id;
    }
    // 3. Ask for a sign-in link.
    step = "creating the sign-in link";
    const req = await composio().connectedAccounts.link(config.composioUserId, authConfigId);
    if (!req.redirectUrl) return { message: `Composio did not return a sign-in link for "${service}". It may already be connected; /services shows what is.` };
    return { link: req.redirectUrl, message: `Open this link to sign in to ${service}. It becomes usable within a minute of finishing.` };
  } catch (e) {
    const detail = explainComposioError(e);
    console.error(`[composio] connect ${service} failed while ${step}: ${detail}`);
    if (/rejected the API key|Could not reach/.test(detail)) return { message: detail };
    if (step === "setting up sign-in for the service") {
      return {
        message: `Could not set up sign-in for "${service}" (${detail}). Either Composio has no service by that name, or it is one that needs your own app credentials. Names are lowercase with no spaces: gmail, googlecalendar, googledrive, googlesheets, notion, slack, github, linear, todoist, hubspot, outlook. For a service that needs its own credentials, create an auth config for it in the Composio dashboard, then run /connect again.`,
      };
    }
    return { message: `Connecting "${service}" failed while ${step}: ${detail}` };
  }
}

export const composioMetaTools: ToolDef[] = [
  {
    name: "connect_service",
    description:
      "Start connecting a new outside service (e.g. notion, slack, github, linear, googledrive, todoist) so you can act in it. Returns a sign-in link to give to the user; once they finish signing in, the service's tools appear within a minute. Use the service's lowercase name with no spaces.",
    risk: "safe",
    input_schema: { type: "object", properties: { service: { type: "string" } }, required: ["service"] },
    async run(input) {
      const r = await startConnect(requireString(input, "service"));
      if (!r.link) throw new ToolError(r.message);
      const { expectNewService } = await import("./index");
      expectNewService();
      return `Give the user this sign-in link: ${r.link}\n${r.message}`;
    },
  },
];
