import { literalWord, formatShellCommand, shellAssignment, splitShellWords } from "@/lib/shell-words";
import { getBrowserStorage } from "@/lib/browser-storage";
import type { ClientError, Passage, TaskCheck, TaskContent } from "./studio-client";
import { newId } from "./new-id";

// What a person writes about a task (M4-ADR-0067): the form, what it makes of a
// task and a task of it, and the draft that outlives the tab. No requests here.

type Criterion = TaskContent["criteria"][number];
type Limits = NonNullable<TaskContent["limits"]>;
/** One way to tell that it is done. The order is the person's, and stays. */
export type CheckRow =
  | { id: string; kind: "command"; line: string; directory: string; seconds: number; /** Null when it is only the command once more. */ said: string | null }
  | { id: string; kind: "manual"; text: string }
  | { id: string; kind: "file"; path: string; said: string };
export interface TaskForm {
  /** Null when it is the first line of the objective. */
  title: string | null;
  objective: string;
  /** One path a line. Null for the whole project. */
  scope: string | null;
  checks: CheckRow[];
  limits: Record<keyof Limits, string>;
  /** What must be done before (`dependencies`), and what the form does not show and leaves as it is. */
  rest: Pick<TaskContent, "priority" | "inputs" | "dependencies">;
}

/** For all attempts together; each gets its part. */
export const DEFAULT_LIMITS: Limits = { attempts: 3, minutes: 180, tokens: 9_000_000 };
export const CHECK_SECONDS = 600;
const MAX_TITLE = 120;
export const titleOf = (objective: string): string => [...objective.split("\n").map((line) => line.trim()).find(Boolean) ?? ""].slice(0, MAX_TITLE).join("");

/** What the objective says besides its title, when that is its first line and all of it. */
export function withoutTitle({ title, objective }: Pick<TaskContent, "title" | "objective">): string {
  const [first, ...rest] = objective.trim().split("\n");
  return first.trim() === title ? rest.join("\n").trim() : objective;
}

const textOf = (limits: Limits): TaskForm["limits"] => ({ attempts: String(limits.attempts), minutes: String(limits.minutes), tokens: String(limits.tokens) });
export const emptyForm = (): TaskForm => ({ title: null, objective: "", scope: null, checks: [], limits: textOf(DEFAULT_LIMITS), rest: { priority: "normal", inputs: [], dependencies: [] } });

const WHOLE = "./";
export function formOf({ title, objective, allowedChanges, criteria, limits, priority, inputs, dependencies }: TaskContent): TaskForm {
  return {
    title: title === titleOf(objective) ? null : title, objective, scope: allowedChanges.length === 1 && allowedChanges[0] === WHOLE ? null : allowedChanges.join("\n"), limits: textOf(limits ?? DEFAULT_LIMITS), rest: { priority, inputs, dependencies },
    checks: criteria.map((criterion): CheckRow => {
      const { criterionId: id, description } = criterion;
      if (criterion.kind === "manual") return { id, kind: "manual", text: description };
      if (criterion.kind === "file") return { id, kind: "file", path: criterion.path, said: description };
      const line = formatShellCommand(criterion.run);
      return { id, kind: "command", line, directory: criterion.directory ?? "", seconds: criterion.timeoutSeconds, said: description === line ? null : description };
    }),
  };
}

/** A new way to tell, with a short name that no other one has. */
export function addCheck(checks: readonly CheckRow[], kind: "command" | "manual"): CheckRow[] {
  const prefix = kind === "command" ? "check" : "look";
  let number = 1;
  while (checks.some(({ id }) => id === `${prefix}-${number}`)) number += 1;
  const id = `${prefix}-${number}`;
  return [...checks, kind === "command" ? { id, kind, line: "", directory: "", seconds: CHECK_SECONDS, said: null } : { id, kind, text: "" }];
}

/** Another command. What was said of the one before says nothing about it. */
export const withLine = (row: Extract<CheckRow, { kind: "command" }>, line: string): CheckRow => ({ ...row, line, said: null });

