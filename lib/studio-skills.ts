import { existsSync } from "node:fs";
import { join } from "node:path";
import type { LeftOutReason } from "@/packages/studio-core/src/project/index";
import { isStudioError, StudioRequestError } from "./studio-http";
import { readStudioSettings } from "./studio-settings";

// The Skills that Studio applied in a folder, for whoever loads Skills there: a
// session as it starts or reloads, and the lists of Skills (UI-ADR-0037). It
// says nothing about trust; the callers ask that first.

export interface StudioSkills {
  /** Directories that hold what their releases say, a moment ago. */
  paths: string[];
  /** What a person should know: something is applied, but not loaded. */
  note?: string;
}

/** Checking reads every byte of the Skills. A disk that takes longer than this gives none. */
const MAX_MS = 10_000;
const MAX_NAMES = 5;
const NONE: StudioSkills = { paths: [] };

const REASONS: Record<LeftOutReason, string> = {
  notLocked: "project.lock.yaml says something else now",
  notAllowed: "it was revoked, or this project may not read it any more",
  missing: "its folder is gone",
  damaged: "its files were changed",
  unreadable: "it could not be checked",
};

function noteOf(leftOut: readonly { name: string; reason: LeftOutReason }[]): string {
  const named = leftOut.slice(0, MAX_NAMES).map(({ name, reason }) => `${name} (${REASONS[reason]})`);
  const more = leftOut.length > MAX_NAMES ? `, and ${leftOut.length - MAX_NAMES} more` : "";
  return `Not loaded from Studio: ${named.join(", ")}${more}. Preview the changes in the Studio tab.`;
}

/** Never fails, and never takes long: a session starts without these Skills rather than not at all. */
export async function studioSkills(cwd: string, maxMs = MAX_MS): Promise<StudioSkills> {
  const stop = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  try {
    const settings = readStudioSettings();
    // Most folders are no project of Studio, and need none of its code.
    if (!settings?.enabled || !existsSync(join(cwd, ".studio/active-generation.json"))) return NONE;
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new StudioRequestError(503, "CANCELLED", "Checking them took too long.")), maxMs);
    });
    const reading = import("./studio-service").then(({ readStudioSkills }) => readStudioSkills(settings, cwd, stop.signal));
    const found = await Promise.race([reading, late]);
    if (!found) return NONE;
    return { paths: found.directories, ...(found.leftOut.length > 0 ? { note: noteOf(found.leftOut) } : {}) };
  } catch (error) {
    // Studio's own messages hold no path of this machine; another's may, so it goes to the log only.
    const isKnown = isStudioError(error);
    console.error("[studio] Skills:", isKnown ? error.message : error);
    return { paths: [], note: `The Skills from Studio were not loaded: ${isKnown ? error.message : "the server's log says why."}` };
  } finally {
    clearTimeout(timer);
    stop.abort();
  }
}
