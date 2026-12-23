import { all } from "./db";
import { recentPeople } from "./tools/mac";

/**
 * The names in the owner's life, used on phone calls, where names are what speech recognition
 * gets wrong most: "Tamsen" for Tamsin, "Annalise" for Annelise. They come from what the
 * assistant has saved about the owner and from the people they have texted with lately.
 *
 * Two uses. A name heard nearly right is put right before the assistant sees it. And the
 * list is shown to the assistant on a call, so that a name heard quite wrong ("Aaron" for
 * a roommate called Arun) can be worked out from who it could be.
 */

// Capitalised words in saved memories that are not names.
const NOT_NAMES = new Set(
  "The This That These Those They Their There Then When Where What Which Who Why How And But Or For With From Into Onto Over Under After Before About Also Not His Her Him She He It Its In On At To Of As By If Is Are Was Were Be Been Has Have Had Do Does Did Will Would Can Could Should May Might Must Use Uses Used Prefers Likes Wants Works Lives Monday Tuesday Wednesday Thursday Friday Saturday Sunday January February March April May June July August September October November December Mondays Wednesdays Usually Always Never Sometimes Often Saved Email Phone Text Texts Call Calls Home Work Their An A I My Our Your One Two Three Four Five Six Seven Eight Nine Ten AM PM Gmail Google Calendar WhatsApp Telegram".split(" "),
);

let cache: { at: number; names: string[] } | undefined;

export function knownNames(): string[] {
  if (cache && Date.now() - cache.at < 5 * 60_000) return cache.names;
  const names = new Set<string>();
  for (const row of all("SELECT content FROM memories")) {
    for (const m of String(row.content).matchAll(/\b[A-Z][a-z]{2,}(?:[A-Z][a-z]+)?\b/g)) if (!NOT_NAMES.has(m[0])) names.add(m[0]);
  }
  for (const row of all("SELECT name, aliases FROM people")) for (const part of `${row.name} ${String(row.aliases).replace(/,/g, " ")}`.split(/\s+/)) if (/^[A-Z][a-z]{2,}$/.test(part) && !NOT_NAMES.has(part)) names.add(part);
  for (const person of recentPeople(120)) for (const part of person.split(/\s+/)) if (/^[A-Z][a-z]{2,}$/.test(part) && !NOT_NAMES.has(part)) names.add(part);
  cache = { at: Date.now(), names: [...names] };
  return cache.names;
}

/** People they know, by first and last name together. */
export const fullNames = (): string[] => [...new Set([...all("SELECT name FROM people").map((p) => String(p.name)), ...recentPeople(300)])].filter((n) => /^\p{Lu}[\p{L}'’-]+(?: \p{L}[\p{L}'’.-]*)+$/u.test(n));

/** For tests, and after memory changes. */
export const forgetNames = () => void (cache = undefined);

function distance(a: string, b: string, max: number): number {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++) row[j] = Math.min(prev[j] + 1, row[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = row;
  }
  return prev[b.length];
}

/**
 * Whether one name is probably another heard or spelled slightly wrong: every word of the
 * shorter one is the same as, or a slip or two away from, a word of the other, and at least
 * one is only a slip away. The same first name with a different surname is another person.
 */
export function nearlyTheSameName(a: string, b: string): boolean {
  const words = (s: string) => s.toLowerCase().split(/[^\p{L}]+/u).filter((w) => w.length >= 3);
  let [few, many] = [words(a), words(b)];
  if (few.length > many.length) [few, many] = [many, few];
  if (!few.length) return false;
  const slip = (w: string, v: string) => w !== v && w[0] === v[0] && Math.min(w.length, v.length) >= 4 && distance(w, v, w.length >= 8 ? 2 : 1) <= (w.length >= 8 ? 2 : 1);
  return few.every((w) => many.some((v) => v === w || slip(w, v))) && few.some((w) => !many.includes(w));
}

/**
 * Put right the names in something heard that are one slip away from a name the owner uses.
 * Only words the recogniser wrote as names (capitalised, not opening the sentence unless
 * nothing else fits) are touched, and only when exactly one known name is that close.
 */
export function fixNames(heard: string, names = knownNames()): string {
  if (!names.length) return heard;
  const known = new Set(names.map((n) => n.toLowerCase()));
  return heard.replace(/\b[A-Z][a-z]{3,}\b/g, (word, at: number) => {
    const w = word.toLowerCase();
    if (known.has(w) || NOT_NAMES.has(word)) return word;
    // The first word of a sentence is capitalised whatever it is.
    if (at === 0 || /[.!?]\s+$/.test(heard.slice(0, at))) return word;
    const max = w.length >= 8 ? 2 : 1;
    const close = names.filter((n) => n[0].toLowerCase() === w[0] && distance(w, n.toLowerCase(), max) <= max);
    return close.length === 1 ? close[0] : word;
  });
}
