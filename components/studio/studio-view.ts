import type { ConflictChoice } from "@/packages/studio-core/src/project/index";
import type { TreeManifest } from "@/packages/studio-core/src/index";
import type { MessageKey, Translate } from "@/lib/i18n/types";
import { seenName } from "@/lib/studio-seen";
import type { BindingOverview, ClientError, FileOperation, ProjectPlan, StudioPreview, StudioProject } from "./studio-client";

// What the Studio tab says about what the routes answer: no requests and no
// state here, so each rule can be tested on its own.

type Key = { libraryId: string; resourceId: string };
export const keyOf = ({ libraryId, resourceId }: Key): string => `${libraryId}/${resourceId}`;
export const folderName = (path: string): string => path.split(/[\\/]/).filter(Boolean).pop() ?? path;

// Errors

const detailsOf = ({ details }: ClientError) => (details ?? {}) as { reason?: string; direction?: string; capability?: string; issues?: { pointer: string; rule: string }[] };

export type StudioText = { text: string; /** Studio's own words, where they say more than `text`. */ detail?: string };

/** Codes whose text says all there is to say. The others also show Studio's message, which names versions, files or places. */
const COMPLETE = new Set(["NETWORK", "busy", "unreachable", "storageFull", "PLAN_STALE", "RECOVERY_REQUIRED", "NOT_FOUND_OR_DENIED", "path", "mount.collision", "bundle.private", "bundle.inItself", "range.notNodeSemver", "bindings.handWritten", "CANCELLED", "session.changed", "note.changed", "note.cycle", "note.tooLong",
  "project.elsewhere", "task.changed", "task.notInReview", "result.another", "workflow.changed", "workflow.notAgain", "approval.anotherOperation", "approval.late", "approval.refused", "repository.none", "repository.noCommit", "repository.projectNotCommitted", "repository.notLocked", "start.elsewhere", "start.model", "start.credentials", "start.room", "releaseDigest", "version.notHigher"]);
const ERROR_KEYS: Record<string, MessageKey> = {
  NETWORK: "studio.error.network",
  HTTP: "studio.error.http",
  busy: "studio.error.busy",
  unreachable: "studio.error.unreachable",
  storageFull: "studio.error.storageFull",
  SOURCE_UNAVAILABLE: "studio.error.unavailable",
  SOURCE_INCOMPLETE: "studio.error.incomplete",
  PLAN_STALE: "studio.error.stale",
  PLAN_INVALID: "studio.error.planInvalid",
  DIRTY_CONFLICT: "studio.error.conflict",
  UNSATISFIABLE: "studio.error.unsatisfiable",
  RECOVERY_REQUIRED: "studio.error.recovery",
  NOT_FOUND_OR_DENIED: "studio.error.notFound",
  PERMISSION_DENIED: "studio.error.denied",
  INVALID_SCHEMA: "studio.error.invalid",
  INTEGRITY_FAILED: "studio.error.damaged",
  BUDGET_EXCEEDED: "studio.error.tooLarge",
  older: "studio.error.older",
  CANCELLED: "studio.error.timeout",
  "session.changed": "studio.context.changed",
  "note.changed": "studio.context.note.changed",
  "note.cycle": "studio.context.note.cycle",
  "note.tooLong": "studio.error.tooLarge", "command.tooLong": "studio.error.tooLarge",
  "file.text": "studio.error.notText",
  path: "studio.error.path",
  "mount.collision": "studio.error.samePlace",
  "bundle.private": "studio.bundle.private",
  "bundle.inItself": "studio.bundle.inItself",
  "range.notNodeSemver": "studio.error.range",
  "bindings.handWritten": "studio.error.handWritten",
  "project.elsewhere": "studio.task.elsewhere",
  duplicateId: "studio.task.error.refused",
  releaseDigest: "studio.put.taken",
  "version.notHigher": "studio.put.higher",
  "task.changed": "studio.task.changedElsewhere", "task.notInReview": "studio.error.stale", "result.another": "studio.error.stale", "workflow.changed": "studio.error.stale", "workflow.notAgain": "studio.error.stale",
  "approval.anotherOperation": "studio.error.stale", "approval.late": "studio.task.error.late", "approval.refused": "studio.task.error.onlyOnce",
  "repository.none": "studio.task.error.noRepository", "repository.noCommit": "studio.task.error.noCommit", "repository.projectNotCommitted": "studio.task.error.projectNotCommitted", "repository.notLocked": "studio.task.error.notLocked",
  "start.elsewhere": "studio.task.error.begun", "start.model": "studio.task.stuck.model", "start.credentials": "studio.task.stuck.credentials", "start.room": "studio.task.is.noRoom",
  set: "studio.workflow.unusable", step: "studio.workflow.unusable",
  // Any other thing that cannot be done now; Studio's own words say which.
  ...Object.fromEntries(["task", "result", "workflow", "approval", "attempt", "repository", "start", "check", "branch", "place"].map((name) => [name, "studio.task.error.refused" as const])),
};

