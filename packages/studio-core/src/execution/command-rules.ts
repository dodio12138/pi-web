// What a command of an agent would do, as data, and whether it may be done
// (M4-ADR-0056, 0057). Pure. An operation is made once; what a person is shown,
// what is written down and what is started are all read from it.
//
// Recognising what a command does is help for the person who decides. It can be
// got round in many ways, so nothing is ever allowed because of it.

import { canonicalBytes } from "#protocol/canonical.ts";
import { digestOf } from "#protocol/sha256.ts";
import type { StudioId } from "#protocol/ids.ts";
import type { AgentCommand } from "#protocol/run.ts";
import { absoluteOnly } from "#execution/programs.ts";
import type { TaskContent } from "#execution/task-content.ts";

/** Somewhere after `first` in the same simple command: what `then` says. */
interface Later { first: string; then: string }
const git = (then: string): Later => ({ first: "\\bgit\\b", then: `\\s${then}` });
/**
 * Any address, but for the three that Godot has for files of its own. They count only as whole words, after nothing,
 * a space or one of `=(,[`: behind anything else they may be the end of another scheme. What is looked at behind is never longer than these.
 */
const ADDRESS = "\\w(?<!(^|[\\s=(,[])(res|user|uid))://";
const ELSEWHERE = "(/(?!dev/null\\b)|~|\\$|\\.\\.(/|\\s|$))";
/**
 * What can be seen in the text of a command. As patterns, so that they are a part of the policy's digest.
 * None may look for a second thing after "anything": of a long text that repeats itself every place would be
 * a beginning, and each would go through all the rest. That is `Later`; and `options` are what may stand
 * between a program and its word, each with a value or without.
 */
const PATTERNS = {
  network: [
    "\\b(curl|wget|nc|ncat|netcat|telnet|ssh|scp|sftp|ftp|rsync|socat|aria2c|dig|nslookup|ping)\\b", ADDRESS, "/dev/(tcp|udp)/", git("(push|fetch|pull|clone|ls-remote|submodule|remote)\\b"),
    "\\byarn\\s*($|[;&|\\n])", { first: "\\b(npm|pnpm|yarn|bun)\\b", options: true, then: "\\s+(i|install|ci|add|update|upgrade|exec|dlx|x|create|init|login|audit|outdated|view)\\b" }, "\\b(npx|bunx|pnpx|pipx|uvx|brew|apt|apt-get|dnf|yum|gh|glab|aws|gcloud|az|kubectl|heroku)\\b",
    { first: "\\b(pip3?|uv|poetry|gem|bundle|cargo|go|composer|conda|pod)\\b", then: "\\s(install|add|sync|update|get|fetch|download|lock)\\b" }, "\\b(docker|podman)\\b",
  ],
  publish: [git("push\\b"), "\\b(publish|deploy|upload|unpublish)\\b", "\\bgh\\b", "\\bbutler\\b", { first: "\\b(gem|docker|podman)\\b", then: "\\spush\\b" }],
  privilege: ["\\b(sudo|su|doas|pkexec|osascript|launchctl|systemctl|crontab|dscl|security|csrutil)\\b", { first: "\\bchmod\\b", then: "(\\+\\w*s|\\s[4267]\\d{3}\\b)" }],
  outside: [{ first: "\\b(rm|rmdir|unlink|shred|truncate|mv|cp|dd|ln|tee|chmod|chown|find|mkdir|touch|sed\\s+-i)\\b", then: `([\\s=]${ELSEWHERE}|/\\.\\.)` }, `>\\s*${ELSEWHERE}`, `\\b(cd|pushd)\\s+(-|${ELSEWHERE})`],
  repository: [
    "\\.(git|studio)(?![\\w-])", "\\bgit_\\w+", "--git-dir|--work-tree", git("-c\\s"), git("(config|worktree|remote|gc|prune|reflog|update-ref|symbolic-ref|stash|branch|tag|replace|notes|filter-branch|submodule|maintenance|hook)\\b"),
    "\\bstudio(-cli|-run)?(\\.mjs)?\\s+(task|session|project|resource|registry|source)\\b", "\\bstudio_attempt\\b",
  ],
} as const satisfies Record<string, readonly (string | Later & { options?: true })[]>;
/**
 * What a person should know before they decide.
 * - `network`: it talks to others, or may.  - `publish`: others may see the result.
 * - `privilege`: it asks for more rights than the person's own, or sets up what runs later.
 * - `outside`: it changes something outside of the project, or goes there.  - `repository`: it reaches for Git's or Studio's own files, or what all work trees share.
 */
export type Mark = keyof typeof PATTERNS;
export const MARKS = Object.keys(PATTERNS) as Mark[];

