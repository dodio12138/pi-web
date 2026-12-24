// From a request to the finite problem the solver sees: which releases can
// matter, in which order they are preferred, and what each constraint allows.
// This is the only place that applies node-semver for the solver.

import semver from "semver";
import { compareCodeUnits } from "#protocol/canonical.ts";
import { assertLockClosure } from "#protocol/lock.ts";
import { StudioError } from "#protocol/errors.ts";
import { formatResourceKey, type ResourceKey } from "#protocol/ids.ts";
import type { DependencySpec, ResourceManifest } from "#protocol/manifest.ts";
import type { Binding, LockedInstance, ProjectLock, ProjectManifest } from "#protocol/project.ts";
import type { RevisionDigest } from "#protocol/schema/common.ts";
import { isKnownPermission } from "#protocol/scope.ts";
import type { CatalogSnapshot, Diagnostic, ExplainedFact, Lifecycle, ResolveMode, ResolverPolicy } from "#resolver/types.ts";
import { SOLVER_PROTOCOL, type SolverRequest } from "#resolver/wire.ts";

type ExclusionRule = Extract<ExplainedFact, { type: "excluded" }>["rule"];
interface Exclusion { rule: ExclusionRule; reason: string }

export interface Candidate {
  version: ResourceManifest["version"];
  revisionDigest: RevisionDigest;
  manifest: ResourceManifest;
  lifecycle: Lifecycle;
  exclusions: Exclusion[];
}

export interface DomainPackage {
  key: string;
  resource: ResourceKey;
  /** Best first; a candidate's position is its number for the solver. */
  candidates: Candidate[];
  /** Every version in the snapshot, also those that no constraint can bring in. */
  known: string[];
}

export interface RootFact { binding: Binding; target: number; allowed: number[]; pinnedTo?: string }
export interface EdgeFact { owner: number; candidates: number[]; target: number; spec: DependencySpec; matching: number[] }
export interface ExclusionFact extends Exclusion { owner: number; candidates: number[] }

/** Matches as `semver.satisfies` does, reading each range once. */
export class RangeCache {
  private readonly ranges = new Map<string, semver.Range>();
  matches(version: string, range: string): boolean {
    let parsed = this.ranges.get(range);
    if (!parsed) this.ranges.set(range, parsed = new semver.Range(range));
    return parsed.test(version);
  }
}

/** Features switched on for each resource: the union over every binding that names it. */
export function enabledFeatures(bindings: readonly Binding[]): Map<string, Set<string>> {
  const features = new Map<string, Set<string>>();
  for (const { target, features: names } of bindings) {
    const key = formatResourceKey(target);
    features.set(key, new Set([...(features.get(key) ?? []), ...names]));
  }
  return features;
}

/** A value satisfies a requirement by being equal to it or, if the value is a SemVer version, by being in its range. */
function environmentAccepts(required: string | string[], actual: string | undefined): boolean {
  if (actual === undefined) return false;
  return [required].flat().some((wanted) => wanted === actual
    || (semver.valid(actual) !== null && semver.validRange(wanted) !== null && semver.satisfies(actual, wanted)));
}

function exclusionsOf(manifest: ResourceManifest, lifecycle: Lifecycle, isLocked: boolean, environment: Record<string, string>, policy: ResolverPolicy): Exclusion[] {
  const found: Exclusion[] = [];
  for (const [name, required] of Object.entries(manifest.environment ?? {})) {
    const actual = Object.hasOwn(environment, name) ? environment[name] : undefined;
    if (!environmentAccepts(required, actual)) found.push({ rule: "environment", reason: `environment:${name}` });
  }
  if (lifecycle === "revoked" || ((lifecycle === "yanked" || lifecycle === "archived") && !isLocked)) found.push({ rule: "policy", reason: lifecycle });
  for (const permission of manifest.permissionsRequested) {
    // A name this build does not know cannot be allowed, whatever the policy lists.
    if (!isKnownPermission(permission) || !policy.allowedPermissions.includes(permission)) found.push({ rule: "policy", reason: `permission:${permission}` });
  }
  if (manifest.license.status === "unknown" && policy.unknownLicense === "deny") found.push({ rule: "policy", reason: "unknownLicense" });
  for (const [name, extension] of Object.entries(manifest.extensions ?? {})) {
    const isCritical = (extension as { critical?: unknown } | null)?.critical === true;
    if (isCritical && !policy.supportedExtensions.includes(name)) found.push({ rule: "capability", reason: `extension:${name}` });
  }
  return found.sort((a, b) => compareCodeUnits(a.reason, b.reason));
}

