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

/** Whether the last token has three characters or more. Those cut from Chinese never have. */
const isBeginning = (phrase: string) => /[^ ]{3}$/u.test(phrase);

/** What to store in the FTS column for this text. */
export function indexText(text: string): string {
  return tokens(text).join(" ");
}

/**
 * An FTS5 query for what a person typed, or null when nothing in it can be
 * searched. Words separated by spaces must all occur. Only letters and digits
 * survive, inside quotes, so no input is read as FTS5 syntax.
 *
 * With `beginnings`, a word in letters of an alphabet also finds the words that
 * begin with it: "signal" finds "signals", "tilemap" finds "TileMapLayer".
 * Shorter than three letters it would find too much. Chinese needs none of
 * this, since every character is found wherever it stands.
 */
export function matchQuery(input: string, { beginnings = false }: { beginnings?: boolean } = {}): string | null {
  if (input.length > MAX_QUERY_LENGTH) throw invalid([{ pointer: "", rule: "search.queryTooLong" }], "SearchQuery");
  const phrases = input.normalize("NFKC").split(/\s+/u).map(indexText).filter((phrase) => phrase !== "");
  return phrases.length === 0 ? null : [...new Set(phrases)].map((phrase) => `"${phrase}"${beginnings && isBeginning(phrase) ? " *" : ""}`).join(" AND ");
}

/**
 * Whether every word of the query that has symbols in it, such as `C++` or
 * `.NET`, stands in one of the texts as it was typed, apart from case and width.
 * `matchQuery` ignores symbols, so what it finds for such a word are only
 * candidates (M0-ADR-0012, decision 6).
 */
export function containsSymbols(input: string, texts: readonly string[]): boolean {
  const plain = (text: string) => text.normalize("NFKC").toLowerCase();
  const all = plain(texts.join("\n"));
  return plain(input).split(/\s+/u).every((word) => !/[^\p{L}\p{N}]/u.test(word) || all.includes(word));
}
