/**
 * Sign-in codes are kept from models.
 *
 * A code a site texts or emails the owner is read by code and typed by code (see codes.ts).
 * Wherever the owner's texts and mail are handed to a model instead (the watcher, the catch-up,
 * a search, a look at recent texts), the code itself is taken out first. The message stays, so
 * the assistant can still say "your bank sent a code"; it just cannot say, or use, the digits.
 *
 * This is by pattern, so it errs: a number that merely sits next to the word "code" may be
 * hidden too. Numbers that are plainly something else (a zip code, a booking's confirmation
 * code, a meeting's passcode, a street number, a room, an order, an amount of money, a flight)
 * are left alone, and so are links to meetings and shared documents that do not themselves
 * sign anyone in.
 *
 * The text is other people's, and can be long and written to be slow to read. Every pattern
 * here therefore repeats only a fixed number of times where two repeats sit side by side, and
 * every look at the words around a number looks at a fixed stretch, so the time taken grows in
 * step with the length of the text and no faster.
 */

const HIDDEN = "[code hidden]";
/** Words that say a number nearby is a one-time code. */
const SAYS_CODE = /\b(code|passcode|one[- ]time|otp|verification|verify|2fa|two[- ]factor|authentication|security code|login code|sign[- ]in code|log ?in|sign ?in|logging in|signing in|(?:your|my) pin|pin(?= ?(?:is|code|number|:))|reset(?:ting)? your password|password reset|confirm (?:it'?s|it is) you|confirm your identity)\b/gi;
/** Words that only ever mean a sign-in code, whatever kind of service is named beside them. */
const STRONG = /^(one[- ]time|otp|verification|verify|2fa|two[- ]factor|authentication|login code|sign[- ]in code)$/i;
/** Words that say the number is some other kind of code, which the owner will want read to them. */
const OTHER_KIND = /\b(zip|postal|post|area|promo|coupon|discount|referral|gift|confirmation|booking|reservation|record locator|order|tracking|invoice|meeting|zoom|webinar|conference|dial[- ]in|door|gate|lockbox|wi-?fi|country|product|item|error|sort|swift|routing)\b[^.\n]{0,24}$/i;
/** "Confirmation code" is a booking's only when the message is about a booking; sites also call a sign-in code that. */
const CONFIRMS = /\bconfirmation\b[^.\n]{0,24}$/i;
const A_BOOKING = /\b(flight|booking|booked|reservation|reserved|order|hotel|itinerary|trip|ticket|appointment|table|check[- ]in|rental|delivery|shipment)\b/i;
/** Runs of digits, with the ways sites break them up: "123 456", "123-456", "1234-5678", "4 8 2 9 1 3", "12 34 56". */
const DIGITS = /(?<![\d$€£.,:/-])(\d{3}[ -]\d{3}[ -]\d{3}|\d{4}[ -]\d{4}|\d{3}[ -]\d{3}|\d(?: \d){3,7}|\d{2} \d{2} \d{2}|\d{4,8})(?![\d:/]|[.,-]\d)/g;
/** "G-123456", "FB-12345", "g-123 456": a few letters, a hyphen, then the digits. */
const PREFIXED = /\b([A-Za-z]{1,4}-)(\d{3}[ -]\d{3}|\d{4,8})\b/g;
const MONTH = /^(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)-$/i;
const MIXED = /((?:code|passcode)(?:\s{1,3}is)?\s{0,3}[:\-]?\s{1,3})([A-Za-z0-9]{5,10})\b/gi;
/** "Enter k7p2qz to sign in": a code handed over with a verb and no word "code" before it. */
const ENTERED = /(\b(?:enter|use|type|input)\s{1,3})([A-Za-z0-9]{5,10})\b/gi;
/**
 * A code of letters and digits standing anywhere near a word that says so: "K7P2QZ is your
 * verification code", "Your OTP: A1B2C3". Six to eight characters, standing alone.
 */
const TOKEN = /(?<![A-Za-z0-9_\-/.@#=&?%])([A-Za-z0-9]{6,8})(?![A-Za-z0-9_\-/@=%]|\.[A-Za-z0-9])/g;
/** Capitals and digits together; or, in small letters, digits and letters mixed through each other (not "iphone15"). */
const CODE_SHAPED = (t: string) => /\d/.test(t) && /[A-Za-z]/.test(t) && (/^[A-Z0-9]+$/.test(t) || ((t.match(/\d/g) ?? []).length >= 2 && (t.match(/[A-Za-z]/g) ?? []).length >= 2 && /\d[A-Za-z]/.test(t)));
/** The words that make a letters-and-digits token a code. Narrower than for digits: "log in" beside a flight number is not enough. */
const NAMES_A_CODE = /code|one[- ]time|otp|verification|pin/i;
/** How close such a word has to be to a letters-and-digits token. */
const NEAR_TOKEN = 48;
/** A password a site made up and sent is as good as a code. */
const PASSWORD = /(\b(?:temporary|temp|new|one[- ]time|initial|default)\s{1,3}password(?:\s{1,3}(?:is|will be)\s{0,3}:?|\s{0,3}:)\s{0,3})(\S{4,64})/gi;
const PASSWORD_HIDDEN = "[password hidden]";
/** A link that signs someone in or resets a password works like a code: whoever has it is in. */
const LINK = /https?:\/\/[^\s<>"')\]]+/g;
const SIGNS_IN = /(sign|log)[-_ ]?in|verif|reset|magic|one[-_ ]?time|passwordless|otp|authenticat|activate/i;
const HAS_TOKEN = /[\/=?&#]([A-Za-z0-9_\-.~%]{16,})/;
/** Parts of an address that carry a sign-in, whatever the words around the link say. */
const CARRIES_SIGN_IN = /[?&#](token|auth|key|code|ticket|sig|signature|access_token|id_token)=|\/(callback|auth|oauth2?)\//i;
const LINK_HIDDEN = "[sign-in link hidden]";
/**
 * Where meetings are held and documents are shared. A link there is what the owner was sent to
 * open, and "Sign in to join" beside it does not make it a sign-in link. It is left whole,
 * unless the link itself says it signs in, verifies or resets (then it is treated like any other).
 */
const MEETS_OR_SHARES = /(?:^|\.)(?:zoom\.us|meet\.google\.com|teams\.microsoft\.com|docs\.google\.com|drive\.google\.com|calendar\.google\.com|calendly\.com|notion\.so|dropbox\.com|figma\.com)$/i;
const LINK_SIGNS_IN = /log[-_]?in|sign[-_]?in|verif|reset|magic|token|otp|auth|one[-_]?time|passwordless|activate/i;
/** Stands in for such a link while the rest is read, so nothing inside it is picked at. A character no message uses. */
const KEPT = "\uE000";
/** A number that the words just before it name as something else. */
const LABELLED = /\b(?:room|order|invoice|flight|gate|seat|table|suite|apt|unit|floor|total|amount|balance|ref|reference)(?:\s(?:number|no\.?|total))?\s{0,2}[:#]?\s{0,2}$/i;
const MONEY_BEFORE = /(?:[$€£₹¥]|\b(?:USD|EUR|GBP|INR|CAD|AUD))\s{0,2}$/;
const MONEY_AFTER = /^\s{0,2}(?:USD|EUR|GBP|INR|CAD|AUD|dollars|euros|pounds)\b/;
/** "1800 Main St", "455 N 5th Ave": a short number, up to three capitalised words, then a street word. */
const STREET_AFTER = /^(?:\s{1,2}[A-Z0-9][\w.'-]{0,19}){0,3}\s{1,2}(?:St|Street|Ave|Avenue|Blvd|Rd|Road|Dr|Drive|Ln|Lane|Way|Ct|Pl|Suite|Apt|Floor)\b/;
/** Two letters and one to four digits is how a flight is written; it is taken for one only where the line is about flying. */
const FLIGHT_SHAPED = /^[A-Z]{2}\d{1,4}$/;
const FLYING = /\b(?:flights?|boarding|airlines?|airways|departs?|departure|layover)\b/i;
const BOUND = /(@[\w.-]{1,100}\s{1,3}#)([A-Za-z0-9]{4,10})\b/g;
/** How close the word has to be to the number, in characters. */
const NEAR = 90;
/** How much of a line is read around a number. A longer line is not "a code alone on its line". */
const LINE = 300;
/** A year written as part of a date ("Nov 21, 2026", "21 November 2026") is never a code. */
const DATE_BEFORE = /\b(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?,?\s+(\d{1,2}(st|nd|rd|th)?,?\s+)?$/i;

const MAIL_ID = /(?<= )\[(?:mac-\d{1,12}|(?=[0-9a-f]{0,15}[a-f])[0-9a-f]{16})\](?=\n|$)/g;
export function maskCodes(text: string): string {
  if (!text) return text;
  // The link first, so the digits inside its token are not picked at one by one.
  const kept: string[] = [];
  const canKeep = !text.includes(KEPT);
  let out = text.replace(LINK, (url: string, at: number) => {
    const rest = url.replace(/^https?:\/\/[^/]+/, "");
    const host = url.match(/^https?:\/\/([^/?#]+)/)?.[1] ?? "";
    // "/l/..." is a redirect that says nothing of where it leads; "authuser=1" only picks which account opens a document.
    if (canKeep && kept.length < 0x1000 && /^[\w.-]+$/.test(host) && MEETS_OR_SHARES.test(host) && !LINK_SIGNS_IN.test(rest.replace(/[?&]authuser=\d+/gi, "")) && !CARRIES_SIGN_IN.test(url) && !/^\/l\//i.test(rest)) {
      kept.push(url);
      return KEPT + String.fromCharCode(0xe100 + kept.length - 1);
    }
    const token = rest.match(HAS_TOKEN)?.[1] ?? "";
    // A token is mixed letters and digits, or long; or the address says it signs in and carries one in pieces.
    const whole = (/\d/.test(token) && /[A-Za-z]/.test(token)) || token.replace(/[^A-Za-z0-9]/g, "").length >= 20;
    const pieces = SIGNS_IN.test(rest) && /\d/.test(rest) && rest.length >= 20;
    if (!whole && !pieces) return url;
    const before = text.slice(Math.max(0, at - 160), at);
    const line = before.slice(before.lastIndexOf("\n") + 1);
    const after = text.slice(at + url.length, at + url.length + 160);
    return pieces || SIGNS_IN.test(url) || CARRIES_SIGN_IN.test(url) || SIGNS_IN.test(line) || SIGNS_IN.test(before) || SIGNS_IN.test(after) ? `${url.match(/^https?:\/\/[^/?#]+/)![0]}/${LINK_HIDDEN}` : url;
  });
  // The id a line about a mail ends with (see mailLine): it is ours, and what a message is opened by.
  if (canKeep) out = out.replace(MAIL_ID, (id) => (kept.length < 0x1000 ? (kept.push(id), KEPT + String.fromCharCode(0xe100 + kept.length - 1)) : id));
  out = afterLinks(out);
  return kept.length ? out.replace(/\uE000([\uE100-\uF0FF])/g, (whole, n: string) => kept[n.charCodeAt(0) - 0xe100] ?? whole) : out;
}

/** Everything after the links have been dealt with. */
function afterLinks(text: string): string {
  let out = text.replace(PASSWORD, `$1${PASSWORD_HIDDEN}`);
  if (!/\d/.test(out) && !/\b(?:code|passcode)\b/i.test(out)) return out;
  out = out.replace(BOUND, `$1${HIDDEN}`);
  // The line a position is on, read no further than LINE characters either way; `whole` says both ends were reached.
  const lineOf = (at: number) => {
    const back = out.slice(Math.max(0, at - LINE), at);
    const fore = out.slice(at, at + LINE);
    const from = back.lastIndexOf("\n");
    const to = fore.indexOf("\n");
    return { text: back.slice(from + 1) + (to === -1 ? fore : fore.slice(0, to)), whole: (from !== -1 || at <= LINE) && (to !== -1 || at + LINE >= out.length) };
  };
  // "zip code", "order code", a meeting's "passcode": the words just before say it is another kind.
  const otherKind = (at: number, word = "") => {
    if (STRONG.test(word)) return false;
    const before = out.slice(Math.max(0, at - 40), at);
    if (!OTHER_KIND.test(before)) return false;
    return CONFIRMS.test(before) ? A_BOOKING.test(lineOf(at).text) : true;
  };
  out = out.replace(MIXED, (whole, lead: string, code: string, at: number) => (((/\d/.test(code) && /[A-Za-z]/.test(code)) || /^[A-Z]{6,8}$/.test(code)) && !otherKind(at) ? `${lead}${HIDDEN}` : whole));
  // Where the words that say "code" are, in order, in the text as it stands now. Looked up again
  // after each pass, since hiding something moves everything after it.
  let words: number[] = [];
  let naming: number[] = [];
  const find = () => {
    const found = [...out.matchAll(SAYS_CODE)].filter((m) => !otherKind(m.index ?? 0, m[0]));
    words = found.map((m) => m.index ?? 0);
    naming = found.filter((m) => NAMES_A_CODE.test(m[0])).map((m) => m.index ?? 0);
    return words.length > 0;
  };
  if (!find()) return out;
  // The words within reach of a position: found by halving, so a text full of them costs no more per number.
  const within = (list: number[], at: number, reach: number) => {
    let lo = 0;
    let hi = list.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (list[mid] < at - reach) lo = mid + 1;
      else hi = mid;
    }
    const got: number[] = [];
    for (let i = lo; i < list.length && list[i] <= at + reach; i++) got.push(list[i]);
    return got;
  };
  // The number is on the word's line, or alone on the line just after it ("Your code is:" then the digits).
  const near = (at: number, list = words, reach = NEAR, alone = /^\W*(?:[A-Za-z]{1,4}-)?\d(?:[ -]?\d)*\W*$/) =>
    within(list, at, reach).some((w) => {
      const breaks = (out.slice(Math.min(w, at), Math.max(w, at)).match(/\n/g) ?? []).length;
      if (breaks === 0) return true;
      if (breaks > 2 || w > at) return false;
      const line = lineOf(at);
      return line.whole && alone.test(line.text);
    });
  out = out.replace(ENTERED, (whole, lead: string, code: string, at: number) => (/\d/.test(code) && /[A-Za-z]/.test(code) && near(at) && !otherKind(at) ? `${lead}${HIDDEN}` : whole));
  find();
  const flight = (at: number) => FLYING.test(lineOf(at).text);
  out = out.replace(TOKEN, (whole, code: string, at: number) => (CODE_SHAPED(code) && near(at, naming, NEAR_TOKEN, /^\W*[A-Za-z0-9]{6,8}\W*$/) && !otherKind(at) && !(FLIGHT_SHAPED.test(code) && flight(at)) ? HIDDEN : whole));
  find();
  out = out.replace(PREFIXED, (whole, lead: string, run: string, at: number) => (!MONTH.test(lead) && near(at) && !(FLIGHT_SHAPED.test(`${lead.slice(0, -1)}${run}`) && flight(at)) ? HIDDEN : whole));
  find();
  // A number that is plainly something else: named as a room, an order or a total by the words just
  // before it, an amount of money, a street number, or a flight's number on a line about flying.
  const somethingElse = (run: string, at: number) => {
    const before = out.slice(Math.max(0, at - 30), at);
    const after = out.slice(at + run.length, at + run.length + 80);
    if (LABELLED.test(before) || MONEY_BEFORE.test(before) || MONEY_AFTER.test(after)) return true;
    if (/^\d{1,5}$/.test(run) && STREET_AFTER.test(after)) return true;
    return /^\d{1,4}$/.test(run) && /\b[A-Z]{2} ?$/.test(before) && flight(at);
  };
  return out.replace(DIGITS, (whole, run: string, at: number) => ((/^(19|20)\d\d$/.test(run) && DATE_BEFORE.test(out.slice(Math.max(0, at - 30), at))) || /^(19|20)\d\d[ -](19|20)\d\d$/.test(run) ? whole : near(at) && !somethingElse(run, at) ? HIDDEN : whole));
}

/** Whether a short message is, in effect, nothing but a code. */
export const onlyACode = (text: string) => text.length <= 240 && maskCodes(text) !== text;
