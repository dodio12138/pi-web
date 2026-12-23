// From the solver's numbers back to the project's terms: the lock draft, what
// changes, what deserves a warning, and why there is no solution.

import semver from "semver";
import { compareCodeUnits } from "#protocol/canonical.ts";
import { lockDigestInput, lockInstanceId } from "#protocol/digest.ts";
import { formatResourceKey, type ResourceKey } from "#protocol/ids.ts";
import type { LockedInstance, ProjectLock, ProjectManifest } from "#protocol/project.ts";
import { type Domain, RangeCache, enabledFeatures } from "#resolver/domain.ts";
import { manifestInputDigest, RESOLVER_VERSION } from "#resolver/input.ts";
import type { Diagnostic, ExplainedFact, Explanation, LockChange } from "#resolver/types.ts";
import type { SolverAnswer } from "#resolver/wire.ts";

/** Canonical order and nothing that varies between runs, so equal input gives equal bytes. */
export function draftLock(domain: Domain, selected: readonly (number | null)[]): ProjectLock {
  const { manifest, packages, edges, roots } = domain;
  const chosen = packages.map(({ resource, candidates }, index) => {
    const position = selected[index];
    if (position === null) return null;
    const { version, revisionDigest } = candidates[position];
    const release = { ...resource, version, revisionDigest };
    return { instanceId: lockInstanceId(release, manifest.projectId), ...release, dependencies: [] } as LockedInstance;
  });
  for (const { owner, candidates, target, spec } of edges) {
    const from = chosen[owner];
    const to = chosen[target];
    if (spec.type === "conflict" || !from || !to || !candidates.includes(selected[owner]!)) continue;
    from.dependencies.push({ targetInstanceId: to.instanceId, range: spec.range, type: spec.type, ...(spec.feature === undefined ? {} : { feature: spec.feature }) });
  }
  return lockDigestInput({
    schemaVersion: 1,
    projectId: manifest.projectId,
    inputDigest: manifestInputDigest(manifest),
    resolverVersion: RESOLVER_VERSION as ProjectLock["resolverVersion"],
    resolutionEnvironment: Object.fromEntries(Object.entries(manifest.environment).sort(([a], [b]) => compareCodeUnits(a, b))),
    instances: chosen.filter((instance) => instance !== null),
    // A missing target would be the solver's mistake; the verifier reports the root as missing.
    roots: roots.flatMap(({ binding, target }) => {
      const instance = chosen[target];
      return instance ? [{ bindingId: binding.bindingId, instanceId: instance.instanceId }] : [];
    }),
  });
}

const resourceOf = ({ libraryId, resourceId }: ResourceKey): ResourceKey => ({ libraryId, resourceId });

export function lockChanges(before: ProjectLock | null, after: ProjectLock, manifest: ProjectManifest): LockChange[] {
  const byKey = (lock: ProjectLock | null) => new Map((lock?.instances ?? []).map((instance) => [formatResourceKey(instance) as string, instance]));
  const [old, fresh] = [byKey(before), byKey(after)];
  const direct = new Set<string>(manifest.bindings.map((binding) => formatResourceKey(binding.target)));
  return [...new Set([...old.keys(), ...fresh.keys()])].sort(compareCodeUnits).flatMap((key): LockChange[] => {
    const [from, to] = [old.get(key), fresh.get(key)];
    if (from?.version === to?.version) return [];
    const change = !from ? "added" : !to ? "removed" : semver.gt(to.version, from.version) ? "upgraded" : "downgraded";
    return [{ resource: resourceOf((to ?? from)!), change, ...(from ? { from: from.version } : {}), ...(to ? { to: to.version } : {}), direct: direct.has(key) }];
  });
}

