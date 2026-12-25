import "dotenv/config";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const env = (k: string) => process.env[k]?.trim() || undefined;

/**
 * A usage ceiling from the settings. Something that is not a number is a mistake to be put right,
 * not a ceiling silently switched off: the assistant refuses to start with it.
 */
function limit(name: string, fallback: number): number {
  const raw = env(name);
  if (raw === undefined || raw.trim() === "") return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) throw new Error(`${name} in .env must be a number (0 switches that ceiling off), not "${raw.slice(0, 20)}".`);
  return n;
}

export const config = {
  root,
  dataDir: path.resolve(root, env("DATA_DIR") ?? "data"),

  assistantName: env("ASSISTANT_NAME") ?? "Sage",
  ownerName: env("OWNER_NAME"),
  /** What to call them in conversation. */
  ownerFirstName: env("OWNER_NAME")?.split(/\s+/)[0],
  /** The clock everything goes by. The settings say what it is at home; it follows the owner's phone (see zone.ts). */
  timezone: env("TIMEZONE") ?? Intl.DateTimeFormat().resolvedOptions().timeZone,

  // Each job gets the model that suits it. Everything runs on the Claude subscription, so the
  // choice is about quality and speed, not a per-token bill.
  //   chat       the strongest model: it has to read context right and write like a person
  //   web tasks  the strongest model at high effort: persistence matters more than speed
  //   phone      a fast model at low effort: a pause on a call is worse than a plainer answer
  model: env("MODEL") ?? "claude-opus-5-5",
  effort: (env("EFFORT") ?? "medium") as Effort,
  /** Small internal jobs: summarizing old conversation, the memory pass. */
  utilityModel: env("UTILITY_MODEL") ?? "claude-haiku-5-5",
  workerModel: env("WORKER_MODEL") ?? "claude-opus-5-5",
  workerEffort: (env("WORKER_EFFORT") ?? "high") as Effort,
  /** Minutes a background task may run before it is stopped. */
  workerMinutes: Number(env("WORKER_MINUTES") ?? 30),
  voiceModel: env("VOICE_MODEL") ?? "claude-sonnet-5-5",
  voiceEffort: (env("VOICE_EFFORT") ?? "low") as Effort,

  telegramToken: env("TELEGRAM_BOT_TOKEN"),
  telegramOwnerId: env("TELEGRAM_OWNER_ID") ? Number(env("TELEGRAM_OWNER_ID")) : undefined,

  port: Number(env("PORT") ?? 3000),
  publicUrl: env("PUBLIC_URL")?.replace(/\/+$/, ""),
  twilioAccountSid: env("TWILIO_ACCOUNT_SID"),
  twilioAuthToken: env("TWILIO_AUTH_TOKEN"),
  twilioNumber: env("TWILIO_PHONE_NUMBER"),
  ownerPhone: env("OWNER_PHONE_NUMBER"),
  // Where a call's speech is handled: "local" (open models on this computer, Twilio carries only
  // audio) or "twilio" (Twilio's speech service, about 7 cents a minute more). Unset: local once
  // the models are downloaded (npm run voice-setup), otherwise twilio.
  voiceEngine: env("VOICE_ENGINE") as "local" | "twilio" | undefined,
  speechDir: path.resolve(env("SPEECH_DIR") ?? path.join(env("DATA_DIR") ?? "data", "speech-models")),
  /** One of the names in VOICES (speech.ts); unset, or a name that is not there, is the first of them. */
  voiceName: env("VOICE_NAME"),
  voiceSpeed: Number(env("VOICE_SPEED") ?? 1),
  /** After you approve a message to someone, it waits this many seconds with a Cancel button before sending. 0 for none. */
  undoSeconds: Math.max(0, Math.min(120, Number(env("UNDO_SECONDS") ?? 20))),
  /** The most a single purchase on a website may come to, and the most in a calendar month, in dollars. 0 for no cap. Every purchase still asks. */
  spendLimitEach: Math.max(0, Number(env("SPEND_LIMIT_EACH") ?? 0)),
  spendLimitMonth: Math.max(0, Number(env("SPEND_LIMIT_MONTH") ?? 0)),
  /** Let the assistant read what Claude Code has saved to its memory files on this Mac (~/.claude). */
  claudeMemory: env("CLAUDE_MEMORY") === "on",
  /** Folders on this Mac the assistant may search and read (never change), comma separated. Empty for none. */
  fileFolders: (env("FILE_FOLDERS") ?? "").split(",").map((f) => f.trim()).filter(Boolean),
  /** Look at new mail this often and speak up when something needs the owner. 0 switches it off. */
  inboxWatchMinutes: env("INBOX_WATCH") === "off" ? 0 : Math.max(5, Number(env("INBOX_WATCH_MINUTES") ?? 10)),
  /** When the morning plan and the evening wrap are sent, as HH:MM. Empty for none. The owner can change these by asking. */
  morningPlan: env("MORNING_PLAN") === "off" ? "" : (env("MORNING_PLAN") ?? "08:30"),
  eveningWrap: env("EVENING_WRAP") === "off" ? "" : (env("EVENING_WRAP") ?? "21:00"),
  /** When the weekly look back is sent, as "weekday HH:MM". Empty for none. */
  weeklyReview: env("WEEKLY_REVIEW") === "off" ? "" : (env("WEEKLY_REVIEW") ?? "sunday 18:00"),
  /** Send a short brief this many minutes before a calendar event worth preparing for. 0 switches it off. */
  meetingPrepMinutes: env("MEETING_PREP") === "off" ? 0 : Number(env("MEETING_PREP_MINUTES") ?? 40),
  /** One tiny request when this many minutes have passed in the daytime with nothing asked, so the long instructions stay ready (see keepPromptWarm). KEEP_WARM=off stops it. */
  keepWarmMinutes: env("KEEP_WARM") === "off" ? 0 : Math.min(59, Math.max(20, Number(env("KEEP_WARM_MINUTES") ?? 55) || 55)),
  /**
   * Hours when messages that are not reminders arrive silently, and call-backs become texts,
   * as "HH:MM-HH:MM" in the owner's time zone. Any other value, such as "off", switches them off.
   */
  quietHours: env("QUIET_HOURS") ?? "23:00-07:00",
  /** After sending something that asks for an answer, speak up if none has come in a few days. */
  waitingOn: env("WAITING_ON") !== "off",
  /** After a call, text what is hard to keep by ear (names, addresses, what was agreed). */
  callRecap: env("CALL_RECAP") !== "off",
  // How long a pause means the caller has finished speaking, when they sound finished. The answer
  // is worked out during it, so making it shorter gains them little.
  voiceTurnMs: Number(env("VOICE_TURN_MS") ?? 1200),
  // The shorter one after a word or two ("yes"), and for everything when the model that judges the sound is not there.
  voicePauseMs: Number(env("VOICE_PAUSE_MS") ?? 650),
  // The longer wait when they seem to have stopped mid-thought ("and then I, um").
  voiceHoldMs: Number(env("VOICE_HOLD_MS") ?? 1700),
  /** Digits the owner keys in when they call. Caller ID can be faked, so the number alone proves nothing. */
  voicePin: /^\d{4,12}$/.test(env("VOICE_PIN") ?? "") ? env("VOICE_PIN") : undefined,

  /**
   * The owner's own Mac apps the assistant may use: any of contacts, messages, calendar.
   * Empty means none. See src/tools/mac.ts for what each needs from macOS.
   */
  macApps: (env("MAC_APPS") ?? "").toLowerCase().split(/[\s,]+/).filter(Boolean),

  composioApiKey: env("COMPOSIO_API_KEY"),
  composioUserId: env("COMPOSIO_USER_ID") ?? "owner",
  composioToolsPerService: Number(env("COMPOSIO_TOOLS_PER_SERVICE") ?? 200),
  mcpConfigPath: path.resolve(root, env("MCP_CONFIG") ?? "mcp.json"),

  /** Port on this computer where the assistant's Chrome extension connects. */
  extensionPort: Number(env("EXTENSION_PORT") ?? 3791),
  /** Tests only. Use a copy of the extension folder. */
  extensionDir: path.resolve(root, env("EXTENSION_DIR") ?? "extension"),
  /** Tests only. Lets the browser open localhost pages. */
  browserAllowPrivateHosts: env("BROWSER_ALLOW_PRIVATE_HOSTS") === "1",

  /** The owner's own email addresses. Mail sent only to these is a note to self, not a message to someone. */
  ownerEmails: (env("OWNER_EMAIL") ?? "").split(",").map((e) => e.trim().toLowerCase()).filter(Boolean),
  /** Connector tools never offered, by name. Quick-add puts events in the calendar's own time zone, whatever was meant. */
  hiddenTools: (env("HIDDEN_TOOLS") ?? "GOOGLECALENDAR_QUICK_ADD").split(",").map((t) => t.trim()).filter(Boolean),
  /** How long to gather similar actions onto one approval card, and approval results into one message. */
  approvalGroupMs: Number(env("APPROVAL_GROUP_MS") ?? 2500),
  /** Texts sent within this long of each other are read as one message. */
  messageGapMs: Number(env("MESSAGE_GAP_MS") ?? 1200),
  showToolActivity: env("SHOW_TOOL_ACTIVITY") === "true",
  /** Size of the word-for-word conversation window, in characters (about 4 per token). Older turns are summarized. */
  historyChars: Number(env("HISTORY_CHARS") ?? 24000),
  /** Ceiling on model requests per day across every agent, so a runaway loop cannot run up a bill. */
  dailyCallLimit: limit("DAILY_CALL_LIMIT", 800),
  /** How long a call may stay open without the PIN being given, in milliseconds. */
  pinWaitMs: 90_000,
  /**
   * Ceiling on a day's model usage across every agent, in API-equivalent US dollars as Claude
   * Code reports them. Nothing is billed at this rate on a subscription; the ceiling stops a
   * runaway loop from using up the plan's allowance. 0 switches it off.
   */
  dailySpendLimit: limit("DAILY_SPEND_LIMIT_USD", 100),
  // Minutes a Claude Code process is kept started after a message, ready for the next one.
  // Tripled while messages are going back and forth. 0 starts one per message instead.
  warmMinutes: Number(env("WARM_MINUTES") ?? 5),
  /**
   * Off by default: the assistant runs on the Claude subscription this computer is signed in
   * to. Set USE_API_KEY=true to bill ANTHROPIC_API_KEY per token instead.
   */
  useApiKey: env("USE_API_KEY") === "true",

  /** Read a sign-in code a site has texted or emailed the owner and type it in, in place of asking them for it. */
  autoCodes: env("AUTO_CODES") !== "off",
  /**
   * Tailscale, the private network that lets the owner's phone reach the sign-in page. By
   * default the copy `npm start` runs for the assistant alone, which needs no administrator
   * rights and does not change the Mac's own networking.
   */
  tailscaleBin: env("TAILSCALE_BIN") ?? (process.platform === "darwin" ? "/usr/local/opt/tailscale/bin/tailscale" : "tailscale"),
  tailscaleSocket: path.resolve(root, env("TAILSCALE_SOCKET") ?? path.join(env("DATA_DIR") ?? "data", "tailscale", "tailscaled.sock")),

  googleClientId: env("GOOGLE_CLIENT_ID"),
  googleClientSecret: env("GOOGLE_CLIENT_SECRET"),
};