/** An error in the reader's words: by its rule or reason first, then by its code, else as Studio says it. */
export function errorText(error: ClientError, t: Translate): StudioText {
  const { reason, direction, capability, issues } = detailsOf(error);
  const rule = issues?.[0]?.rule;
  const known = [rule, rule?.split(".")[0], capability, reason, direction, error.code].find((name) => name !== undefined && Object.hasOwn(ERROR_KEYS, name));
  if (known === undefined) return { text: error.message || error.code };
  return { text: t(ERROR_KEYS[known]), ...(COMPLETE.has(known) || !error.message ? {} : { detail: error.message }) };
}
export const isChoiceError = (error: ClientError): boolean => error.code === "PLAN_INVALID" && Boolean(detailsOf(error).issues?.some(({ rule }) => rule.startsWith("choice.")));
/** What was shown is not what would be done any more. */
export const isStaleError = (error: ClientError): boolean => error.code === "PLAN_STALE" || error.code === "DIRTY_CONFLICT" || isChoiceError(error);
/** A chat that would be taken out of another project: only when the person says so. */
export const isInAnotherProject = (error: ClientError): boolean => Boolean(detailsOf(error).issues?.some(({ rule }) => rule === "session.inAnother"));
/** Asked for in a work tree of the project. */
export const isElsewhereError = (error: ClientError): boolean => Boolean(detailsOf(error).issues?.some(({ rule }) => rule === "project.elsewhere"));
export const isBusyError = (error: ClientError): boolean => error.code === "SOURCE_UNAVAILABLE" && detailsOf(error).reason === "busy";

// The project

export type Gate = "noFolder" | "loading" | "none" | "unregistered" | "otherStudio" | "studioGone" | "failed" | "ready";

/** Which of the tab's states a project is in. */
export function gateOf(cwd: string | null, project: StudioProject | null, error: ClientError | null): Gate {
  if (!cwd) return "noFolder";
  if (error?.code === "SOURCE_UNAVAILABLE" && detailsOf(error).reason === "unreachable") return "studioGone";
  // What was read stays, with the error above it: somebody may be in the middle of something.
  if (!project) return error ? "failed" : "loading";
  return project.state === "elsewhere" ? "ready" : project.state;
}

/**
 * The resources that something is waiting for, by key: chosen anew, or with
 * files that are not as they should be. One that was never applied is among
 * them whatever the preview says: that takes a while, and may be about the
 * project of a moment ago.
 */
export function waitingKeys(preview: StudioPreview | null, bindings: readonly BindingOverview[]): Set<string> {
  const keys = new Set(bindings.filter(({ lockedVersion }) => lockedVersion === null).map(({ target }) => keyOf(target)));
  if (!preview?.plan || preview.plan.isCurrent || preview.result.status !== "resolved") return keys;
  const { result, plan } = preview;
  for (const { resource } of result.changes) keys.add(keyOf(resource));
  const targets = new Map<string, string>(bindings.map(({ bindingId, target }) => [bindingId, keyOf(target)]));
  for (const { bindingId } of [...plan.operations, ...plan.conflicts]) {
    const key = targets.get(bindingId);
    if (key) keys.add(key);
  }
  const instances = new Map<string, string>(result.lock.instances.map((instance) => [instance.instanceId, keyOf(instance)]));
  for (const { instanceId, state } of plan.directories) if (state !== "sound") keys.add(instances.get(instanceId)!);
  return keys;
}

/**
 * How many of the listed resources wait to be applied: what comes along with
 * them has no row of its own, so counting it would not add up.
 */
