// What a project's bindings come to with the catalog as it is now
// (M2-ADR-0029). Only a lock: which files it needs, and writing any of it, is in
// plan.ts and apply.ts.

import { StudioError } from "#protocol/errors.ts";
import { formatResourceKey, type ResourceKey } from "#protocol/ids.ts";
import type { ResourceManifest } from "#protocol/manifest.ts";
import type { ProjectManifest } from "#protocol/project.ts";
import { readProjectFiles, type ProjectFiles, type ProjectPlace } from "#project/files.ts";
import { policyOf } from "#project/policy.ts";
import { readCatalogSnapshot, type CatalogOptions, type SnapshotProblem, type SnapshotReport } from "#registry/snapshot.ts";
import { resolveProject, type ResolveOptions } from "#resolver/resolve.ts";
import type { CatalogSnapshot, ResolveMode, ResolveResult, SnapshotRelease } from "#resolver/types.ts";

/** `remove` is left out: unbind the resource, then install. */
export type PreviewMode = Extract<ResolveMode, { type: "install" | "updateAll" | "frozen" }> | { type: "update"; targets: ResourceKey[] };

export interface PreviewResolutionOptions extends CatalogOptions, ResolveOptions, ProjectPlace {
  mode: PreviewMode;
}
export interface ResolutionPreview {
  result: ResolveResult;
  /** The slugs of the resources in `result`, by `<libraryId>/<resourceId>`. One that the project cannot read has none. */
  slugs: Record<string, string>;
  /** The releases that `result` chose, in the order of its lock. Empty after a failure. */
  releases: SnapshotRelease[];
  /** What could not be read of the libraries that the project may see. */
  problems: SnapshotProblem[];
}

function modeOf({ bindings }: ProjectManifest, mode: PreviewMode): ResolveMode {
  if (mode.type !== "update") return mode;
  const wanted = mode.targets.map((target) => formatResourceKey(target));
  const missing = wanted.findIndex((key) => !bindings.some(({ target }) => formatResourceKey(target) === key));
  if (missing >= 0) throw new StudioError("PLAN_INVALID", { issues: [{ pointer: `/mode/targets/${missing}`, rule: "update.notBound" }] }, { message: "Only what project.yaml binds can be updated on its own." });
  return { type: "update", bindings: bindings.filter(({ target }) => wanted.includes(formatResourceKey(target))).map(({ bindingId }) => bindingId) };
}

/** What each resource that is mentioned anywhere in `about` is called. From the project's own snapshot, so whatever it cannot read stays without a name. */
export function namesIn(about: unknown, chosen: readonly SnapshotRelease[], { releases }: CatalogSnapshot, nameOf: (manifest: ResourceManifest) => string): Record<string, string> {
  const mentioned = new Set<string>();
  // Wherever in it a resource stands, now or in a later version of it.
  JSON.stringify(about, (_, value: Partial<ResourceKey> | null) => {
    if (value?.libraryId && value.resourceId) mentioned.add(formatResourceKey(value as ResourceKey));
    return value;
  });
  // A resource may be renamed: the chosen release says its name, or else the latest one.
  const names = new Map([...releases, ...chosen].map(({ manifest }) => [formatResourceKey(manifest.identity) as string, nameOf(manifest)]));
  return Object.fromEntries([...names].filter(([key]) => mentioned.has(key)));
}
export const slugOf = ({ identity: { slug } }: ResourceManifest): string => slug;

/** Resolves what project.yaml and project.lock.yaml say now. Writes nothing. */
export const previewResolution = async (options: PreviewResolutionOptions): Promise<ResolutionPreview> => resolveFiles(options, await readProjectFiles(options.studioRoot, options.projectId, options.at));

/** The same for what these files held when the caller read them. */
export async function resolveFiles({ studioRoot, store, projectId, mode, solver, signal }: PreviewResolutionOptions, files: Pick<ProjectFiles, "manifest" | "lock">): Promise<ResolutionPreview> {
  return resolveWith(await readCatalogSnapshot({ studioRoot, store, policy: policyOf(files.manifest), projectId }), files, mode, { solver, signal });
}

/** The same with a catalog that the caller has read. */
export async function resolveWith({ snapshot, problems }: SnapshotReport, { manifest, lock }: Pick<ProjectFiles, "manifest" | "lock">, mode: PreviewMode, options: ResolveOptions): Promise<ResolutionPreview> {
  const result = await resolveProject({ schemaVersion: 1, snapshot, manifest, lock, mode: modeOf(manifest, mode) }, options);
  const instances = result.status === "resolved" ? result.lock.instances : [];
  const releases = instances.flatMap((instance) => snapshot.releases.find(({ manifest: { identity, version } }) => version === instance.version && formatResourceKey(identity) === formatResourceKey(instance)) ?? []);
  return { result, slugs: namesIn(result, releases, snapshot, slugOf), releases, problems };
}
