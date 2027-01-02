// Which files a project needs for a lock, and what that would do to those that
// are there (M2-ADR-0031). Pure: what is on the disk is handed in, so the same
// input gives the same plan, and its digest stands for all of it.

import { canonicalBytes, canonicalize, compareCodeUnits } from "#protocol/canonical.ts";
import { lockDigest } from "#protocol/digest.ts";
import { MAX_ISSUES, StudioError, type Issue } from "#protocol/errors.ts";
import type { ResourceKey, StudioId } from "#protocol/ids.ts";
import type { ResourceManifest, TreeManifest } from "#protocol/manifest.ts";
import { pathSetIssues, relativePathProblem } from "#protocol/path.ts";
import type { ProjectLock, ProjectManifest } from "#protocol/project.ts";
import type { BlobDigest, InstanceId } from "#protocol/schema/common.ts";
import { digestOf } from "#protocol/sha256.ts";
import { issueAt, pathIssues, replacedDirectory } from "#project/change-journal.ts";
import { besidePath, choiceError, choiceFor, readChoices, unusedChoices, type ConflictChoice, type ConflictChoices } from "#project/choices.ts";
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
  /** What a person says about the conflicts. */
  choices?: ConflictChoices;
}

/** A file that a binding has in the project. */
interface Claim {
  receipt: Receipt;
  /** Which file of its release it is. Null for one that is only remembered: it is the project's, whatever became of it. */
  source: { path: string; sizeBytes: number } | null;
  /** Of an asset's file that a person kept as their own: the receipt from then, which holds instead of `receipt` until they give the file back. */
  kept?: Receipt;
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
  /** What was chosen for it, if it is one that no choice settles: only an ordinary file can be kept or replaced. */
  choice?: ConflictChoice;
  /** False when the lock wants no file there, so that there is none to put beside this one. */
  isWanted?: false;
}
/** A conflict that a choice settles. The operations it leads to are among the plan's. */
export interface ConflictDecision {
  path: string;
  bindingId: StudioId<"binding">;
  /** Why it was a conflict; `file.kept` for a file that a person kept and now gives back. */
  rule: string;
  choice: ConflictChoice;
  /** Whether the lock wants a file there. */
  isWanted: boolean;
  /** Where the new file goes that does not take this one's place. */
  beside?: string;
}
export interface PlanNote {
  code:
    /** Another release of a template is locked than the one its files came from. They are the project's and stay. */
    | "templateNotReapplied"
    /** A file of a template that was applied elsewhere is not here. It is the project's, so it is not made again. */
    | "templateFileMissing"
    /** An asset's file that a person kept is another one in its release now than it was then. */
    | "keptFileOutdated"
    /** An asset's file that a person kept is not here. It is theirs, so it is not made again. */
    | "keptFileMissing"
    /** Somebody changed it in a resource's directory that only agents read. That has to hold its release, so their file goes to `.studio/replaced/`. */
    | "copyChanged"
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
  decisions: ConflictDecision[];
  directories: (Generation["resources"][number] & { state: DirectoryState })[];
  notes: PlanNote[];
}

const inOrder = <T extends { path: string }>(items: T[]) => items.sort((a, b) => compareCodeUnits(a.path, b.path));
const keyOf = ({ libraryId, resourceId }: ResourceKey): ResourceKey => ({ libraryId, resourceId });

/** Two files for one place, or a file where another needs a directory. Names that some disks take for one are one. */
const COLLISIONS = ["path.duplicate", "path.collision", "path.fileDirectoryConflict"];
/** Files that cannot all be there, whatever is there now, each with its binding. Of two for one place it is the later one. */
function misplacedIn(claims: readonly Claim[]): { bindingId: Claim["receipt"]["bindingId"]; issue: Issue }[] {
  const found = new Map<number, Issue>();
  claims.forEach(({ receipt: { path } }, index) => {
    const rule = reservedPlace(path);
    if (rule) found.set(index, issueAt(path, rule));
  });
  for (const { pointer, rule } of pathSetIssues(claims.map(({ receipt: { path } }) => ({ path, type: "file" })))) {
    const index = Number(pointer.split("/")[1]);
    found.set(index, issueAt(claims[index].receipt.path, COLLISIONS.includes(rule) ? "mount.collision" : rule));
  }
  return [...found].map(([index, issue]) => ({ bindingId: claims[index].receipt.bindingId, issue }));
}
function assertPlaces(claims: readonly Claim[]): void {
  const found = misplacedIn(claims);
  if (found.length === 0) return;
  const bindings = [...new Set(found.map(({ bindingId }) => bindingId))];
  throw new StudioError("PLAN_INVALID", { issues: found.map(({ issue }) => issue).slice(0, MAX_ISSUES) }, {
    message: `Not all that project.yaml mounts can be where it says. Change the mount of ${bindings.slice(0, 3).join(", ")}${bindings.length > 3 ? " and others" : ""}.`,
  });
}

