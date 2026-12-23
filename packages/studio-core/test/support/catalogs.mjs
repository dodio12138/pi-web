// Short descriptions of catalogs and projects, turned into full requests with
// real digests, and random ones. Names become fixed IDs.
import { createHash } from "node:crypto";
import { lockDigestInput, lockInstanceId, revisionDigest } from "../../src/index.ts";
import { RESOLVER_VERSION, manifestInputDigest } from "../../src/resolver/index.ts";

const uuid = (text) => {
  const hex = createHash("sha256").update(text).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
};
const id = (prefix, name) => `${prefix}_${uuid(`${prefix} ${name}`)}`;

/** `name`, or `library:name` for another library than `main`. */
export const key = (name) => {
  const [library, resource] = name.includes(":") ? name.split(":") : ["main", name];
  return { libraryId: id("lib", library), resourceId: id("res", resource) };
};
export const keyText = (name) => `${key(name).libraryId}/${key(name).resourceId}`;
export const bindingId = (name) => id("bind", name);
const libraryOf = (name) => (name.includes(":") ? name.split(":")[0] : "main");
export const sourceId = (library) => id("src", library);

const constraints = (type, table = {}) => Object.entries(table).flatMap(([name, ranges]) => [ranges].flat().map((entry) => {
  const [range, feature] = entry.split(" #");
  return { target: key(name), range, type, ...(feature ? { feature } : {}) };
}));

/**
 * `releases`: `{ "a@1.0.0": { requires: { b: "^1.0.0" }, optional: { c: "^1.0.0 #feature" }, conflicts: { d: "*" }, … } }`.
 * A list of ranges states several constraints on one resource.
 */
export function release(name, spec = {}) {
  const at = name.lastIndexOf("@");
  const [resource, version] = [name.slice(0, at), name.slice(at + 1)];
  const { lifecycle = "published", environment, permissions = [], license = "declared", critical = [], extensions } = spec;
  const manifest = {
    schemaVersion: 1,
    identity: { ...key(resource), slug: resource.replace(":", "-") },
    kind: "skill",
    version,
    metadata: { name: spec.title ?? resource, description: "", tags: [] },
    entrypoints: { skill: "SKILL.md" },
    treeDigest: `sha256:${"0".repeat(64)}`,
    dependencies: [...constraints("required", spec.requires), ...constraints("optional", spec.optional), ...constraints("conflict", spec.conflicts)],
    ...(environment ? { environment } : {}),
    permissionsRequested: permissions,
    license: { status: license },
    ...(critical.length > 0 || extensions ? { extensions: { ...extensions, ...Object.fromEntries(critical.map((extension) => [extension, { critical: true }])) } } : {}),
  };
  return { sourceId: sourceId(libraryOf(resource)), revisionDigest: revisionDigest(manifest), lifecycle, manifest };
}

export const POLICY = { allowedPermissions: ["project.read"], unknownLicense: "allow", supportedExtensions: ["org.example.known"] };

export function snapshot(releases, { policy = {}, incomplete = {}, sources = [] } = {}) {
  const list = Object.entries(releases).map(([name, spec]) => release(name, spec));
  const libraries = new Set(["main", ...Object.keys(releases).map(libraryOf), ...sources]);
  return {
    sources: [...libraries].map((library) => ({
      sourceId: sourceId(library), libraryId: key(`${library}:x`).libraryId, generation: 1, complete: !(library in incomplete),
      ...(incomplete[library] ? { incompleteReason: incomplete[library] } : {}),
    })),
    releases: list,
    policy: { ...POLICY, ...policy },
  };
}

/** `bindings`: `{ a: "^1.0.0" }`, or `{ any: { target: "a", range, features, updateMode } }`. */
export function project(bindings, environment = {}, name = "project") {
  return {
    schemaVersion: 1,
    projectId: id("prj", name),
    studioId: id("studio", "studio"),
    name,
    bindings: Object.entries(bindings).map(([binding, spec]) => {
      const { target = binding, range, features = [], updateMode = "manual" } = typeof spec === "string" ? { range: spec } : spec;
      return { bindingId: bindingId(binding), target: key(target), range, features, updateMode, mount: { mode: "agent-only" } };
    }),
    environment,
    policyRef: "default-project",
    runtimeProfileRef: "pi-local",
  };
}

export function request(catalog, manifest, { lock = null, mode = "install", bindings, ...more } = {}) {
  return { schemaVersion: 1, snapshot: catalog, manifest, lock, mode: { type: mode, ...(bindings ? { bindings: bindings.map(bindingId) } : {}) }, ...more };
}

/** The lock that holds exactly these versions, built from the releases without the resolver. */
export function lockOf(catalog, manifest, chosen) {
  const sameKey = (a, b) => a.libraryId === b.libraryId && a.resourceId === b.resourceId;
  const instances = Object.entries(chosen).map(([name, version]) => {
    const found = catalog.releases.find((entry) => sameKey(entry.manifest.identity, key(name)) && entry.manifest.version === version);
    const ref = { ...key(name), version, revisionDigest: found.revisionDigest };
    return { instanceId: lockInstanceId(ref, manifest.projectId), ...ref, dependencies: [], specs: found.manifest.dependencies };
  });
  const instanceOf = (target) => instances.find((instance) => sameKey(instance, target));
  for (const instance of instances) {
    const features = manifest.bindings.filter((binding) => sameKey(binding.target, instance)).flatMap((binding) => binding.features);
    for (const { target, type, range, feature } of instance.specs) {
      if (type === "conflict" || (type === "optional" && !features.includes(feature))) continue;
      instance.dependencies.push({ targetInstanceId: instanceOf(target).instanceId, range, type, ...(feature ? { feature } : {}) });
    }
    delete instance.specs;
  }
  return lockDigestInput({
    schemaVersion: 1,
    projectId: manifest.projectId,
    inputDigest: manifestInputDigest(manifest),
    resolverVersion: RESOLVER_VERSION,
    resolutionEnvironment: manifest.environment,
    instances,
    roots: manifest.bindings.map((binding) => ({ bindingId: binding.bindingId, instanceId: instanceOf(binding.target).instanceId })),
  });
}

