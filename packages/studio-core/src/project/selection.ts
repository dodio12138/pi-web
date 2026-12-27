// Several resources at once (M5-ADR-0073): what they come to together with what
// the project has, before anything is written, and binding all of them or none.
// What goes together is the resolver's to say; here its answer is only told in
// the terms of what a person has chosen.

import semver from "semver";
import { canonicalBytes } from "#protocol/canonical.ts";
import { blobDigest, lockDigest } from "#protocol/digest.ts";
import { MAX_ISSUES, StudioError, type PublicError } from "#protocol/errors.ts";
import { formatResourceKey, type ResourceKey } from "#protocol/ids.ts";
import type { ResourceKind, ResourceManifest, TreeManifest } from "#protocol/manifest.ts";
import type { Binding, ProjectLock, ProjectManifest } from "#protocol/project.ts";
import { digestOf } from "#protocol/sha256.ts";
import { openLocked } from "#project/apply.ts";
import { bindingFor, writeBindings, type WantedBinding } from "#project/bindings.ts";
import { readLockFile, readManifestFile, type ManifestFile, type ProjectPlace } from "#project/files.ts";
import { misplacedOf, placedIn } from "#project/plan.ts";
import { policyOf } from "#project/policy.ts";
import { projectionFile, type Projection } from "#project/records.ts";
import { namesIn, resolveWith, slugOf, type ResolutionPreview } from "#project/resolution.ts";
import { readCatalogSnapshot, type CatalogMemory, type CatalogOptions, type SnapshotReport } from "#registry/snapshot.ts";
import type { ResolveOptions } from "#resolver/resolve.ts";

/** Without a range: which version it is follows from all that has to go together. */
export type SelectedResource = Pick<WantedBinding, "target" | "features" | "mountPath">;
export interface SelectionOptions extends CatalogOptions, ResolveOptions, ProjectPlace {
  selected: readonly SelectedResource[];
  /** For one who tries again and again. */
  memory?: CatalogMemory;
}

export interface ChosenResource {
  resource: ResourceKey;
  kind: ResourceKind;
  /** Null when there is no solution. */
  version: string | null;
  /** The best one there is for the project, whatever else it has. */
  newest: string;
}
export interface NeededBy {
  resource: ResourceKey;
  /** Only because this feature of it is switched on. */
  feature?: string;
}
export interface AlongResource {
  resource: ResourceKey;
  version: string;
  /** What the project's lock has of it now. Null for one that is new. */
  from: string | null;
  /** All that need it directly, whether they are chosen, come along themselves or were there. */
  by: NeededBy[];
}
export interface SelectionTrial extends ResolutionPreview {
  /** Stands for project.yaml, the lock, what is to be bound and all that was resolved. Null unless all of it can be added. */
  digest: string | null;
  /** Those that project.yaml binds already. They are left as they are. */
  present: ResourceKey[];
  /** Those that cannot be had at all, whatever else is chosen; `result` is about the others. And those whose files cannot be where they should go. */
  refused: { resource: ResourceKey; error: PublicError }[];
  chosen: ChosenResource[];
  /** What nobody chose and the project gets with them, and what gets another version. Empty without a solution. */
  along: AlongResource[];
  /** Features of the chosen ones that bring more, and are not switched on. */
  offered: { by: ResourceKey; feature: string; resources: ResourceKey[] }[];
  /** What people call every resource that is mentioned here, if the project can read it. */
  names: Record<string, string>;
}

const keyOf = ({ libraryId, resourceId }: ResourceKey): ResourceKey => ({ libraryId, resourceId });
const NO_FILES: TreeManifest = { schemaVersion: 1, entries: [] };
const isPrerelease = (version: string) => semver.prerelease(version) !== null;

/** What the new lock has because of these resources, and whatever else it changes the version of. */
function alongOf(lock: ProjectLock, before: ProjectLock | null, bound: ReadonlySet<string>, fresh: ReadonlySet<string>): AlongResource[] {
  const byId = new Map(lock.instances.map((instance) => [instance.instanceId, instance]));
  const old = new Map((before?.instances ?? []).map((instance) => [formatResourceKey(instance) as string, instance.version as string]));
  const needed = new Map<string, NeededBy[]>();
  for (const instance of lock.instances) {
    for (const { targetInstanceId, feature } of instance.dependencies) {
      needed.set(targetInstanceId, [...(needed.get(targetInstanceId) ?? []), { resource: keyOf(instance), ...(feature === undefined ? {} : { feature }) }]);
    }
  }
  const reached = new Set(lock.instances.filter((instance) => fresh.has(formatResourceKey(instance))));
  for (const instance of reached) for (const { targetInstanceId } of instance.dependencies) reached.add(byId.get(targetInstanceId)!);
  return lock.instances.flatMap((instance): AlongResource[] => {
    const key = formatResourceKey(instance);
    const from = old.get(key) ?? null;
    if (fresh.has(key) || (from === null ? bound.has(key) || !reached.has(instance) : from === instance.version)) return [];
    return [{ resource: keyOf(instance), version: instance.version, from, by: needed.get(instance.instanceId) ?? [] }];
  });
}

