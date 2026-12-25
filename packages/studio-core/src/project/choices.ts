// What a person says about the files that are not Studio's to change (M2-ADR-0032).
// Which files those are is the plan's business.

import { posix } from "node:path";
import { MAX_ISSUES, StudioError, type Issue } from "#protocol/errors.ts";
import { relativePathProblem } from "#protocol/path.ts";
import { issueAt } from "#project/change-journal.ts";

const CHOICES = ["keep", "replace", "beside"] as const;
/**
 * `keep`: the file stays, and is the person's from then on. `replace`: Studio's
 * takes its place, and it goes to `.studio/replaced/`. `beside`: as `keep`, and
 * Studio's is written next to it.
 */
export type ConflictChoice = (typeof CHOICES)[number];
/** Paths of the project, by what is to happen there. One that ends in "/" stands for every conflict below that directory. */
export type ConflictChoices = Partial<Record<ConflictChoice, readonly string[]>>;

export function choiceError(issues: readonly Issue[]): StudioError {
  return new StudioError("PLAN_INVALID", { issues: issues.slice(0, MAX_ISSUES) }, {
    message: `${issues.length === 1 ? "A choice does" : `${issues.length} choices do`} not fit the project. Each has to name a file in conflict, or a directory with one, and only once; and beside a file that is no longer wanted there is nothing to put. Nothing was changed.`,
  });
}

/** The choice of each path, as given. */
export function readChoices(choices: ConflictChoices = {}): ReadonlyMap<string, ConflictChoice> {
  const found = new Map<string, ConflictChoice>();
  const issues: Issue[] = [];
  for (const choice of CHOICES) {
    for (const path of choices[choice] ?? []) {
      const rule = relativePathProblem(path.endsWith("/") ? path.slice(0, -1) : path) ?? (found.has(path) ? "choice.duplicate" : null);
      if (rule) issues.push(issueAt(path, rule));
      else found.set(path, choice);
    }
  }
  if (issues.length > 0) throw choiceError(issues);
  return found;
}

/** What was chosen for a file: by its own path, or else by the nearest directory. */
export function choiceFor(choices: ReadonlyMap<string, ConflictChoice>, path: string): ConflictChoice | undefined {
  let choice = choices.get(path);
  for (let end = path.lastIndexOf("/"); !choice && end > 0; end = path.lastIndexOf("/", end - 1)) choice = choices.get(path.slice(0, end + 1));
  return choice;
}

/** Choices that stand for none of these paths: mistyped, or made for a project that has changed since. */
export const unusedChoices = (choices: ReadonlyMap<string, ConflictChoice>, paths: readonly string[]): Issue[] =>
  [...choices.keys()].filter((given) => !paths.some((path) => (given.endsWith("/") ? path.startsWith(given) : path === given))).map((given) => issueAt(given, "choice.noConflict"));

/** Where the new file goes that is not to take the old one's place: `hero.png` → `hero.studio-new.png`. */
export function besidePath(path: string): string {
  const extension = posix.extname(path);
  return `${path.slice(0, path.length - extension.length)}.studio-new${extension}`;
}
