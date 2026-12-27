// Several resources kept as one (M6-ADR-0078): a release of the kind bundle,
// which holds no file of theirs and needs each of them. What goes together is
// the resolver's to say, as for a project (selection.ts), but here without the
// project's own bindings and lock: a bundle is for others, too.

import semver from "semver";
import { canonicalBytes } from "#protocol/canonical.ts";
import { createTreeManifest, treeDigest } from "#protocol/digest.ts";
import { StudioError, invalid } from "#protocol/errors.ts";
import { formatResourceKey, type ResourceKey, type StudioId } from "#protocol/ids.ts";
import type { DependencySpec, ReleaseRecord, ResourceManifest } from "#protocol/manifest.ts";
import { assertOutsideAttempt } from "#protocol/person.ts";
import type { ProjectLock } from "#protocol/project.ts";
import { digestOf } from "#protocol/sha256.ts";
import { readManifestFile } from "#project/files.ts";
import { partFolder } from "#project/plan.ts";
import { policyOf } from "#project/policy.ts";
import { tryTogether, type SelectedResource, type SelectionOptions, type SelectionTrial } from "#project/selection.ts";
import { MAIN_ENTRY, madeEntries, type GivenDraft } from "#registry/draft.ts";
import { highest, layoutOf, publishGiven, restOf, sourceFor, type KeptRelease } from "#registry/keep.ts";
import { readResource } from "#registry/lifecycle.ts";
import { slugOf } from "#registry/new-draft.ts";
import { readCatalogSnapshot, readManifest } from "#registry/snapshot.ts";
import { ownSources, readSources, type Source } from "#registry/sources.ts";
import { RangeCache } from "#resolver/domain.ts";

export interface BundlePart {
  resource: ResourceKey;
  range: string;
}
export interface BundleWords {
  name: string;
  description: string;
  version: string;
}
export interface BundleOptions extends Omit<SelectionOptions, "selected"> {
  /** Where one of them goes in a project is not the bundle's to say. */
  selected: readonly Omit<SelectedResource, "mountPath">[];
  /** The bundle that this is to be a new version of. Null for a new one. */
  bundle: ResourceKey | null;
}
export interface BundleTrial extends SelectionTrial {
  /**
   * What it would be made of: the chosen ones, and what comes with a feature of
   * theirs, which a bundle cannot switch on. What they need besides comes along
   * again wherever the bundle goes. Empty unless `digest` says that all is well.
   */
  parts: BundlePart[];
  last: { words: BundleWords; parts: BundlePart[] } | null;
  /** The numbers to choose from for a new version: when parts come or go, and otherwise. */
  next: { minor: string; patch: string } | null;
}

const keyOf = ({ libraryId, resourceId }: ResourceKey): ResourceKey => ({ libraryId, resourceId });
const partsOf = ({ dependencies }: Pick<ResourceManifest, "dependencies">): BundlePart[] => dependencies.flatMap(({ type, target, range }) => (type === "required" ? [{ resource: keyOf(target), range }] : []));
const wordsIn = ({ version, metadata: { name, description } }: Pick<ResourceManifest, "version" | "metadata">): BundleWords => ({ name, description, version });
const isSame = (one: unknown, other: unknown) => digestOf(canonicalBytes(one)) === digestOf(canonicalBytes(other));
const byKey = (parts: readonly BundlePart[]) => Object.fromEntries(parts.map(({ resource, range }) => [`${formatResourceKey(resource)} ${range}`, true]));

/** What a feature alone brings: whoever takes the bundle has no feature switched on. */
function onlyByFeature({ instances }: ProjectLock): ResourceKey[] {
  const edges = instances.flatMap(({ dependencies }) => dependencies);
  return instances.filter(({ instanceId }) => {
    const to = edges.filter(({ targetInstanceId }) => targetInstanceId === instanceId);
    return to.length > 0 && to.every(({ feature }) => feature !== undefined);
  }).map(keyOf);
}

const refusal = (rule: string, message: string) => new StudioError("PLAN_INVALID", { issues: [{ pointer: "/parts", rule }] }, { message }).toPublic();
const ownerOf = (sources: readonly Source[], libraryId: string) => sources.find((source) => source.libraryId === libraryId)?.projectId;

