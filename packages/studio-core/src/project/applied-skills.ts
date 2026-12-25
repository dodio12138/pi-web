// The Skills that a project has applied, for the program that gives them to an
// agent (UI-ADR-0037). Their directories stand in the project, where anybody can
// change them, so each is compared with its release before it is named here
// (M2-ADR-0031). Only reads.

import { basename, join } from "node:path";
import { StudioError } from "#protocol/errors.ts";
import type { StudioId } from "#protocol/ids.ts";
import type { LockedInstance } from "#protocol/project.ts";
import { readProjectFiles } from "#project/files.ts";
import type { LocateOptions } from "#project/overview.ts";
import { generationFile } from "#project/records.ts";
import { directoryState, resourceDirectory } from "#project/resource-directories.ts";
import { mapped, openRelease, openReleases } from "#registry/release-reader.ts";
import type { CatalogOptions } from "#registry/snapshot.ts";

/**
 * `notLocked`: project.lock.yaml says something else since, for example on
 * another branch. `notAllowed`: revoked, or the project may not read it any
 * more. `unreadable`: it could not be checked.
 */
export type LeftOutReason = "notLocked" | "notAllowed" | "missing" | "damaged" | "unreadable";
export interface AppliedSkills {
  /** Absolute paths without links, in the order of the record. */
  directories: string[];
  /** By the names of their directories. One that is `notLocked`, `notAllowed` or `unreadable` need not be a Skill: nobody could look. */
  leftOut: { name: string; reason: LeftOutReason }[];
}
export interface AppliedSkillsOptions extends CatalogOptions, LocateOptions {
  projectId: StudioId<"project">;
  /** Checking reads every byte. Once this is aborted, no other directory is begun, and the call fails. */
  signal?: AbortSignal;
}

/** The Skills of the project in a directory whose state is `elsewhere` or `ready`, those that others need among them. */
export async function readAppliedSkills({ studioRoot, store, projectId, directory, signal }: AppliedSkillsOptions): Promise<AppliedSkills> {
  const { project: { root }, lock } = await readProjectFiles(studioRoot, projectId, directory);
  const applied = (await generationFile.read(root))?.content.resources ?? [];
  const instances = new Map(lock?.instances.map((instance) => [instance.instanceId, instance]));
  const resources = applied.map(({ instanceId, directory: path }) => ({ path, locked: instances.get(instanceId) }));
  const nameOf = ({ libraryId, resourceId, version }: LockedInstance) => ({ libraryId, resourceId, version });
  const readable = resources.flatMap(({ locked }) => locked ?? []);
  // Together takes a third of the time, but one that may not be read refuses them all.
  const opened = await openReleases({ studioRoot, store, projectId, releases: readable.map(nameOf) }).then(
    ({ releases }) => new Map(readable.map(({ instanceId }, index) => [instanceId, releases[index]])),
    () => null,
  );

  /** The directory, why it is left out, or null for what is no Skill. */
  const check = async (path: string, locked: LockedInstance | undefined): Promise<{ directory: string } | { reason: LeftOutReason } | null> => {
    if (!locked) return { reason: "notLocked" };
    const release = opened?.get(locked.instanceId) ?? await openRelease({ studioRoot, store, projectId, release: nameOf(locked) }).catch((error: unknown) => {
      if (error instanceof StudioError && ["NOT_FOUND_OR_DENIED", "PERMISSION_DENIED"].includes(error.code)) return null;
      throw error;
    });
    if (!release) return { reason: "notAllowed" };
    const { manifest, record } = release;
    if (manifest.kind !== "skill") return null;
    // Both files are the project's: they may only name the place that this release has.
    if (record.revisionDigest !== locked.revisionDigest || resourceDirectory(manifest, record.revisionDigest) !== path) return { reason: "notLocked" };
    const state = await directoryState(root, path, manifest.treeDigest);
    return state === "sound" ? { directory: join(root, path) } : { reason: state };
  };
  const checked = await mapped(resources, async ({ path, locked }) => {
    signal?.throwIfAborted();
    const found = await check(path, locked).catch((error: unknown) => {
      if (!(error instanceof StudioError)) throw error;
      return { reason: "unreadable" as const };
    });
    return { name: basename(path), found };
  });
  return {
    directories: checked.flatMap(({ found }) => (found && "directory" in found ? [found.directory] : [])),
    leftOut: checked.flatMap(({ name, found }) => (found && "reason" in found ? [{ name, reason: found.reason }] : [])),
  };
}
