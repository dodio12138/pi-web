// What one revision of a task says: reading it from a file, one form for what
// means the same, and which of its fields a result is proved against.
//
// It is the person's own and may hold anything, so no error repeats it.

import { basename, dirname, resolve } from "node:path";
import { canonicalize, compareCodeUnits } from "#protocol/canonical.ts";
import { DEFAULT_DECODE_LIMITS } from "#protocol/decode.ts";
import { type DocumentOf, parseDocument } from "#protocol/document.ts";
import { MAX_ISSUES, StudioError, invalid } from "#protocol/errors.ts";
import type { TaskDocument } from "#protocol/task.ts";
import type { WorkflowDocument } from "#protocol/workflow.ts";
import { readDocumentFile, yamlOf } from "#registry/studio.ts";
import { isTooLong, wordsOf } from "#execution/command-rules.ts";

/** A task with everything in its place: what was left out is empty, and `limits` is null. */
export type TaskContent = Required<Omit<TaskDocument, "schemaVersion" | "limits">> & { limits: TaskDocument["limits"] | null };

/** Places in a file are named by its keys, and a line with a colon that lost its indent looks like a key. */
const isFieldName = (segment: string) => /^[A-Za-z0-9]{1,32}$/.test(segment);
export function withoutWords(error: unknown, type: "Task" | "Workflow"): unknown {
  if (!(error instanceof StudioError) || error.code !== "INVALID_SCHEMA") return error;
  const { issues } = (error as StudioError<"INVALID_SCHEMA">).details;
  return invalid(issues.map((issue) => ({ ...issue, pointer: issue.pointer.split("/").map((segment) => (segment === "" || isFieldName(segment) ? segment : "?")).join("/") })), type, error);
}

async function readOwnFile<T extends "Task" | "Workflow">(type: T, path: string): Promise<DocumentOf<T>> {
  const absolute = resolve(path);
  try {
    return await readDocumentFile(type, dirname(absolute), basename(absolute), DEFAULT_DECODE_LIMITS.maxBytes, `There is no readable file with the ${type.toLowerCase()} at this path.`);
  } catch (error) {
    throw withoutWords(error, type);
  }
}
/** Reads a task that a person wrote down as YAML, or as JSON, which is YAML, too. */
export const readTaskFile = (path: string): Promise<TaskDocument> => readOwnFile("Task", path);
/** The same for the steps of a workflow. */
export const readWorkflowFile = (path: string): Promise<WorkflowDocument> => readOwnFile("Workflow", path);

const byText = <T>(items: readonly T[], textOf: (item: T) => string) => [...items].sort((a, b) => compareCodeUnits(textOf(a), textOf(b)));

/** Checks what somebody hands over, and puts it into its one form. The order of paths and dependencies means nothing; that of the criteria is the person's. */
export function taskContent(task: unknown): TaskContent {
  let checked: TaskDocument;
  try {
    checked = parseDocument("Task", task);
  } catch (error) {
    throw withoutWords(error, "Task");
  }
  const tooLong = (checked.criteria ?? []).flatMap((criterion, index) => (criterion.kind === "command" && isTooLong(wordsOf(criterion.run)) ? [{ pointer: `/criteria/${index}/run`, rule: "command.tooLong" }] : []));
  if (tooLong.length > 0) throw invalid(tooLong.slice(0, MAX_ISSUES), "Task");
  const { title, priority = "normal", objective, inputs = [], allowedChanges = [], criteria = [], dependencies = [], limits = null } = checked;
  return { title, priority, objective, inputs: byText(inputs, String), allowedChanges: byText(allowedChanges, String), criteria, dependencies: byText(dependencies, canonicalize), limits };
}

export const isSame = (one: unknown, other: unknown) => canonicalize(one) === canonicalize(other);

/** What a result is made from and measured by. A title, a priority and limits say nothing about either. */
const CONTRACT = ["objective", "inputs", "allowedChanges", "criteria", "dependencies"] as const;
/** Whether what was proved for one of them holds for the other. The one place that decides it. */
export const isSameContract = (one: TaskContent, other: TaskContent) => CONTRACT.every((field) => isSame(one[field], other[field]));

/** Characters that a terminal or an editor may hide or change, but for the end of a line. */
const UNSEEN = /[^\P{C}\n]|[\p{Zl}\p{Zp}]/u;
/** The file that `readTaskFile` reads as this content: YAML, or JSON when YAML would hide something. */
export function taskFileOf({ limits, ...content }: TaskContent): string {
  const document = { schemaVersion: 1, ...content, ...(limits ? { limits } : {}) } as TaskDocument;
  try {
    const yaml = yamlOf("Task", document);
    if (!UNSEEN.test(yaml)) return yaml;
  } catch {
    // YAML would need quotes that the writer does not know of, as for a time of day.
  }
  return `${JSON.stringify(document, null, 2)}\n`;
}
