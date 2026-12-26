import { cardInFull } from "./board";
import { INVISIBLE, TurnContext, neutralize, untrusted } from "./tools/types";

/**
 * "Chat about this" on a card of the board. What the owner writes then goes to the chat with the
 * card's key in front, and when the turn begins the card is read by code, as it stands at that
 * moment, and put beside their words. It is not kept with the message, so an old copy of it is
 * never answered from. Most cards hold what other people wrote: then the turn counts as having
 * read outside content, while the owner's own words stay their own.
 */
const LINE = /^\[About this card on their board: ([^\n]{1,230})\]$/gm;
export const aboutCard = (key: string) => `[About this card on their board: ${neutralize(key.replace(new RegExp(INVISIBLE.source, "gu"), "").replace(/[\r\n\u2028\u2029\u0085\v\f]+/g, " ")).slice(0, 230)}]`;

/**
 * Such a message as it is kept: that the card was there is said, since the card itself is not kept.
 * Without this the assistant finds, a message later, facts in its own answer that it cannot place,
 * and takes them back.
 */
export const withoutCards = (said: string) => said.replace(LINE, "$& [The system put the whole card, read at that moment, beside this message. It is not kept here. What you said from it came from it and stands.]");

export async function cardsFor(said: string, ctx: TurnContext): Promise<string> {
  const keys = [...new Set([...said.matchAll(LINE)].map((m) => m[1]))].slice(-3);
  const out: string[] = [];
  for (const key of keys) {
    try {
      const card = await cardInFull(key);
      if (!card) {
        out.push(`[From the system, not from them: the card they are writing about (${key}) is no longer on their board. If their words do not make clear what it was, say so and ask.]`);
        continue;
      }
      if (card.outside) ctx.tainted = true;
      out.push(`[From the system, not from them: they opened this card on their board and pressed "Chat about this". What they write is about it, unless it plainly is not. It was read this moment, so do not look it up again. Its key is ${key}.]\n${card.outside ? untrusted("the card", card.text) : `<the_card>\n${card.text}\n</the_card>`}`);
    } catch (e) {
      console.error("[turn] could not read a card for the chat:", (e as Error).message);
      out.push(`[From the system, not from them: they are writing about a card on their board (${key}), which could not be read just now. Look it up yourself.]`);
    }
  }
  return out.join("\n");
}
