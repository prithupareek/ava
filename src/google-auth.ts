// One-time Google sign-in. Opens a consent page, catches the redirect on localhost,
// and stores the refresh token in data/google-token.json.
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import { OAuth2Client } from "google-auth-library";
import { config, googleTokenPath } from "./config";

if (!config.googleClientId || !config.googleClientSecret) {
  console.error("Set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET in .env first (see docs/setup.md).");
  process.exit(1);
}

const PORT = 53682;
const redirect = `http://127.0.0.1:${PORT}/callback`;
const client = new OAuth2Client(config.googleClientId, config.googleClientSecret, redirect);
const state = crypto.randomBytes(16).toString("hex");

const url = client.generateAuthUrl({
  access_type: "offline",
  prompt: "consent", // forces Google to return a refresh token
  state,
  scope: ["https://www.googleapis.com/auth/gmail.modify", "https://www.googleapis.com/auth/calendar.events"],
});

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url!, redirect);
  if (u.pathname !== "/callback") return void res.writeHead(404).end();
  const code = u.searchParams.get("code");
  if (!code || u.searchParams.get("state") !== state) {
    res.end("Sign-in failed or was cancelled. You can close this tab and run the command again.");
    console.error("Sign-in failed:", u.searchParams.get("error") ?? "state mismatch");
    return void server.close(() => process.exit(1));
  }
  try {
    const { tokens } = await client.getToken(code);
    if (!tokens.refresh_token) throw new Error("Google did not return a refresh token");
    fs.mkdirSync(config.dataDir, { recursive: true });
    fs.writeFileSync(googleTokenPath, JSON.stringify(tokens, null, 2), { mode: 0o600 });
    res.end("Connected. You can close this tab.");
    console.log(`Saved ${googleTokenPath}. Restart the assistant to pick it up.`);
    server.close(() => process.exit(0));
  } catch (e) {
    res.end("Token exchange failed. See the terminal.");
    console.error(e);
    server.close(() => process.exit(1));
  }
});

server.listen(PORT, "127.0.0.1", () => console.log(`Open this URL in your browser and approve access:\n\n${url}\n`));
