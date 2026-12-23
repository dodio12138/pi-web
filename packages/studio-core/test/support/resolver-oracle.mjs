// The answer by trying everything: every closure the bindings allow is listed,
// checked rule by rule and compared by the documented order. Shares no code
// with src/resolver/. Only for small catalogs.
import semver from "semver";
import { PERMISSIONS } from "../../src/index.ts";

const text = ({ libraryId, resourceId }) => `${libraryId}/${resourceId}`;
const byText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const STATE_ORDER = ["published", "deprecated", "yanked", "archived", "revoked"];

function describe({ snapshot, manifest, lock }) {
  const locked = new Map((lock?.instances ?? []).map((instance) => [text(instance), instance]));
  const resources = new Map();
  for (const { manifest: release, lifecycle } of snapshot.releases) {
    const name = text(release.identity);
    if (!resources.has(name)) resources.set(name, []);
    const blocks = new Set();
    for (const [variable, wanted] of Object.entries(release.environment ?? {})) {
      const value = manifest.environment[variable];
      const ok = value !== undefined && [wanted].flat().some((choice) => choice === value || (semver.valid(value) && semver.satisfies(value, choice)));
      if (!ok) blocks.add("environment");
    }
    if (lifecycle === "revoked" || (["yanked", "archived"].includes(lifecycle) && locked.get(name)?.version !== release.version)) blocks.add("policy");
    if (release.permissionsRequested.some((permission) => !PERMISSIONS.includes(permission) || !snapshot.policy.allowedPermissions.includes(permission))) blocks.add("policy");
    if (release.license.status === "unknown" && snapshot.policy.unknownLicense === "deny") blocks.add("policy");
    if (Object.entries(release.extensions ?? {}).some(([extension, value]) => value.critical && !snapshot.policy.supportedExtensions.includes(extension))) blocks.add("capability");
    resources.get(name).push({ version: release.version, release, lifecycle, blocks });
  }
  const rank = ({ version, lifecycle }) => [["yanked", "archived"].includes(lifecycle) ? 2 : STATE_ORDER.indexOf(lifecycle), semver.prerelease(version) ? 1 : 0];
  for (const list of resources.values()) {
    list.sort((a, b) => rank(a)[0] - rank(b)[0] || rank(a)[1] - rank(b)[1] || semver.rcompare(a.version, b.version));
  }
  return { resources, locked };
}

const pinOf = (lock, binding) => {
  if (binding.updateMode !== "pinned" || !lock) return undefined;
  const root = lock.roots.find((entry) => entry.bindingId === binding.bindingId);
  const instance = root && lock.instances.find((entry) => entry.instanceId === root.instanceId);
  return instance && text(instance) === text(binding.target) && semver.satisfies(instance.version, binding.range) ? instance.version : undefined;
};

/** Constraints of one chosen release that count, given the bindings. */
function constraintsOf(name, { release }, bindings) {
  const features = new Set(bindings.filter((binding) => text(binding.target) === name).flatMap((binding) => binding.features));
  return release.dependencies.filter((spec) => spec.type !== "optional" || features.has(spec.feature));
}

function isCyclic(chosen, bindings) {
  const visiting = new Set();
  const done = new Set();
  const visit = (name) => {
    if (done.has(name)) return false;
    if (visiting.has(name)) return true;
    visiting.add(name);
    const cyclic = constraintsOf(name, chosen.get(name), bindings).some((spec) => spec.type !== "conflict" && visit(text(spec.target)));
    visiting.delete(name);
    done.add(name);
    return cyclic;
  };
  return [...chosen.keys()].some(visit);
}

/** Every closure for `bindings` that keeps all rules but the `relaxed` ones. `facts` limits which constraints count. */
export function allSolutions(request, { bindings = request.manifest.bindings, relaxed = [], described = describe(request), counts = () => true, blocked } = {}) {
  const found = [];
  const isBlocked = blocked ?? ((_, entry) => [...entry.blocks].some((block) => !relaxed.includes(block)));
  const extend = (chosen) => {
    const needs = bindings.map((binding) => ({ name: text(binding.target), range: binding.range, pin: pinOf(request.lock, binding) }));
    for (const [name, entry] of chosen) {
      for (const spec of constraintsOf(name, entry, bindings)) if (counts(name, entry, spec)) needs.push({ name: text(spec.target), range: spec.range, isConflict: spec.type === "conflict" });
    }
    for (const { name, range, pin, isConflict } of needs) {
      const entry = chosen.get(name);
      if (entry && semver.satisfies(entry.version, range) === Boolean(isConflict)) return;
      if (entry && pin && entry.version !== pin) return;
    }
    const next = needs.find(({ name, isConflict }) => !isConflict && !chosen.has(name));
    if (next) {
      for (const entry of described.resources.get(next.name) ?? []) if (!isBlocked(next.name, entry)) extend(new Map([...chosen, [next.name, entry]]));
    } else if (relaxed.includes("cycle") || !isCyclic(chosen, bindings)) found.push(chosen);
  };
  extend(new Map());
  return found;
}

