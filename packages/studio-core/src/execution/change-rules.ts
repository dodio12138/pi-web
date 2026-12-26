// What a person should look at first in the work of an agent (M4-ADR-0061). Pure.
//
// These are rules about names and kinds, no judgement: a file without a mark can
// do harm as well. A mark only moves a change to the front.

import { compareCodeUnits } from "#protocol/canonical.ts";
import type { TaskContent } from "#execution/task-content.ts";
import { ruleAgainst } from "#execution/gate-rules.ts";
import type { Change, Result } from "#execution/result-records.ts";

/**
 * In the order in which they are shown.
 * - `outside`: the task does not allow it, so the result cannot be accepted.
 * - `check`: a check of the task names this file, or a folder that it is in.
 * - `link`, `module`: it stands for something that is elsewhere.  - `program`: it can be run, or is written to be.
 * - `settings`: tools read files with such names by themselves: hidden ones, and those that say how something is built, started or tested.
 * - `instructions`: Agents read it as what they are to do.
 * - `testGone`, `testLess`: by its name it is a test, and it was deleted, or lines were taken out of it.
 */
export const CHANGE_MARKS = ["outside", "check", "link", "module", "program", "settings", "instructions", "testGone", "testLess"] as const;
export type ChangeMark = (typeof CHANGE_MARKS)[number];
export interface MarkedChange extends Change { marks: ChangeMark[] }

const SETTINGS = [
  /\.(json[c5]?|toml|ya?ml|cfg|conf|ini|lock|properties|plist|xml|gradle(\.kts)?|mk|cmake|godot|gdextension|import|csproj|props|targets|sln|gemspec)$/i,
  // Named for what they are, whatever language they are in: Makefile, vite.config.ts, setup.py, build.rs.
  /^[A-Z][A-Za-z]*file(\.\w+)?$/, /^CMakeLists\.txt$|\.(config|setup|rc)\.\w+$|^(setup|conftest|build|noxfile|gulpfile|gruntfile|manage)\.\w+$|^requirements.*\.txt$/i,
];
const INSTRUCTIONS = /^((agents|claude|gemini|copilot|cursor|skill)\b.*|(append_)?system)\.(md|mdc|txt)$/i;
const TESTS = [/(^|[/._-])(tests?|specs?|__tests__|__snapshots__|fixtures)([/._-]|$)/i, /[a-z]Tests?\.\w+$/];

/** The paths that a check names, below the project. Of a text for a shell every word is one. */
function namedBy(criteria: TaskContent["criteria"]): string[] {
  const found = new Set<string>();
  for (const criterion of criteria) {
    if (criterion.kind !== "command") continue;
    for (const word of criterion.run.flatMap((text) => text.split(/[\s;&|'"`()<>=:,]+/))) {
      const parts: string[] = criterion.directory ? criterion.directory.split("/") : [];
      for (const part of word.split("/")) {
        if (part === "..") parts.pop();
        else if (part !== "" && part !== ".") parts.push(part);
      }
      // The folder itself is no word about a file.
      if (word !== "" && !word.startsWith("/") && parts.join("/") !== (criterion.directory ?? "")) found.add(parts.join("/"));
    }
  }
  return [...found];
}

export function markedChanges({ changes, prefix }: Pick<Result, "changes" | "prefix">, { allowedChanges, criteria }: Pick<TaskContent, "allowedChanges" | "criteria">): MarkedChange[] {
  const named = namedBy(criteria);
  const marksOf = ({ path, kind, before, after, removed, isScript }: Change): ChangeMark[] => {
    const own = path.startsWith(prefix) ? path.slice(prefix.length) : null;
    const name = path.slice(path.lastIndexOf("/") + 1);
    const isTest = TESTS.some((pattern) => pattern.test(own ?? path));
    const is: Record<ChangeMark, boolean> = {
      outside: own === null || ruleAgainst("change", own, { allowedChanges, readable: [] }) !== null,
      check: own !== null && named.some((one) => own === one || own.startsWith(`${one}/`)),
      link: after?.mode === "120000", module: after?.mode === "160000" || before?.mode === "160000",
      program: after?.mode === "100755" || (isScript && after !== null),
      settings: path.split("/").some((part) => part.startsWith(".")) || SETTINGS.some((pattern) => pattern.test(name)),
      instructions: INSTRUCTIONS.test(name),
      testGone: isTest && kind === "deleted", testLess: isTest && kind !== "deleted" && before !== null && (removed === null || removed > 0),
    };
    return CHANGE_MARKS.filter((mark) => is[mark]);
  };
  const rank = ({ marks }: MarkedChange) => (marks.length === 0 ? CHANGE_MARKS.length : CHANGE_MARKS.indexOf(marks[0]));
  return changes.map((change) => ({ ...change, marks: marksOf(change) })).sort((a, b) => rank(a) - rank(b) || compareCodeUnits(a.path, b.path));
}