/** `{ a: "1.0.0", … }` of a lock, by the names given. */
export function versions(lock, names) {
  const found = new Map(lock.instances.map((instance) => [`${instance.libraryId}/${instance.resourceId}`, instance.version]));
  const result = Object.fromEntries(names.filter((name) => found.has(keyText(name))).map((name) => [name, found.get(keyText(name))]));
  if (Object.keys(result).length !== found.size) throw new Error("the lock holds a resource that was not named");
  return result;
}

export function shuffled(random, items) {
  const copy = [...items];
  for (let index = copy.length - 1; index > 0; index--) {
    const other = random.below(index + 1);
    [copy[index], copy[other]] = [copy[other], copy[index]];
  }
  return copy;
}

/** The same request with every list whose order means nothing in another order, and every object's keys too. */
export function reorder(random, value) {
  if (Array.isArray(value)) return shuffled(random, value.map((item) => reorder(random, item)));
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(shuffled(random, Object.entries(value)).map(([name, item]) => [name, reorder(random, item)]));
}

const VERSIONS = ["1.0.0", "1.1.0", "1.2.0-beta.1", "2.0.0-rc.1", "2.0.0", "2.1.0"];
const RANGES = ["*", "^1.0.0", "~1.1.0", ">=1.1.0", "^2.0.0", "<2.0.0", ">=1.2.0-beta.1 <3.0.0", "^2.0.0-rc.0", "1.0.0 || 2.1.0", "1.1.0", ">2.1.0"];
const FEATURES = ["f", "g"];

/** A small catalog and project. Loose and tight ones both occur. */
export function randomScenario(random) {
  const chance = (percent) => random.below(100) < percent;
  const names = ["a", "b", "c", "d", "other:a"].slice(0, 2 + random.below(4));
  const density = 20 + random.below(60);
  const range = () => (chance(35) ? "*" : random.pick(RANGES));
  const table = (percent, suffix = () => "") => Object.fromEntries(names.filter(() => chance(percent)).map((name) => [name, `${range()}${suffix()}`]));
  const releases = {};
  for (const name of names) {
    for (const version of VERSIONS) {
      if (!chance(55)) continue;
      releases[`${name}@${version}`] = {
        requires: table(density / 3),
        ...(chance(30) ? { optional: table(40, () => (chance(80) ? ` #${random.pick(FEATURES)}` : "")) } : {}),
        ...(chance(20) ? { conflicts: table(35) } : {}),
        ...(chance(15) ? { lifecycle: random.pick(["deprecated", "yanked", "archived", "revoked"]) } : {}),
        ...(chance(10) ? { environment: random.pick([{ godot: ">=4.3.0 <5.0.0" }, { platform: ["linux", "macos"] }, { platform: "windows" }, { missing: "x" }]) } : {}),
        ...(chance(8) ? { permissions: [random.pick(["project.read", "git.push", "future.power"])] } : {}),
        ...(chance(5) ? { license: "unknown" } : {}),
        ...(chance(5) ? { critical: [random.pick(["org.example.known", "org.example.unknown"])] } : {}),
      };
    }
  }
  const bindings = {};
  for (let index = 0; index < 1 + random.below(3); index++) {
    bindings[`root${index}`] = { target: random.pick(names), range: chance(60) ? "*" : range(), features: FEATURES.filter(() => chance(30)), updateMode: chance(25) ? "pinned" : "manual" };
  }
  const environment = { godot: random.pick(["4.4.1", "5.0.0", "custom"]), platform: random.pick(["linux", "windows"]) };
  return { names, releases, bindings, environment, policy: chance(20) ? { unknownLicense: "deny" } : {} };
}

/** What may happen to a project between two resolutions: releases appear and change state, requests change. */
export function laterScenario(random, scenario) {
  const chance = (percent) => random.below(100) < percent;
  const later = structuredClone(scenario);
  for (const spec of Object.values(later.releases)) if (chance(15)) spec.lifecycle = random.pick(["published", "deprecated", "yanked", "archived", "revoked"]);
  const more = randomScenario(random);
  for (const [name, spec] of Object.entries(more.releases)) if (!(name in later.releases) && chance(40)) later.releases[name] = spec;
  for (const binding of Object.values(later.bindings)) {
    if (chance(15)) binding.range = random.pick(RANGES);
    if (chance(15)) binding.features = FEATURES.filter(() => chance(50));
  }
  if (chance(25)) later.bindings.added = { target: random.pick(later.names), range: "*", features: [], updateMode: "manual" };
  return later;
}

export const requestOf = ({ releases, bindings, environment, policy }, options) => request(snapshot(releases, { policy, sources: ["other"] }), project(bindings, environment), options);
