// What a person writes down about a task (specification, section 19): what is to
// be done, where, how it is known to be done, and what it needs. The state of a
// task, its ID and its project are not in here.

import { Type, type Static } from "typebox";
import { refusedNameRule } from "#protocol/file-names.ts";
import { TaskIdSchema } from "#protocol/ids.ts";
import { foldPath, relativePathProblem } from "#protocol/path.ts";
import { LabelSchema, RelativePathSchema, SchemaVersionSchema, withRule } from "#protocol/schema/common.ts";
import { strictObject } from "#protocol/schema/strict-object.ts";

export const oneOf = <T extends string>(values: readonly T[]) => Type.Unsafe<T>(Type.Union(values.map((value) => Type.Literal(value))));

export const TASK_PRIORITIES = ["high", "normal", "low"] as const;
export const CRITERION_KINDS = ["command", "file", "manual"] as const;
export const DEPENDENCY_TYPES = ["requires", "consumes"] as const;
export const ARTIFACT_KINDS = ["patch", "fileTree", "testReport", "decision", "build", "document"] as const;

/** No program can be given a NUL, and no person sees it. */
const withoutNul = (maxLength: number, minLength = 0) => withRule(Type.String({ minLength, maxLength }), "text.nul", (value) => !value.includes("\0"));
const words = (maxLength: number) => withRule(withoutNul(maxLength, 1), "text.blank", (value) => value.trim() !== "");

/** All of a project's files but those below. */
const WHOLE_PROJECT = "./";
/** Not Git's and Studio's own files, nor what usually holds secrets, whoever asks. */
const isForTasks = (path: string) => path.split("/").every((name) => refusedNameRule(name) === null);
const ProjectPathSchema = withRule(RelativePathSchema, "path.notForTasks", isForTasks);
const withoutSlash = (path: string) => (path.endsWith("/") ? path.slice(0, -1) : path);
/** One file, or with a "/" at the end everything below that directory, as for the choices of a conflict (M2-ADR-0032). There are no wildcards. */
const ProjectAreaSchema = withRule(
  withRule(Type.String({ minLength: 1, maxLength: 1025 }), "path.unsafe", (value) => value === WHOLE_PROJECT || relativePathProblem(withoutSlash(value)) === null),
  "path.notForTasks", isForTasks,
);
const isSetOf = (paths: readonly string[]) => new Set(paths.map((path) => foldPath(withoutSlash(path)))).size === paths.length;

const CriterionFieldsSchema = strictObject({
  /** Names it in reports. A person writes it, so it is a short name, and unique only in its task. */
  criterionId: Type.String({ pattern: "^[a-z0-9][a-z0-9-]{0,63}$" }),
  kind: oneOf(CRITERION_KINDS),
  description: words(4096),
  /** The program and its arguments, each as it is given to it. No shell reads them. */
  run: Type.Optional(withRule(Type.Array(withoutNul(8192), { minItems: 1, maxItems: 200 }), "command.noProgram", ([program]) => program.trim() !== "")),
  /** Where it runs. Without it, the project's root. */
  directory: Type.Optional(ProjectPathSchema),
  timeoutSeconds: Type.Optional(Type.Integer({ minimum: 1, maximum: 86_400 })),
  path: Type.Optional(ProjectPathSchema),
});
interface CriterionBase { criterionId: string; description: string }
export type TaskCriterion = CriterionBase & (
  /** Done when the command ends with 0 in time. */
  | { kind: "command"; run: string[]; directory?: string; timeoutSeconds: number }
  /** Done when there is a file with this path. */
  | { kind: "file"; path: string }
  /** Done when a person says so. */
  | { kind: "manual" }
);
function fitsKind({ kind, run, directory, timeoutSeconds, path }: Static<typeof CriterionFieldsSchema>): boolean {
  const isCommand = run !== undefined && timeoutSeconds !== undefined;
  const isPlain = run === undefined && directory === undefined && timeoutSeconds === undefined;
  return kind === "command" ? isCommand && path === undefined : isPlain && (path !== undefined) === (kind === "file");
}
/** One object with a rule, not a union: an error of a union names the fields of every kind. */
const CriterionSchema = Type.Unsafe<TaskCriterion>(withRule(CriterionFieldsSchema, "criterion.fieldsDoNotFitKind", fitsKind));

const DependencyFieldsSchema = strictObject({ taskId: TaskIdSchema, type: oneOf(DEPENDENCY_TYPES), artifactKind: Type.Optional(oneOf(ARTIFACT_KINDS)) });
export type TaskDependency = Static<typeof DependencyFieldsSchema>;
const DependencySchema = withRule(DependencyFieldsSchema, "dependency.artifactKind", ({ type, artifactKind }) => (type === "consumes") === (artifactKind !== undefined));

/** For all attempts together, but without the time in which a person is waited for. */
const LimitsSchema = strictObject({
  attempts: Type.Integer({ minimum: 1, maximum: 100 }),
  minutes: Type.Integer({ minimum: 1, maximum: 100_000 }),
  tokens: Type.Integer({ minimum: 1, maximum: 1_000_000_000_000 }),
});
export type TaskLimits = Static<typeof LimitsSchema>;

/** One revision of a task, as a file. What may be left out here can be needed before the task is released. */
export const TaskSchema = strictObject({
  schemaVersion: SchemaVersionSchema,
  title: withRule(withRule(LabelSchema, "text.nul", (value) => !value.includes("\0")), "text.blank", (value) => value.trim() !== ""),
  priority: Type.Optional(oneOf(TASK_PRIORITIES)),
  objective: words(65_536),
  /** Files of the project that the work needs. What comes from another task is a dependency. */
  inputs: Type.Optional(withRule(Type.Array(ProjectPathSchema, { maxItems: 500 }), "path.duplicate", isSetOf)),
  allowedChanges: Type.Optional(withRule(Type.Array(ProjectAreaSchema, { maxItems: 500 }), "path.duplicate", isSetOf)),
  criteria: Type.Optional(withRule(
    Type.Array(CriterionSchema, { maxItems: 100 }), "criterion.duplicateId",
    (criteria) => new Set(criteria.map(({ criterionId }) => criterionId)).size === criteria.length,
  )),
  dependencies: Type.Optional(withRule(
    Type.Array(DependencySchema, { maxItems: 200 }), "dependency.duplicate",
    (all) => new Set(all.map(({ taskId, type, artifactKind }) => [taskId, type, artifactKind].join())).size === all.length,
  )),
  limits: Type.Optional(LimitsSchema),
});
export type TaskDocument = Static<typeof TaskSchema>;
