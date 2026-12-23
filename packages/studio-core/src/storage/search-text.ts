// Text for a full-text index. Chinese has no spaces, so each run of it becomes
// its characters and character pairs in reading order, as Pi Book Atlas does:
// 自然法 → 自 自然 然 然法 法. A query is cut the same way and matched as one
// phrase, which finds exactly the runs that contain it, single characters too.
//
// The FTS table must use `tokenize = 'ascii'`: it splits at the spaces put here
// and leaves everything else alone, so SQLite's own Unicode tables never matter.

import { invalid } from "#protocol/errors.ts";

// With extensions, so that ー, which Hiragana and Katakana share, counts too.
const CJK = /[\p{scx=Han}\p{scx=Hiragana}\p{scx=Katakana}\p{scx=Hangul}\p{scx=Bopomofo}]/u;
const MAX_QUERY_LENGTH = 512;

function tokens(text: string): string[] {
  const found: string[] = [];
  for (const [word] of text.normalize("NFKC").toLowerCase().matchAll(/[\p{L}\p{N}]+/gu)) {
    let latin = "";
    let previous = "";
    // By code point: rare characters take two UTF-16 units.
    for (const char of word) {
      if (!CJK.test(char)) {
        latin += char;
        previous = "";
        continue;
      }
      if (latin) found.push(latin);
      latin = "";
      if (previous) found.push(previous + char);
      found.push(char);
      previous = char;
    }
    if (latin) found.push(latin);
  }
  return found;
}

/** What to store in the FTS column for this text. */
export function indexText(text: string): string {
  return tokens(text).join(" ");
}

/**
 * An FTS5 query for what a person typed, or null when nothing in it can be
 * searched. Words separated by spaces must all occur. Only letters and digits
 * survive, inside quotes, so no input is read as FTS5 syntax.
 */
export function matchQuery(input: string): string | null {
  if (input.length > MAX_QUERY_LENGTH) throw invalid([{ pointer: "", rule: "search.queryTooLong" }], "SearchQuery");
  const phrases = input.normalize("NFKC").split(/\s+/u).map(indexText).filter((phrase) => phrase !== "");
  return phrases.length === 0 ? null : [...new Set(phrases)].map((phrase) => `"${phrase}"`).join(" AND ");
}
