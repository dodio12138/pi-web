import type { TaskRow } from "./studio-client";

// Several tasks at once (M6-ADR-0079): which can be chosen in the list, what
// comes along, and what can be done with them. No requests and no state here.
// Whether they can really begin is Studio's to say, on the page before the start.

/** As many as can begin at once, or be in a workflow of the library. */
export const MOST_TASKS = 100;
export const isEnded = ({ moment }: Pick<TaskRow, "moment">): boolean => moment === "accepted" || moment === "givenUp";

/** The tasks that have to begin with this one, because it waits for them. Null when it cannot begin whatever comes along. */
export function comesWith(row: TaskRow, rows: readonly TaskRow[]): string[] | null {
  const found = new Set<string>([row.id]);
  for (const id of found) {
    const one = rows.find((other) => other.id === id);
    // What is in a workflow already goes its own way, and one that was given up, or is gone, never comes.
    if (!one || one.workflow || !["ready", "waitsFor"].includes(one.moment)) return null;
    for (const { id: first } of one.waitsFor) found.add(first);
  }
  found.delete(row.id);
  return [...found];
}
/** What has ended can still be kept as a workflow. */
export const canChoose = (row: TaskRow, rows: readonly TaskRow[]): boolean => isEnded(row) || comesWith(row, rows) !== null;

export interface TaskChoice {
  chosen: ReadonlySet<string>;
  /** Those that come along, each with the titles of the chosen ones that wait for it. */
  along: ReadonlyMap<string, string[]>;
  /** All of these, in the order of the list. */
  tasks: TaskRow[];
  /** Whether none of them has ended. */
  canBegin: boolean;
}
/** `ids`: what the person has ticked. What cannot be chosen any more is left out. */
export function choiceOf(ids: readonly string[], rows: readonly TaskRow[]): TaskChoice {
  const wanted = new Set(ids);
  const picked = rows.filter((row) => wanted.has(row.id) && canChoose(row, rows));
  const chosen = new Set(picked.map(({ id }) => id));
  const along = new Map<string, string[]>();
  for (const row of picked) for (const id of isEnded(row) ? [] : comesWith(row, rows)!) if (!chosen.has(id)) along.set(id, [...along.get(id) ?? [], row.title]);
  return { chosen, along, tasks: rows.filter(({ id }) => chosen.has(id) || along.has(id)), canBegin: picked.length > 0 && !picked.some(isEnded) };
}
export const toggled = (ids: readonly string[], id: string): string[] => (ids.includes(id) ? ids.filter((one) => one !== id) : [...ids, id]);

/** Several that were begun at once and are not over. */
export interface Flow { id: string; left: number; isPaused: boolean; /** Something of it goes on or comes by itself, so there is something to hold up. */ canPause: boolean; canStop: boolean }
export function flowsOf(rows: readonly TaskRow[]): Flow[] {
  const found = new Map<string, TaskRow[]>();
  for (const row of rows) if (row.workflow && row.workflow.tasks > 1) found.set(row.workflow.id, [...found.get(row.workflow.id) ?? [], row]);
  return [...found].map(([id, own]) => {
    const { left, isPaused } = own[0].workflow!;
    const has = (...moments: TaskRow["moment"][]) => own.some(({ moment }) => moments.includes(moment));
    // How to stop again what may not have stopped is said on its own page.
    const canStop = !has("stopping", "stopUnknown");
    return { id, left, isPaused, canStop, canPause: canStop && !isPaused && has("working", "checking", "asking", "queued") };
  });
}