export function waitingCount(preview: StudioPreview | null, bindings: readonly BindingOverview[]): number {
  const waiting = waitingKeys(preview, bindings);
  const count = bindings.filter(({ target }) => waiting.has(keyOf(target))).length + removedKeys(preview, bindings).length;
  // Studio's own records can be all there is to write: that is something, too.
  return preview?.plan && !preview.plan.isCurrent ? Math.max(1, count) : count;
}

/**
 * Whether the library offers the next step, which is to look at what was added:
 * not while something else is chosen there, and under the details of a resource
 * only when the project has it, because adding it is the step before.
 */
export const isNextInLibrary = ({ waiting, opened, hasChosen, bindings }: { waiting: number; opened: string | null; hasChosen: boolean; bindings: readonly BindingOverview[] }): boolean =>
  waiting > 0 && (opened === null ? !hasChosen : bindings.some(({ target }) => keyOf(target) === opened));

export interface BindingRow {
  key: string;
  binding: BindingOverview;
  name: string;
  version: string | null;
  isWaiting: boolean;
  isUnreadable: boolean;
  /** Not for a pinned one: it is to stay where it is. */
  newer: BindingOverview["newer"];
}
export function bindingRows(bindings: readonly BindingOverview[], preview: StudioPreview | null, names: ReadonlyMap<string, string>): BindingRow[] {
  const waiting = waitingKeys(preview, bindings);
  const next = new Map(preview?.result.status === "resolved" ? preview.result.changes.map(({ resource, to }) => [keyOf(resource), to]) : []);
  return bindings.map((binding) => {
    const key = keyOf(binding.target);
    return {
      key, binding, name: nameOf(key, names), version: binding.lockedVersion ?? next.get(key) ?? binding.bestVersion,
      isWaiting: waiting.has(key), isUnreadable: binding.slug === null,
      // A template is used once: a newer one would change no file.
      newer: binding.updateMode === "pinned" || binding.kind === "template" ? null : binding.newer,
    };
  });
}

/** With every character to be seen, since anybody may have given it. A name that nobody can read is the beginning of its ID: enough to tell two apart, and to look for in project.yaml. */
export const nameOf = (key: string, names: ReadonlyMap<string, string>): string => seenName(names.get(key) ?? key.split("/")[1]?.slice(0, 12) ?? key);

/** What the lock still holds and nothing asks for any more. A change does not say whether that was bound itself, or came along. */
export const removedKeys = (preview: StudioPreview | null, bindings: readonly BindingOverview[]): string[] => {
  if (preview?.result.status !== "resolved") return [];
  const bound = new Set(bindings.map(({ target }) => keyOf(target)));
  return preview.result.changes.filter(({ change, resource }) => change === "removed" && !bound.has(keyOf(resource))).map(({ resource }) => keyOf(resource));
};

// The preview

export interface PreviewResource { key: string; name: string; change: "added" | "removed" | "upgraded" | "downgraded"; from?: string; to?: string; direct: boolean }
export interface PreviewSummary {
  resources: PreviewResource[];
  /** Of what is new or in a new version, each once. */
  permissions: { name: string; resources: string[] }[];
  unknownLicenses: string[];
}
const ORDER = ["added", "upgraded", "downgraded", "removed"];

export function summaryOf({ result, releases }: StudioPreview, names: ReadonlyMap<string, string>): PreviewSummary {
  const changes = result.status === "resolved" ? result.changes : [];
  const resources = changes.map(({ resource, ...change }): PreviewResource => ({ key: keyOf(resource), name: nameOf(keyOf(resource), names), ...change }))
    .sort((a, b) => Number(b.direct) - Number(a.direct) || ORDER.indexOf(a.change) - ORDER.indexOf(b.change) || a.name.localeCompare(b.name, "en"));
  const fresh = new Set(resources.filter(({ change }) => change !== "removed").map(({ key }) => key));
  return { resources, ...askedOf(releases.filter((release) => fresh.has(keyOf(release)))) };
}
/** What a person should see of these releases before having them: each permission and unknown license once. */
export function askedOf(releases: StudioPreview["releases"]): Pick<PreviewSummary, "permissions" | "unknownLicenses"> {
  const permissions = new Map<string, string[]>();
  const unknownLicenses: string[] = [];
  for (const release of releases) {
    for (const permission of release.permissionsRequested) permissions.set(permission, [...(permissions.get(permission) ?? []), release.name]);
    if (release.license.status === "unknown") unknownLicenses.push(release.name);
  }
  return { permissions: [...permissions].map(([name, by]) => ({ name, resources: by })), unknownLicenses };
}

