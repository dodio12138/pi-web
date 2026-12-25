// From a lock to the files of a project: shown first, then applied exactly as
// shown (M2-ADR-0031). No plan is kept in between. It is made again from what is
// on the disk, and its digest says whether it is still the same one.

import { readdir } from "node:fs/promises";
import { blobDigest, lockDigest } from "#protocol/digest.ts";
import { MAX_ISSUES, StudioError } from "#protocol/errors.ts";
import { resolveInsideRoot } from "#protocol/fs-path.ts";
import { createId, type StudioId } from "#protocol/ids.ts";
import type { BlobDigest, InstanceId } from "#protocol/schema/common.ts";
import { REPLACED_PATH, hasPendingChange, isExecutable, issueAt, look, replacedDirectory, replacedSuffix, type RecoveryStatus } from "#project/change-journal.ts";
import type { ConflictChoices } from "#project/choices.ts";
import { applyChanges, recoverChanges, type FileChange, type NewFile } from "#project/file-changes.ts";
import { LOCK_FILE, lockYaml, readLockFile, readManifestFile, type ManifestFile } from "#project/files.ts";
import { directoriesAbove, planOf, projectionOf, wantedOf, type CurrentFile, type PlanInput, type ProjectPlan, type Wanted } from "#project/plan.ts";
import { policyOf } from "#project/policy.ts";
import { generationFile, projectionFile, type Generation } from "#project/records.ts";
import { buildDirectory, clearBuilds, directoryState, placeDirectories, removeDirectories, type DirectoryState } from "#project/resource-directories.ts";
import { resolveFiles, type PreviewResolutionOptions, type ResolutionPreview } from "#project/resolution.ts";
import { withProjectLock } from "#project/write-lock.ts";
import { readProject } from "#registry/projects.ts";
import { openReleases, type OpenedReleases } from "#registry/release-reader.ts";
import { disk } from "#storage/files.ts";

export interface PreviewApplyOptions extends PreviewResolutionOptions {
  /** What is to happen to files that are not Studio's to change. One that chooses nothing is PLAN_INVALID. */
  choices?: ConflictChoices;
}

export interface ProjectPreview extends ResolutionPreview {
  /** What applying it would do. Null when `result` is a failure. */
  plan: ProjectPlan | null;
}

/** A preview together with all that is needed to carry it out. */
interface Prepared {
  preview: ProjectPreview;
  work: null | {
    input: PlanInput;
    wanted: Wanted;
    plan: ProjectPlan;
    /** The lock's releases, in its order. */
    opened: OpenedReleases;
    /** Digests of the files as they were read; null for one that is not there. */
    files: { projection: BlobDigest | null; generation: BlobDigest | null; lock: BlobDigest | null };
  };
}

async function currentOf(root: string, path: string): Promise<CurrentFile> {
  const at = await look(root, path);
  return at.type === "file" ? { type: "file", digest: at.digest, executable: isExecutable(at) } : at;
}

/** The releases of a lock, opened for the project by permission. */
export async function openLocked({ studioRoot, store, projectId }: Pick<PreviewResolutionOptions, "studioRoot" | "store" | "projectId">, { instances }: PlanInput["lock"]): Promise<OpenedReleases> {
  const opened = await openReleases({ studioRoot, store, projectId, releases: instances.map(({ libraryId, resourceId, version }) => ({ libraryId, resourceId, version })) });
  if (instances.some(({ revisionDigest }, index) => opened.releases[index].record.revisionDigest !== revisionDigest)) throw new StudioError("IDENTITY_CONFLICT", { reason: "releaseDigest" });
  return opened;
}

/** Only reads. With `planDigest`, for a plan that was applied already, it says what there is to do since. */
async function prepare({ choices, ...options }: PreviewApplyOptions, { project, manifest, bytes }: ManifestFile, planDigest?: string): Promise<Prepared> {
  const { root } = project;
  const locked = await readLockFile(project);
  const [projection, generation] = [await projectionFile.read(root), await generationFile.read(root)];
  const before = locked?.lock ?? null;
  const resolution = await resolveFiles(options, { manifest, lock: before });
  if (resolution.result.status === "failed") return { preview: { ...resolution, plan: null }, work: null };

  const { lock } = resolution.result;
  const opened = await openLocked(options, lock);
  const releases = new Map(lock.instances.map(({ instanceId }, index) => [instanceId, opened.releases[index]]));
  const input: PlanInput = { manifest, manifestDigest: blobDigest(bytes), policy: policyOf(manifest), before, lock, releases, projection: projection?.content ?? null, generation: generation?.content ?? null };
  const current = new Map<string, CurrentFile>();
  const states = new Map<string, DirectoryState>();
  const planWith = async (given: PlanInput) => {
    const wanted = wantedOf(given);
    for (const path of wanted.paths) if (!current.has(path)) current.set(path, await currentOf(root, path));
    for (const { instanceId, directory } of wanted.directories) if (!states.has(directory)) states.set(directory, await directoryState(root, directory, releases.get(instanceId)!.manifest.treeDigest));
    return { input: given, wanted, plan: planOf(given, wanted, current, states) };
  };
  // Once they are carried out, the same choices have nothing left to choose.
  const done = choices && input.generation && input.generation.planDigest === planDigest ? await planWith(input) : null;
  const work = done?.plan.isCurrent ? done : await planWith({ ...input, choices });
  const files = { projection: projection?.digest ?? null, generation: generation?.digest ?? null, lock: locked && blobDigest(locked.bytes) };
  return { preview: { ...resolution, plan: work.plan }, work: { ...work, opened, files } };
}