/** Features that would bring something the project can read and does not get. */
function offeredBy({ identity, dependencies }: ResourceManifest, features: readonly string[], isMissing: (key: string) => boolean): SelectionTrial["offered"] {
  const found = new Map<string, ResourceKey[]>();
  for (const { type, feature, target } of dependencies) {
    if (type !== "optional" || feature === undefined || features.includes(feature) || !isMissing(formatResourceKey(target))) continue;
    found.set(feature, [...(found.get(feature) ?? []), keyOf(target)]);
  }
  return [...found].map(([feature, resources]) => ({ by: keyOf(identity), feature, resources }));
}

/** What the chosen ones are tried with. */
interface Beside {
  file: ManifestFile;
  /** Of `file`, or another one that is to be. */
  manifest: ProjectManifest;
  lock: ProjectLock | null;
  /** Only asked for when files have to stand somewhere. */
  projection: () => Promise<Projection | null>;
  report: SnapshotReport;
}
/** Also for a bundle, which is no project's (bundle.ts). */
export async function tryTogether({ studioRoot, store, projectId, selected, solver, signal }: Omit<SelectionOptions, "memory" | "at">, { file, manifest, lock, projection, report }: Beside): Promise<{ wanted: Binding[]; trial: SelectionTrial }> {
  const { snapshot } = report;
  const releasesOf = Map.groupBy(snapshot.releases, ({ manifest: { identity } }) => formatResourceKey(identity) as string);

  const bound = new Set<string>(manifest.bindings.map(({ target }) => formatResourceKey(target)));
  const fresh = new Map<string, { binding: Binding; kind: ResourceKind; newest: string }>();
  const present: ResourceKey[] = [];
  const refused: SelectionTrial["refused"] = [];
  const seen = new Set<string>();
  for (const { target, features, mountPath } of selected) {
    const key = formatResourceKey(target);
    if (seen.has(key)) continue;
    seen.add(key);
    if (bound.has(key)) {
      present.push(keyOf(target));
      continue;
    }
    try {
      const { binding, kind, best } = bindingFor({ ...snapshot, releases: releasesOf.get(key) ?? [] }, manifest, { target: keyOf(target), features, mountPath });
      fresh.set(key, { binding, kind, newest: best! });
    } catch (error) {
      if (!(error instanceof StudioError)) throw error;
      refused.push({ resource: keyOf(target), error: error.toPublic() });
    }
  }

  // Any version for now, since the best one of each alone need not go with the others. The range then begins at the
  // one that was found, which leaves out worse solutions only: the same one is found with it. "*" has no prerelease.
  const loose = [...fresh.values()].map(({ binding, newest }): Binding => ({ ...binding, range: isPrerelease(newest) ? binding.range : "*" as Binding["range"] }));
  const preview = await resolveWith(report, { manifest: { ...manifest, bindings: [...manifest.bindings, ...loose] }, lock }, { type: "install" }, { solver, signal });
  const { result } = preview;
  const instances = result.status === "resolved" ? result.lock.instances : [];
  const versions = new Map(instances.map((instance) => [formatResourceKey(instance) as string, instance.version]));
  const wanted = [...fresh].map(([key, { binding }]): Binding => (versions.has(key) ? { ...binding, range: `^${versions.get(key)}` as Binding["range"] } : binding));

  // Two folders that cannot both be, or one that is not the project's to fill, also what a bundle puts there. The project's own come first, so that it is said of a chosen one.
  if (result.status === "resolved") {
    const all = { ...manifest, bindings: [...manifest.bindings, ...wanted] };
    const manifests = new Map(instances.map(({ instanceId }, index) => [instanceId, preview.releases[index].manifest]));
    const order = new Map<string, number>(all.bindings.map(({ bindingId }, index) => [bindingId, index]));
    const next = { ...result.lock, roots: [...result.lock.roots].sort((a, b) => order.get(a.bindingId)! - order.get(b.bindingId)!) };
    const placed = placedIn(all, next, (id) => manifests.get(id)!);
    if (placed.some((one) => wanted.some(({ bindingId }) => bindingId === one.bindingId))) {
      const mounted = instances.filter(({ instanceId }) => placed.some((one) => one.instanceId === instanceId));
      const opened = new Map((await openLocked({ studioRoot, store, projectId }, { instances: mounted })).releases.map((release, index) => [mounted[index].instanceId, release]));
      const releases = new Map([...manifests].map(([id, release]) => [id, opened.get(id) ?? { manifest: release, tree: NO_FILES }]));
      const misplaced = misplacedOf({ manifest: all, before: lock, lock: next, releases, projection: await projection() });
      for (const { bindingId, target } of wanted) {
        const issues = misplaced.filter((one) => one.bindingId === bindingId).map(({ issue }) => issue);
        if (issues.length > 0) refused.push({ resource: target, error: new StudioError("PLAN_INVALID", { issues: issues.slice(0, MAX_ISSUES) }, { message: "Its files cannot be there. Choose another folder." }).toPublic() });
      }
    }
  }

  const told = {
    present, refused,
    chosen: [...fresh].map(([key, { binding: { target }, newest, kind }]): ChosenResource => ({ resource: target, kind, version: versions.get(key) ?? null, newest })),
    along: result.status === "resolved" ? alongOf(result.lock, lock, bound, new Set(fresh.keys())) : [],
    offered: preview.releases.flatMap(({ manifest: release }) => {
      const chosen = fresh.get(formatResourceKey(release.identity));
      return chosen ? offeredBy(release, chosen.binding.features, (key) => !versions.has(key) && releasesOf.has(key)) : [];
    }),
  };
  const digest = result.status !== "resolved" || refused.length > 0 || wanted.length === 0 ? null : digestOf<string>(canonicalBytes({
    manifest: blobDigest(file.bytes), lock: lock && lockDigest(lock), releases: instances.map(({ revisionDigest }) => revisionDigest),
    // A new binding has another ID each time.
    bindings: wanted.map(({ target, range, features, updateMode, mount }) => ({ target, range, features, updateMode, mount })),
  }));
  const names = (nameOf: (release: ResourceManifest) => string) => namesIn([told, result.status === "failed" ? result : null], preview.releases, snapshot, nameOf);
  return { wanted, trial: { ...preview, ...told, digest, slugs: names(slugOf), names: names(({ metadata: { name } }) => name) } };
}