const LIFECYCLE_ORDER: Record<Lifecycle, number> = { published: 0, deprecated: 1, yanked: 2, archived: 2, revoked: 3 };

/** Published before deprecated before withdrawn; then stable before prerelease; then the higher version. */
export function comparePreference(a: Pick<Candidate, "version" | "lifecycle">, b: Pick<Candidate, "version" | "lifecycle">): number {
  const isPrerelease = (version: string) => (semver.prerelease(version) === null ? 0 : 1);
  return LIFECYCLE_ORDER[a.lifecycle] - LIFECYCLE_ORDER[b.lifecycle]
    || isPrerelease(a.version) - isPrerelease(b.version)
    || semver.compare(b.version, a.version);
}

const releaseName = (key: string, version: string) => `${key}@${version}`;

/** Every release of the snapshot by resource. A mirror counts once, with the strictest lifecycle any source reports. */
function candidatesByResource(snapshot: CatalogSnapshot, manifest: ProjectManifest, locked: ReadonlyMap<string, LockedInstance>): Map<string, DomainPackage> {
  const lifecycles = new Map<string, Lifecycle>();
  for (const { manifest: release, lifecycle } of snapshot.releases) {
    const name = releaseName(formatResourceKey(release.identity), release.version);
    const known = lifecycles.get(name);
    // Of two that rank alike, the name decides, so that the order of sources does not.
    if (!known || LIFECYCLE_ORDER[lifecycle] > LIFECYCLE_ORDER[known] || (LIFECYCLE_ORDER[lifecycle] === LIFECYCLE_ORDER[known] && lifecycle < known)) lifecycles.set(name, lifecycle);
  }
  const packages = new Map<string, DomainPackage>();
  for (const { manifest: release, revisionDigest } of snapshot.releases) {
    const key = formatResourceKey(release.identity);
    const name = releaseName(key, release.version);
    const lifecycle = lifecycles.get(name);
    if (!lifecycle) continue; // A mirror of one already added.
    lifecycles.delete(name);
    let entry = packages.get(key);
    if (!entry) packages.set(key, entry = { key, resource: { libraryId: release.identity.libraryId, resourceId: release.identity.resourceId }, candidates: [], known: [] });
    entry.known.push(release.version);
    const isLocked = locked.get(key)?.version === release.version;
    entry.candidates.push({ version: release.version, revisionDigest, manifest: release, lifecycle, exclusions: exclusionsOf(release, lifecycle, isLocked, manifest.environment, snapshot.policy) });
  }
  return packages;
}

/** Every release of one resource, best first. A project could newly choose those without exclusions. */
export function newChoices(snapshot: CatalogSnapshot, manifest: ProjectManifest, target: ResourceKey): Candidate[] {
  return [...(candidatesByResource(snapshot, manifest, new Map()).get(formatResourceKey(target))?.candidates ?? [])].sort(comparePreference);
}

type IncompleteReason = "pagination" | "timeout" | "metadata";
/** Why a library cannot be relied on, or null. One that no source covers was never read at all. */
export function incompleteness(snapshot: CatalogSnapshot, libraryId: string): IncompleteReason | null {
  const sources = snapshot.sources.filter((source) => source.libraryId === libraryId);
  if (sources.length === 0) return "metadata";
  const reasons = sources.filter((source) => !source.complete).map((source) => source.incompleteReason ?? "metadata");
  return reasons.sort(compareCodeUnits)[0] ?? null;
}

