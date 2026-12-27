// What only a person outside of an attempt may do (M4-ADR-0062, M5-ADR-0070).

import { StudioError } from "#protocol/errors.ts";

/** Whoever works on an attempt gives this variable, with the attempt's ID, to every process it starts. */
export const ATTEMPT_VARIABLE = "STUDIO_ATTEMPT";

/** Refuses a process that was started for an attempt. That stops an accident only: a program can take the variable away (M4-ADR-0057). */
export function assertOutsideAttempt(): void {
  if (process.env[ATTEMPT_VARIABLE]) throw new StudioError("PERMISSION_DENIED", { reason: "policy" }, { message: "This was started by an attempt at a task, and only a person outside of it may do that." });
}
