// Looking into the files of a draft for what should not leave a project
// (M5-ADR-0071). It says where something stands and never what. That it finds
// nothing means nothing: most secrets look like any other text.

import { holdsPrivateKey } from "#protocol/file-names.ts";

/** What would tell where this came from: folders of this machine, and its user's name. */
export interface OwnWords { paths: readonly string[]; user: string }

export type TextRule = "secret.privateKey" | "secret.token" | "file.lfsPointer" | "secret.assigned" | "private.path" | "private.user";
/** What keeps a file out. The others are for a person to look at. */
export const REFUSED_TEXT: ReadonlySet<TextRule> = new Set(["secret.privateKey", "secret.token", "file.lfsPointer"]);
export interface Mark { rule: TextRule; /** Not of a private key, which can also stand in a file that has no lines. */ line?: number }

/** Keys that their issuer begins with words of its own. */
const TOKEN = /\b(?:sk-(?:ant-|proj-)?[\w-]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_\w{20,}|glpat-[\w-]{20,}|npm_[A-Za-z0-9]{30,}|xox[abeoprs]-[\w-]{10,}|(?:AKIA|ASIA)[A-Z0-9]{16}\b|AIza[\w-]{30,}|hf_[A-Za-z0-9]{30,})/g;
/** A value that is given to a secret's name, long, unbroken and with a digit, or a password in an address. */
const ASSIGNED = /(?:password|passwd|secret|token|api[_-]?key|access[_-]?key)["']?\s{0,8}[:=]\s{0,8}["']?(?=[\w+/.-]{0,200}\d)[\w+/.-]{12,}|\b[a-z][a-z0-9+.-]{0,20}:\/\/[^\s/:@"'`]{1,100}:[^\s/@"'`]{3,100}@/gi;
/** Written to show what one looks like. */
const isPlaceholder = (text: string) => /example|placeholder|your[_-]/i.test(text) || new Set(text.slice(-20)).size < 8;
const isKey = (text: string) => /\d/.test(text) && !isPlaceholder(text);

const LFS_POINTER = "version https://git-lfs.github.com/spec/v1\n";
/** As Git tells a text from anything else. */
const LOOKED_AT_FOR_ZERO = 8000;
/** More than any match, or header of a private key, is long. What is cut by a chunk's border is still seen. */
const OVERLAP = 512;
const MOST_LINES = 5;

/** In the form in which chunks are searched: every byte one character, whatever text it is a part of. */
const asBytes = (text: string) => Buffer.from(text, "utf8").toString("latin1");
const escaped = (text: string) => text.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");

/** `own`: without it only what keeps a file out is looked for. */
export function textScan(own?: OwnWords) {
  const searches: [TextRule, RegExp, (text: string) => boolean][] = [["secret.token", TOKEN, isKey]];
  if (own) {
    searches.push(["secret.assigned", ASSIGNED, (text) => !isPlaceholder(text)]);
    const paths = own.paths.filter((path) => path.length > 3).map((path) => escaped(asBytes(path)));
    if (paths.length > 0) searches.push(["private.path", new RegExp(paths.join("|"), "g"), () => true]);
    // A shorter one is a part of too many words, and these are nobody's.
    if (own.user.length > 2 && !["root", "admin", "user", "node"].includes(own.user)) searches.push(["private.user", new RegExp(`(?<![\\w\\x80-\\xff])${escaped(asBytes(own.user))}(?![\\w\\x80-\\xff])`, "g"), () => true]);
  }
  const lines = new Map<TextRule, Set<number>>();
  let [tail, tailLine, isText, isFirst, hasKey] = ["", 1, true, true, false];
  return {
    add(chunk: Uint8Array): void {
      const bytes = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
      if (isFirst) isText = !bytes.subarray(0, LOOKED_AT_FOR_ZERO).includes(0);
      const text = tail + bytes.toString("latin1");
      hasKey ||= text.includes("PRIVATE KEY") && holdsPrivateKey(Buffer.from(text, "latin1"));
      if (isText) {
        const mark = (rule: TextRule, at: number) => {
          const found = lines.get(rule) ?? new Set();
          lines.set(rule, found);
          if (found.size >= MOST_LINES) return;
          let line = tailLine;
          for (let end = text.indexOf("\n"); end >= 0 && end < at; end = text.indexOf("\n", end + 1)) line += 1;
          found.add(line);
        };
        if (isFirst && text.startsWith(LFS_POINTER)) mark("file.lfsPointer", 0);
        for (const [rule, pattern, counts] of searches) {
          if ((lines.get(rule)?.size ?? 0) >= MOST_LINES) continue;
          for (const match of text.matchAll(pattern)) {
            // Within what was searched with the chunk before.
            if (match.index + match[0].length > tail.length && counts(match[0])) mark(rule, match.index);
          }
        }
      }
      const next = text.slice(-OVERLAP);
      for (let end = text.indexOf("\n"); end >= 0 && end < text.length - next.length; end = text.indexOf("\n", end + 1)) tailLine += 1;
      tail = next;
      isFirst = false;
    },
    marks(): Mark[] {
      return [...(hasKey ? [{ rule: "secret.privateKey" as const }] : []), ...[...lines].flatMap(([rule, found]) => [...found].map((line) => ({ rule, line })))];
    },
  };
}