export class SourceIncompleteError extends StudioError<"SOURCE_INCOMPLETE"> {
  readonly libraries: string[];
  constructor(found: ReadonlyMap<string, IncompleteReason>) {
    super("SOURCE_INCOMPLETE", { reason: [...found.values()].sort(compareCodeUnits)[0] });
    this.libraries = [...found.keys()].sort(compareCodeUnits);
  }
}

export interface Domain {
  manifest: ProjectManifest;
  packages: DomainPackage[];
  indexOf: ReadonlyMap<string, number>;
  roots: RootFact[];
  edges: EdgeFact[];
  exclusions: ExclusionFact[];
  request: SolverRequest;
  /** What had to be decided before solving. */
  diagnostics: Diagnostic[];
  /** Why the lock's release of a resource can no longer be used, where that is so. */
  unusable: ReadonlyMap<string, string>;
}

export interface DomainOptions {
  snapshot: CatalogSnapshot;
  /** Already without the bindings that are being removed. */
  manifest: ProjectManifest;
  lock: ProjectLock | null;
  mode: Exclude<ResolveMode, { type: "frozen" }>;
  maxSteps: number;
  explainSteps: number;
}

export function buildDomain({ snapshot, manifest, lock, mode, maxSteps, explainSteps }: DomainOptions): Domain {
  if (lock) assertLockClosure(lock);
  if (lock && lock.projectId !== manifest.projectId) throw planInvalid("/lock/projectId", "lock.otherProject");
  const locked = new Map<string, LockedInstance>((lock?.instances ?? []).map((instance) => [formatResourceKey(instance), instance]));
  const catalog = candidatesByResource(snapshot, manifest, locked);
  const unusable = new Map<string, string>();
  for (const [key, instance] of locked) {
    const known = catalog.get(key)?.candidates.find((candidate) => candidate.version === instance.version);
    if (known && known.revisionDigest !== instance.revisionDigest) throw new StudioError("IDENTITY_CONFLICT", { reason: "releaseDigest" });
    if (!known || known.exclusions.length > 0) unusable.set(key, known?.exclusions[0].reason ?? "notInCatalog");
  }

  const ranges = new RangeCache();
  const features = enabledFeatures(manifest.bindings);
  const bindings = [...manifest.bindings].sort((a, b) => compareCodeUnits(a.bindingId, b.bindingId));
  const { pins, diagnostics } = findPins(bindings, lock, ranges);
  const isActive = (key: string, spec: DependencySpec) => spec.type !== "optional" || (spec.feature !== undefined && (features.get(key)?.has(spec.feature) ?? false));

  /** Every candidate that some chain of constraints from the roots admits, by resource. */
  const reach = (includeExcluded: boolean): Map<string, Set<Candidate>> => {
    const reached = new Map<string, Set<Candidate>>();
    const incomplete = new Map<string, IncompleteReason>();
    const asked = new Set<string>();
    const pending: { target: ResourceKey; range: string; pinnedTo?: string }[] = bindings.map((binding) => ({ ...binding, pinnedTo: pins.get(binding.bindingId) }));
    for (let next = pending.pop(); next; next = pending.pop()) {
      const { target, range, pinnedTo } = next;
      const key = formatResourceKey(target);
      const question = `${key} ${pinnedTo ?? ""} ${range}`;
      if (asked.has(question)) continue;
      asked.add(question);
      const reason = incompleteness(snapshot, target.libraryId);
      if (reason) {
        incomplete.set(target.libraryId, reason);
        continue;
      }
      let known = reached.get(key);
      if (!known) reached.set(key, known = new Set());
      for (const candidate of catalog.get(key)?.candidates ?? []) {
        if (known.has(candidate) || (!includeExcluded && candidate.exclusions.length > 0)) continue;
        if ((pinnedTo !== undefined && candidate.version !== pinnedTo) || !ranges.matches(candidate.version, range)) continue;
        known.add(candidate);
        for (const spec of candidate.manifest.dependencies) if (spec.type !== "conflict" && isActive(key, spec)) pending.push(spec);
      }
    }
    // Excluded releases are looked at only to explain a failure. What they need from
    // a library that was not read is unknown, so nothing is said about it.
    if (!includeExcluded && incomplete.size > 0) throw new SourceIncompleteError(incomplete);
    return reached;
  };
  reach(false);
  for (const [bindingId, version] of pins) {
    const { target } = bindings.find((binding) => binding.bindingId === bindingId)!;
    if (!catalog.get(formatResourceKey(target))?.candidates.some((candidate) => candidate.version === version)) {
      throw new StudioError("SOURCE_UNAVAILABLE", { reason: "missingContent" }, { message: "The release a pinned binding is locked to is not in the catalog." });
    }
  }

  const reached = reach(true);
  const packages = [...reached.keys()].sort(compareCodeUnits).map((key): DomainPackage => {
    const [libraryId, resourceId] = key.split("/") as [ResourceKey["libraryId"], ResourceKey["resourceId"]];
    return { key, resource: { libraryId, resourceId }, candidates: [...reached.get(key)!].sort(comparePreference), known: catalog.get(key)?.known ?? [] };
  });
  const indexOf = new Map(packages.map(({ key }, index) => [key, index]));
  const matching = (target: number, range: string) => positions(packages[target].candidates, (candidate) => ranges.matches(candidate.version, range));

  const roots = bindings.map((binding): RootFact => {
    const target = indexOf.get(formatResourceKey(binding.target))!;
    const pinnedTo = pins.get(binding.bindingId);
    const allowed = matching(target, binding.range).filter((position) => pinnedTo === undefined || packages[target].candidates[position].version === pinnedTo);
    return { binding, target, allowed, ...(pinnedTo === undefined ? {} : { pinnedTo }) };
  });
  const edges = packages.flatMap((entry, owner) => edgeFacts(entry, owner, indexOf, (spec) => isActive(entry.key, spec), matching));
  const exclusions = packages.flatMap(({ candidates }, owner) => exclusionFacts(candidates, owner));

  const improved = improvedTargets(mode, manifest, pins);
  const first = [...new Set(improved.map((target) => indexOf.get(formatResourceKey(target))!))].sort((a, b) => a - b);
  const holds = mode.type === "updateAll" || !lock ? [] : lockedOutwards(lock).flatMap((instance) => {
    const index = indexOf.get(formatResourceKey(instance));
    if (index === undefined || first.includes(index)) return [];
    const candidate = packages[index].candidates.findIndex(({ version, exclusions: rules }) => version === instance.version && rules.length === 0);
    return candidate < 0 ? [] : [{ package: index, candidate }];
  });

  return {
    manifest, packages, indexOf, roots, edges, exclusions, diagnostics, unusable,
    request: {
      protocol: SOLVER_PROTOCOL,
      maxSteps,
      explainSteps,
      packages: packages.map(({ candidates }) => candidates.length),
      roots: roots.map(({ target, allowed }) => ({ target, allowed })),
      edges: edges.map(({ owner, candidates, target, spec, matching: allowed }) => ({
        owner, candidates, target,
        // A conflict is kept by any other version, or by none at all.
        allowed: spec.type === "conflict" ? positions(packages[target].candidates, (_, position) => !allowed.includes(position)) : allowed,
        orAbsent: spec.type === "conflict",
        ...(spec.type === "optional" ? { roots: positions(roots, (root) => root.target === owner && root.binding.features.includes(spec.feature!)) } : {}),
      })),
      exclusions: exclusions.map(({ owner, candidates, rule }) => ({ package: owner, candidates, kind: rule })),
      first,
      holds,
    },
  };
}