/** What a project's lock would become and which files that needs. Writes nothing. */
export async function previewApply(options: PreviewApplyOptions): Promise<ProjectPreview> {
  const file = await readManifestFile(options.studioRoot, options.projectId);
  if (await hasPendingChange(file.project.root)) {
    throw new StudioError("RECOVERY_REQUIRED", {}, {
      message: `A change of this project was interrupted, or something is making one now. If nothing is, \`studio project recover ${options.projectId}\` takes it back or finishes it.`,
    });
  }
  return (await prepare(options, file)).preview;
}

export interface ApplyPlanOptions extends PreviewApplyOptions {
  /** The digest of the plan that was shown. */
  planDigest: string;
}
export interface AppliedPlan {
  /** `unchanged`: the project was like this already, and nothing was written. */
  status: "applied" | "unchanged";
  preview: ProjectPreview;
  plan: ProjectPlan;
  /** What was done first about an earlier change that was interrupted. */
  recovery: RecoveryStatus;
  /** The directory of the project where the files are now that this plan replaced or removed by choice; null when there were none. */
  replaced: string | null;
  generationId: StudioId<"generation">;
}

const stale = (why = "") => new StudioError("PLAN_STALE", {}, {
  message: `This is not what was shown any more: project.yaml, the lock, a file, a release or a permission has changed since.${why} Nothing was applied. Preview it again.`,
});

const conflict = ({ conflicts }: ProjectPlan) => new StudioError("DIRTY_CONFLICT", { issues: conflicts.slice(0, MAX_ISSUES).map(({ path, rule }) => issueAt(path, rule)) }, {
  message: `${conflicts.length === 1 ? "A file of the project is" : `${conflicts.length} files of the project are`} not Studio's to change. Nothing was changed.`,
});

const newFile = (bytes: Uint8Array): NewFile => ({ digest: blobDigest(bytes), sizeBytes: bytes.length, executable: false, async *read() { yield bytes; } });

/** Where an earlier run of the same plan put the files that people gave up. */
async function replacedBefore(root: string, planDigest: string): Promise<string | null> {
  const { type, absolutePath } = await resolveInsideRoot(root, REPLACED_PATH);
  if (type !== "directory") return null;
  const name = (await disk(readdir(absolutePath))).filter((entry) => entry.endsWith(replacedSuffix(planDigest))).sort().at(-1);
  return name === undefined ? null : `${REPLACED_PATH}/${name}`;
}

/** The project's files first, then Studio's records of them, and the lock last. */
function changesOf({ input, wanted, plan, files }: NonNullable<Prepared["work"]>, generation: Generation, replaced: string, read: (instanceId: InstanceId, path: string) => AsyncIterable<Uint8Array>): FileChange[] {
  // Files beside others, by the one whose new content they have; and those that only a choice lets go.
  const besides = new Map(plan.decisions.flatMap(({ path, beside }) => (beside === undefined ? [] : [[beside, path]])));
  const givenUp = new Set(plan.decisions.filter(({ choice }) => choice === "replace").map(({ path }) => path));
  const changes = plan.operations.map(({ path, old, next }): FileChange => {
    // A file that goes is nobody's any more.
    const { receipt, source } = wanted.claims.get(besides.get(path) ?? path) ?? {};
    return {
      path, expected: old?.digest ?? null, isExecutableExpected: old?.executable,
      ...(old && givenUp.has(path) ? { oldFileTo: `${replaced}/${path}` } : {}),
      next: next && receipt && source ? { ...next, sizeBytes: source.sizeBytes, read: () => read(receipt.instanceId, source.path) } : null,
    };
  });
  const isSameLock = input.before && lockDigest(input.before) === lockDigest(input.lock);
  return [
    ...changes,
    { path: projectionFile.path, expected: files.projection, next: newFile(projectionFile.bytesOf(projectionOf(input, wanted, plan.decisions))) },
    { path: generationFile.path, expected: files.generation, next: newFile(generationFile.bytesOf(generation)) },
    // One that says the same is left as somebody wrote it.
    ...(isSameLock ? [] : [{ path: LOCK_FILE, expected: files.lock, next: newFile(lockYaml(input.lock)) }]),
  ];
}

