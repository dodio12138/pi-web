// Inputs of a project's plan, made from short descriptions: no disk, no solver.
import { blobDigest, createTreeManifest, lockDigestInput, lockInstanceId } from "../../src/index.ts";
import { planOf, wantedOf } from "../../src/project/plan.ts";
import { bindingId, key, project, release } from "./catalogs.mjs";

export const digest = (text) => blobDigest(Buffer.from(text));
/** `"text"`, or `["text", true]` for an executable one, as what counts of a file. */
export const stateOf = (content) => {
  const [text, executable] = [content].flat();
  return { digest: digest(text), executable: executable ?? false };
};
export const fileOf = (content) => (content === null ? { type: "missing" } : content?.rule ? { type: "other", ...content } : { type: "file", ...stateOf(content) });

const MOUNTS = { asset: "managed-asset", template: "seed", skill: "agent-only" };
/** The mount of a binding: by its kind, and with `at`, its directory. */
const mountOf = ({ kind = "skill", mode = MOUNTS[kind], at }) => ({ mode, ...(at === undefined ? {} : { path: at }) });

/** A release `{ kind, version, files, requires, slug }`; `files` is path → text, `[text, isExecutable]`, or null for an empty directory. */
function releaseOf(name, { kind = "skill", version = "1.0.0", files = {}, slug = name }) {
  const tree = createTreeManifest(Object.entries(files).map(([path, content]) => (content === null ? { type: "directory", path } : {
    type: "file", path, blobDigest: stateOf(content).digest, sizeBytes: Buffer.byteLength([content].flat()[0]), executable: stateOf(content).executable,
  })));
  const { revisionDigest, manifest } = release(`${name}@${version}`);
  return { name, revisionDigest, manifest: { ...manifest, kind, identity: { ...manifest.identity, slug } }, tree };
}

/** The lock of these resources, all of them roots but those with `isDependency`, which each root needs. */
export function lockOf(manifest, resources) {
  const instances = Object.entries(resources).map(([name, spec]) => {
    const ref = { ...key(name), version: spec.version ?? "1.0.0", revisionDigest: spec.revisionDigest ?? releaseOf(name, spec).revisionDigest };
    return { name, spec, instance: { instanceId: lockInstanceId(ref, manifest.projectId), ...ref, dependencies: [] } };
  });
  const needed = instances.filter(({ spec }) => spec.isDependency);
  for (const { spec, instance } of instances) if (!spec.isDependency) instance.dependencies = needed.map(({ instance: { instanceId } }) => ({ targetInstanceId: instanceId, range: "*", type: "required" }));
  return lockDigestInput({
    schemaVersion: 1, projectId: manifest.projectId, inputDigest: digest("input"), resolverVersion: "0.1.0", resolutionEnvironment: {}, instances: instances.map(({ instance }) => instance),
    roots: instances.flatMap(({ name, spec, instance }) => (spec.isDependency ? [] : (spec.bindings ?? [name]).map((binding) => ({ bindingId: bindingId(binding), instanceId: instance.instanceId })))),
  });
}

/**
 * Everything that a plan is made from. `resources`: name → a release and how it
 * is bound: `at` is its mount. `before`: the same for the lock that is there, or null.
 * `choices` are handed on. `receipts`: path → `[content, name of the binding, "managed" or "owned", mount path]`.
 */
export function planInput({ resources, before = null, receipts = null, generation = null, choices, yaml = "project.yaml" }) {
  const manifest = project(Object.fromEntries(Object.entries(resources).flatMap(([name, spec]) => (spec.isDependency ? [] : (spec.bindings ?? [name]).map((binding) => [binding, { target: name, range: "*" }])))));
  for (const [name, spec] of Object.entries(resources)) {
    for (const [index, binding] of (spec.bindings ?? [name]).entries()) {
      const found = manifest.bindings.find((known) => known.bindingId === bindingId(binding));
      if (found) found.mount = mountOf({ ...spec, ...[spec.mounts?.[index] ?? {}].flat()[0] });
    }
  }
  const lock = lockOf(manifest, resources);
  const releases = new Map(Object.entries(resources).map(([name, spec]) => {
    const { manifest: content, tree } = releaseOf(name, spec);
    return [lock.instances.find(({ resourceId }) => resourceId === key(name).resourceId).instanceId, { manifest: content, tree }];
  }));
  return {
    manifest, manifestDigest: digest(yaml), policy: { allowedPermissions: [], unknownLicense: "allow", supportedExtensions: [] }, before: before && lockOf(manifest, before), lock, releases, generation, choices,
    projection: receipts && {
      lockDigest: digest("lock"),
      receipts: Object.entries(receipts).map(([path, [content, binding, ownership = "managed", mountPath = path.includes("/") ? path.split("/")[0] : null]]) => ({ path, bindingId: bindingId(binding), instanceId: digest("instance"), ...stateOf(content), ownership, mountPath })),
    },
  };
}

/** The plan for these files in the project: path → content, null for none, or `{ rule }` for something else. Those not named are not there. */
export function planFor(input, files = {}, state = "missing") {
  const wanted = wantedOf(input);
  const current = new Map(wanted.paths.map((path) => [path, fileOf(files[path] ?? null)]));
  return planOf(input, wanted, current, new Map(wanted.directories.map(({ directory }) => [directory, state])));
}
/** What a plan does, short enough to compare: path → its operation, or `takeOver`, or the rule of a conflict. */
export const outcomes = ({ operations, takenOver, conflicts }) => Object.fromEntries([
  ...operations.map(({ path, kind }) => [path, kind]), ...takenOver.map((path) => [path, "takeOver"]), ...conflicts.map(({ path, rule }) => [path, rule]),
].sort(([a], [b]) => (a < b ? -1 : 1)));