async function prepare({ studioRoot, store, projectId, at, signal, memory, ...options }: SelectionOptions): Promise<{ file: ManifestFile; wanted: Binding[]; trial: SelectionTrial }> {
  const file = await readManifestFile({ studioRoot, projectId, at });
  const { manifest } = file;
  const lock = (await readLockFile(file.project))?.lock ?? null;
  const report = await readCatalogSnapshot({ studioRoot, store, policy: policyOf(manifest), projectId, signal, memory });
  const projection = async () => (await projectionFile.read(file.project.root))?.content ?? null;
  return { file, ...await tryTogether({ studioRoot, store, projectId, signal, ...options }, { file, manifest, lock, projection, report }) };
}

/** What these resources come to in the project. Writes nothing. */
export const trySelection = async (options: SelectionOptions): Promise<SelectionTrial> => (await prepare(options)).trial;

export interface AddSelectionOptions extends SelectionOptions {
  /** Of the trial that was shown. */
  digest: string;
}
export interface AddedSelection {
  /** `unchanged`: project.yaml binds all of them already. `refused`: writing it could lose something that a person wrote there. */
  status: "changed" | "unchanged" | "refused";
  trial: SelectionTrial;
  /** Only when refused, as in BindingChange. */
  error?: PublicError;
  yaml?: string;
}

/**
 * Binds all of them in one change of project.yaml, if they still come to what
 * the trial showed; otherwise PLAN_STALE, and nothing is written.
 */
export async function addSelection({ digest, ...options }: AddSelectionOptions): Promise<AddedSelection> {
  const { file, wanted, trial } = await prepare(options);
  // Also for one who sends the same again, because the answer got lost.
  if (wanted.length === 0 && trial.refused.length === 0) return { status: "unchanged", trial };
  const { result } = trial;
  // That there was no answer says nothing about what was chosen.
  if (result.status === "failed" && (result.solverFailure || result.error.code === "CANCELLED")) throw new StudioError(result.error.code, result.error.details, { message: result.error.message });
  if (trial.digest !== digest) throw new StudioError("PLAN_STALE", {}, { message: "This is not what was shown any more: project.yaml, the lock or a release has changed since. Nothing was added. Look at it again." });
  const refused = await writeBindings(file, [...file.manifest.bindings, ...wanted], true);
  return { status: refused ? "refused" : "changed", trial, ...refused };
}