/** The bundle as it is, and the library that the next one goes into; undefined for one that is only made then. */
async function placeOf({ studioRoot, store, projectId, bundle }: Pick<BundleOptions, "studioRoot" | "store" | "projectId" | "bundle">) {
  const sources = await readSources(studioRoot);
  if (!bundle) return { sources, libraryId: ownSources(sources)[0]?.libraryId, last: null };
  if (!sourceFor(sources, bundle.libraryId, projectId)) throw new StudioError("PERMISSION_DENIED", { reason: "policy" }, { message: "Nothing is published to this library from here." });
  const newest = highest((await readResource(studioRoot, bundle)).releases);
  if (newest?.entry.kind !== "bundle") throw new StudioError("NOT_FOUND_OR_DENIED", {});
  return { sources, libraryId: bundle.libraryId, last: await readManifest(store, newest.entry) };
}

/** What a bundle of these would be, for the environment of this project. Writes nothing. */
export async function tryBundle({ at, memory, selected, bundle, ...options }: BundleOptions): Promise<BundleTrial> {
  const { studioRoot, store, projectId, signal } = options;
  const file = await readManifestFile({ studioRoot, projectId, at });
  const report = await readCatalogSnapshot({ studioRoot, store, policy: policyOf(file.manifest), projectId, signal, memory });
  const { sources, libraryId, last } = await placeOf({ studioRoot, store, projectId, bundle });
  const { releases } = report.snapshot;
  const { trial } = await tryTogether({
    ...options, selected: selected.map(({ target, features }) => {
      const found = releases.find(({ manifest: { identity } }) => formatResourceKey(identity) === formatResourceKey(target))?.manifest;
      // Where it would be with the bundle, so that two which cannot both be there are found out now.
      return { target, features, ...(found?.kind === "asset" ? { mountPath: partFolder(found.identity.slug) } : {}) };
    }),
  }, { file, manifest: { ...file.manifest, bindings: [] }, lock: null, projection: async () => null, report });

  const lock = trial.result.status === "resolved" ? trial.result.lock : null;
  const reader = libraryId && ownerOf(sources, libraryId);
  const refused = [...trial.refused];
  const mentioned = new Map([...trial.chosen.map(({ resource }) => resource), ...(lock?.instances ?? [])].map((one) => [formatResourceKey(one), keyOf(one)]));
  for (const [key, resource] of mentioned) {
    const owner = ownerOf(sources, resource.libraryId);
    if (owner !== undefined && owner !== reader) refused.push({ resource, error: refusal("bundle.private", "It is in a library that is private to a project, and not everybody who can read the bundle could read it.") });
    if (bundle && key === formatResourceKey(bundle)) refused.push({ resource, error: refusal("bundle.inItself", "This bundle would be a part of itself.") });
  }
  // Also what the bundle had and is not among them any more.
  const named = new Set<string>([...mentioned.keys(), ...(last ? partsOf(last).map(({ resource }) => formatResourceKey(resource)) : [])]);
  const names = { ...trial.names, ...Object.fromEntries(releases.flatMap(({ manifest: { identity, metadata } }) => (named.has(formatResourceKey(identity)) ? [[formatResourceKey(identity), metadata.name]] : []))) };

  const ranges = new RangeCache();
  const before = new Map(last ? partsOf(last).map(({ resource, range }) => [formatResourceKey(resource), range]) : []);
  const wanted = lock ? new Map([...trial.chosen.map(({ resource }) => resource), ...onlyByFeature(lock)].map((one) => [formatResourceKey(one), one])) : new Map<string, ResourceKey>();
  const parts = [...wanted].map(([key, resource]): BundlePart => {
    const { version } = lock!.instances.find((instance) => formatResourceKey(instance) === key)!;
    // One that lets this version in already says the same as it did.
    const range = before.get(key as ReturnType<typeof formatResourceKey>);
    return { resource, range: range !== undefined && ranges.matches(version, range) ? range : `^${version}` };
  });
  const isWell = trial.digest !== null && refused.length === 0;
  return {
    ...trial, names, refused, digest: isWell ? trial.digest : null, parts: isWell ? parts : [],
    last: last && { words: wordsIn(last), parts: partsOf(last) },
    next: last && { minor: semver.inc(last.version, "minor")!, patch: semver.inc(last.version, "patch")! },
  };
}