/** The rules for commands. Another value needs another version. Nothing in a project or a task changes it, and a run keeps the one that it began with. */
export const COMMAND_POLICY = {
  version: 3,
  /** Written like a check of the task, and none of the marks: at once. */
  checks: "allow",
  others: "ask",
  /** Asked for each time, also when it is a check of the task. */
  marked: "askEachTime",
  /** Reads no start-up file, because it is neither interactive nor a login shell. */
  shell: ["/bin/bash", "--noprofile", "--norc", "-c"],
  /** All that a command gets from the environment. Any other name may hold a secret: Pi's models.json can name each. */
  environment: ["PATH", "HOME", "USER", "LOGNAME", "TMPDIR", "TZ", "LANG", "LC_ALL", "LC_CTYPE"],
  seconds: { usual: 120, most: 3600 },
  /** For one answer. A computer that sleeps does not count. */
  waitHours: 24,
  maxBytes: 16_384,
  patterns: PATTERNS,
} as const;
export const COMMAND_POLICY_DIGEST = digestOf(canonicalBytes(COMMAND_POLICY));

export interface Operation {
  version: 1;
  action: "run";
  /** A text for the shell, or a program with its arguments, which no shell reads. */
  command: { shell: string[]; text: string } | { run: string[] };
  /** Below the project's folder, as it is on the disk; empty for the folder itself. */
  directory: string;
  /** Absolute. */
  folder: string;
  environment: Record<string, string>;
  timeoutSeconds: number;
  attemptId: StudioId<"attempt">;
  fence: number;
  taskRevision: number;
  /** The digest of the policy. */
  policy: string;
}
export const operationDigest = (operation: Operation): string => digestOf(canonicalBytes(operation));

/** A program and its arguments as one line for a shell. The other way round there is no doubt: every text belongs to one list at most. */
export const wordsOf = (run: readonly string[]): string => run.map((word) => (/^[\w./@%+:,-]+$/.test(word) ? word : `'${word.replaceAll("'", "'\\''")}'`)).join(" ");
/** The words that a person decides about. */
export const textOf = ({ command }: Pick<Operation, "command">): string => ("run" in command ? wordsOf(command.run) : command.text);
export const argumentsOf = ({ command }: Pick<Operation, "command">): string[] => ("run" in command ? command.run : [...command.shell, command.text]);