type ClaimInput = Pick<PlanInput, "manifest" | "before" | "lock" | "releases" | "projection">;

/** What the bindings want to have where it cannot be. The trees are only needed of what `placedIn` names. */
export const misplacedOf = (input: ClaimInput) => misplacedIn(claimsOf(input).claims);

/** Where an asset goes that comes with a bundle: a binding names one folder, and that of a bundle none (M6-ADR-0078). */
export const partFolder = (slug: string) => `assets/${slug}`;

/** A release whose files stand among the project's own, and for which binding. */
interface Placed {
  bindingId: StudioId<"binding">;
  instanceId: InstanceId;
  /** Of the binding in project.yaml. */
  index: number;
  isSeed: boolean;
  /** Null is the project itself. */
  path: string | null;
  /** It is in a bundle, and the project does not bind it itself. */
  isPart: boolean;
}
/**
 * What is bound with a mount, and the assets and templates in the bundles that
 * are bound: in .studio/resources/ they would be of no use. One that the project
 * binds itself goes where that binding says, and one in two bundles is there
 * once. In the order of the lock's roots.
 */
export function placedIn({ bindings }: Pick<ProjectManifest, "bindings">, { instances, roots }: Pick<ProjectLock, "instances" | "roots">, manifestOf: (instanceId: InstanceId) => ResourceManifest): Placed[] {
  const byId = new Map(instances.map((instance) => [instance.instanceId, instance]));
  const known = new Set<string>(roots.map(({ instanceId }) => instanceId));
  const placed: Placed[] = [];
  for (const { bindingId, instanceId } of roots) {
    const index = bindings.findIndex((binding) => binding.bindingId === bindingId);
    const { mount } = bindings[index];
    if (mount.mode !== "agent-only") placed.push({ bindingId, instanceId, index, isSeed: mount.mode === "seed", path: mount.path ?? null, isPart: false });
    else if (manifestOf(instanceId).kind === "bundle") {
      const bundles = [instanceId];
      for (const bundle of bundles) {
        for (const { targetInstanceId: part } of byId.get(bundle)!.dependencies) {
          if (known.has(part)) continue;
          known.add(part);
          const { kind, identity: { slug } } = manifestOf(part);
          if (kind === "bundle") bundles.push(part);
          else if (kind === "asset" || kind === "template") placed.push({ bindingId, instanceId: part, index, isSeed: kind === "template", path: kind === "asset" ? partFolder(slug) : null, isPart: true });
        }
      }
    }
  }
  return placed;
}

function claimsOf({ manifest, before, lock, releases, projection }: ClaimInput) {
  const claims: Claim[] = [];
  const notes: PlanNote[] = [];
  const mounted = new Set<string>();
  /** Of the templates in bundles: which of them gave a file is not written down, and does not matter any more. */
  const remembered = new Map<string, Claim>();
  for (const { bindingId, instanceId, index, isSeed, path: mountPath, isPart } of placedIn(manifest, lock, (id) => releases.get(id)!.manifest)) {
    mounted.add(instanceId);
    const { manifest: { identity, kind, version }, tree } = releases.get(instanceId)!;
    if (isSeed && kind !== "template") {
      throw new StudioError("PLAN_INVALID", { issues: [{ pointer: `/bindings/${index}/mount/mode`, rule: "mount.notTemplate" }] }, { message: "Only a template can be used as a seed." });
    }
    // Only a template's files stand in the project itself, so those of a bundle's templates and assets are told apart by that.
    const owned = (projection?.receipts ?? []).filter((receipt) => receipt.ownership === "owned" && receipt.bindingId === bindingId && (!isPart || isSeed === (receipt.mountPath === null)));
    const known = isSeed ? owned : [];
    const kept = new Map(isSeed ? [] : owned.map((receipt) => [receipt.path, receipt]));
    // The lock is written last, so a template in it was applied, if perhaps in another copy of the project.
    const locked = isPart ? before?.instances.find(({ libraryId, resourceId }) => libraryId === identity.libraryId && resourceId === identity.resourceId) : before?.roots.find((root) => root.bindingId === bindingId);
    const appliedId = isPart ? locked?.instanceId ?? known.find((receipt) => receipt.instanceId === instanceId)?.instanceId : known[0]?.instanceId ?? locked?.instanceId;
    const isApplied = isSeed && appliedId !== undefined;
    if (isApplied && appliedId !== instanceId) notes.push({ code: "templateNotReapplied", resource: keyOf(identity), version });
    if (isApplied && known.length > 0) {
      const old = known.map((receipt): Claim => ({ receipt, source: null }));
      if (isPart) for (const claim of old) remembered.set(claim.receipt.path, claim);
      else claims.push(...old);
      continue;
    }
    const below = isSeed ? "files/" : "";
    for (const entry of tree.entries) {
      if (!entry.path.startsWith(below)) continue;
      const path = `${mountPath === null ? "" : `${mountPath}/`}${entry.path.slice(below.length)}`;
      if (entry.type === "directory") {
        if (!isApplied) notes.push({ code: "emptyDirectoryLeftOut", resource: keyOf(identity), version, path });
        continue;
      }
      const { blobDigest: digest, executable, sizeBytes } = entry;
      claims.push({ receipt: { path, bindingId, instanceId, digest, executable, ownership: isSeed ? "owned" : "managed", mountPath }, source: isApplied ? null : { path: entry.path, sizeBytes }, kept: kept.get(path) });
    }
  }
  // Where something else goes now, the file of long ago is only one that is there.
  const taken = new Set(claims.map(({ receipt: { path } }) => path));
  claims.push(...[...remembered.values()].filter(({ receipt: { path } }) => !taken.has(path)));
  const unmounted = new Set<string>(lock.roots.flatMap(({ bindingId, instanceId }) => (manifest.bindings.find((binding) => binding.bindingId === bindingId)!.mount.mode === "agent-only" ? [instanceId] : [])));
  return { claims, notes, mounted, unmounted };
}

