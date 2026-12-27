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
  "studio.missing": "broken", "studio.empty": "note", "studio.damaged": "broken", "studio.newer": "broken", "path.unreadable": "broken", "disk.full": "look", "disk.readOnly": "look",
  "records.damaged": "broken", "deletions.damaged": "broken", "deletions.missing": "broken", "backups.damaged": "look", "backups.changed": "look", "backups.unknown": "look",
  "records.lost": "broken", "records.other": "broken", "resource.damaged": "broken", "release.lost": "broken", "release.nameless": "note", "release.content": "broken", "release.stranger": "broken", "release.unmarked": "look",
  "database.damaged": "broken", "database.missing": "look", "database.older": "look", "database.behind": "look", "index.damaged": "look",
  "project.gone": "look", "project.damaged": "broken", "project.lock": "broken", "project.interrupted": "look", "project.leftBehind": "broken", "project.records": "broken", "project.resources": "look", "project.files": "look", "project.changed": "note",
  "lock.strange": "broken", "project.unknown": "broken", "project.repository": "look",
  "attempt.over": "look", "attempt.unsure": "look", "attempt.undone": "look", "attempt.elsewhere": "broken", "tree.unknown": "look", "tree.gone": "note",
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
  /** The first of the things that it stands for. */
  names?: string[];
  /** Where in the file the mistake is, as far as that is known. */
  at?: { line?: number; column?: number; pointer?: string };
  /** For how many things it stands, and how large they are together. */
  count?: number;
  sizeBytes?: number;
  /** What puts it right, one after the other: the words of a command each, the first being a program or `studio`. Empty when only the words of the finding can say it. */
  commands: string[][];
  /** Another finding above has the same way out, or has to be put right before. */
  isAfter?: true;
}
export type FindingOptions = Partial<Pick<Finding, "name" | "what" | "names" | "at" | "count" | "sizeBytes" | "commands">>;
export const finding = (rule: FindingRule, { name = null, commands = [], ...more }: FindingOptions = {}): Finding => ({ rule, severity: FINDINGS[rule], name, ...more, commands });

/** What makes two findings of two looks the same one. */
export const keyOf = ({ rule, name, what }: Finding) => JSON.stringify([rule, name, what]);

const MAX_NAMES = 3;
export const several = (names: readonly string[]) => ({ names: [...names].sort().slice(0, MAX_NAMES), count: names.length });

/**
 * In the order in which the commands can be done from top to bottom: first what
 * keeps every other command from working, then the lists before the databases
 * that go by them. What only goes into a new Studio comes last, so that this has
 * all that was put right before.
 */
function stageOf({ rule, severity, commands }: Finding): number {
  if (severity === "note") return 9;
  if (rule.startsWith("disk.") || rule.startsWith("studio.") || rule === "path.unreadable") return 0;
  if (commands.some((words) => words.includes("--to") && words[1] === "restore")) return 8;
  const stage = ["records.lost", "records.damaged", "deletions.", "database.", "release.stranger", "resource.", "release.", "index.", "backups.", "lock.", "project.damaged", "project."].findIndex((begin) => rule.startsWith(begin));
  return stage < 0 ? 7.5 : 1 + stage / 10;
}
const WEIGHT = { broken: 0, look: 1, note: 2 };
/** Each command once: whoever does what stands above has done it for the others, too. */
export function inOrder(findings: readonly Finding[]): Finding[] {
  const said = new Set<string>();
  // As long as nobody can read these records, no command for a project or the library works either.
  const isClosed = findings.some(({ rule, commands }) => rule === "records.damaged" && commands.length > 1);
  // A list that is gone altogether, and that the backup still has, is one thing to say.
  const isSaid = ({ rule, what }: Finding) => rule === "records.lost" && findings.some((one) => one.rule.startsWith("deletions.") && one.what === what);
  return findings.filter((one) => !isSaid(one)).sort((a, b) => stageOf(a) - stageOf(b) || WEIGHT[a.severity] - WEIGHT[b.severity]).map((one) => {
    const text = JSON.stringify(one.commands);
    const isWaiting = isClosed && one.severity !== "note" && (one.rule.startsWith("project.") || (one.rule.startsWith("release.") && !one.commands[0]?.includes("--lost")));
    if (one.commands.length === 0 || (!isWaiting && !said.has(text))) { said.add(text); return one; }
    return { ...one, commands: [], isAfter: true };
  });
}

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