/**
 * Makes a project what `previewApply` showed, if that is still what it would
 * show, and otherwise changes nothing: PLAN_STALE. All of it is done or none,
 * and the lock changes last. Every release is asked for once more when
 * everything is staged: a permission that was taken back or a release that was
 * revoked before that stops the apply while the project is still untouched.
 */
export async function applyPlan({ planDigest, ...options }: ApplyPlanOptions): Promise<AppliedPlan> {
  const { studioRoot, projectId } = options;
  const { root } = await readProject(studioRoot, projectId);
  return withProjectLock(root, async (writer) => {
    const { status: recovery } = await recoverChanges(writer);
    const file = await readManifestFile(studioRoot, projectId);
    // It was registered at another place meanwhile, whose lock this is not.
    if (file.project.root !== root) throw stale();
    const { preview, work } = await prepare(options, file, planDigest);
    const { result } = preview;
    if (!work || result.status === "failed") {
      // It did resolve when it was shown. That the solver failed says nothing about the project.
      const { error, solverFailure } = result as Extract<typeof result, { status: "failed" }>;
      throw solverFailure ? new StudioError(error.code, error.details, { message: error.message }) : stale(` It does not resolve now (${error.code}).`);
    }
    const { input, wanted, plan, opened } = work;
    const done = (status: AppliedPlan["status"], generationId: StudioId<"generation">, replaced: string | null) => ({ status, preview, plan, recovery, replaced, generationId });
    if (plan.digest !== planDigest) {
      // Applied before, perhaps by a command that was stopped before it could say so.
      if (plan.isCurrent && input.generation?.planDigest === planDigest) return done("unchanged", input.generation.generationId, await replacedBefore(root, planDigest));
      throw stale();
    }
    if (plan.conflicts.length > 0) throw conflict(plan);
    if (plan.isCurrent) return done("unchanged", input.generation!.generationId, null);

    const generation: Generation = { generationId: createId("generation"), planDigest, lockDigest: lockDigest(input.lock), resources: wanted.directories };
    const replaced = replacedDirectory(planDigest, new Date());
    const toMake = plan.directories.filter(({ state }) => state !== "sound");
    const places = new Map(input.lock.instances.map(({ instanceId }, index) => [instanceId, index]));
    const readFile = await opened.permit();
    const read = (instanceId: InstanceId, path: string) => readFile(places.get(instanceId)!, path);
    const changes = changesOf(work, generation, replaced, read);
    try {
      await clearBuilds(root);
      for (const { instanceId, directory } of toMake) await buildDirectory(root, directory, input.releases.get(instanceId)!.tree, (path) => read(instanceId, path));
      await applyChanges(writer, changes, {
        removableDirectories: directoriesAbove(plan.operations, input.projection),
        async beforeFirstChange() {
          await opened.permit();
          if (blobDigest((await readManifestFile(studioRoot, projectId)).bytes) !== input.manifestDigest) throw stale();
          await placeDirectories(root, toMake.map(({ directory }) => directory));
        },
      });
    } catch (error) {
      // What only this change needed goes again, unless it was made after all.
      const isMade = async () => (await generationFile.read(root))?.content.generationId === generation.generationId;
      const added = toMake.filter(({ state }) => state === "missing").map(({ directory }) => directory);
      await isMade().then((made) => (made ? undefined : removeDirectories(root, (path) => added.includes(path)))).catch(() => {});
      throw error;
    } finally {
      await clearBuilds(root).catch(() => {});
    }
    // Those of the generation before stay for whoever still reads them. What cannot go harms nothing.
    const kept = new Set([...input.generation?.resources ?? [], ...wanted.directories].map(({ directory }) => directory));
    await removeDirectories(root, (path) => !kept.has(path)).catch(() => {});
    return done("applied", generation.generationId, changes.some(({ oldFileTo }) => oldFileTo) ? replaced : null);
  });
}

/** Takes back what an interrupted change left in a project, or finishes it. Needs nothing but the project's place. */
export async function recoverProject({ studioRoot, projectId }: { studioRoot: string; projectId: StudioId<"project"> }): Promise<{ status: RecoveryStatus }> {
  const { root } = await readProject(studioRoot, projectId);
  return withProjectLock(root, recoverChanges);
}