/** What the project's bindings want of the releases in its lock. */
export function wantedOf({ choices, ...input }: PlanInput): Wanted {
  const { before, lock, releases, projection } = input;
  const chosen = readChoices(choices);
  const { claims, notes, mounted, unmounted } = claimsOf(input);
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
    paths: [...new Set([
      ...claims.flatMap(({ receipt: { path } }) => (choiceFor(chosen, path) === "beside" ? [path, besidePath(path)] : [path])),
      ...managedIn(projection).map(({ path }) => path),
    ])],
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

/** What Studio's own records will say once a plan with these decisions is applied. */
export function projectionOf({ lock }: PlanInput, { claims }: Wanted, decisions: readonly ConflictDecision[] = []): Projection {
  const chosen = new Map(decisions.map(({ path, choice }) => [path, choice]));
  return {
    lockDigest: lockDigest(lock),
    receipts: inOrder([...claims.values()].map(({ receipt, kept }): Receipt => {
      const choice = chosen.get(receipt.path);
      if (choice === "replace") return receipt;
      return kept ?? (choice ? { ...receipt, ownership: "owned" } : receipt);
    })),
  };
}

/** What stands in the way of new files beside the old ones: a name that another file has or will have, or one that is too long. */
function besideProblems(decisions: readonly ConflictDecision[], others: readonly string[]): Map<string, string> {
  const besides = decisions.flatMap(({ beside }) => beside ?? []);
  const issues = pathSetIssues([...others, ...besides].map((path) => ({ path, type: "file" })));
  return new Map(issues.map(({ pointer, rule }): [string, string] => [besides[Number(pointer.split("/")[1]) - others.length], rule]).filter(([path]) => path !== undefined));
}

/** The longest name that a file which is given up can get. */
const oldFilePath = (path: string) => `${replacedDirectory(`sha256:${"0".repeat(64)}`, new Date(0))}/${path}`;

/** `current` has every path of `wanted.paths`, and `states` every directory. */
export function planOf(input: PlanInput, wanted: Wanted, current: ReadonlyMap<string, CurrentFile>, states: ReadonlyMap<string, DirectoryState>): ProjectPlan {
  const { manifestDigest, policy, before, lock, releases, projection, generation } = input;
  const choices = readChoices(input.choices);
  const bases = new Map(managedIn(projection).map((receipt) => [receipt.path, receipt]));
  const operations: FileOperation[] = [];
  const conflicts: FileConflict[] = [];
  const decisions: ConflictDecision[] = [];
  const nothingNew: string[] = [];
  const keptNotes: PlanNote[] = [];
  const takenOver: string[] = [];
  const known = new Set(projection?.receipts.map(({ path }) => path));
  const missing: string[] = [];
  const operate = (kind: FileOperation["kind"], { path, bindingId }: Pick<Receipt, "path" | "bindingId">, next: FileState | null) => {
    const at = current.get(path)!;
    operations.push({ kind, path, bindingId, old: at.type === "file" ? stateOf(at) : null, next });
  };
  /** Does what was chosen for a file that is not Studio's to change, or names the conflict. */
  const settle = ({ path, bindingId }: Receipt, rule: string, next: FileState | null) => {
    const at = current.get(path)!;
    const choice = choiceFor(choices, path);
    const unsettled = at.type === "other" ? at.rule : !choice ? rule : choice === "replace" && at.type === "file" ? relativePathProblem(oldFilePath(path)) : null;
    if (unsettled || !choice) {
      conflicts.push({ path, bindingId, rule: unsettled ?? rule, ...(next ? {} : { isWanted: false }) });
      return;
    }
    if (choice === "beside" && !next) {
      nothingNew.push(path);
      return;
    }
    if (choice === "replace") {
      if (next && at.type === "file" && isSame(at, next)) takenOver.push(path);
      else operate(!next ? "remove" : at.type === "file" ? "replace" : "create", { path, bindingId }, next);
    }
    decisions.push({ path, bindingId, rule, choice, isWanted: next !== null, ...(choice === "beside" ? { beside: besidePath(path) } : {}) });
  };
  const add = (receipt: Receipt, base: FileState | null, next: FileState | null) => {
    const outcome = compare(base, current.get(receipt.path)!, next);
    if (outcome === "takeOver") takenOver.push(receipt.path);
    else if (typeof outcome === "string") operate(outcome, receipt, next);
    else if (outcome) settle(receipt, outcome.rule, next);
  };
  for (const [path, { receipt, source, kept }] of wanted.claims) {
    if (kept) {
      // A directory's choice is about conflicts, and this is none: it takes its own path to give the file back.
      if (choices.get(path) === "replace") settle(receipt, "file.kept", stateOf(receipt));
      else {
        const { manifest: { identity, version } } = releases.get(receipt.instanceId)!;
        const code = current.get(path)!.type === "missing" ? "keptFileMissing" : isSame(kept, receipt) ? null : "keptFileOutdated";
        if (code) keptNotes.push({ code, resource: keyOf(identity), version, path });
      }
      continue;
    }
    // A template takes nothing over from another binding's work.
    if (source) add(receipt, receipt.ownership === "managed" ? bases.get(path) ?? null : null, stateOf(receipt));
    else if (!known.has(path) && current.get(path)!.type === "missing") missing.push(path);
  }
  for (const [path, receipt] of bases) if (!wanted.claims.has(path)) add(receipt, receipt, null);

  // Every place that is a file's now or then, but for the person's own, which are looked at one by one.
  const taken = besideProblems(decisions, [...new Set([...wanted.claims.keys(), ...bases.keys()])]);
  for (const { path: old, bindingId, beside: path } of decisions) {
    if (path === undefined) continue;
    const next = stateOf(wanted.claims.get(old)!.receipt);
    const at = current.get(path)!;
    const rule = taken.get(path) ?? (at.type === "other" ? at.rule : at.type === "file" && !isSame(at, next) ? "file.exists" : null);
    if (rule) conflicts.push({ path, bindingId, rule });
    else if (at.type === "missing") operate("create", { path, bindingId }, next);
  }

  inOrder(operations);
  // A new name that differs from an old one only in case, say. The old one has to go first, and that is another change.
  for (const { pointer, rule } of pathIssues(operations.map(({ path }) => path))) {
    const { path, bindingId } = operations[Number(pointer.split("/")[1])];
    conflicts.push({ path, bindingId, rule });
  }
  for (const conflict of conflicts) {
    const choice = choiceFor(choices, conflict.path);
    if (choice) conflict.choice = choice;
  }
  const wrong = [...nothingNew.map((path) => issueAt(path, "choice.nothingNew")), ...unusedChoices(choices, [...[...conflicts, ...decisions].map(({ path }) => path), ...nothingNew])];
  if (wrong.length > 0) throw choiceError(wrong);
  inOrder(conflicts);
  inOrder(decisions);
  for (const paths of [takenOver, missing]) paths.sort(compareCodeUnits);

  const digests = { before: before && lockDigest(before), lock: lockDigest(lock) };
  const directories = wanted.directories.map((directory) => ({ ...directory, state: states.get(directory.directory)! }));
  const isCurrent = operations.length === 0 && conflicts.length === 0 && digests.before === digests.lock
    && canonicalize(projection) === canonicalize(projectionOf(input, wanted, decisions))
    && canonicalize(generation && [generation.lockDigest, generation.resources]) === canonicalize([digests.lock, wanted.directories])
    && directories.every(({ state }) => state === "sound");
  return {
    digest: digestOf(canonicalBytes({ manifest: manifestDigest, policy: digestOf(canonicalBytes(policy)), ...digests, operations, takenOver, conflicts, decisions, directories: wanted.directories })),
    isCurrent, operations, takenOver, conflicts, decisions, directories,
    notes: [...wanted.notes, ...keptNotes, ...missing.map((path): PlanNote => ({ code: "templateFileMissing", path }))],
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
