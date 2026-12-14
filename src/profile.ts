import { config } from "./config";
import { all, run } from "./db";
import { ToolDef, ToolError, requireString } from "./tools/types";

/**
 * The owner's personal details: the things forms ask for. Name, email, phone, date of birth,
 * address, and whatever else they choose to have on file.
 *
 * These are kept apart from memory on purpose. Memory is shown to the assistant on every turn;
 * these are not shown to anyone until a web task has a form that needs them, and then only
 * with the owner's OK for that site (see browser_use_owner_details). The owner's rule: ask
 * when a form is met, once, and do not let the details leak everywhere.
 */

/** Never kept here, whatever anyone asks: these are typed by the owner themselves, every time. */
const NEVER = /password|passcode|card|cvv|cvc|security.?code|ssn|social.?security|routing|account.?number|\bpin\b|passport|licen[cs]e/i;

const clean = (field: string) => field.toLowerCase().replace(/[^a-z0-9 ]+/g, " ").replace(/\s+/g, " ").trim();
const ALIASES: Record<string, string> = { "date of birth": "birthday", dob: "birthday", birthdate: "birthday", "birth date": "birthday", "full name": "name", "phone number": "phone", mobile: "phone", cell: "phone", "email address": "email", "home address": "address", "street address": "address", "zip code": "zip", postcode: "zip", "postal code": "zip" };
export const fieldName = (field: string) => ALIASES[clean(field)] ?? clean(field);

/** Everything on file, with what the settings already say filled in underneath. */
export function profile(): Record<string, string> {
  const out: Record<string, string> = {};
  if (config.ownerName) out.name = config.ownerName;
  if (config.ownerEmails[0]) out.email = config.ownerEmails[0];
  if (config.ownerPhone) out.phone = config.ownerPhone;
  for (const r of all("SELECT field, value FROM profile")) out[r.field] = r.value;
  return out;
}

export function saveDetail(field: string, value: string): string {
  const f = fieldName(field);
  if (!f) throw new ToolError("Say which detail this is (for example: birthday, address, phone).");
  if (NEVER.test(f) || NEVER.test(field)) throw new ToolError("That kind of detail (passwords, card and account numbers, identity documents) is never kept. They type those themselves when a site asks.");
  run("INSERT INTO profile (field, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(field) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at", f, value.trim(), Date.now());
  return f;
}

const digits = (s: string) => s.replace(/\D/g, "");

/**
 * The details on file that appear in something about to be typed into a page. Used to make
 * sure they only go where the owner has agreed. Names are not checked: a name is in every
 * search and on every page.
 */
export function detailsIn(text: string, p = profile()): string[] {
  const found: string[] = [];
  // Read through the ways an address hides text: escapes (more than once over) and "+" for a space.
  let plain = text;
  for (let i = 0; i < 4; i++) {
    let next = plain;
    try {
      next = decodeURIComponent(plain.replace(/%(?![0-9a-fA-F]{2})/g, "%25"));
    } catch {
      break;
    }
    if (next === plain) break;
    plain = next;
  }
  const t = `${text}\n${plain}\n${plain.replace(/\+/g, " ")}`.toLowerCase().replace(/[ \t]+/g, " ");
  const d = digits(t);
  for (const [field, value] of Object.entries(p)) {
    if (field === "name" || !value) continue;
    const v = value.toLowerCase().trim().replace(/\s+/g, " ");
    if (field === "phone") {
      const n = digits(value).slice(-10);
      if (n.length >= 7 && d.includes(n)) found.push(field);
    } else if (field === "birthday") {
      const ms = Date.parse(value);
      if (Number.isNaN(ms)) continue;
      const day = new Date(ms).toISOString().slice(0, 10);
      const [y, m, dd] = day.split("-");
      // Written with any separators or none: the digits in one of the usual orders, next to each other.
      const runs = t.match(/\d[\d\/.\- ]{4,}\d/g)?.map(digits) ?? [];
      if ([`${m}${dd}${y}`, `${y}${m}${dd}`, `${dd}${m}${y}`, `${Number(m)}${Number(dd)}${y}`].some((x) => runs.some((r) => r.includes(x)))) found.push(field);
    } else if (v.length >= 5 && t.includes(v)) found.push(field);
  }
  return found;
}

// A web task is never told the details themselves. It writes a marker where one belongs, and
// the marker is turned into the detail by code at the moment it is typed into the approved site.
export const marker = (field: string) => `{{owner.${field}}}`;
const MARKER = /\{\{owner\.([a-z_ ]+)\}\}/g;

/** Put the details in place of their markers. Says which were used, so the caller can check each is allowed where this is going. */
export function fillIn(text: string, p = profile()): { text: string; used: string[] } {
  const used: string[] = [];
  const out = text.replace(MARKER, (whole, name: string) => {
    const f = fieldName(name);
    if (!f || !p[f]) throw new ToolError(`There is no detail on file called "${name}".`);
    used.push(f);
    return p[f];
  });
  return { text: out, used };
}

/** Put markers back in place of the details, in text a web task is about to read (the page it just filled in). */
export function redact(text: string, p = profile()): string {
  let out = text;
  const esc = (x: string) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  for (const [field, value] of Object.entries(p)) {
    const v = value?.trim();
    if (!v || field === "name") continue;
    if (field === "phone") {
      const n = digits(v).slice(-10);
      if (n.length >= 7) out = out.replace(new RegExp(`(?:\\+?1[\\s.-]?)?\\(?${n.split("").map(esc).join("[\\s().-]*")}`, "g"), marker(field));
    } else if (v.length >= 5) out = out.replace(new RegExp(esc(v).replace(/\s+/g, "\\s+"), "gi"), marker(field));
  }
  return out;
}

export const profileTools: ToolDef[] = [
  {
    name: "save_personal_detail",
    description:
      "Put one of their personal details on file for filling in forms: name, email, phone, birthday (as YYYY-MM-DD), address, city, state, zip, or another label they use. Use it when they tell you such a detail. These are not shown to you again and are never put into a web task's brief: when a form on a site needs them, the web task asks them for permission for that site and gets the details then. Passwords, card numbers and identity-document numbers are never kept.",
    // A new detail is the assistant's own record-keeping. Replacing one that is already there
    // (the email every form is given, say) changes where their details go, so it is shown to them.
    risk: (i) => {
      const was = profile()[fieldName(String(i?.field ?? ""))];
      return was && was.trim().toLowerCase() !== String(i?.value ?? "").trim().toLowerCase() ? "write" : "safe";
    },
    standing: true,
    describe: (i) => {
      const was = profile()[fieldName(String(i.field ?? ""))];
      return `Keep on file for filling in forms: ${i.field} = ${i.value}${was && was !== i.value ? `\n(replacing what is there now: ${was})` : ""}`;
    },
    input_schema: { type: "object", properties: { field: { type: "string" }, value: { type: "string" } }, required: ["field", "value"] },
    run(input) {
      const f = saveDetail(requireString(input, "field"), requireString(input, "value"));
      return `Kept on file as "${f}". Fields on file now: ${Object.keys(profile()).join(", ")}.`;
    },
  },
  {
    name: "list_personal_details",
    description: "Which of their personal details are on file for forms (the labels only, not the values).",
    risk: "safe",
    input_schema: { type: "object", properties: {} },
    run() {
      return Object.keys(profile()).join(", ") || "None on file.";
    },
  },
];