/** Finds a pattern from a place on. Asked for later and later places, it goes through the text once. */
function finder(pattern: string, text: string): (from: number) => { index: number; end: number } | null {
  const expression = new RegExp(pattern, "gi");
  let found: { index: number; end: number } | null = { index: -1, end: 0 };
  return (from) => {
    if (found && found.index < from) {
      expression.lastIndex = from;
      const match = expression.exec(text);
      found = match && { index: match.index, end: expression.lastIndex };
    }
    return found;
  };
}
/** What is at this very place: where it ends, or null. */
function endAt(pattern: RegExp, text: string, at: number): number | null {
  pattern.lastIndex = at;
  return pattern.test(text) ? pattern.lastIndex : null;
}
function isSeen(pattern: string | Later & { options?: true }, text: string): boolean {
  if (typeof pattern === "string") return new RegExp(pattern, "i").test(text);
  const [first, then, end] = [finder(pattern.first, text), finder(pattern.then, text), finder("[|;&\\n]", text)];
  const [option, value, word] = ["\\s+-\\S+", "\\s+[^-\\s]\\S*", pattern.then].map((one) => new RegExp(one, "iy"));
  for (let begun = first(0); begun; ) {
    let at = begun.end;
    if (pattern.options) {
      // Whoever begins further on, among these options, comes to nothing else than this one.
      for (let next: number | null = at; next !== null; next = endAt(option, text, at)) {
        if (endAt(word, text, next) !== null) return true;
        at = next === begun.end ? next : endAt(value, text, next) ?? next;
        if (endAt(word, text, at) !== null) return true;
      }
    } else {
      const found = then(at);
      if (!found) return false;
      if (found.index <= (end(at)?.index ?? text.length)) return true;
    }
    begun = first(at);
  }
  return false;
}
export function marksOf(text: string): Mark[] {
  // Quotes and backslashes inside of a word change nothing for a shell.
  const plain = text.normalize("NFKC").replace(/\\\n/g, "").replace(/['"\\]/g, "");
  return MARKS.filter((mark) => PATTERNS[mark].some((pattern) => isSeen(pattern, plain)));
}

type Check = Extract<TaskContent["criteria"][number], { kind: "command" }>;
const isSamePlace = (one: string, other: string) => one.normalize("NFC") === other.normalize("NFC");
const checkOf = (criteria: TaskContent["criteria"], text: string, directory: string): Check | undefined =>
  criteria.find((criterion): criterion is Check => criterion.kind === "command" && wordsOf(criterion.run) === text && isSamePlace(criterion.directory ?? "", directory));

/** What a command gets of an environment. Folders of PATH that depend on where one stands are left out: a program could lie in wait there. */
export function commandEnvironment(environment: NodeJS.ProcessEnv, own: Record<string, string>): Record<string, string> {
  const kept = COMMAND_POLICY.environment.flatMap((name) => {
    const value = environment[name];
    return value === undefined || !value.isWellFormed() ? [] : [[name, name === "PATH" ? absoluteOnly(value) : value]];
  });
  return { ...Object.fromEntries(kept) as Record<string, string>, SHELL: COMMAND_POLICY.shell[0], TERM: "dumb", ...own };
}

export interface OperationFacts extends Pick<Operation, "directory" | "folder" | "environment" | "attemptId" | "fence" | "taskRevision"> {
  criteria: TaskContent["criteria"];
}
export function operationOf({ text, timeoutSeconds }: Pick<AgentCommand, "text" | "timeoutSeconds">, { criteria, ...facts }: OperationFacts): Operation {
  const check = checkOf(criteria, text, facts.directory);
  const { usual, most } = COMMAND_POLICY.seconds;
  return {
    version: 1, action: "run", ...facts, policy: COMMAND_POLICY_DIGEST,
    command: check ? { run: [...check.run] } : { shell: [...COMMAND_POLICY.shell], text },
    timeoutSeconds: check ? check.timeoutSeconds : Number.isFinite(timeoutSeconds) ? Math.min(most, Math.max(1, Math.ceil(timeoutSeconds!))) : usual,
  };
}

/** So long that nobody could look at it before saying yes. */
export const isTooLong = (text: string): boolean => new TextEncoder().encode(text).byteLength > COMMAND_POLICY.maxBytes;
/** Why a command is run, asked about or refused. `check`: it is written like one of the task's. */
export type CommandRule = "check" | "allowedForRun" | "notACheck" | "marked" | "unreadable";
export interface Decision { decision: "allow" | "ask" | "refuse"; rule: CommandRule; marks: Mark[] }
/** `allowed`: the digests of what a person has allowed for the rest of this run. */
export function decide(operation: Operation, { criteria, allowed }: { criteria: TaskContent["criteria"]; allowed: ReadonlySet<string> }): Decision {
  const text = textOf(operation);
  if (typeof text !== "string" || text.trim() === "" || text.includes("\0") || !text.isWellFormed() || isTooLong(text)) return { decision: "refuse", rule: "unreadable", marks: [] };
  const marks = marksOf(text);
  if (marks.length > 0) return { decision: "ask", rule: "marked", marks };
  const check = "run" in operation.command ? checkOf(criteria, text, operation.directory) : undefined;
  if (check?.timeoutSeconds === operation.timeoutSeconds) return { decision: "allow", rule: "check", marks };
  return allowed.has(operationDigest(operation)) ? { decision: "allow", rule: "allowedForRun", marks } : { decision: "ask", rule: "notACheck", marks };
}

/** Which command it is, for a place that only mentions it: its program and what follows, up to an option or anything that could hold more than a name. Null when there is nothing so plain. */
export function firstWords(text: string): string | null {
  const given = text.split("\n", 1)[0].replace(/^\s*(?:\w+=\S*\s+)*/, "").split(/\s+/, 3);
  const end = given.findIndex((word, index) => !/^[\w.@/+][\w.@/+-]*$/.test(word) || (index > 0 && word.length > 32));
  const [program, ...rest] = end < 0 ? given : given.slice(0, end);
  return program ? [program.slice(program.lastIndexOf("/") + 1), ...rest].join(" ").slice(0, 100) || null : null;
}

/** What a person can tell apart at a glance: ASCII, and the letters of East Asia. Any other letter may pass for one of these. */
const PLAIN = /^[\x20-\x7e\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}、。「」]$/u;
export interface ShownText { lines: string[]; /** Characters that are shown by their number. */ unusual: number }
/** A text of the model in such a way that every character can be told. Nothing is cut or left out. */
export function shownText(text: string): ShownText {
  let unusual = 0;
  const number = (character: string) => `⟦U+${character.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}⟧`;
  const parts = text.split("\n");
  const lines = parts.map((part, index) => {
    const seen = [...part].map((character) => {
      if (PLAIN.test(character) && character.normalize("NFKC") === character) return character;
      unusual += 1;
      return number(character);
    }).join("").replace(/ +$/, (spaces) => { unusual += spaces.length; return number(" ").repeat(spaces.length); });
    return index < parts.length - 1 ? `${seen}⟦U+000A⟧` : seen;
  });
  return { lines, unusual };
}