export function draftDiagnostics(domain: Domain, selected: readonly (number | null)[], before: ProjectLock | null): Diagnostic[] {
  const found = [...domain.diagnostics];
  const features = enabledFeatures(domain.manifest.bindings);
  const locked = new Map<string, LockedInstance>((before?.instances ?? []).map((instance) => [formatResourceKey(instance), instance]));
  domain.packages.forEach(({ key, resource, candidates }, index) => {
    const position = selected[index];
    if (position === null) return;
    const { version, manifest, lifecycle } = candidates[position];
    const old = locked.get(key);
    const reason = domain.unusable.get(key);
    if (old && old.version !== version && reason) found.push({ code: "lockedReleaseReplaced", resource, version: old.version, detail: reason });
    if (lifecycle !== "published") found.push({ code: "releaseNotCurrent", resource, version, detail: lifecycle });
    const optional = manifest.dependencies.filter((spec) => spec.type === "optional");
    for (const feature of [...(features.get(key) ?? [])].sort(compareCodeUnits)) {
      if (!optional.some((spec) => spec.feature === feature)) found.push({ code: "featureNotProvided", resource, version, detail: feature });
    }
    if (optional.some((spec) => spec.feature === undefined)) found.push({ code: "optionalWithoutFeature", resource, version });
  });
  return found;
}

export function explain(domain: Domain, answer: Extract<SolverAnswer, { status: "unsolvable" }>): Explanation {
  const { packages } = domain;
  const versions = (index: number, positions: readonly number[]) => positions.map((position) => packages[index].candidates[position].version).sort(semver.rcompare);
  const ranges = new RangeCache();
  const matching = (index: number, range: string, only?: string) =>
    packages[index].known.filter((version) => (only === undefined || version === only) && ranges.matches(version, range)).sort(semver.rcompare);
  const roots = answer.core.roots.map((id) => domain.roots[id]);
  const edges = answer.core.edges.map((id) => domain.edges[id]);
  const exclusions = answer.core.exclusions.map((id) => domain.exclusions[id]);

  // Tell the story outwards from the roots.
  const facts: ExplainedFact[] = [];
  const seen = new Set<number>();
  for (let layer = roots.map((root) => root.target); layer.length > 0;) {
    const fresh = [...new Set(layer)].filter((index) => !seen.has(index)).sort((a, b) => a - b);
    layer = [];
    for (const index of fresh) {
      seen.add(index);
      for (const { owner, candidates, rule, reason } of exclusions.filter((fact) => fact.owner === index)) {
        facts.push({ type: "excluded", owner: packages[owner].resource, versions: versions(owner, candidates), rule, reason });
      }
      for (const { owner, candidates, target, spec } of edges.filter((fact) => fact.owner === index)) {
        facts.push({
          type: spec.type, owner: packages[owner].resource, versions: versions(owner, candidates), target: packages[target].resource, range: spec.range,
          ...(spec.feature === undefined ? {} : { feature: spec.feature }), matching: matching(target, spec.range),
        });
        layer.push(target);
      }
    }
  }
  return {
    blockedBy: answer.blockedBy,
    roots: roots.map(({ binding, target, pinnedTo }) => ({
      bindingId: binding.bindingId, target: packages[target].resource, range: binding.range,
      ...(binding.features.length === 0 ? {} : { features: [...binding.features].sort(compareCodeUnits) }), ...(pinnedTo === undefined ? {} : { pinnedTo }), matching: matching(target, binding.range, pinnedTo),
    })),
    facts,
    ...(answer.cycle ? { cycle: answer.cycle.map(([index, position]) => ({ resource: packages[index].resource, version: packages[index].candidates[position].version })) } : {}),
    minimal: answer.core.minimal,
  };
}

/** The explanation as sentences, for logs and a first display. */
export function describeExplanation({ roots, facts, cycle }: Explanation): string[] {
  const list = (versions: readonly string[]) => (versions.length === 0 ? "nothing" : versions.join(", "));
  return [
    ...roots.map(({ bindingId, target, range, pinnedTo, matching }) =>
      `The project needs ${formatResourceKey(target)} ${range}${pinnedTo === undefined ? "" : `, pinned to ${pinnedTo}`} (${bindingId}), which matches ${list(matching)}.`),
    ...facts.map((fact) => {
      const owner = `${formatResourceKey(fact.owner)} ${list(fact.versions)}`;
      if (fact.type === "excluded") return `${owner} cannot be used: ${fact.reason}.`;
      const feature = fact.feature === undefined ? "" : ` for its feature ${fact.feature}`;
      return `${owner} ${fact.type === "conflict" ? "excludes" : "needs"} ${formatResourceKey(fact.target)} ${fact.range}${feature}, which matches ${list(fact.matching)}.`;
    }),
    ...(cycle ? [`These need each other: ${[...cycle, cycle[0]].map(({ resource, version }) => `${formatResourceKey(resource)} ${version}`).join(" → ")}.`] : []),
  ];
}
