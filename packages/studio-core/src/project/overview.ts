// What a directory is to a Studio, and what stands in its project, for a
// program that shows it (UI-ADR-0035). Only reads, and asks no solver.

import { stat } from "node:fs/promises";
import semver from "semver";
import { DEFAULT_DECODE_LIMITS } from "#protocol/decode.ts";
import { parseYamlDocument } from "#protocol/document.ts";
import { StudioError } from "#protocol/errors.ts";
import { readFileInsideRoot, resolveInsideRoot } from "#protocol/fs-path.ts";
import { formatResourceKey, type ResourceKey, type StudioId } from "#protocol/ids.ts";
import type { ResourceKind, ResourceManifest } from "#protocol/manifest.ts";
import { assertOutsideAttempt } from "#protocol/person.ts";
import type { Binding, ProjectLock, ProjectManifest } from "#protocol/project.ts";
import { bindingFor } from "#project/bindings.ts";
import { hasPendingChange } from "#project/change-journal.ts";
import { aboutFile, readProjectFiles } from "#project/files.ts";
import { policyOf } from "#project/policy.ts";
import { readReleaseLog, releaseLog } from "#registry/catalog.ts";
import { type Project, PROJECT_FILE, type Registration, createProject, readProjects, realRoot } from "#registry/projects.ts";
import { type FoundResource, searchRegistry } from "#registry/registry-index.ts";
import { readCatalogSnapshot, type CatalogMemory, type CatalogOptions, type SnapshotProblem } from "#registry/snapshot.ts";
import { readSources } from "#registry/sources.ts";
import { readStudio } from "#registry/studio.ts";
import { RangeCache, newChoices } from "#resolver/domain.ts";
import type { CatalogSnapshot, SnapshotRelease } from "#resolver/types.ts";

export interface LocateOptions {
  studioRoot: string;
  directory: string;
}
/**
 * `none`: there is no project.yaml. `otherStudio`: it names another Studio.
 * `unregistered`: it is this Studio's, which does not know the project here.
 * `elsewhere`: it is known, but at another place; it can be worked on with `at`.
 */
export type LocatedProject =
  | { state: "none" }
  | { state: "otherStudio" | "unregistered" | "elsewhere" | "ready"; projectId: StudioId<"project">; name: string };

/** Null when there is no project.yaml. */
const manifestIn = (directory: string): Promise<ProjectManifest | null> => aboutFile(PROJECT_FILE, async () => {
  if ((await resolveInsideRoot(directory, PROJECT_FILE)).type === "missing") return null;
  return parseYamlDocument("ProjectManifest", await readFileInsideRoot(directory, PROJECT_FILE, DEFAULT_DECODE_LIMITS.maxBytes));
}, "There is one, but it cannot be read.");

export async function locateProject({ studioRoot, directory }: LocateOptions): Promise<LocatedProject> {
  const { studioId } = await readStudio(studioRoot);
  const manifest = await manifestIn(directory);
  if (!manifest) return { state: "none" };
  const { projectId, name } = manifest;
  if (manifest.studioId !== studioId) return { state: "otherStudio", projectId, name };
  const known = (await readProjects(studioRoot)).find((project) => project.projectId === projectId);
  return { state: !known ? "unregistered" : known.root === await realRoot(directory) ? "ready" : "elsewhere", projectId, name };
}

export interface ListedProject extends Pick<Project, "projectId" | "root"> {
  /** Null when its project.yaml does not say. */
  name: string | null;
  /** `gone`: it is not where it is registered. `unreadable`: something is there, and its project.yaml is damaged. */
  state: "there" | "gone" | "unreadable";
}
/**
 * All projects of this Studio, for the person who owns it (M5-ADR-0075): no
 * project may ask, nor anything that an attempt has started. Of each folder
 * only its project.yaml is read, and what is wrong with one is said of that one.
 */
export async function listProjects(studioRoot: string): Promise<ListedProject[]> {
  assertOutsideAttempt();
  const { studioId } = await readStudio(studioRoot);
  return Promise.all((await readProjects(studioRoot)).map(async ({ projectId, root }): Promise<ListedProject> => {
    try {
      const manifest = await manifestIn(root);
      if (manifest?.projectId !== projectId || manifest.studioId !== studioId) return { projectId, root, name: null, state: "gone" };
      return { projectId, root, name: manifest.name, state: "there" };
    } catch (error) {
      if (!(error instanceof StudioError)) throw error;
      // Without its folder there is nothing that could be damaged.
      const isThere = await stat(root).then((found) => found.isDirectory(), () => false);
      return { projectId, root, name: null, state: isThere ? "unreadable" : "gone" };
    }
  }));
}