const directoryOf = (path: string): string => path.slice(0, Math.max(0, path.lastIndexOf("/")));
export const baseName = (path: string): string => path.slice(path.lastIndexOf("/") + 1);

export interface Folder<T> { folder: string; items: T[] }
/** By the folder they are in, each before those inside it. An empty name is the project itself. */
export function byFolder<T extends { path: string }>(items: readonly T[]): Folder<T>[] {
  const folders = new Map<string, T[]>();
  for (const item of items) {
    const folder = directoryOf(item.path);
    const known = folders.get(folder);
    if (known) known.push(item);
    else folders.set(folder, [item]);
  }
  return [...folders].map(([folder, found]) => ({ folder, items: found })).sort((a, b) => a.folder.localeCompare(b.folder, "en"));
}
/** More files than this start with their folders closed. */
export const MAX_OPEN_FILES = 10;
/** How many of each kind there are, for a folder that is closed. */
export const countKinds = (items: readonly Pick<FileOperation, "kind">[]): [FileOperation["kind"], number][] =>
  (["create", "replace", "remove"] as const).map((kind): [FileOperation["kind"], number] => [kind, items.filter((item) => item.kind === kind).length]).filter(([, count]) => count > 0);

// Conflicts

export type Choices = ReadonlyMap<string, ConflictChoice>;
export interface ConflictRow {
  path: string;
  /** Why Studio leaves the file alone. */
  rule: string;
  /** There is a new file to put beside this one. */
  isWanted: boolean;
  /** Something other than a file stands there, and only a person can move that away. */
  isBlocked: boolean;
  /** The choice made for it does not work out: its rule, and the path that is in the way. */
  problem?: { rule: string; path: string };
}

/**
 * The files that need a choice, whether they have one already or not. Choosing
 * turns a conflict into a decision, and the row has to stay where it is.
 */
export function conflictRows(plan: ProjectPlan): ConflictRow[] {
  const rows = new Map<string, ConflictRow>();
  const owners = new Map<string, string>();
  for (const { path, rule, isWanted, beside } of plan.decisions) {
    if (beside !== undefined) owners.set(beside, path);
    if (rule !== "file.kept") rows.set(path, { path, rule, isWanted, isBlocked: false });
  }
  for (const { path, rule, choice, isWanted = true } of plan.conflicts) {
    // The place beside a file, or the file itself once something was chosen for it.
    const decided = rows.get(owners.get(path) ?? path);
    if (decided) rows.set(decided.path, { ...decided, problem: { rule, path } });
    else if (choice && !rule.startsWith("file.")) rows.set(path, { path, rule: "file.changed", isWanted, isBlocked: false, problem: { rule, path } });
    else rows.set(path, { path, rule, isWanted, isBlocked: rule !== "file.changed" && rule !== "file.exists" });
  }
  return [...rows.values()].sort((a, b) => (a.path < b.path ? -1 : 1));
}

/** How many files still stand in the way. */
export const undecidedCount = (rows: readonly ConflictRow[], choices: Choices): number => rows.filter(({ path, isBlocked, problem }) => isBlocked || problem !== undefined || !choices.has(path)).length;

export const canChoose = ({ isBlocked, isWanted }: ConflictRow, choice: ConflictChoice): boolean => !isBlocked && (choice !== "beside" || isWanted);

/** The same choice for each of these files that can have it. */
export function chooseFor(choices: Choices, rows: readonly ConflictRow[], choice: ConflictChoice): Choices {
  const next = new Map(choices);
  for (const row of rows) if (canChoose(row, choice)) next.set(row.path, choice);
  return next;
}
/** What was chosen for all of them, if that is one and the same. */
export function sharedChoice(choices: Choices, rows: readonly ConflictRow[]): ConflictChoice | null {
  const [first, ...rest] = rows.map(({ path }) => choices.get(path));
  return first !== undefined && rest.every((choice) => choice === first) ? first : null;
}
/** Those choices that a plan made without any still has a use for. */
export function fittingChoices(choices: Choices, plan: ProjectPlan | null): Choices {
  const rows = new Map(plan ? conflictRows(plan).map((row) => [row.path, row]) : []);
  return new Map([...choices].filter(([path, choice]) => {
    const row = rows.get(path);
    return row !== undefined && canChoose(row, choice);
  }));
}