function best(request, solutions, { resources }) {
  let left = solutions;
  const { mode, lock, manifest } = request;
  const improve = (name) => {
    const rank = (chosen) => resources.get(name).indexOf(chosen.get(name));
    const top = Math.min(...left.map(rank));
    left = left.filter((chosen) => rank(chosen) === top);
  };
  const updated = mode.type === "update" ? manifest.bindings.filter((binding) => mode.bindings.includes(binding.bindingId)).map((binding) => text(binding.target)) : [];
  for (const name of [...new Set(updated)].sort(byText)) improve(name);
  if (lock && mode.type !== "updateAll") {
    let layer = lock.roots.map((root) => root.instanceId);
    const seen = new Set();
    while (layer.length > 0) {
      const instances = lock.instances.filter((instance) => layer.includes(instance.instanceId) && !seen.has(instance.instanceId)).sort((a, b) => byText(text(a), text(b)));
      for (const instance of instances) {
        seen.add(instance.instanceId);
        const name = text(instance);
        const entry = resources.get(name)?.find(({ version }) => version === instance.version);
        if (updated.includes(name) || !entry || entry.blocks.size > 0) continue;
        const kept = left.filter((chosen) => !chosen.has(name) || chosen.get(name).version === instance.version);
        if (kept.length > 0) left = kept;
      }
      layer = instances.flatMap((instance) => instance.dependencies.map((edge) => edge.targetInstanceId));
    }
  }
  const settled = new Set();
  let layer = manifest.bindings.map((binding) => text(binding.target));
  while (layer.length > 0) {
    const names = [...new Set(layer)].filter((name) => !settled.has(name)).sort(byText);
    for (const name of names) {
      improve(name);
      settled.add(name);
    }
    layer = names.flatMap((name) => constraintsOf(name, left[0].get(name), manifest.bindings).filter((spec) => spec.type !== "conflict").map((spec) => text(spec.target)));
  }
  if (left.length !== 1) throw new Error("the order must leave one solution");
  return left[0];
}

const RULES = ["cycle", "environment", "policy", "capability"];
const SUBSETS = Array.from({ length: 15 }, (_, index) => RULES.filter((_rule, bit) => (index + 1) & (1 << bit)))
  .sort((a, b) => a.length - b.length || byText(a.map((rule) => RULES.indexOf(rule)).join(), b.map((rule) => RULES.indexOf(rule)).join()));

/** `{ versions }` for a solvable request, `{ blockedBy }` for any other. Expects a complete catalog. */
export function oracle(original) {
  const request = original.mode.type === "remove"
    ? { ...original, manifest: { ...original.manifest, bindings: original.manifest.bindings.filter((binding) => !original.mode.bindings.includes(binding.bindingId)) } }
    : original;
  const described = describe(request);
  const solutions = allSolutions(request, { described });
  if (solutions.length > 0) {
    const chosen = best(request, solutions, described);
    return { request, count: solutions.length, versions: Object.fromEntries([...chosen].map(([name, { version }]) => [name, version]).sort(([a], [b]) => byText(a, b))) };
  }
  return { request, blockedBy: SUBSETS.find((relaxed) => allSolutions(request, { described, relaxed }).length > 0) ?? [] };
}

/**
 * Whether an explanation tells the truth: its members together are impossible,
 * and without any one of them the others are not.
 */
export function explanationProblems(request, { roots, facts, blockedBy, cycle, minimal }) {
  const problems = [];
  if (!minimal) return ["not minimal"];
  const bindingsOf = (list) => request.manifest.bindings.filter((binding) => list.some((root) => root.bindingId === binding.bindingId));
  const described = describe(request);
  if (cycle) {
    if (allSolutions(request, { bindings: bindingsOf(roots), described }).length > 0) problems.push("the named roots have a solution");
    for (const root of roots) if (allSolutions(request, { bindings: bindingsOf(roots.filter((other) => other !== root)), described }).length === 0) problems.push(`root ${root.range} is not needed`);
    cycle.forEach(({ resource, version }, index) => {
      const entry = described.resources.get(text(resource)).find((candidate) => candidate.version === version);
      const next = cycle[(index + 1) % cycle.length];
      const leads = constraintsOf(text(resource), entry, request.manifest.bindings).some((spec) => spec.type !== "conflict" && text(spec.target) === text(next.resource) && semver.satisfies(next.version, spec.range));
      if (!leads) problems.push(`${version} does not lead on`);
    });
    return problems;
  }
  const solvable = (someRoots, someFacts) => allSolutions(request, {
    bindings: bindingsOf(someRoots), described, relaxed: ["cycle"],
    counts: (name, entry, spec) => someFacts.some((fact) => fact.type === spec.type && text(fact.owner) === name && fact.versions.includes(entry.version)
      && text(fact.target) === text(spec.target) && fact.range === spec.range && fact.feature === spec.feature),
    blocked: (name, entry) => someFacts.some((fact) => fact.type === "excluded" && text(fact.owner) === name && fact.versions.includes(entry.version)),
  }).length > 0;
  if (solvable(roots, facts)) problems.push("what is named does not contradict itself");
  for (const root of roots) {
    if (!solvable(roots.filter((other) => other !== root), facts)) problems.push(`root ${root.range} is not needed`);
    // Stronger: with every constraint of the project in place, the other named roots go together.
    const others = bindingsOf(roots.filter((other) => other !== root));
    if (allSolutions(request, { bindings: others, described, relaxed: blockedBy.length === 0 ? RULES : ["cycle"] }).length === 0) problems.push(`the other roots fail without ${root.range}`);
  }
  for (const fact of facts) if (!solvable(roots, facts.filter((other) => other !== fact))) problems.push(`${fact.type} fact is not needed`);
  for (const { target, range, matching, pinnedTo } of [...roots, ...facts.filter((entry) => entry.type !== "excluded")]) {
    const expected = (described.resources.get(text(target)) ?? []).map(({ version }) => version).filter((version) => semver.satisfies(version, range) && (!pinnedTo || version === pinnedTo));
    if (expected.sort(semver.rcompare).join() !== matching.join()) problems.push(`${range} matches ${expected.join()}`);
  }
  if (blockedBy.length > 0 && !facts.some((fact) => fact.type === "excluded" && blockedBy.includes(fact.rule))) problems.push("no blocking rule is named");
  return problems;
}