export const planInvalid = (pointer: string, rule: string) => new StudioError("PLAN_INVALID", { issues: [{ pointer, rule }] });

function positions<T>(items: readonly T[], keep: (item: T, position: number) => boolean): number[] {
  return items.flatMap((item, position) => (keep(item, position) ? [position] : []));
}

/** The version each pinned binding must keep. A binding whose request has changed since is chosen anew, once. */
function findPins(bindings: readonly Binding[], lock: ProjectLock | null, ranges: RangeCache): { pins: Map<string, string>; diagnostics: Diagnostic[] } {
  const pins = new Map<string, string>();
  const diagnostics: Diagnostic[] = [];
  for (const { bindingId, updateMode, target, range } of bindings) {
    if (updateMode !== "pinned" || !lock) continue;
    const root = lock.roots.find((entry) => entry.bindingId === bindingId);
    const instance = lock.instances.find((entry) => entry.instanceId === root?.instanceId);
    if (!instance) continue;
    if (formatResourceKey(instance) === formatResourceKey(target) && ranges.matches(instance.version, range)) pins.set(bindingId, instance.version);
    else diagnostics.push({ code: "pinReleased", bindingId, version: instance.version, resource: { libraryId: instance.libraryId, resourceId: instance.resourceId } });
  }
  return { pins, diagnostics };
}

