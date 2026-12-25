import { accessSync, constants, mkdirSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { writePrivateFileAtomicSync } from "./atomic-file";
import { readRegularFileText } from "./regular-file";
import { StudioRequestError } from "./studio-http";

// Studio's switch (fork only, docs/agents/studio.md). It is Pi Web's own file,
// not pi's settings.json (M0-ADR-0003). Nothing here loads packages/studio-core:
// this is what every Studio route asks first, also while Studio is off.

export interface StudioSettings {
  enabled: boolean;
  /** Absolute. The only place the Studio's path comes from. */
  studioRoot: string;
  /** Absolute. Without it, STUDIO_SOLVER_PATH or the one built in this checkout. */
  solverPath?: string;
}

const FILE_NAME = "pi-web-studio.json";
const MAX_BYTES = 64 * 1024;
const FIELDS = ["schemaVersion", "enabled", "studioRoot", "solverPath"];

export function getStudioSettingsPath(agentDir = getAgentDir()): string {
  return join(agentDir, FILE_NAME);
}

function parseSettings(text: string): StudioSettings {
  const value = JSON.parse(text) as Record<string, unknown> | null;
  if (typeof value !== "object" || value === null || Object.keys(value).some((name) => !FIELDS.includes(name))) throw new Error("fields");
  const { schemaVersion, enabled, studioRoot, solverPath } = value;
  if (schemaVersion !== 1 || typeof enabled !== "boolean") throw new Error("values");
  if (typeof studioRoot !== "string" || !isAbsolute(studioRoot)) throw new Error("studioRoot");
  if (solverPath === undefined) return { enabled, studioRoot };
  if (typeof solverPath !== "string" || !isAbsolute(solverPath)) throw new Error("solverPath");
  return { enabled, studioRoot, solverPath };
}

/** Null when there is no file, which is off. One that cannot be read is an error, never off. */
export function readStudioSettings(path = getStudioSettingsPath()): StudioSettings | null {
  try {
    const text = readRegularFileText(path, MAX_BYTES);
    return text === undefined ? null : parseSettings(text);
  } catch (cause) {
    throw new StudioRequestError(500, "INTEGRITY_FAILED", `${FILE_NAME} in the agent directory is damaged, cannot be read, or was written by a newer version. It was not changed: repair it, or move it away to begin again.`, { reason: "corruptRecord" }, { cause });
  }
}

/** Replaces the file in one step. A damaged one is an error before this: see `readStudioSettings`. */
export function writeStudioSettings({ enabled, studioRoot, solverPath }: StudioSettings, path = getStudioSettingsPath()): void {
  mkdirSync(dirname(path), { recursive: true });
  writePrivateFileAtomicSync(path, `${JSON.stringify({ schemaVersion: 1, enabled, studioRoot, ...(solverPath === undefined ? {} : { solverPath }) }, null, 2)}\n`);
}

export interface StudioSolver {
  path: string;
  from: "settings" | "environment" | "checkout";
}

/** Which solver program is used, whether or not it is there. A configured one is never replaced by another. */
export function studioSolver(settings: Pick<StudioSettings, "solverPath"> | null, env: NodeJS.ProcessEnv = process.env): StudioSolver {
  if (settings?.solverPath) return { path: settings.solverPath, from: "settings" };
  if (env.STUDIO_SOLVER_PATH) return { path: resolve(env.STUDIO_SOLVER_PATH), from: "environment" };
  const name = process.platform === "win32" ? "studio-solver.exe" : "studio-solver";
  return { path: join(process.cwd(), "packages", "studio-solver", "target", "release", name), from: "checkout" };
}

export function isStudioSolverFound({ path }: StudioSolver): boolean {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}
