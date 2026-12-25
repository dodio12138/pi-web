// The two files that say what a project is (M2-ADR-0029): what it wants, in
// project.yaml, and what was chosen for it, in project.lock.yaml.

import { dump } from "js-yaml";
import { compareCodeUnits } from "#protocol/canonical.ts";
import { DEFAULT_DECODE_LIMITS, type DecodeLimits } from "#protocol/decode.ts";
import { lockDigest, lockDigestInput } from "#protocol/digest.ts";
import { parseYamlDocument } from "#protocol/document.ts";
import { MAX_ISSUES, StudioError } from "#protocol/errors.ts";
import { readFileInsideRoot, resolveInsideRoot } from "#protocol/fs-path.ts";
import type { StudioId } from "#protocol/ids.ts";
import { lockIssues } from "#protocol/lock.ts";
import type { ProjectLock, ProjectManifest } from "#protocol/project.ts";
import { PROJECT_FILE, assertOfStudio, readProject, realRoot, type Project } from "#registry/projects.ts";
import { readStudio } from "#registry/studio.ts";

export const LOCK_FILE = "project.lock.yaml";
/** A program writes the lock, with every release that is needed, so it may be longer than what a person writes. */
const LOCK_LIMITS: DecodeLimits = { maxBytes: 16 * 1024 * 1024, maxDepth: DEFAULT_DECODE_LIMITS.maxDepth, maxNodes: 1_000_000 };

/** Puts the file's name before an error's message: a code and a rule do not say which file it was. `missing` is for one that is not there or cannot be opened. */
export async function aboutFile<T>(name: string, work: () => Promise<T>, missing?: string): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (!(error instanceof StudioError)) throw error;
    const { code, details, redactedRefs, retryable } = error;
    throw new StudioError(code, details, { message: `${name}: ${code === "NOT_FOUND_OR_DENIED" ? missing ?? error.message : error.message}`, redactedRefs, retryable, cause: error });
  }
}

export interface ManifestFile {
  project: Project;
  manifest: ProjectManifest;
  /** What project.yaml held when it was read. */
  bytes: Uint8Array;
}

/** Which files of a registered project are meant. */
export interface ProjectPlace {
  studioRoot: string;
  projectId: StudioId<"project">;
  /** Another directory with the project's files, such as a Git worktree, instead of where it is registered. Nothing remembers it. */
  at?: string;
}

/** The project.yaml of a registered project, and with it where its files are: only here is `at` looked at. That of another project or Studio is an error, and so is none. */
export async function readManifestFile({ studioRoot, projectId, at }: ProjectPlace): Promise<ManifestFile> {
  const { studioId } = await readStudio(studioRoot);
  const registered = await readProject(studioRoot, projectId);
  return aboutFile(PROJECT_FILE, async () => {
    const project = at === undefined ? registered : { ...registered, root: await realRoot(at) };
    const bytes = await readFileInsideRoot(project.root, PROJECT_FILE, DEFAULT_DECODE_LIMITS.maxBytes);
    const manifest = parseYamlDocument("ProjectManifest", bytes);
    assertOfStudio(manifest, studioId);
    // Another project in its place: this one is not there.
    if (manifest.projectId !== projectId) throw new StudioError("NOT_FOUND_OR_DENIED", {});
    return { project, manifest, bytes };
  }, at === undefined ? "This project is no longer where it is registered, or the file cannot be read. If it has moved, register it there." : "This project is not in the directory that was named, or the file cannot be read.");
}

/**
 * Where a change is to be made. Taking the write lock makes a .studio/, so a
 * directory that somebody named must first prove to be this project. The
 * registered one did when it was registered, and can be recovered whatever has
 * become of its project.yaml.
 */
export const placeToChange = async (place: ProjectPlace): Promise<Project> => (place.at === undefined ? readProject(place.studioRoot, place.projectId) : (await readManifestFile(place)).project);

export interface LockFile {
  lock: ProjectLock;
  /** What project.lock.yaml held when it was read. */
  bytes: Uint8Array;
}

/** Null only when there is nothing by that name at all. */
export const readLockFile = ({ root, projectId }: Project): Promise<LockFile | null> => aboutFile(LOCK_FILE, async () => {
  if ((await resolveInsideRoot(root, LOCK_FILE)).type === "missing") return null;
  const bytes = await readFileInsideRoot(root, LOCK_FILE, LOCK_LIMITS.maxBytes);
  const lock = parseYamlDocument("ProjectLock", bytes, {}, LOCK_LIMITS);
  const issues = lock.projectId === projectId ? lockIssues(lock) : [{ pointer: "/projectId", rule: "lock.otherProject" }];
  if (issues.length > 0) throw new StudioError("PLAN_INVALID", { issues: issues.slice(0, MAX_ISSUES) });
  return { lock, bytes };
}, "There is one, but it cannot be read.");

/** A lock as YAML that reads back: the same bytes for the same lock. */
export function lockYaml(lock: ProjectLock): Uint8Array {
  const canonical = lockDigestInput(lock);
  const resolutionEnvironment = Object.fromEntries(Object.entries(canonical.resolutionEnvironment).sort(([a], [b]) => compareCodeUnits(a, b)));
  const text = Buffer.from(dump({ ...canonical, resolutionEnvironment }, { noRefs: true, lineWidth: -1 }), "utf8");
  if (lockDigest(parseYamlDocument("ProjectLock", text, {}, LOCK_LIMITS)) !== lockDigest(lock)) throw new StudioError("UNKNOWN", {}, { message: `${LOCK_FILE} would not hold what was resolved, so nothing was written.` });
  return text;
}

export interface ProjectFiles {
  project: Project;
  manifest: ProjectManifest;
  /** Null when nothing was locked yet. One that is damaged, a link or of another project is an error. */
  lock: ProjectLock | null;
}

/** What a registered project wants and what is locked for it. Whether the two fit together is for the resolver to say. */
export async function readProjectFiles(studioRoot: string, projectId: StudioId<"project">, at?: string): Promise<ProjectFiles> {
  const { project, manifest } = await readManifestFile({ studioRoot, projectId, at });
  return { project, manifest, lock: (await readLockFile(project))?.lock ?? null };
}
