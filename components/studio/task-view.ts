import type { Locale, MessageKey, Translate } from "@/lib/i18n/types";
import { formatCompactCount } from "@/lib/session-stats-format";
import { obstacleOf, waitingMark, type Moment } from "@/lib/studio-task-moments";
import type { TaskCheck, TaskRow, TasksView } from "./studio-client";

// What the Studio tab says about tasks (M4-ADR-0067): no requests and no state
// here. Which moment a task is in is said by `momentOf()` alone.

// Amounts

/** "1 hr", "90 min", in the reader's language. */
export function timeText(minutes: number, locale: Locale): string {
  const [amount, unit] = minutes < 1 ? [Math.round(minutes * 60), "second"] : minutes >= 120 && Number.isInteger(minutes / 60) ? [minutes / 60, "hour"] : [Math.floor(minutes), "minute"];
  return new Intl.NumberFormat(locale, { style: "unit", unit: unit as string, unitDisplay: "short" }).format(amount as number);
}
export const tokenText = (tokens: number): string => formatCompactCount(tokens);
interface Amounts { attempts?: number; minutes: number; tokens: number }
/** The most that something may use, in one line. */
export const amountsText = ({ attempts, minutes, tokens }: Amounts, t: Translate, locale: Locale): string =>
  [...(attempts === undefined ? [] : [t("studio.task.times", { count: attempts })]), timeText(minutes, locale), t("studio.task.tokenCount", { count: tokenText(tokens) })].join(" · ");

// What is the matter

const ENDS: Record<string, MessageKey> = {
  model: "studio.task.end.model", answerCutOff: "studio.task.end.answerCutOff", minutes: "studio.task.end.minutes", tokens: "studio.task.end.tokens", noAnswer: "studio.task.end.noAnswer",
};
export function endText({ outcome, reason }: { outcome: string | null; reason: string | null }, t: Translate): string {
  if (outcome === "cancelled") return t("studio.task.end.cancelled");
  if (outcome === "interrupted") return t("studio.task.is.interrupted");
  return t(reason && Object.hasOwn(ENDS, reason) ? ENDS[reason] : "studio.task.end.other");
}

const STUCK: Record<string, MessageKey> = {
  model: "studio.task.stuck.model", credentials: "studio.task.stuck.credentials", place: "studio.task.stuck.place", unseen: "studio.task.stuck.unseen", unknownTree: "studio.task.unknownTree",
  problems: "studio.task.stuck.problems", tooMany: "studio.task.stuck.tooMany", noTree: "studio.task.stuck.tree", otherTree: "studio.task.stuck.tree", lock: "studio.task.stuck.tree", byHand: "studio.task.stuck.byHand",
};
const LACKS: Record<string, MessageKey> = { scope: "studio.task.lacks.scope", criterion: "studio.task.lacks.criterion", limits: "studio.task.lacks.limits", room: "studio.task.lacks.room" };

const STEPS: Record<string, MessageKey> = {
  read: "studio.task.step.read", ls: "studio.task.step.search", find: "studio.task.step.search", grep: "studio.task.step.search", edit: "studio.task.step.write", write: "studio.task.step.write", bash: "studio.task.step.run",
};
/** What a tool does, in a word. */
export const stepWord = (tool: string, t: Translate): string => (Object.hasOwn(STEPS, tool) ? t(STEPS[tool]) : tool);

/** Why a result needs a closer look than any other, or null. */
export function flawOf({ result }: Pick<TaskRow, "result">): "outside" | "failed" | "couldNotRun" | null {
  const why = result && obstacleOf(result.standings, result.obstacles)?.why;
  return why === "outside" || why === "failed" || why === "couldNotRun" ? why : null;
}

/** Whether the person ended the last attempt. That it was the last one comes second then. */
export const isStopped = ({ attempt }: Pick<TaskRow, "attempt">): boolean => attempt?.end?.outcome === "cancelled";

