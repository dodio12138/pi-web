// Commands that a person can paste into any shell (fork only): how Studio's
// command line is started here, and which one leads on where a task is stuck and
// the page has no button for it. Runs beside the server only. Such a line holds
// places of this machine, so it goes to the person's own page and nowhere else.

// @ts-expect-error TS5097: Node needs the extension.
import { commandLine, shellWord } from "../packages/studio-core/src/doctor/index.ts";
import type { StepWhy, TaskStanding } from "../packages/studio-core/src/execution/index";

/** `home`: the folder of studio-core. */
export const pasteable = (words: readonly string[], home: string): string => commandLine(words, `npm --prefix ${shellWord(home)} run --silent studio --`);

/** `attempt`: the last one at this task. `other`: the one that is in the way. */
interface Stuck { attempt: string | null; other: string | null; workflow: string; model: string }
type Way = (stuck: Stuck) => (string | null)[];
/** What gives something up, or can cost money, only shows it: the same line with --apply does it, and what it prints says so. */
const HELPS: Record<StepWhy, Way | null> = {
  // Nobody is at work there, or the workflow would wait: it was left lying.
  place: ({ other }) => ["task", "give-up", other],
  unseen: ({ attempt }) => ["task", "give-up", attempt, "--processes-gone"],
  unknownTree: () => ["task", "reconcile", "--apply"],
  // With the model that was agreed to when it was begun.
  byHand: ({ attempt, model }) => ["task", "run", attempt, "--model", model],
  // Makes a result of what stands there now, or says which files keep it from that. It never changes them.
  problems: ({ attempt }) => ["task", "collect", attempt, "--apply"], otherTree: ({ attempt }) => ["task", "collect", attempt, "--apply"],
  // No command mends that. This says where its work is, so that it can be saved.
  damaged: ({ attempt }) => ["task", "attempt", attempt],
  // The page has no words for these. This prints the error itself.
  error: ({ workflow }) => ["workflow", "show", workflow], noProgress: ({ workflow }) => ["workflow", "show", workflow],
  // Sent back, on the page: nothing can be made of it, or of a result with another lock.
  noTree: null, lock: null, tooMany: null, neverBegan: null,
  // In Pi's settings, or by a button of the page, or there is nothing to do.
  model: null, credentials: null, unmerged: null, noTask: null, revised: null, deleted: null, cancelled: null, before: null, notReleased: null, noRoom: null, dependency: null, sentBack: null, ended: null, notMade: null,
  answer: null, review: null, interrupted: null, olderDatabase: null, checkUnseen: null, checks: null,
};
export const REASONS = Object.keys(HELPS) as StepWhy[];

/** For a task that is stuck because of `why`. */
export function commandFor(why: StepWhy | null, { attempt, workflow }: Pick<TaskStanding, "attempt" | "workflow">, { studioRoot, home }: { studioRoot: string; home: string }): string | null {
  if (!why || !workflow) return null;
  const other = workflow.steps.find((step) => step.why === why)?.halt?.about[0]?.attemptId ?? null;
  const words = HELPS[why]?.({ attempt: attempt?.attemptId ?? null, other, workflow: workflow.workflowId, model: workflow.model });
  return words && !words.includes(null) ? pasteable(["studio", ...words as string[], "--studio", studioRoot], home) : null;
}
