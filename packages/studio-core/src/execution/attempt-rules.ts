// What follows from what is known about an attempt (M4-ADR-0049, 0051). Pure:
// nothing here reads a database, a disk or a clock.

import type { TaskLimits } from "#protocol/task.ts";

/** Goes into every snapshot. Another way to share the limits, or to judge what became of a process, needs another number. */
export const ATTEMPT_RULES = 1;
/** How many attempts of one project may write at the same time. Said here and nowhere else. */
export const WRITERS_PER_PROJECT = 1;
/** For how long a process may be silent. After that nothing is proved, and nothing is taken from it. */
export const LEASE_SECONDS = 90;

export const DIMENSIONS = ["attempts", "minutes", "tokens"] as const;
export type Dimension = (typeof DIMENSIONS)[number];
export type Amounts = Record<Dimension, number>;
export const NOTHING: Amounts = { attempts: 0, minutes: 0, tokens: 0 };

/** What the limits leave after what was used, what is set aside, and what nobody knows, which counts whole. */
export const roomOf = (limits: TaskLimits, spent: Amounts): Amounts =>
  ({ attempts: limits.attempts - spent.attempts, minutes: limits.minutes - spent.minutes, tokens: limits.tokens - spent.tokens });

/**
 * What the next attempt may use: an equal part for each attempt that is left, so
 * that one whose use is never known does not take what the others need. Null
 * when there is no room for another.
 */
export function shareOf(room: Amounts): Amounts | null {
  if (DIMENSIONS.some((dimension) => room[dimension] < 1)) return null;
  const part = (amount: number) => Math.max(1, Math.floor(amount / room.attempts));
  return { attempts: 1, minutes: part(room.minutes), tokens: part(room.tokens) };
}

/**
 * What is known of the processes of an attempt.
 * - `neverBegan`: none was ever let in.
 * - `gone`: the system was started anew since.
 * - `running`: the very process is there.
 * - `traces`: it is not, but others have to do with the attempt.
 * - `unseen`: nothing is to be seen, which is no proof.
 * - `cannotLook`: the system did not say.
 */
export type Fate = "neverBegan" | "gone" | "running" | "traces" | "unseen" | "cannotLook";

export interface Evidence {
  /** What the processes are that were let in, by the database and by the mark beside the work tree. `damaged`: there is a mark that says nothing. */
  known: readonly { boot: string }[] | "damaged";
  /** Whether the place is there where a mark would be: without it, a database may be older than what happened. */
  hasPlace: boolean;
  /** Null when the system did not say. */
  seen: { boot: string; running: number; traces: number } | null;
}
export function fateOf({ known, hasPlace, seen }: Evidence): Fate {
  if (known !== "damaged" && known.length === 0 && hasPlace) return "neverBegan";
  if (!seen) return "cannotLook";
  if (known !== "damaged" && known.length > 0 && known.every(({ boot }) => boot !== seen.boot)) return "gone";
  return seen.running > 0 ? "running" : seen.traces > 0 ? "traces" : "unseen";
}

/**
 * Where an attempt stands.
 * - `preparing`: its work tree is not complete, because a command was stopped or is just at it.
 * - `waiting`: complete, and nobody has begun.
 * - `running`: a process has it.
 * - `quarantined`: nobody can say that no process writes there any more. A person decides.
 * - `over`: that is known, but not written down yet.
 * - `closed`: nobody writes there any more.
 */
export type Standing = "preparing" | "waiting" | "running" | "quarantined" | "over" | "closed";

export interface Situation {
  hasLease: boolean;
  /** Its attempt has not ended, as far as the database knows. False also for one that it does not know. */
  isLive: boolean;
  /** It ended itself, and said so: whatever it had started, it has stopped. */
  gaveWord: boolean;
  isTreeMade: boolean;
  /** It was silent for longer than its lease. */
  isOverdue: boolean;
}
export function standingOf({ hasLease, isLive, gaveWord, isTreeMade, isOverdue }: Situation, fate: Fate): Standing {
  if (!hasLease) return "closed";
  switch (fate) {
    case "neverBegan": return !isLive ? "over" : isTreeMade ? "waiting" : "preparing";
    case "gone": return "over";
    case "running": return "running";
    case "unseen": return gaveWord ? "over" : "quarantined";
    case "traces": return "quarantined";
    case "cannotLook": return isLive && !isOverdue ? "running" : "quarantined";
  }
}

/** How a run can end. `finished`: the session stopped by itself. What it says about its work is not looked at. */
export const RUN_OUTCOMES = ["finished", "failed", "cancelled", "limit", "interrupted"] as const;
export type RunOutcome = (typeof RUN_OUTCOMES)[number];

/** What a request may have used when the provider does not say, for stopping only: it is never shown as a count. */
const BYTES_PER_TOKEN = 3;
export const estimatedTokens = (bytes: number) => Math.ceil(bytes / BYTES_PER_TOKEN);

/** Whole minutes for the ledger. Whoever began has used some. */
export const minutesOf = (milliseconds: number) => Math.max(1, Math.round(milliseconds / 60_000));