export interface PublishBundleOptions extends BundleOptions {
  /** The ID of a new one, or that of `bundle`. */
  resourceId: StudioId<"resource">;
  words: BundleWords;
  /** Those of the trial that was shown. */
  parts: readonly BundlePart[];
}

/** The parts are what it is about, so it is the list alone that this license is of. */
const LIST_LICENSE: ResourceManifest["license"] = { status: "declared", redistribution: "allowed" };

/**
 * Publishes a bundle of exactly the parts that a trial has shown, or nothing.
 * Safe to send again: whoever does not get the answer finds the same release.
 */
export async function publishBundle({ resourceId, words, parts, ...options }: PublishBundleOptions): Promise<KeptRelease> {
  assertOutsideAttempt();
  const { studioRoot, store, projectId, bundle } = options;
  for (const name of ["name", "description"] as const) if (words[name].trim() === "") throw invalid([{ pointer: `/words/${name}`, rule: "text.blank" }], "Words");
  if (bundle && bundle.resourceId !== resourceId) throw invalid([{ pointer: "/resourceId", rule: "id.invalid" }], "Bundle");
  const { libraryId, last } = await placeOf(options);
  if (libraryId) {
    const { releases } = await readResource(studioRoot, { libraryId, resourceId });
    const same = releases.find(({ entry }) => entry.record.version === words.version);
    if (same) {
      const manifest = await readManifest(store, same.entry);
      if (manifest.kind === "bundle" && isSame([byKey(partsOf(manifest)), wordsIn(manifest)], [byKey(parts), words])) return { status: "unchanged", record: same.entry.record };
      throw new StudioError("IDENTITY_CONFLICT", { reason: "releaseDigest" }, { message: "This version is already published with other content." });
    }
    if (!bundle && releases.length > 0) throw new StudioError("IDENTITY_CONFLICT", { reason: "duplicateId" }, { message: "This resource is there already." });
    if (last && semver.valid(words.version) && !semver.gt(words.version, last.version)) throw invalid([{ pointer: "/words/version", rule: "version.notHigher" }], "Words");
    if (last && isSame([byKey(partsOf(last)), { ...wordsIn(last), version: "" }], [byKey(parts), { ...words, version: "" }])) return { status: "unchanged", record: highest(releases)!.entry.record };
  }

  const trial = await tryBundle(options);
  const { result } = trial;
  if (result.status === "failed" && (result.solverFailure || result.error.code === "CANCELLED")) throw new StudioError(result.error.code, result.error.details, { message: result.error.message });
  if (trial.digest === null || !isSame(byKey(trial.parts), byKey(parts))) throw new StudioError("PLAN_STALE", {}, { message: "This is not what was shown any more: a release or a permission has changed since. Nothing was published. Look at it again." });

  const layout = layoutOf("bundle");
  const { carried, main } = restOf(last);
  const license = { ...last?.license ?? LIST_LICENSE };
  // The list is all that is taken along of the one before, so nothing may point at another file of it.
  delete license.file;
  const named = new Set(parts.map(({ resource }) => formatResourceKey(resource)));
  const manifest = {
    ...carried, schemaVersion: 1 as const, kind: "bundle" as const, version: words.version as ReleaseRecord["version"], metadata: { ...carried.metadata!, name: words.name, description: words.description },
    entrypoints: { [main ?? "bundle"]: MAIN_ENTRY.bundle! }, permissionsRequested: carried.permissionsRequested ?? [], license,
    dependencies: [
      ...parts.map(({ resource, range }) => ({ target: resource, range, type: "required" }) as DependencySpec),
      // What only the command line can say of a bundle: what can come along, and what does not go with it.
      ...(carried.dependencies ?? []).filter(({ type, target }) => type !== "required" && !named.has(formatResourceKey(target))),
    ],
  };
  const slug = last?.identity.slug ?? (slugOf(words.name) || `bundle-${resourceId.slice(-4)}`);
  const digest = treeDigest(createTreeManifest(madeEntries(layout)));
  const given = (library: StudioId<"library">): GivenDraft => ({ manifest: { ...manifest, identity: { libraryId: library, resourceId, slug } }, paths: [], layout, treeDigest: digest });
  return publishGiven({ studioRoot, store, projectId, libraryId, directory: "", given });
}
