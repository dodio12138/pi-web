// Tokens, estimated from how much text there is (M3-ADR-0042). Every provider
// counts in its own way and none can be asked here, so there are two numbers.
// They are never mixed with what a provider did count.

import type { EntryContent } from "#protocol/session.ts";
import { sizeOf, type ContentSize, type TextSize } from "#protocol/text-size.ts";

/** Other rules give other numbers, so they need another one here. */
export const COUNTER_RULES = 1;

export interface Tokens {
  /** What it usually comes to. */
  estimate: number;
  /** What to keep room for. */
  upTo: number;
}

export const NOTHING: ContentSize = { letters: 0, signs: 0, wide: 0, images: 0 };
export const addSizes = (a: ContentSize, b: TextSize & { images?: number }): ContentSize =>
  ({ letters: a.letters + b.letters, signs: a.signs + b.signs, wide: a.wide + b.wide, images: a.images + (b.images ?? 0) });

/** Around each message or quote: its role, and what separates it from the next. */
export const FRAME = 8;
/** Pi's own figure for a picture, and the most that a provider names for one. */
const IMAGE: Tokens = { estimate: 1200, upTo: 4784 };

/**
 * Pi itself takes four characters for a token, also Chinese ones, of which each
 * is about one. No tokenizer in use needs more than a token for a digit or a
 * sign, or than two for a unit of another script; two letters are seldom one.
 */
export function tokensOf({ letters, signs, wide, images }: ContentSize): Tokens {
  return {
    estimate: Math.ceil((letters + signs) / 4) + wide + images * IMAGE.estimate,
    upTo: FRAME + Math.ceil(letters / 2) + signs + 2 * wide + images * IMAGE.upTo,
  };
}
export const addTokens = (a: Tokens, b: Tokens): Tokens => ({ estimate: a.estimate + b.estimate, upTo: a.upTo + b.upTo });

/** All that goes to the model of an entry, without the host's instructions. */
export function sizeOfContent({ role, parts, result, fixed }: EntryContent): ContentSize {
  if (fixed && role !== "summary") return NOTHING;
  let size = result ? addSizes(NOTHING, sizeOf(result.callId + result.name)) : NOTHING;
  for (const part of parts) {
    if (part.kind === "image") size = addSizes(size, { ...NOTHING, images: 1 });
    else if (part.kind === "text") size = addSizes(size, sizeOf(part.text));
    else size = addSizes(part.kind === "toolCall" ? addSizes(size, sizeOf(part.callId)) : size, part.size);
  }
  return size;
}
