// Text for a full-text index. Chinese has no spaces, so each run of it becomes
// its characters and character pairs in reading order, as Pi Book Atlas does:
// 自然法 → 自 自然 然 然法 法. A query is cut the same way and matched as one
// phrase, which finds exactly the runs that contain it, single characters too.
//
// The FTS table must use `tokenize = 'ascii'`: it splits at the spaces put here
// and leaves everything else alone, so SQLite's own Unicode tables never matter.

import { invalid } from "#protocol/errors.ts";

// With extensions, so that ー, which Hiragana and Katakana share, counts too.
const CJK_CLASS = "[\\p{scx=Han}\\p{scx=Hiragana}\\p{scx=Katakana}\\p{scx=Hangul}\\p{scx=Bopomofo}]";
const CJK = new RegExp(CJK_CLASS, "u");
const MAX_QUERY_LENGTH = 512;

/** Without case and width. */
const plain = (text: string) => text.normalize("NFKC").toLowerCase();
function assertQueryLength(input: string): void {
  if (input.length > MAX_QUERY_LENGTH) throw invalid([{ pointer: "", rule: "search.queryTooLong" }], "SearchQuery");
}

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
  assertQueryLength(input);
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
  const all = plain(texts.join("\n"));
  return plain(input).split(/\s+/u).every((word) => !/[^\p{L}\p{N}]/u.test(word) || all.includes(word));
}

/** A place in a text, by UTF-16 offsets. */
export interface Place { start: number; end: number }

/** A letter or digit of an alphabet, which belongs to a word with those beside it. */
const LETTER = `(?:(?!${CJK_CLASS})[\\p{L}\\p{N}])`;

function patternOf(word: string): { pattern: RegExp; parts: string[] } {
  const hasSymbols = /[^\p{L}\p{N}]/u.test(word);
  // An index sees no symbol between a word and the Chinese beside it, so there may be some.
  const parts = hasSymbols ? [word] : word.match(new RegExp(`${CJK_CLASS}+|${LETTER}+`, "gu"))!;
  const literal = parts.map((part) => part.replace(/[\\^$.*+?()[\]{}|/]/g, "\\$&")).join("[^\\p{L}\\p{N}]*");
  const [first, last] = [[...word][0], [...word].at(-1)!].map((char) => new RegExp(LETTER, "u").test(char));
  return { pattern: new RegExp(`${first ? `(?<!${LETTER})` : ""}${literal}${last ? `(?!${LETTER})` : ""}`, "gu"), parts };
}

/** So many different words of what a person wrote are looked for, the first ones. */
const MAX_WORDS = 64;

/**
 * Which words of one text stand in others, by the rules of `textFinder`: words
 * in letters, and Chinese characters and pairs of them, since nothing says where
 * a word ends there. Gives the numbers of the words it finds, of those that are
 * asked for. Null when there is none.
 */
export function sharedWords(input: string): ((text: string, among?: readonly number[]) => number[]) | null {
  const list = [...new Set(tokens(input.slice(0, 4 * MAX_QUERY_LENGTH)))].slice(0, MAX_WORDS);
  // Chinese is found wherever it stands, and needs no look at what is beside it. The first character of a pair is listed before the pair.
  const words = list.map((word) => (CJK.test(word) ? { word, first: list.indexOf([...word][0]), pattern: null } : { word, first: -1, pattern: new RegExp(patternOf(word).pattern.source, "u") }));
  if (words.length === 0) return null;
  const all = [...words.keys()];
  return (text, among = all) => {
    const whole = plain(text);
    // Without its first character a pair need not be looked for, which in a long text takes time.
    const missing = new Set<number>();
    return among.filter((index) => {
      const { word, first, pattern } = words[index];
      const isIn = !missing.has(first) && whole.includes(word) && (pattern === null || pattern.test(whole));
      if (!isIn) missing.add(index);
      return isIn;
    });
  };
}

/** Characters that may become one, or several, without case and width. */
const CLUSTER = /\P{M}[\p{M}\uff9e\uff9f\u1160-\u11ff]*|\p{M}+/gu;

/** Where in `line` places of its plain form come from, in order. The whole line when that cannot be said. */
function placesIn(line: string, folded: string, found: readonly Place[]): Place[] {
  const places = found.map(() => ({ start: 0, end: line.length }));
  let [at, starts, ends] = [0, 0, 0];
  for (const { index, 0: cluster } of line.matchAll(CLUSTER)) {
    at += plain(cluster).length;
    for (; starts < found.length && found[starts].start < at; starts += 1) places[starts].start = index;
    for (; ends < found.length && found[ends].end <= at; ends += 1) places[ends].end = index + cluster.length;
  }
  return at === folded.length ? places : found.map(() => ({ start: 0, end: line.length }));
}

/**
 * Finds what a person typed in a text itself, by the rules of `matchQuery`, and
 * says where: for each word all its places in order, or null when one is missing.
 * A word with symbols counts only as it was typed. Null for a query without a word.
 */
export function textFinder(input: string): ((text: string) => Place[][] | null) | null {
  assertQueryLength(input);
  const words = [...new Set(plain(input).split(/\s+/u))].filter((word) => word !== "").map(patternOf);
  if (words.length === 0) return null;
  return (text) => {
    const whole = plain(text);
    if (!words.every(({ parts }) => parts.every((part) => whole.includes(part)))) return null;
    const all = words.map((): Place[] => []);
    // No word goes over the end of a line.
    for (const { index, 0: line } of text.matchAll(/[^\r\n]+/g)) {
      const folded = plain(line);
      words.forEach(({ pattern, parts }, word) => {
        if (!parts.every((part) => folded.includes(part))) return;
        const found = Array.from(folded.matchAll(pattern), (match) => ({ start: match.index, end: match.index + match[0].length }));
        if (found.length > 0) for (const { start, end } of placesIn(line, folded, found)) all[word].push({ start: index + start, end: index + end });
      });
    }
    return all.every((places) => places.length > 0) ? all : null;
  };
}