/** How a task stands, in a few words. The same in the list and on its own page. */
export function momentText(row: TaskRow, t: Translate): string {
  const { moment, why, result, attempt, workflow, waitsFor, lacks } = row;
  switch (moment) {
    case "result": {
      const flaw = flawOf(row);
      if (flaw) return t(`studio.task.is.${flaw}`);
      return result && result.changes > 0 ? t("studio.task.is.result", { count: result.changes }) : t("studio.task.is.nothing");
    }
    case "again":
      if (why === "sentBack" || why === "notMade" || why === "interrupted" || why === "olderDatabase") return t(`studio.task.is.${why}`);
      return endText(attempt?.end ?? { outcome: null, reason: null }, t);
    case "noRoom": return isStopped(row) ? endText(attempt!.end!, t) : t("studio.task.is.noRoom");
    case "stuck": return t(why && Object.hasOwn(STUCK, why) ? STUCK[why] : "studio.task.stuck.other");
    case "working": return t(workflow?.isPaused ? "studio.task.is.pausing" : "studio.task.is.working");
    case "incomplete": return t("studio.task.is.incomplete", { what: lacks.map((lack) => t(LACKS[lack])).join(", ") });
    case "waitsFor": {
      const titleOf = ({ title }: TaskRow["waitsFor"][number]) => title ?? t("studio.task.deleted");
      // One that never comes is said first: only the person can change what waits for it.
      const gone = waitsFor.find(({ reason }) => reason === "cancelled" || reason === "deleted");
      return gone ? t("studio.task.is.waitsForGone", { title: titleOf(gone) }) : t("studio.task.is.waitsFor", { title: waitsFor.map(titleOf).join(", ") });
    }
    default: return t(`studio.task.is.${moment}`);
  }
}
/** What went wrong is told from what is only the person's turn. */
export function toneOf(row: TaskRow): "waiting" | "wrong" | "quiet" {
  if (!row.waits) return "quiet";
  return row.moment === "asking" || row.moment === "merge" || row.why === "sentBack" || (row.moment === "result" && flawOf(row) === null) ? "waiting" : "wrong";
}

/** In the list: what waits for the person, what is at work, what can begin, and at the end what is over. */
export function groupsOf(rows: readonly TaskRow[]): { open: TaskRow[][]; over: TaskRow[] } {
  const isOver = ({ moment }: TaskRow) => moment === "accepted" || moment === "givenUp";
  const isAtWork = ({ moment }: TaskRow) => ["working", "checking", "stopping", "queued", "paused"].includes(moment);
  const open = rows.filter((row) => !isOver(row));
  return {
    open: [open.filter(({ waits }) => waits), open.filter((row) => !row.waits && isAtWork(row)), open.filter((row) => !row.waits && !isAtWork(row))].filter((group) => group.length > 0),
    // The last one first.
    over: rows.filter(isOver).reverse(),
  };
}

/** The task that a run belongs to, by its attempt. */
export const taskOfRun = (view: TasksView | null, attempt: string): TaskRow | undefined => view?.rows.find(({ attempts }) => attempts.includes(attempt));

/** Everything that waits for the person now, so that what is new can be told from what they have seen. */
export const waitingKey = (view: TasksView | null): string => (view ? [...view.rows.filter(({ waits }) => waits).map(waitingMark), ...view.questions.map(({ id }) => id)].join("|") : "");
/** All of a task but for what grows by itself, so that its page asks for more only when something has happened. */
export function changeKey(row: TaskRow | undefined): string {
  if (!row) return "";
  const { attempt, ...rest } = row;
  return JSON.stringify([rest, attempt && [attempt.id, attempt.end]]);
}

const CHECK_ENDS: Record<string, MessageKey> = {
  time: "studio.task.check.time", stopped: "studio.task.check.stopped", notStarted: "studio.task.check.notStarted", noFolder: "studio.task.check.noFolder", crash: "studio.task.check.crash", signal: "studio.task.check.signal", altered: "studio.task.check.altered", noFile: "studio.task.check.noFile",
};
/** What is known of one check besides its mark. */
export function checkText({ state, kind, end, exitCode, isOutdated }: TaskCheck, t: Translate): string {
  if (state === "open") return t(isOutdated ? "studio.task.check.outdated" : kind === "manual" ? "studio.task.state.unjudged" : "studio.task.state.open");
  if (state === "running") return t("studio.task.state.running");
  const why = end && Object.hasOwn(CHECK_ENDS, end) ? t(CHECK_ENDS[end]) : state === "failed" && exitCode !== null ? t("studio.task.exitCode", { code: exitCode }) : null;
  return why ?? t(`studio.task.state.${state}`);
}

/** Why a result cannot be accepted, to stand where the button is. Null when it can. */
export function obstacleText(checks: readonly TaskCheck[], obstacles: NonNullable<TaskRow["result"]>["obstacles"], t: Translate): string | null {
  const obstacle = obstacleOf(checks.map(({ id, kind, state }) => ({ criterionId: id, kind, state })), obstacles);
  if (!obstacle) return null;
  if (obstacle.why === "outside") return t("studio.task.not.outside");
  const name = checks.find(({ id }) => id === obstacle.criterion)?.description ?? obstacle.criterion;
  return `${t(`studio.task.not.${obstacle.why}`, { name })}${obstacle.more > 0 ? ` +${obstacle.more}` : ""}`;
}

/** Of what is at work or was tried there is a page; of the others what they say is all there is. */
export const hasWork = (moment: Moment): boolean => !["ready", "incomplete", "waitsFor", "queued"].includes(moment);
