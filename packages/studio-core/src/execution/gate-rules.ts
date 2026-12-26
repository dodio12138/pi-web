// What an agent may do with which file (M4-ADR-0053). Pure: a path is given as it
// really is on the disk, below the project's folder.

import type { AgentAction } from "#protocol/run.ts";
import { refusedNameRule } from "#protocol/file-names.ts";

/** Goes into every run. Another set of rules needs another number. */
export const GATE_RULES = 2;

/** Said to the model, which can do something else then. */
export const REFUSALS = {
  "tool.unknown": "There is no such tool in this run. Work with the tools that you have.",
  "gate.closed": "This run is being stopped, or it is not known whether this is allowed, so nothing more is done.",
  "path.outside": "This is outside of the project's folder. Only the project itself can be read and changed.",
  "path.notReadable": "It cannot be told where this path leads, so it is not used.",
  "path.dangling": "This is a link to something that is not there. Nothing is written through it.",
  "path.moved": "This path led somewhere else a moment later, so nothing was done.",
  "path.name": "A new file cannot have this name, because it does not mean the same file on every system.",
  "file.git": "Git's own files are not read or changed in a run.",
  "file.studio": "Studio's own files are not read or changed in a run.",
  "file.secret": "A file with this name usually holds secrets, so it is not read or changed in a run.",
  "file.privateKey": "This file holds a private key, so it is not read in a run.",
  "file.system": "This is a file of the system, not of the project.",
  "file.notAllowed": "The task does not allow changes here. It names what may be changed.",
  "file.special": "This is not an ordinary file.",
  "file.hardLink": "This file has a second name somewhere else, so it cannot be told whose it is.",
  "file.tooLarge": "This file is too large to be read here.",
  "file.notText": "This file is not text.",
  "command.unreadable": "This is empty, too long, or holds characters that nobody could be shown, so it is not run.",
  "command.directory": "A command runs in a folder of the project, and this is none.",
  "command.denied": "A person was asked and said no. Do not try the same in another way.",
  "command.changed": "What was allowed is not what there is now, or it was taken back, so nothing was run.",
} as const;
export type GateRule = keyof typeof REFUSALS;

const BY_NAME: Record<string, GateRule> = { "exclude.versionControl": "file.git", "exclude.studioState": "file.studio", "exclude.systemFile": "file.system", "secret.fileName": "file.secret" };
/** What a person, or another file system, may take this name for: without what is not seen, and with the plain forms of letters. */
const plain = (name: string) => name.normalize("NFKC").replace(/[\p{C}\p{Default_Ignorable_Code_Point}]/gu, "").replace(/[. ]+$/, "");

export interface GateScope {
  /** As the task has them: a file, or with a "/" at the end all below it. */
  allowedChanges: readonly string[];
  /** Folders of Studio's own that can be read all the same: the Skills of the project. */
  readable: readonly string[];
}

const isBelow = (path: string, folder: string) => path === folder || path.startsWith(`${folder}/`);
/** Whether the task lets this file be changed. Letters count as they are, so another case is another file. */
function isAllowed(path: string, areas: readonly string[]): boolean {
  const file = path.normalize("NFC");
  return areas.some((area) => area === "./" || (area.endsWith("/") ? file.startsWith(area) : file === area));
}

/** Why this may not be done with this path, or null. The project's folder itself is an empty path. */
export function ruleAgainst(action: AgentAction, path: string, { allowedChanges, readable }: GateScope): GateRule | null {
  if (action !== "change" && action !== "run" && readable.some((folder) => isBelow(path, folder))) return null;
  for (const name of path.split("/")) {
    const rule = refusedNameRule(name) ?? refusedNameRule(plain(name));
    if (rule) return BY_NAME[rule] ?? "file.secret";
  }
  return action === "change" && !isAllowed(path, allowedChanges) ? "file.notAllowed" : null;
}
