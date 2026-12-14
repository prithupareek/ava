// One-time Granola sign-in. Prints an address to open in your own browser, catches the answer
// on this Mac, and keeps what Granola returns in data/granola-auth.json (readable only by you).
// The running assistant notices within a minute; no restart is needed.
import http from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { GRANOLA_SETUP_PORT, GRANOLA_URL, granolaAuthPath, granolaProvider, granolaSignedInAgain } from "./granola";

let signInUrl: URL | undefined;
const provider = granolaProvider((url) => {
  signInUrl = url;
});
const connect = async (transport: StreamableHTTPClientTransport) => {
  const client = new Client({ name: "personal-assistant", version: "0.2.0" });
  await client.connect(transport);
  const tools = (await client.listTools()).tools.length;
  await client.close().catch(() => {});
  return tools;
};
const done = (tools: number) => {
  granolaSignedInAgain();
  console.log(`Connected to Granola (${tools} look-ups on offer; the assistant uses two, both read-only).\nSign-in kept in ${granolaAuthPath}. Meeting notes will start saving within a minute.`);
};

const first = new StreamableHTTPClientTransport(new URL(GRANOLA_URL), { authProvider: provider });
try {
  done(await connect(first));
  process.exit(0);
} catch (e) {
  if (!signInUrl) {
    console.error(`Could not reach Granola: ${(e as Error).message}`);
    process.exit(1);
  }
}

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url!, `http://127.0.0.1:${GRANOLA_SETUP_PORT}`);
  if (u.pathname !== "/callback" || req.method !== "GET") return void res.writeHead(404).end();
  const code = u.searchParams.get("code");
  // An answer that is not for this sign-in is refused and nothing else happens: any page open on
  // this Mac can send one, and it must not be able to end the sign-in that is under way.
  if (u.searchParams.get("state") !== provider.expectedState) return void res.writeHead(400).end("This is not the answer to the sign-in that is under way.");
  if (!code) {
    res.end("Sign-in failed or was cancelled. You can close this tab and run the command again.");
    console.error("Sign-in failed:", u.searchParams.get("error") ?? "no code came back");
    return void server.close(() => process.exit(1));
  }
  try {
    await first.finishAuth(code);
    const tools = await connect(new StreamableHTTPClientTransport(new URL(GRANOLA_URL), { authProvider: provider }));
    res.end("Connected. You can close this tab.");
    done(tools);
    server.close(() => process.exit(0));
  } catch (e) {
    res.end("Sign-in did not complete. See the terminal.");
    console.error(`Sign-in did not complete: ${(e as Error).message}`);
    server.close(() => process.exit(1));
  }
});
server.listen(GRANOLA_SETUP_PORT, "127.0.0.1", () => console.log(`Open this address in your browser and sign in to Granola:\n\n${signInUrl}\n`));
