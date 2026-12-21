/**
 * Whether two lines of words are the same thing to do, said twice. Used to keep one thing from
 * being put on the list a second time. It errs towards "different": two things are the same
 * only when nearly all the telling words of the shorter one are in the other.
 */

const SMALL = new Set(
  "the and for with from that this about into onto your you their them they have has had was were will would should could been being than then when what which while where who whom also just only still some any all not but are its his her our out off per via yet get got set put let make made take took give gave need needs want wants time today tomorrow tonight morning evening week weekend before after once reminder remind".split(" "),
);

/** The telling words of a line: lower case, three letters or more, plurals folded, small words dropped. */
export function tellingWords(text: string): Set<string> {
  const out = new Set<string>();
  for (const raw of text.toLowerCase().normalize("NFKC").split(/[^\p{L}\p{N}]+/u)) {
    // A number tells two things apart however short it is ("chapter 3", "chapter 4").
    if ((raw.length < 3 && !/\d/.test(raw)) || SMALL.has(raw)) continue;
    const w = raw.length > 4 && raw.endsWith("s") && !raw.endsWith("ss") ? raw.slice(0, -1) : raw;
    if (!SMALL.has(w)) out.add(w);
  }
  return out;
}

/**
 * True when the two lines share at least three telling words and those are four fifths or more
 * of the shorter line's. They must also be half or more of the longer line's, unless five or
 * more are shared: a short line of three words that merely sits inside a long one about more
 * than that is not the same thing, while a long line that repeats a whole shorter one with
 * details added is.
 */
export function sameThing(a: string, b: string): boolean {
  const [x, y] = [tellingWords(a), tellingWords(b)];
  const [small, big] = x.size <= y.size ? [x, y] : [y, x];
  if (small.size < 3) return small.size > 0 && small.size === big.size && [...small].every((w) => big.has(w));
  const shared = [...small].filter((w) => big.has(w)).length;
  return shared >= 3 && shared / small.size >= 0.8 && (shared / big.size >= 0.5 || shared >= 5);
}
