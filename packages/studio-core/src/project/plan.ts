// Which files a project needs for a lock, and what that would do to those that
// are there (M2-ADR-0031). Pure: what is on the disk is handed in, so the same
// input gives the same plan, and its digest stands for all of it.

import { canonicalBytes, canonicalize, compareCodeUnits } from "#protocol/canonical.ts";
import { lockDigest } from "#protocol/digest.ts";
import { MAX_ISSUES, StudioError, type Issue } from "#protocol/errors.ts";
import type { ResourceKey, StudioId } from "#protocol/ids.ts";
import type { ResourceManifest, TreeManifest } from "#protocol/manifest.ts";
import { pathSetIssues } from "#protocol/path.ts";
import type { ProjectLock, ProjectManifest } from "#protocol/project.ts";
import type { BlobDigest, InstanceId } from "#protocol/schema/common.ts";
import { digestOf } from "#protocol/sha256.ts";
import { issueAt, pathIssues } from "#project/change-journal.ts";
import { reservedPlace, type Generation, type Projection, type Receipt } from "#project/records.ts";
import { resourceDirectory, type DirectoryState } from "#project/resource-directories.ts";
import type { ResolverPolicy } from "#resolver/types.ts";

/** What counts of a file: its bytes, and whether it is executable. */
export interface FileState {
  digest: BlobDigest;
  executable: boolean;
}
/** `other` is neither nothing nor an ordinary file: a directory, a link, or a place behind one. */
export type CurrentFile = { type: "missing" } | ({ type: "file" } & FileState) | { type: "other"; rule: string };

export interface PlanInput {
  manifest: ProjectManifest;
  /** Of project.yaml's bytes. */
  manifestDigest: BlobDigest;
  policy: ResolverPolicy;
  /** The lock that is there, and the one it is to become. The second answers `manifest`. */
  before: ProjectLock | null;
  lock: ProjectLock;
  /** The releases of `lock`, by instance. */
  releases: ReadonlyMap<InstanceId, { manifest: ResourceManifest; tree: TreeManifest }>;
  projection: Projection | null;
  generation: Generation | null;
}

/** A file that a binding has in the project. */
interface Claim {
  receipt: Receipt;
  /** Which file of its release it is. Null for one that is only remembered: it is the project's, whatever became of it. */
  source: { path: string; sizeBytes: number } | null;
}
export interface Wanted {
  claims: ReadonlyMap<string, Claim>;
  /** Every path that the plan has to know the state of. */
  paths: string[];
  /** Resources that only agents read, and where each has its place. */
  directories: Generation["resources"];
  notes: PlanNote[];
}

export interface FileOperation {
  kind: "create" | "replace" | "remove";
  path: string;
  bindingId: StudioId<"binding">;
  old: FileState | null;
  next: FileState | null;
}
export interface FileConflict {
  path: string;
  bindingId: StudioId<"binding">;
  /** Why Studio leaves this file alone, as in DIRTY_CONFLICT. */
  rule: string;
}
export interface PlanNote {
  code:
    /** Another release of a template is locked than the one its files came from. They are the project's and stay. */
    | "templateNotReapplied"
    /** A file of a template that was applied elsewhere is not here. It is the project's, so it is not made again. */
    | "templateFileMissing"
    /** An empty directory of a release, which Git would not keep either, is not made in the project. */
    | "emptyDirectoryLeftOut"
    /** There is a lock, but no record of which files are Studio's. What is no longer wanted cannot be told from the project's own. */
    | "noRecords";
  resource?: ResourceKey;
  version?: string;
  path?: string;
}
export interface ProjectPlan {
  /** Stands for everything below and what it was made from, except `notes` and what the directories hold now. */
  digest: string;
  /** Nothing at all is to be done: the project is as its lock says. */
  isCurrent: boolean;
  /** The project's own files, by path. */
  operations: FileOperation[];
  /** Files that were there already just as wanted. They only get a receipt, and count from now on as if they had been put there. */
  takenOver: string[];
  /** While there is one, nothing is applied. */
  conflicts: FileConflict[];
  directories: (Generation["resources"][number] & { state: DirectoryState })[];
  notes: PlanNote[];
}

const inOrder = <T extends { path: string }>(items: T[]) => items.sort((a, b) => compareCodeUnits(a.path, b.path));
const keyOf = ({ libraryId, resourceId }: ResourceKey): ResourceKey => ({ libraryId, resourceId });