/** The program and its arguments, as a shell would split them. No shell is there to do anything else, so what needs one is refused. */
export function wordsOf(line: string): string[] | null {
  const split = splitShellWords(line);
  if (!split.ok || split.words.length === 0 || shellAssignment(split.words[0])) return null;
  const isPattern = split.words.some(({ parts }) => parts.some((part) => part.type === "text" && part.quote === "none" && /[*?]/.test(part.value)));
  const words = split.words.map(literalWord);
  return isPattern || words.some((word) => word === undefined) ? null : words as string[];
}
/** A command as one line for the eye, or null when that says no more than the words that stand there already. */
export function commandBeside({ description, command }: Pick<TaskCheck, "description" | "command">): string | null {
  const line = command?.lines.join("") ?? null;
  return line === null || line === description || JSON.stringify(wordsOf(line) ?? line) === JSON.stringify(wordsOf(description)) ? null : line;
}
/** A path as people type it. Whether it is a folder is seen on the disk, when it has no "/" at its end. */
const typedPath = (text: string) => text.trim().replaceAll("\\", "/").replace(/^(\.\/)+(?=.)/, "");
export const numberOf = (text: string): number | null => {
  const digits = text.normalize("NFKC").replace(/[\s,_]/g, "");
  return /^\d{1,13}$/.test(digits) && Number(digits) > 0 ? Number(digits) : null;
};