export type Effort = "low" | "medium" | "high" | "xhigh" | "max";

export const googleTokenPath = path.join(config.dataDir, "google-token.json");

export const voiceEnabled = () =>
  Boolean(config.publicUrl && config.twilioAccountSid && config.twilioAuthToken && config.twilioNumber && config.ownerPhone);

/** "Thu, Nov 12, 2026, 3:04 PM PST" in the owner's timezone. */
export function formatTime(d: Date | number = new Date()): string {
  return new Intl.DateTimeFormat("en-US", {
    timeZone: config.timezone,
    weekday: "short",
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short",
  }).format(d);
}

/** The day as YYYY-MM-DD, in the owner's time zone unless another is given. */
export const today = (ms: Date | number = Date.now(), timeZone = config.timezone) => new Intl.DateTimeFormat("en-CA", { timeZone }).format(ms);

/**
 * A moment written as this computer's own local time with its offset: 2026-12-03T17:00:00-08:00.
 * The WhatsApp helper stores each message's time as text in that form and compares times as text,
 * so a time handed to it in any other form (world time, with a Z) matches nothing recent.
 */
export function localStamp(ms: number): string {
  const d = new Date(ms);
  const p = (n: number) => String(Math.trunc(Math.abs(n))).padStart(2, "0");
  const off = -d.getTimezoneOffset();
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}${off >= 0 ? "+" : "-"}${p(off / 60)}:${p(off % 60)}`;
}
/** A time someone wrote for the WhatsApp helper, put into the form it compares against. One with no zone in it is already local and is left alone. */
export const forWhatsApp = (v: unknown): unknown => (typeof v === "string" && /(?:Z|[+-]\d\d:?\d\d)\s*$/i.test(v) && /\d[T ]\d/.test(v) && !Number.isNaN(Date.parse(v)) ? localStamp(Date.parse(v)) : v);

/** The time of day as HH:MM on a 24-hour clock, in the owner's time zone. */
export const hhmm = (ms: Date | number = Date.now()) => new Intl.DateTimeFormat("en-GB", { timeZone: config.timezone, hour: "2-digit", minute: "2-digit", hour12: false }).format(ms);

/** A reminder set to repeat comes back this many times in a day after the first, and is carried over for this many days. */
export const NAGS_PER_DAY = 6;
export const NAG_DAYS = 3;

/** The next moment the owner's quiet hours end (their morning), after a given time. */
export function quietEnds(at = Date.now(), hours = config.quietHours): number {
  // With quiet hours switched off there is still a morning: eight o'clock.
  if (!/^\d{1,2}:\d{2}\s*-\s*\d{1,2}:\d{2}$/.test(hours)) return quietEnds(at, "22:00-08:00");
  const step = 5 * 60_000;
  for (let t = Math.ceil((at + 1) / step) * step; t < at + 36 * 3600_000; t += step) if (quietNow(t - step, hours) && !quietNow(t, hours)) return t;
  return at + 18 * 3600_000;
}

/** Whether it is currently within the owner's quiet hours. */
export function quietNow(at = Date.now(), hours = config.quietHours): boolean {
  const m = hours.match(/^(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})$/);
  if (!m) return false;
  const [h, min] = hhmm(at).split(":").map(Number);
  const now = h * 60 + min;
  const from = Number(m[1]) * 60 + Number(m[2]);
  const to = Number(m[3]) * 60 + Number(m[4]);
  return from <= to ? now >= from && now < to : now >= from || now < to;
}