/** Two files for one place, or a file where another needs a directory. Names that some disks take for one are one. */
const COLLISIONS = ["path.duplicate", "path.collision", "path.fileDirectoryConflict"];
/** Refuses files that cannot all be there, whatever is there now. */
function assertPlaces(claims: readonly Claim[]): void {
  const found = new Map<number, Issue>();
  claims.forEach(({ receipt: { path } }, index) => {
    const rule = reservedPlace(path);
    if (rule) found.set(index, issueAt(path, rule));
  });
  for (const { pointer, rule } of pathSetIssues(claims.map(({ receipt: { path } }) => ({ path, type: "file" })))) {
    const index = Number(pointer.split("/")[1]);
    found.set(index, issueAt(claims[index].receipt.path, COLLISIONS.includes(rule) ? "mount.collision" : rule));
  }
  if (found.size === 0) return;
  const bindings = [...new Set([...found.keys()].map((index) => claims[index].receipt.bindingId))];
  throw new StudioError("PLAN_INVALID", { issues: [...found.values()].slice(0, MAX_ISSUES) }, {
    message: `Not all that project.yaml mounts can be where it says. Change the mount of ${bindings.slice(0, 3).join(", ")}${bindings.length > 3 ? " and others" : ""}.`,
  });
}

/** What the project's bindings want of the releases in its lock. */
export function wantedOf({ manifest, before, lock, releases, projection }: PlanInput): Wanted {
  const claims: Claim[] = [];
  const notes: PlanNote[] = [];
  const [mounted, unmounted] = [new Set<string>(), new Set<string>()];
  for (const { bindingId, instanceId } of lock.roots) {
    const index = manifest.bindings.findIndex((binding) => binding.bindingId === bindingId);
    const { mount } = manifest.bindings[index];
    if (mount.mode === "agent-only") {
      unmounted.add(instanceId);
      continue;
    }
    mounted.add(instanceId);
    const { manifest: { identity, kind, version }, tree } = releases.get(instanceId)!;
    const isSeed = mount.mode === "seed";
    if (isSeed && kind !== "template") {
      throw new StudioError("PLAN_INVALID", { issues: [{ pointer: `/bindings/${index}/mount/mode`, rule: "mount.notTemplate" }] }, { message: "Only a template can be used as a seed." });
    }
    const known = isSeed ? (projection?.receipts ?? []).filter((receipt) => receipt.ownership === "owned" && receipt.bindingId === bindingId) : [];
    // The lock is written last, so a template in it was applied, if perhaps in another copy of the project.
    const locked = before?.roots.find((root) => root.bindingId === bindingId);
    const appliedId = known[0]?.instanceId ?? locked?.instanceId;
    if (isSeed && appliedId !== undefined && appliedId !== instanceId) notes.push({ code: "templateNotReapplied", resource: keyOf(identity), version });
    if (known.length > 0) {
      claims.push(...known.map((receipt) => ({ receipt, source: null })));
      continue;
    }
    const isApplied = isSeed && locked !== undefined;
    const mountPath = mount.path ?? null;
    const below = isSeed ? "files/" : "";
    for (const entry of tree.entries) {
      if (!entry.path.startsWith(below)) continue;
      const path = `${mountPath === null ? "" : `${mountPath}/`}${entry.path.slice(below.length)}`;
      if (entry.type === "directory") {
        if (!isApplied) notes.push({ code: "emptyDirectoryLeftOut", resource: keyOf(identity), version, path });
        continue;
      }
      const { blobDigest: digest, executable, sizeBytes } = entry;
      claims.push({ receipt: { path, bindingId, instanceId, digest, executable, ownership: isSeed ? "owned" : "managed", mountPath }, source: isApplied ? null : { path: entry.path, sizeBytes } });
    }
  }
  assertPlaces(claims);

  const directories = lock.instances.filter(({ instanceId }) => unmounted.has(instanceId) || !mounted.has(instanceId)).map(({ instanceId, revisionDigest }) => ({
    instanceId, directory: resourceDirectory(releases.get(instanceId)!.manifest, revisionDigest),
  })).sort((a, b) => compareCodeUnits(a.directory, b.directory));
  if (new Set(directories.map(({ directory }) => directory)).size < directories.length) {
    throw new StudioError("PLAN_INVALID", { issues: [{ pointer: "/instances", rule: "resource.sameDirectory" }] }, { message: "Two resources of the lock have the same name, version and beginning of their digest." });
  }
  if (before && before.roots.length > 0 && !projection && lockDigest(before) !== lockDigest(lock)) notes.push({ code: "noRecords" });
  return {
    claims: new Map(claims.map((claim) => [claim.receipt.path, claim])),
    paths: [...new Set([...claims.map(({ receipt }) => receipt.path), ...managedIn(projection).map(({ path }) => path)])],
    directories, notes,
  };
}

const managedIn = (projection: Projection | null): Receipt[] => (projection?.receipts ?? []).filter(({ ownership }) => ownership === "managed");
const stateOf = ({ digest, executable }: FileState): FileState => ({ digest, executable });
const isSame = (a: FileState, b: FileState) => a.digest === b.digest && a.executable === b.executable;

