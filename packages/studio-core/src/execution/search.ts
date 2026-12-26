// Searching text for an agent (M4-ADR-0053). A pattern comes from a model and may
// take for ever, so it runs where it can be interrupted. Programs that search
// would read what the gate refuses, and Pi would download one that is not there.

import { Script, createContext } from "node:vm";

const MAX_PATTERN_MS = 2000;

/** Gives the places in `texts` that match. A pattern that is none is a SyntaxError, and one that takes too long, too. */
function matcher(source: string, flags: string): (texts: readonly string[]) => number[] {
  const context = createContext({ source, flags, texts: null as string | null });
  const run = (code: string): unknown => {
    try {
      return new Script(code).runInContext(context, { timeout: MAX_PATTERN_MS });
    } catch (error) {
      const isLate = (error as NodeJS.ErrnoException).code === "ERR_SCRIPT_EXECUTION_TIMEOUT";
      throw new SyntaxError(isLate ? "This pattern takes too long. Use a simpler one, or literal text." : `This pattern is not valid: ${String((error as Error).message).slice(0, 200)}`);
    }
  };
  run("var pattern = new RegExp(source, flags)");
  return (texts) => {
    context.texts = JSON.stringify(texts);
    return JSON.parse(run("var found = []; JSON.parse(texts).forEach((text, at) => { if (pattern.test(text)) found.push(at); }); JSON.stringify(found)") as string) as number[];
  };
}

const escaped = (text: string) => text.replace(/[\\^$.*+?()[\]{}|/-]/g, "\\$&");

export function lineMatcher(pattern: string, { isLiteral, ignoreCase }: { isLiteral: boolean; ignoreCase: boolean }): (lines: readonly string[]) => number[] {
  return matcher(isLiteral ? escaped(pattern) : pattern, ignoreCase ? "i" : "");
}

/** `*` and `?` stay within a name, `**` does not, `{a,b}` is either, `[ab]` one of these. Without a "/" it is about the name alone, at any depth. */
export function globSource(glob: string): string {
  const given = glob.replace(/^(?:\.\/)+/, "").replace(/^\/+/, "");
  let depth = 0;
  const source = given.replace(/\*\*\/|\*\*|\*|\?|\[[!^]?[^\]/]+\]|[{},]|\\?[^]/g, (part) => {
    if (part === "**/") return "(?:[^/]*/)*";
    if (part === "**") return ".*";
    if (part === "*") return "[^/]*";
    if (part === "?") return "[^/]";
    if (part.length > 2 && part.startsWith("[")) return `[${/^\[[!^]/.test(part) ? "^/" : ""}${part.slice(/^\[[!^]/.test(part) ? 2 : 1, -1).replace(/[\\[\]^]/g, "\\$&")}]`;
    if (part === "{") { depth += 1; return "(?:"; }
    if (part === "}" && depth > 0) { depth -= 1; return ")"; }
    if (part === "," && depth > 0) return "|";
    return escaped(part.length > 1 ? part.slice(1) : part);
  });
  return `${given.includes("/") ? "^" : "(?:^|/)"}${source}${")".repeat(depth)}$`;
}
export function globMatcher(glob: string): (paths: readonly string[]) => string[] {
  const matching = matcher(globSource(glob), "s");
  return (paths) => matching(paths).map((at) => paths[at]);
}
