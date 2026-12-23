// Whether a lock is a complete, self-consistent closure. This checks a given
// lock; choosing versions is the resolver's work.

import semver from "semver";
import { canonicalize } from "#protocol/canonical.ts";
import { lockInstanceId } from "#protocol/digest.ts";
import { MAX_ISSUES, StudioError, type Issue } from "#protocol/errors.ts";
import { formatResourceKey } from "#protocol/ids.ts";
import type { LockedInstance, ProjectLock, ProjectManifest } from "#protocol/project.ts";

/** Every way the closure is broken; with `manifest`, also how it fails to answer the project's bindings. */
export function lockIssues(lock: ProjectLock, manifest?: ProjectManifest): Issue[] {
  const issues: Issue[] = [];
  const report = (pointer: string, rule: string) => { issues.push({ pointer, rule }); };
  const byId = new Map<string, LockedInstance>();
  const resources = new Set<string>();

  lock.instances.forEach((instance, index) => {
    const pointer = `/instances/${index}`;
    if (byId.has(instance.instanceId)) report(pointer, "lock.duplicateInstance");
    else byId.set(instance.instanceId, instance);
    if (instance.instanceId !== lockInstanceId(instance, lock.projectId)) report(`${pointer}/instanceId`, "lock.instanceIdMismatch");
    const key = formatResourceKey(instance);
    if (resources.has(key)) report(pointer, "lock.duplicateResource");
    resources.add(key);
  });

  lock.instances.forEach((instance, index) => {
    const edges = new Set<string>();
    instance.dependencies.forEach((edge, edgeIndex) => {
      const pointer = `/instances/${index}/dependencies/${edgeIndex}`;
      const key = canonicalize(edge);
      if (edges.has(key)) report(pointer, "lock.duplicateEdge");
      edges.add(key);
      const target = byId.get(edge.targetInstanceId);
      if (!target) report(pointer, "lock.danglingEdge");
      else if (!semver.satisfies(target.version, edge.range)) report(pointer, "lock.versionOutsideRange");
    });
  });

  const roots = new Set<string>();
  lock.roots.forEach((root, index) => {
    const pointer = `/roots/${index}`;
    if (roots.has(root.bindingId)) report(pointer, "lock.duplicateRoot");
    roots.add(root.bindingId);
    if (!byId.has(root.instanceId)) report(pointer, "lock.missingRoot");
  });

  const reachable = new Set<string>();
  const pending = lock.roots.map((root) => root.instanceId as string);
  for (let id = pending.pop(); id !== undefined; id = pending.pop()) {
    if (reachable.has(id)) continue;
    reachable.add(id);
    for (const edge of byId.get(id)?.dependencies ?? []) pending.push(edge.targetInstanceId);
  }
  lock.instances.forEach((instance, index) => {
    if (!reachable.has(instance.instanceId)) report(`/instances/${index}`, "lock.unreachableInstance");
  });

  if (manifest) checkBindings(lock, manifest, byId, report);
  return issues;
}

function checkBindings(
  lock: ProjectLock,
  manifest: ProjectManifest,
  byId: ReadonlyMap<string, LockedInstance>,
  report: (pointer: string, rule: string) => void,
): void {
  if (lock.projectId !== manifest.projectId) report("/projectId", "lock.otherProject");
  const bindings = new Map(manifest.bindings.map((binding) => [binding.bindingId as string, binding]));
  const rooted = new Set(lock.roots.map((root) => root.bindingId as string));
  if (manifest.bindings.some((binding) => !rooted.has(binding.bindingId))) report("/roots", "lock.bindingWithoutRoot");
  lock.roots.forEach((root, index) => {
    const pointer = `/roots/${index}`;
    const binding = bindings.get(root.bindingId);
    const instance = byId.get(root.instanceId);
    if (!binding) report(pointer, "lock.unknownBinding");
    else if (instance && formatResourceKey(instance) !== formatResourceKey(binding.target)) report(pointer, "lock.rootOfOtherResource");
    else if (instance && !semver.satisfies(instance.version, binding.range)) report(pointer, "lock.versionOutsideRange");
  });
}

/** Throws PLAN_INVALID for a broken closure and UNSUPPORTED_CAPABILITY for a sound but cyclic one. */
export function assertLockClosure(lock: ProjectLock, manifest?: ProjectManifest): void {
  const issues = lockIssues(lock, manifest);
  if (issues.length > 0) throw new StudioError("PLAN_INVALID", { issues: issues.slice(0, MAX_ISSUES) });
  if (hasCycle(lock)) throw new StudioError("UNSUPPORTED_CAPABILITY", { capability: "dependency.cycle" });
}

/** Removes instances nothing depends on until none are left; what remains is on or behind a cycle. */
function hasCycle(lock: ProjectLock): boolean {
  const dependents = new Map<string, number>(lock.instances.map((instance) => [instance.instanceId, 0]));
  const byId = new Map<string, LockedInstance>(lock.instances.map((instance) => [instance.instanceId, instance]));
  for (const instance of lock.instances) {
    for (const edge of instance.dependencies) dependents.set(edge.targetInstanceId, (dependents.get(edge.targetInstanceId) ?? 0) + 1);
  }
  const free = [...dependents].filter(([, count]) => count === 0).map(([id]) => id);
  let removed = 0;
  for (let id = free.pop(); id !== undefined; id = free.pop()) {
    removed++;
    for (const edge of byId.get(id)?.dependencies ?? []) {
      const left = (dependents.get(edge.targetInstanceId) ?? 0) - 1;
      dependents.set(edge.targetInstanceId, left);
      if (left === 0) free.push(edge.targetInstanceId);
    }
  }
  return removed < lock.instances.length;
}