/** What a release needs, or may bring along. */
export interface NeededResource {
  resource: ResourceKey;
  /** Null when the project cannot read it. */
  name: string | null;
  kind: ResourceKind | null;
  /** The one that is locked with it, or else the best one that it lets in. Null when there is none. */
  version: string | null;
}
type ReleasesOf = ReadonlyMap<string, SnapshotRelease[]>;
const bySnapshot = (releases: readonly SnapshotRelease[]): ReleasesOf => Map.groupBy(releases, ({ manifest: { identity } }) => formatResourceKey(identity) as string);

function neededIn(release: ResourceManifest, project: ProjectManifest, releases: ReleasesOf): NeededResource[] {
  const ranges = new RangeCache();
  return release.dependencies.filter(({ type }) => type !== "conflict").map(({ target: { libraryId, resourceId }, range }) => {
    const resource = { libraryId, resourceId };
    const choices = newChoices({ sources: [], releases: releases.get(formatResourceKey(resource)) ?? [], policy: policyOf(project) }, project, resource);
    const best = choices.find(({ version, exclusions }) => exclusions.length === 0 && ranges.matches(version, range));
    const shown = (best ?? choices[0])?.manifest;
    return { resource, name: shown?.metadata.name ?? null, kind: shown?.kind ?? null, version: best?.version ?? null };
  });
}

/** What this release needs, as the project would get it today. */
export async function readNeeds({ studioRoot, store, projectId, directory, memory }: CatalogOptions & LocateOptions & { projectId: StudioId<"project">; memory?: CatalogMemory }, release: ResourceManifest): Promise<NeededResource[]> {
  if (release.dependencies.length === 0) return [];
  const { manifest } = await readProjectFiles(studioRoot, projectId, directory);
  const { snapshot } = await readCatalogSnapshot({ studioRoot, store, policy: policyOf(manifest), projectId, memory });
  return neededIn(release, manifest, bySnapshot(snapshot.releases));
}

/** The templates that a project which is made now could begin with: it can read what all can, and nothing else. */
export async function listTemplates({ studioRoot, store }: CatalogOptions): Promise<FoundResource[]> {
  const libraries = [...new Set((await readSources(studioRoot)).filter(({ type }) => type === "local").map(({ libraryId }) => libraryId))];
  return (await searchRegistry({ studioRoot, store, libraries, kind: "template" })).resources;
}

/**
 * `createProject()` with this template bound from the beginning, in the one
 * file that makes the folder a project: there is no moment with one and
 * without the other. Its files come with the first plan that is applied.
 */
export async function createProjectFrom({ studioRoot, store, root, name, template }: CatalogOptions & { root: string; name: string; template: ResourceKey }): Promise<Registration & { manifest: ProjectManifest }> {
  if (!(await listTemplates({ studioRoot, store })).some((found) => formatResourceKey(found) === formatResourceKey(template))) throw new StudioError("NOT_FOUND_OR_DENIED", {});
  return createProject({ studioRoot, root, name, async bindingsFor(manifest) {
    const { snapshot } = await readCatalogSnapshot({ studioRoot, store, policy: policyOf(manifest), projectId: null });
    return [bindingFor({ ...snapshot, releases: bySnapshot(snapshot.releases).get(formatResourceKey(template)) ?? [] }, manifest, { target: template }).binding];
  } });
}

export interface BindingOverview extends Binding {
  /** Null when the project cannot read the resource, or no longer. */
  slug: string | null;
  /** The name for people, under the same condition. */
  name: string | null;
  kind: ResourceKind | null;
  /** What the lock says; null when nothing was locked for this binding yet. */
  lockedVersion: string | null;
  /** The best release that could be newly chosen, whatever `range` says; null when there is none. */
  bestVersion: string | null;
  /** `bestVersion` when it is higher than the locked one, and whether `range` lets the project have it. Null when there is nothing newer, or nothing locked. */
  newer: { version: string; isInRange: boolean } | null;
  /** Of the locked release, or else of the best one; null when neither can be read. */
  isLicenseUnknown: boolean | null;
  /** Only of a bundle. */
  parts?: NeededResource[];
}
export interface ProjectOverview {
  hasLock: boolean;
  /** A change of its files was interrupted, or something is making one now. */
  isInterrupted: boolean;
  /** In the order of project.yaml. */
  bindings: BindingOverview[];
  /** What could not be read of the libraries that the project may see. */
  problems: SnapshotProblem[];
}

