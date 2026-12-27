// Whether anything that Pi Web has read of the Studio since it began was damaged
// (fork only, M6-ADR-0080). It is learnt from what is read anyway, so while all
// is well this costs nothing; and it proves nothing, so a person can have it
// looked into. Nothing here loads Studio's code.

const held = globalThis as { __piWebStudioTrouble?: { studioRoot: string | null } };
const kept = held.__piWebStudioTrouble ??= { studioRoot: null };

export function noteDamage(studioRoot: string): void {
  kept.studioRoot = studioRoot;
}
export const isDamageKnown = (studioRoot: string): boolean => kept.studioRoot === studioRoot;
/** Everything was looked at, or it is another Studio from now on. */
export function forgetDamage(): void {
  kept.studioRoot = null;
}

/** Stored data that is not what was written. Not a chat's text that has changed since, nor a backup. */
export const isDamageError = ({ code, details }: { code: string; details?: object }): boolean => code === "INTEGRITY_FAILED" && ["corruptRecord", "digestMismatch"].includes((details as { reason?: string } | undefined)?.reason ?? "")
  || (code === "SOURCE_UNAVAILABLE" && (details as { reason?: string } | undefined)?.reason === "missingBlob");
