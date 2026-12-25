// From a lock to the files of a project: shown first, then applied exactly as
// shown (M2-ADR-0031). No plan is kept in between. It is made again from what is
// on the disk, and its digest says whether it is still the same one.

import { blobDigest, lockDigest } from "#protocol/digest.ts";
import { MAX_ISSUES, StudioError } from "#protocol/errors.ts";
import { createId, type StudioId } from "#protocol/ids.ts";
import type { BlobDigest, InstanceId } from "#protocol/schema/common.ts";
import { hasPendingChange, isExecutable, issueAt, look, type RecoveryStatus } from "#project/change-journal.ts";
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
async function openLocked({ studioRoot, store, projectId }: PreviewResolutionOptions, { instances }: PlanInput["lock"]): Promise<OpenedReleases> {
  const opened = await openReleases({ studioRoot, store, projectId, releases: instances.map(({ libraryId, resourceId, version }) => ({ libraryId, resourceId, version })) });
  if (instances.some(({ revisionDigest }, index) => opened.releases[index].record.revisionDigest !== revisionDigest)) throw new StudioError("IDENTITY_CONFLICT", { reason: "releaseDigest" });
  return opened;
}

/** Only reads. */
async function prepare(options: PreviewResolutionOptions, { project, manifest, bytes }: ManifestFile): Promise<Prepared> {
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
  const wanted = wantedOf(input);
  const current = new Map<string, CurrentFile>();
  for (const path of wanted.paths) current.set(path, await currentOf(root, path));
  const states = new Map<string, DirectoryState>();
  for (const { instanceId, directory } of wanted.directories) states.set(directory, await directoryState(root, directory, releases.get(instanceId)!.manifest.treeDigest));
  const plan = planOf(input, wanted, current, states);
  const files = { projection: projection?.digest ?? null, generation: generation?.digest ?? null, lock: locked && blobDigest(locked.bytes) };
  return { preview: { ...resolution, plan }, work: { input, wanted, plan, opened, files } };
}

/** What a project's lock would become and which files that needs. Writes nothing. */
export async function previewApply(options: PreviewResolutionOptions): Promise<ProjectPreview> {
  const file = await readManifestFile(options.studioRoot, options.projectId);
  if (await hasPendingChange(file.project.root)) {
    throw new StudioError("RECOVERY_REQUIRED", {}, {
      message: `A change of this project was interrupted, or something is making one now. If nothing is, \`studio project recover ${options.projectId}\` takes it back or finishes it.`,
    });
  }
  return (await prepare(options, file)).preview;
}

export interface ApplyPlanOptions extends PreviewResolutionOptions {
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
  generationId: StudioId<"generation">;
}

const stale = (why = "") => new StudioError("PLAN_STALE", {}, {
  message: `This is not what was shown any more: project.yaml, the lock, a file, a release or a permission has changed since.${why} Nothing was applied. Preview it again.`,
});

const conflict = ({ conflicts }: ProjectPlan) => new StudioError("DIRTY_CONFLICT", { issues: conflicts.slice(0, MAX_ISSUES).map(({ path, rule }) => issueAt(path, rule)) }, {
  message: `${conflicts.length === 1 ? "A file of the project is" : `${conflicts.length} files of the project are`} not Studio's to change. Nothing was changed.`,
});

const newFile = (bytes: Uint8Array): NewFile => ({ digest: blobDigest(bytes), sizeBytes: bytes.length, executable: false, async *read() { yield bytes; } });

/** The project's files first, then Studio's records of them, and the lock last. */
function changesOf({ input, wanted, plan, files }: NonNullable<Prepared["work"]>, generation: Generation, read: (instanceId: InstanceId, path: string) => AsyncIterable<Uint8Array>): FileChange[] {
  const changes = plan.operations.map(({ path, old, next }): FileChange => {
    // A file that goes is nobody's any more.
    const { receipt, source } = wanted.claims.get(path) ?? {};
    return {
      path, expected: old?.digest ?? null, isExecutableExpected: old?.executable,
      next: next && receipt && source ? { ...next, sizeBytes: source.sizeBytes, read: () => read(receipt.instanceId, source.path) } : null,
    };
  });
  const isSameLock = input.before && lockDigest(input.before) === lockDigest(input.lock);
  return [
    ...changes,
    { path: projectionFile.path, expected: files.projection, next: newFile(projectionFile.bytesOf(projectionOf(input, wanted))) },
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
    const { preview, work } = await prepare(options, file);
    const { result } = preview;
    if (!work || result.status === "failed") {
      // It did resolve when it was shown. That the solver failed says nothing about the project.
      const { error, solverFailure } = result as Extract<typeof result, { status: "failed" }>;
      throw solverFailure ? new StudioError(error.code, error.details, { message: error.message }) : stale(` It does not resolve now (${error.code}).`);
    }
    const { input, wanted, plan, opened } = work;
    const done = (status: AppliedPlan["status"], generationId: StudioId<"generation">) => ({ status, preview, plan, recovery, generationId });
    if (plan.digest !== planDigest) {
      // Applied before, perhaps by a command that was stopped before it could say so.
      if (plan.isCurrent && input.generation?.planDigest === planDigest) return done("unchanged", input.generation.generationId);
      throw stale();
    }
    if (plan.conflicts.length > 0) throw conflict(plan);
    if (plan.isCurrent) return done("unchanged", input.generation!.generationId);

    const generation: Generation = { generationId: createId("generation"), planDigest, lockDigest: lockDigest(input.lock), resources: wanted.directories };
    const toMake = plan.directories.filter(({ state }) => state !== "sound");
    const places = new Map(input.lock.instances.map(({ instanceId }, index) => [instanceId, index]));
    const readFile = await opened.permit();
    const read = (instanceId: InstanceId, path: string) => readFile(places.get(instanceId)!, path);
    try {
      await clearBuilds(root);
      for (const { instanceId, directory } of toMake) await buildDirectory(root, directory, input.releases.get(instanceId)!.tree, (path) => read(instanceId, path));
      await applyChanges(writer, changesOf(work, generation, read), {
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
    return done("applied", generation.generationId);
  });
}

/** Takes back what an interrupted change left in a project, or finishes it. Needs nothing but the project's place. */
export async function recoverProject({ studioRoot, projectId }: { studioRoot: string; projectId: StudioId<"project"> }): Promise<{ status: RecoveryStatus }> {
  const { root } = await readProject(studioRoot, projectId);
  return withProjectLock(root, recoverChanges);
}