/**
 * The comparison of section 10.2 of the specification: `base` is what Studio put
 * there, or null; `wanted` is null for a file that is to go. Null when there is
 * nothing to do. Nothing is written over or removed but what Studio put there itself.
 */
function compare(base: FileState | null, current: CurrentFile, wanted: FileState | null): FileOperation["kind"] | "takeOver" | { rule: string } | null {
  if (current.type === "other") return { rule: current.rule };
  if (current.type === "missing") return wanted ? "create" : null;
  if (wanted && isSame(current, wanted)) return base ? null : "takeOver";
  if (base && isSame(current, base)) return wanted ? "replace" : "remove";
  return { rule: base ? "file.changed" : "file.exists" };
}

/** What Studio's own records will say once a plan is applied. */
export const projectionOf = ({ lock }: PlanInput, { claims }: Wanted): Projection => ({ lockDigest: lockDigest(lock), receipts: inOrder([...claims.values()].map(({ receipt }) => receipt)) });

/** `current` has every path of `wanted.paths`, and `states` every directory. */
export function planOf(input: PlanInput, wanted: Wanted, current: ReadonlyMap<string, CurrentFile>, states: ReadonlyMap<string, DirectoryState>): ProjectPlan {
  const { manifestDigest, policy, before, lock, projection, generation } = input;
  const bases = new Map(managedIn(projection).map((receipt) => [receipt.path, receipt]));
  const operations: FileOperation[] = [];
  const conflicts: FileConflict[] = [];
  const takenOver: string[] = [];
  const known = new Set(projection?.receipts.map(({ path }) => path));
  const missing: string[] = [];
  const add = ({ path, bindingId }: Receipt, base: FileState | null, next: FileState | null) => {
    const at = current.get(path)!;
    const outcome = compare(base, at, next);
    if (outcome === "takeOver") takenOver.push(path);
    else if (typeof outcome === "string") operations.push({ kind: outcome, path, bindingId, old: at.type === "file" ? stateOf(at) : null, next });
    else if (outcome) conflicts.push({ path, bindingId, rule: outcome.rule });
  };
  for (const [path, { receipt, source }] of wanted.claims) {
    // A template takes nothing over from another binding's work.
    if (source) add(receipt, receipt.ownership === "managed" ? bases.get(path) ?? null : null, stateOf(receipt));
    else if (!known.has(path) && current.get(path)!.type === "missing") missing.push(path);
  }
  for (const [path, receipt] of bases) if (!wanted.claims.has(path)) add(receipt, receipt, null);

  inOrder(operations);
  // A new name that differs from an old one only in case, say. The old one has to go first, and that is another change.
  for (const { pointer, rule } of pathIssues(operations.map(({ path }) => path))) {
    const { path, bindingId } = operations[Number(pointer.split("/")[1])];
    conflicts.push({ path, bindingId, rule });
  }
  inOrder(conflicts);
  for (const paths of [takenOver, missing]) paths.sort(compareCodeUnits);

  const digests = { before: before && lockDigest(before), lock: lockDigest(lock) };
  const directories = wanted.directories.map((directory) => ({ ...directory, state: states.get(directory.directory)! }));
  const isCurrent = operations.length === 0 && conflicts.length === 0 && digests.before === digests.lock
    && canonicalize(projection) === canonicalize(projectionOf(input, wanted))
    && canonicalize(generation && [generation.lockDigest, generation.resources]) === canonicalize([digests.lock, wanted.directories])
    && directories.every(({ state }) => state === "sound");
  return {
    digest: digestOf(canonicalBytes({ manifest: manifestDigest, policy: digestOf(canonicalBytes(policy)), ...digests, operations, takenOver, conflicts, directories: wanted.directories })),
    isCurrent, operations, takenOver, conflicts, directories, notes: [...wanted.notes, ...missing.map((path): PlanNote => ({ code: "templateFileMissing", path }))],
  };
}

/** The directories that may go once these files are removed: those above them, up to the one that was mounted. */
export function directoriesAbove(operations: readonly FileOperation[], projection: Projection | null): string[] {
  const mounts = new Map(managedIn(projection).map(({ path, mountPath }) => [path, mountPath]));
  const found = new Set<string>();
  for (const { kind, path } of operations) {
    const mount = mounts.get(path);
    if (kind !== "remove" || !mount) continue;
    // Every file is below its mount, so the way up ends there.
    for (let parent = path.slice(0, path.lastIndexOf("/")); parent.length >= mount.length; parent = parent.slice(0, parent.lastIndexOf("/"))) found.add(parent);
  }
  return [...found];
}
