import { lstat, realpath } from "node:fs/promises";
import { createReadToolDefinition, type InlineExtension } from "@earendil-works/pi-coding-agent";
import { isStudioLockFile } from "./studio-lock-file";
import { studioSkills } from "./studio-skills";

// What Studio adds to a session (fork only, UI-ADR-0037): the Skills applied in
// its folder, and one file that its tools leave alone.

export const STUDIO_EXTENSION_NAME = "pi-web-studio";

/** pi's tools that open a file in this process. The others start a program for it, or read names only. */
const OPENING_TOOLS = new Set(["read", "edit", "write"]);

export const STUDIO_LOCK_REASON = "This file is Studio's lock on the project. It is always empty, and opening it would release the lock.";

/** The file that pi's tools take this path for, by pi's own rules; null when there is none. */
async function fileOfTool(path: string, cwd: string): Promise<string | null> {
  let found: string | null = null;
  // Its reading ends where it would open the file.
  const readFile = async () => { throw new Error("not read"); };
  const access = async (candidate: string) => {
    await lstat(candidate);
    found = candidate;
  };
  await createReadToolDefinition(cwd, { operations: { access, readFile } }).execute("", { path }, undefined, undefined, undefined as never).catch(() => {});
  return found === null ? null : realpath(found).catch(() => null);
}

/**
 * Comes last among a session's extensions: a handler before it may still change
 * a call's path. `loadSkills: false` is for a subagent that takes none.
 */
export function createStudioExtension({ loadSkills = true } = {}): InlineExtension {
  return {
    name: STUDIO_EXTENSION_NAME,
    hidden: true,
    factory: (pi) => {
      // Asked as a session starts and at each reload. pi adds these paths after its own, so the
      // person's Skill of the same name wins, and pi says so.
      if (loadSkills) pi.on("resources_discover", async ({ cwd }, ctx) => {
        // As for .pi/skills. A subagent has its parent's trust here.
        if (!ctx.isProjectTrusted()) return undefined;
        const { paths, note } = await studioSkills(cwd);
        if (note) ctx.ui.notify(note, "warning");
        return { skillPaths: paths };
      });
      // Calls from a codemode script come through here as well.
      pi.on("tool_call", async ({ toolName, input }, ctx) => {
        const { path } = input as { path?: unknown };
        if (!OPENING_TOOLS.has(toolName) || typeof path !== "string") return undefined;
        const file = await fileOfTool(path, ctx.cwd);
        return file !== null && isStudioLockFile(file) ? { block: true, reason: STUDIO_LOCK_REASON } : undefined;
      });
    },
  };
}