/** What the lock uses of a library that is known here and that nobody has a record of: records are never removed, so it was lost. */
async function recordsLost(studioRoot: string, lock: ProjectLock | null, { sources, releases }: Pick<CatalogSnapshot, "sources" | "releases">, known: readonly SnapshotProblem[]): Promise<SnapshotProblem[]> {
  const there = new Set(releases.map(({ revisionDigest }) => revisionDigest));
  const lost: SnapshotProblem[] = [];
  for (const { libraryId, resourceId, version, revisionDigest } of lock?.instances ?? []) {
    if (there.has(revisionDigest) || !sources.some((source) => source.libraryId === libraryId) || known.some((problem) => problem.libraryId === undefined || problem.libraryId === libraryId)) continue;
    // One that is revoked and has no content any more is not among them either.
    if ((await readReleaseLog(studioRoot, { libraryId, resourceId })).entries.some(({ record }) => record.version === version)) continue;
    lost.push({ libraryId, resourceId, version, error: releaseLog.damaged().toPublic() });
  }
  return lost;
}

/** One that nobody can read is one, too. */
const isInterrupted = (root: string) => hasPendingChange(root).catch((error: unknown) => {
  if (error instanceof StudioError && error.code === "RECOVERY_REQUIRED") return true;
  throw error;
});

/** The project in a directory whose state is `elsewhere` or `ready`. */
export async function readProjectOverview({ studioRoot, store, projectId, directory }: CatalogOptions & LocateOptions & { projectId: StudioId<"project"> }): Promise<ProjectOverview> {
  const { project, manifest, lock } = await readProjectFiles(studioRoot, projectId, directory);
  const { snapshot, problems } = await readCatalogSnapshot({ studioRoot, store, policy: policyOf(manifest), projectId });
  const releases = bySnapshot(snapshot.releases);
  const ranges = new RangeCache();
  const bindings = manifest.bindings.map((binding): BindingOverview => {
    const key = formatResourceKey(binding.target);
    // Only its own releases, or many bindings would each go through the whole catalog.
    const choices = newChoices({ ...snapshot, releases: releases.get(key) ?? [] }, manifest, binding.target);
    const instanceId = lock?.roots.find((root) => root.bindingId === binding.bindingId)?.instanceId;
    // Somebody may have given the binding another resource since.
    const locked = lock?.instances.find((instance) => instance.instanceId === instanceId && formatResourceKey(instance) === key);
    const best = choices.find(({ exclusions }) => exclusions.length === 0);
    const used = locked ? choices.find(({ revisionDigest }) => revisionDigest === locked.revisionDigest) : best;
    const shown = used ?? choices[0];
    const partsOf = (bundle: ResourceManifest) => {
      const parts = neededIn(bundle, manifest, releases);
      if (!locked) return parts.filter(({ resource }) => bundle.dependencies.some(({ type, target }) => type === "required" && formatResourceKey(target) === formatResourceKey(resource)));
      const versions = new Map(locked.dependencies.map(({ targetInstanceId }) => lock!.instances.find((instance) => instance.instanceId === targetInstanceId)!).map((instance) => [formatResourceKey(instance) as string, instance.version]));
      return parts.flatMap((part) => { const version = versions.get(formatResourceKey(part.resource)); return version ? [{ ...part, version }] : []; });
    };
    return {
      ...binding, slug: shown?.manifest.identity.slug ?? null, name: shown?.manifest.metadata.name ?? null, kind: shown?.manifest.kind ?? null, lockedVersion: locked?.version ?? null, bestVersion: best?.version ?? null,
      newer: locked && best && semver.gt(best.version, locked.version) ? { version: best.version, isInRange: ranges.matches(best.version, binding.range) } : null,
      isLicenseUnknown: used ? used.manifest.license.status === "unknown" : null, ...(shown?.manifest.kind === "bundle" ? { parts: partsOf(shown.manifest) } : {}),
    };
  });
  return { hasLock: lock !== null, isInterrupted: await isInterrupted(project.root), bindings, problems: [...problems, ...await recordsLost(studioRoot, lock, snapshot, problems)] };
}
