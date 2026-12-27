// What the look at a Studio can find (M6-ADR-0080). Each finding says how bad it
// is, what it is about by the name that a person knows, and what to do. The
// words are for whoever shows it: the command line and the page.

import type { Loss } from "#backup/check.ts";
import { StudioError } from "#protocol/errors.ts";
import { codeOf, fileError } from "#storage/files.ts";

/**
 * - `broken`: something of the Studio cannot be read or used.
 * - `look`: it goes on, and a person has something to do or to decide.
 * - `note`: harms nothing.
 */
export type Severity = "broken" | "look" | "note";

/** Every kind of finding there is, and how bad it is. */
export const FINDINGS = {
  "studio.missing": "broken", "studio.damaged": "broken", "studio.newer": "broken", "path.unreadable": "broken", "disk.full": "look", "disk.readOnly": "look",
  "records.damaged": "broken", "deletions.damaged": "broken", "deletions.missing": "broken", "backups.damaged": "look",
  "resource.damaged": "broken", "release.content": "broken", "release.stranger": "broken", "release.unmarked": "look",
  "database.damaged": "broken", "database.missing": "look", "database.older": "look", "database.behind": "look", "index.damaged": "look",
  "project.gone": "look", "project.damaged": "broken", "project.lock": "broken", "project.interrupted": "look", "project.leftBehind": "broken", "project.records": "broken", "project.resources": "look", "project.files": "look", "project.changed": "note",
  "project.unknown": "broken", "project.repository": "look",
  "attempt.over": "look", "attempt.unsure": "look", "attempt.undone": "look", "tree.unknown": "look", "tree.gone": "note",
  "node.unfit": "broken", "git.missing": "look", "solver.missing": "look", "solver.broken": "look",
  "files.unknown": "note", "files.left": "note",
} as const satisfies Record<string, Severity>;
export type FindingRule = keyof typeof FINDINGS;

export interface Finding {
  rule: FindingRule;
  severity: Severity;
  /** A name, version, title or path. Null when there is only one of its kind. */
  name: string | null;
  /** Which part of the Studio, where a rule can be about several. */
  what?: Loss["what"];
  /** For how many things it stands, and how large they are together. */
  count?: number;
  sizeBytes?: number;
  /** What puts it right, one after the other: the words of a command each, the first being a program or `studio`. Empty when only the words of the finding can say it. */
  commands: string[][];
}
export type FindingOptions = Partial<Pick<Finding, "name" | "what" | "count" | "sizeBytes" | "commands">>;
export const finding = (rule: FindingRule, { name = null, commands = [], ...more }: FindingOptions = {}): Finding => ({ rule, severity: FINDINGS[rule], name, ...more, commands });

/** What makes two findings of two looks the same one. */
export const keyOf = ({ rule, name, what }: Finding) => JSON.stringify([rule, name, what]);

/** What was thrown says that something is damaged. */
export const isDamage = (error: unknown): error is StudioError => error instanceof StudioError && ["INTEGRITY_FAILED", "RECOVERY_REQUIRED", "INVALID_SCHEMA", "PLAN_INVALID"].includes(error.code);
export const isNewer = (error: unknown) => error instanceof StudioError && error.code === "UNSUPPORTED_VERSION" && (error as StudioError<"UNSUPPORTED_VERSION">).details.direction === "newer";
export const isOlder = (error: unknown) => error instanceof StudioError && error.code === "UNSUPPORTED_VERSION" && !isNewer(error);
/** The disk refused, or the system: it says nothing about what is there. Whatever else was thrown is a fault of this code. */
export function assertRefused(error: unknown): void {
  if (error instanceof StudioError && error.code !== "UNKNOWN") return;
  if (codeOf(error) && fileError(error)) return;
  throw error;
}

/** Characters that cannot be seen, move the cursor or reorder text. */
export const HIDDEN = /[\u007f-\u009f\u061c\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]|[\u0000-\u0009\u000b-\u001f]/g;
/** One word for a shell, in which nothing is hidden. */
export function shellWord(text: string): string {
  if (/^[\w./@%+:,-]+$/.test(text)) return text;
  const quoted = `'${text.replaceAll("'", "'\\''")}'`;
  if (quoted.search(HIDDEN) < 0 && !text.includes("\n")) return quoted;
  // Emoji may hold a character that has no width. bash, also an old one, and zsh read its bytes like this.
  return `$'${text.replaceAll("\\", "\\\\").replaceAll("'", "\\'").replaceAll("\n", "\\n").replace(HIDDEN, (character) => [...Buffer.from(character)].map((byte) => `\\x${byte.toString(16).padStart(2, "0")}`).join(""))}'`;
}
/** A command that can be pasted. `studio`: how the command line of Studio is started here. */
export const commandLine = ([program, ...words]: readonly string[], studio = "studio"): string => [program === "studio" ? studio : shellWord(program), ...words.map(shellWord)].join(" ");