// Notes

export interface PreviewNote { code: string; count: number; names: string[] }
/** Not worth a person's time: nothing follows from it for this project. */
const UNSAID = new Set(["optionalWithoutFeature", "sourceIncomplete"]);
export function notesOf({ result, plan }: StudioPreview, names: ReadonlyMap<string, string>): PreviewNote[] {
  const notes = new Map<string, PreviewNote>();
  const diagnostics = result.status === "resolved" ? result.diagnostics : [];
  for (const { code, path, resource } of [...(plan?.notes ?? []), ...diagnostics.map((diagnostic) => ({ ...diagnostic, path: undefined }))]) {
    if (UNSAID.has(code)) continue;
    const note = notes.get(code) ?? { code, count: 0, names: [] };
    notes.set(code, note);
    note.count += 1;
    note.names.push(path ?? (resource ? nameOf(keyOf(resource), names) : ""));
  }
  return [...notes.values()];
}
/** The first few names, and how many more there are. */
export const someNames = (names: readonly string[], limit = 3): string => {
  const known = [...new Set(names.filter(Boolean))];
  return known.length > limit ? `${known.slice(0, limit).join(", ")} +${known.length - limit}` : known.join(", ");
};

/** Why nothing could be chosen, one line for each fact that is part of it. `chosen`: of these the project does not say anything yet. */
export function reasonsOf(result: StudioPreview["result"], names: ReadonlyMap<string, string>, t: Translate, chosen?: { has(key: string): boolean }): string[] {
  if (result.status !== "failed" || !result.explanation) return [];
  const { roots, facts, cycle } = result.explanation;
  const name = (resource: Key) => nameOf(keyOf(resource), names);
  if (cycle) return [cycle.map(({ resource }) => name(resource)).join(" → ")];
  return [
    ...roots.filter(({ target }) => !chosen?.has(keyOf(target))).map(({ target, range, matching }) => t(matching.length > 0 ? "studio.why.root" : "studio.why.rootNone", { name: name(target), range, versions: someNames(matching) })),
    ...facts.map((fact) => (fact.type === "excluded"
      ? t("studio.why.excluded", { name: name(fact.owner), versions: someNames(fact.versions), reason: fact.reason })
      : t(fact.type === "conflict" ? "studio.why.conflict" : "studio.why.needs", { name: name(fact.owner), target: name(fact.target), range: fact.range }))),
  ];
}

// A resource

/** A folder as people type it, in the one form that project.yaml takes. */
export const typedFolder = (text: string): string => text.trim().replaceAll("\\", "/").replace(/^(\.\/)+/, "").replace(/(.)\/+$/, "$1");
export const suggestedFolder = (slug: string): string => `assets/${slug}`;
/** Room for the routes' own limit on a file that is shown. */
export const MAX_SHOWN_BYTES = 256 * 1024;

export interface TreeNode { name: string; path: string; sizeBytes?: number; children?: TreeNode[]; files: number }
/** Folders first, each with how many files it holds. */
export function treeOf({ entries }: TreeManifest): TreeNode[] {
  const root: TreeNode = { name: "", path: "", children: [], files: 0 };
  const folders = new Map([["", root]]);
  const folderAt = (path: string): TreeNode => {
    const known = folders.get(path);
    if (known) return known;
    const folder: TreeNode = { name: baseName(path), path, children: [], files: 0 };
    folders.set(path, folder);
    folderAt(directoryOf(path)).children!.push(folder);
    return folder;
  };
  for (const entry of entries) {
    if (entry.type === "directory") {
      folderAt(entry.path);
      continue;
    }
    folderAt(directoryOf(entry.path)).children!.push({ name: baseName(entry.path), path: entry.path, sizeBytes: entry.sizeBytes, files: 1 });
    for (let parent = directoryOf(entry.path); ; parent = directoryOf(parent)) {
      folders.get(parent)!.files += 1;
      if (parent === "") break;
    }
  }
  for (const { children } of folders.values()) children!.sort((a, b) => Number(!a.children) - Number(!b.children) || a.name.localeCompare(b.name, "en"));
  return root.children!;
}