export type FormProblem = { field: "objective" | "scope" | keyof Limits } | { field: "check"; id: string };
/** What the form says, or what is wrong with it. Empty rows say nothing. */
export function contentOf({ title, objective, scope, checks, limits, rest }: TaskForm): { content: TaskContent; problems: FormProblem[] } {
  const problems: FormProblem[] = [];
  if (!objective.trim()) problems.push({ field: "objective" });
  const paths = scope === null ? [WHOLE] : [...new Set(scope.split("\n").map(typedPath).filter(Boolean))];
  if (paths.some((path) => path !== WHOLE && (/^\/|^[A-Za-z]:|(^|\/)\.\.?(\/|$)|\/\//.test(path)))) problems.push({ field: "scope" });
  const criteria = checks.flatMap((row): Criterion[] => {
    if (row.kind === "file") return [{ criterionId: row.id, kind: "file", description: row.said, path: row.path }];
    if (row.kind === "manual") return row.text.trim() ? [{ criterionId: row.id, kind: "manual", description: row.text.trim() }] : [];
    if (!row.line.trim()) return [];
    const run = wordsOf(row.line);
    if (!run) problems.push({ field: "check", id: row.id });
    const directory = typedPath(row.directory).replace(/\/+$/, "");
    return [{ criterionId: row.id, kind: "command", description: row.said ?? formatShellCommand(run ?? []), run: run ?? [], ...(directory && directory !== "." ? { directory } : {}), timeoutSeconds: row.seconds }];
  });
  const amounts = { attempts: numberOf(limits.attempts), minutes: numberOf(limits.minutes), tokens: numberOf(limits.tokens) };
  for (const field of ["attempts", "minutes", "tokens"] as const) if (amounts[field] === null) problems.push({ field });
  return { content: { ...rest, title: title?.trim() || titleOf(objective), objective: objective.trim(), allowedChanges: paths, criteria, limits: amounts as Limits }, problems };
}
/** Whether it can begin as soon as it is saved. */
export const isComplete = ({ content, problems }: ReturnType<typeof contentOf>) => problems.length === 0 && content.criteria.length > 0 && content.allowedChanges.length > 0;

// Drafts

export interface TaskDraft {
  id: string;
  /** The revision that it began from; null for a task that Studio does not have yet. */
  base: number | null;
  from: TaskForm;
  form: TaskForm;
  /** Of a new one: the passage that it was begun with. */
  origin?: Passage;
}
const isSame = (one: unknown, other: unknown) => JSON.stringify(one) === JSON.stringify(other);
export const isDirty = ({ from, form }: Pick<TaskDraft, "from" | "form">) => !isSame(from, form);
/** `passage`: what a person has selected in a chat. It is theirs to change, and unsaved like any other. */
export const newTaskDraft = (passage?: Passage & { text: string }): TaskDraft => ({
  id: `task_${newId()}`, base: null, from: emptyForm(), form: { ...emptyForm(), ...(passage ? { objective: passage.text } : {}) }, ...(passage ? { origin: { session: passage.session, entry: passage.entry } } : {}),
});
export const draftOf = ({ id, revision, content }: { id: string; revision: number; content: TaskContent }): TaskDraft => ({ id, base: revision, from: formOf(content), form: formOf(content) });
/** The person has seen what the task says by now, and still wants what they changed: just those fields. */
export function keepMine({ from, form, id }: TaskDraft, now: { revision: number; content: TaskContent }): TaskDraft {
  const theirs = formOf(now.content);
  const over = <T extends object>(before: T, mine: T, now: T): T => Object.fromEntries((Object.keys(now) as (keyof T)[]).map((key) => [key, isSame(before[key], mine[key]) ? now[key] : mine[key]])) as T;
  return { id, base: now.revision, from: theirs, form: { ...over(from, form, theirs), rest: over(from.rest, form.rest, theirs.rest) } };
}

/** What a task waits for is chosen from the project's tasks. How they depend on each other is Studio's to judge. */
export const withFirst = ({ rest, ...form }: TaskForm, taskId: string): TaskForm => ({ ...form, rest: { ...rest, dependencies: [...rest.dependencies, { taskId: taskId as TaskContent["dependencies"][number]["taskId"], type: "requires" }] } });
export const withoutFirst = ({ rest, ...form }: TaskForm, taskId: string): TaskForm => ({ ...form, rest: { ...rest, dependencies: rest.dependencies.filter((one) => one.taskId !== taskId) } });
/** The chosen task that waits for this one already, when that is why it was refused. */
export function circleIn({ details }: ClientError, dependencies: TaskContent["dependencies"]): string | null {
  const [issue] = (details as { issues?: { rule: string; pointer: string }[] } | undefined)?.issues ?? [];
  return issue?.rule === "dependency.cycle" ? dependencies[Number(issue.pointer.split("/")[2])]?.taskId ?? null : null;
}

const PREFIX = "pi-web:studio-task:";
/** What nobody came back to for so long goes. */
export const KEPT_MS = 30 * 24 * 60 * 60 * 1000;
interface Kept<T> { at: number; cwd: string; value: T }
const keyOf = (what: string, id: string) => `${PREFIX}${what}:${id}`;

/** `put`: what is to go into the library. `select`: what is chosen there for the project. */
type Written = "draft" | "note" | "put" | "select";
/** Keeps something that a person writes, by the task or question that it is for; null forgets it. False when the browser does not take it. */
export function keepWritten<T>(what: Written, cwd: string, id: string, value: T | null): boolean {
  const storage = getBrowserStorage();
  if (!storage) return value === null;
  try {
    if (value === null) storage.removeItem(keyOf(what, id));
    else storage.setItem(keyOf(what, id), JSON.stringify({ at: Date.now(), cwd, value } satisfies Kept<T>));
    return true;
  } catch {
    return false;
  }
}
/** All that was kept for this folder, by its ID. What is too old, or cannot be read, goes. */
export function writtenFor<T>(what: Written, cwd: string): Map<string, T> {
  const found = new Map<string, T>();
  const storage = getBrowserStorage();
  if (!storage) return found;
  const start = keyOf(what, "");
  for (const key of Array.from({ length: storage.length }, (_, index) => storage.key(index)).filter((name): name is string => name?.startsWith(start) === true)) {
    try {
      const kept = JSON.parse(storage.getItem(key) ?? "null") as Kept<T> | null;
      if (!kept || typeof kept.at !== "number" || Date.now() - kept.at > KEPT_MS) storage.removeItem(key);
      else if (kept.cwd === cwd) found.set(key.slice(start.length), kept.value);
    } catch { /* storage is optional */ }
  }
  return found;
}