function improvedTargets(mode: DomainOptions["mode"], manifest: ProjectManifest, pins: ReadonlyMap<string, string>): ResourceKey[] {
  if (mode.type !== "update") return [];
  return mode.bindings.map((bindingId, index) => {
    const binding = manifest.bindings.find((entry) => entry.bindingId === bindingId);
    if (!binding) throw planInvalid(`/mode/bindings/${index}`, "update.unknownBinding");
    if (pins.has(bindingId)) throw planInvalid(`/mode/bindings/${index}`, "update.pinnedBinding");
    return binding.target;
  });
}

/** One fact for each constraint, with every candidate that states it. */
function edgeFacts(entry: DomainPackage, owner: number, indexOf: ReadonlyMap<string, number>, isActive: (spec: DependencySpec) => boolean, matching: (target: number, range: string) => number[]): EdgeFact[] {
  const facts = new Map<string, EdgeFact>();
  entry.candidates.forEach(({ manifest }, position) => {
    for (const spec of manifest.dependencies) {
      if (!isActive(spec)) continue;
      const key = formatResourceKey(spec.target);
      const name = [key, spec.type, spec.feature ?? "", spec.range].join(" ");
      const known = facts.get(name);
      if (known) {
        known.candidates.push(position);
        continue;
      }
      const target = indexOf.get(key);
      // Nothing can bring in the target of a conflict, which then always holds,
      // or an excluded release needs something from a library that was not read.
      if (target === undefined) continue;
      const allowed = matching(target, spec.range);
      if (spec.type === "conflict" && allowed.length === 0) continue;
      facts.set(name, { owner, candidates: [position], target, spec, matching: allowed });
    }
  });
  return [...facts].sort(([a], [b]) => compareCodeUnits(a, b)).map(([, fact]) => fact);
}

function exclusionFacts(candidates: readonly Candidate[], owner: number): ExclusionFact[] {
  const facts = new Map<string, ExclusionFact>();
  candidates.forEach(({ exclusions }, position) => {
    for (const { rule, reason } of exclusions) {
      const known = facts.get(reason);
      if (known) known.candidates.push(position);
      else facts.set(reason, { owner, candidates: [position], rule, reason });
    }
  });
  return [...facts].sort(([a], [b]) => compareCodeUnits(a, b)).map(([, fact]) => fact);
}

/** A lock's instances by their distance from its roots, then by resource. */
function lockedOutwards(lock: ProjectLock): LockedInstance[] {
  const byId = new Map<string, LockedInstance>(lock.instances.map((instance) => [instance.instanceId, instance]));
  const ordered = new Set<LockedInstance>();
  let layer = lock.roots.map((root) => byId.get(root.instanceId)!);
  while (layer.length > 0) {
    const fresh = [...new Set(layer)].filter((instance) => !ordered.has(instance));
    fresh.sort((a, b) => compareCodeUnits(formatResourceKey(a), formatResourceKey(b))).forEach((instance) => ordered.add(instance));
    layer = fresh.flatMap((instance) => instance.dependencies.map((edge) => byId.get(edge.targetInstanceId)!));
  }
  return [...ordered];
}
