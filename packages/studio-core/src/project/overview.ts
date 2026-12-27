// What a directory is to a Studio, and what stands in its project, for a
// program that shows it (UI-ADR-0035). Only reads, and asks no solver.

import { stat } from "node:fs/promises";
import semver from "semver";
import { DEFAULT_DECODE_LIMITS } from "#protocol/decode.ts";
import { parseYamlDocument } from "#protocol/document.ts";
import { StudioError } from "#protocol/errors.ts";
import { readFileInsideRoot, resolveInsideRoot } from "#protocol/fs-path.ts";
import { formatResourceKey, type StudioId } from "#protocol/ids.ts";
import type { ResourceKind } from "#protocol/manifest.ts";
import { assertOutsideAttempt } from "#protocol/person.ts";
import type { Binding, ProjectManifest } from "#protocol/project.ts";
import { hasPendingChange } from "#project/change-journal.ts";
import { aboutFile, readProjectFiles } from "#project/files.ts";
import { policyOf } from "#project/policy.ts";
import { type Project, PROJECT_FILE, readProjects, realRoot } from "#registry/projects.ts";
import { readCatalogSnapshot, type CatalogOptions, type SnapshotProblem } from "#registry/snapshot.ts";
import { readStudio } from "#registry/studio.ts";
import { RangeCache, newChoices } from "#resolver/domain.ts";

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

/** One that nobody can read is one, too. */
const isInterrupted = (root: string) => hasPendingChange(root).catch((error: unknown) => {
  if (error instanceof StudioError && error.code === "RECOVERY_REQUIRED") return true;
  throw error;
});

/** The project in a directory whose state is `elsewhere` or `ready`. */
export async function readProjectOverview({ studioRoot, store, projectId, directory }: CatalogOptions & LocateOptions & { projectId: StudioId<"project"> }): Promise<ProjectOverview> {
  const { project, manifest, lock } = await readProjectFiles(studioRoot, projectId, directory);
  const { snapshot, problems } = await readCatalogSnapshot({ studioRoot, store, policy: policyOf(manifest), projectId });
  const releases = Map.groupBy(snapshot.releases, ({ manifest: { identity } }) => formatResourceKey(identity));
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
    return {
      ...binding, slug: shown?.manifest.identity.slug ?? null, name: shown?.manifest.metadata.name ?? null, kind: shown?.manifest.kind ?? null, lockedVersion: locked?.version ?? null, bestVersion: best?.version ?? null,
      newer: locked && best && semver.gt(best.version, locked.version) ? { version: best.version, isInRange: ranges.matches(best.version, binding.range) } : null,
      isLicenseUnknown: used ? used.manifest.license.status === "unknown" : null,
    };
  });
  return { hasLock: lock !== null, isInterrupted: await isInterrupted(project.root), bindings, problems };
}
