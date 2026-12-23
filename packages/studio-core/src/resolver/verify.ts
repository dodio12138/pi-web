// Checks a lock against the snapshot and the manifest. Written apart from the
// solver on purpose: it shares the documents and digests with it, but none of
// the code that decides eligibility, matches ranges or walks dependencies, so
// a mistake there does not hide itself here.

import semver from "semver";
import { canonicalize } from "#protocol/canonical.ts";
import { revisionDigest } from "#protocol/digest.ts";
import { parseDocument } from "#protocol/document.ts";
import { MAX_ISSUES, StudioError, type Issue } from "#protocol/errors.ts";
import type { ResourceManifest } from "#protocol/manifest.ts";
import { lockIssues } from "#protocol/lock.ts";
import type { LockedInstance, ProjectLock, ProjectManifest } from "#protocol/project.ts";
import { PERMISSIONS } from "#protocol/scope.ts";
import { manifestInputDigest, parseSnapshotShape } from "#resolver/input.ts";
import type { CatalogSnapshot, SnapshotRelease } from "#resolver/types.ts";

/**
 * What an issue means for the caller, the gravest first:
 * `integrity` content differs from its digest; `identity` one version, two contents;
 * `stale` the manifest changed after the lock; `structure` the lock contradicts
 * itself or its inputs; `incomplete`, `missing` the snapshot does not hold the release,
 * because it was not read completely or although it was; `policy`, `capability`,
 * `environment` a rule forbids the release here; `cycle` a sound but cyclic closure.
 */
const KINDS = ["integrity", "identity", "stale", "structure", "incomplete", "missing", "policy", "capability", "environment", "cycle"] as const;
export type VerificationKind = (typeof KINDS)[number];
export interface VerificationIssue extends Issue { kind: VerificationKind; detail?: string }

export interface VerifyInput {
  snapshot: CatalogSnapshot;
  manifest: ProjectManifest;
  lock: ProjectLock;
  /** The project's lock so far: what pinned bindings must keep, and which withdrawn releases may stay. */
  previousLock?: ProjectLock | null;
}

const sameResource = (a: { libraryId: string; resourceId: string }, b: { libraryId: string; resourceId: string }) =>
  a.libraryId === b.libraryId && a.resourceId === b.resourceId;

/** Everything wrong with the lock; empty for a lock that may be used. Throws only for input that is not the expected document. */
export function verifyLock(input: VerifyInput): VerificationIssue[] {
  const snapshot = parseSnapshotShape(input.snapshot);
  const manifest = parseDocument("ProjectManifest", input.manifest);
  const lock = parseDocument("ProjectLock", input.lock);
  const previous = input.previousLock ? parseDocument("ProjectLock", input.previousLock) : null;

  const issues: VerificationIssue[] = lockIssues(lock, manifest).map((issue) => ({ ...issue, kind: "structure" }));
  const report = (kind: VerificationKind, pointer: string, rule: string, detail?: string) => { issues.push({ kind, pointer, rule, ...(detail === undefined ? {} : { detail }) }); };

  if (lock.inputDigest !== manifestInputDigest(manifest)) report("stale", "/inputDigest", "lock.manifestChanged");
  if (canonicalize(lock.resolutionEnvironment) !== canonicalize(manifest.environment)) report("structure", "/resolutionEnvironment", "lock.otherEnvironment");

  const contents = lock.instances.map((instance, index) => {
    const release = findRelease(snapshot, instance, `/instances/${index}`, report);
    if (release) checkUse(release, instance, `/instances/${index}`, manifest, snapshot, previous, report);
    return release;
  });
  lock.instances.forEach((instance, index) => {
    const release = contents[index];
    if (release) checkConstraints(release.manifest, instance, `/instances/${index}`, lock, manifest, report);
  });
  checkPins(lock, manifest, previous, report);
  const loop = findLoop(lock);
  if (loop) report("cycle", "/instances", "lock.cycle", loop);
  return issues;
}

type Report = (kind: VerificationKind, pointer: string, rule: string, detail?: string) => void;
interface FoundRelease { manifest: ResourceManifest; states: Set<string> }

function findRelease(snapshot: CatalogSnapshot, instance: LockedInstance, pointer: string, report: Report): FoundRelease | null {
  const records: SnapshotRelease[] = [];
  for (const release of snapshot.releases) {
    const content = release.manifest as Partial<ResourceManifest> | null;
    if (content?.identity && sameResource(content.identity, instance) && content.version === instance.version) records.push(release);
  }
  if (records.length === 0) {
    const sources = snapshot.sources.filter((source) => source.libraryId === instance.libraryId);
    const wasRead = sources.length > 0 && sources.every((source) => source.complete);
    report(wasRead ? "missing" : "incomplete", pointer, wasRead ? "lock.releaseNotInCatalog" : "lock.releaseNotRead");
    return null;
  }
  for (const record of records) {
    if (revisionDigest(record.manifest) !== record.revisionDigest) {
      report("integrity", pointer, "snapshot.digestMismatch");
      return null;
    }
  }
  if (records.some((record) => record.revisionDigest !== instance.revisionDigest)) {
    report("identity", `${pointer}/revisionDigest`, "lock.otherRevision");
    return null;
  }
  return { manifest: records[0].manifest, states: new Set(records.map((record) => record.lifecycle)) };
}

/** Lifecycle, policy, licence, extensions and environment of one release. */
function checkUse(release: FoundRelease, instance: LockedInstance, pointer: string, project: ProjectManifest, snapshot: CatalogSnapshot, previous: ProjectLock | null, report: Report): void {
  const { manifest, states } = release;
  const wasLocked = previous?.instances.some((old) => sameResource(old, instance) && old.version === instance.version && old.revisionDigest === instance.revisionDigest) ?? false;
  if (states.has("revoked")) report("policy", pointer, "release.revoked");
  if (!wasLocked && (states.has("yanked") || states.has("archived"))) report("policy", pointer, "release.withdrawn");

  const permitted = new Set<string>(PERMISSIONS.filter((name) => (snapshot.policy.allowedPermissions as string[]).includes(name)));
  for (const wanted of manifest.permissionsRequested) if (!permitted.has(wanted)) report("policy", pointer, "release.permissionNotAllowed", wanted);
  if (snapshot.policy.unknownLicense !== "allow" && manifest.license.status !== "declared") report("policy", pointer, "release.unknownLicense");
  const supported = new Set(snapshot.policy.supportedExtensions);
  for (const name in manifest.extensions) {
    const value = manifest.extensions[name];
    if (typeof value === "object" && value !== null && "critical" in value && value.critical === true && !supported.has(name)) report("capability", pointer, "release.unsupportedExtension", `extension:${name}`);
  }
  const environment = new Map(Object.entries(project.environment));
  for (const [name, wanted] of Object.entries(manifest.environment ?? {})) {
    const value = environment.get(name);
    const choices = typeof wanted === "string" ? [wanted] : wanted;
    const isVersion = value !== undefined && semver.valid(value) !== null;
    if (!choices.some((choice) => choice === value || (isVersion && semver.satisfies(value, choice)))) report("environment", pointer, "release.environment", name);
  }
}

/** The instance has exactly the edges its manifest asks for, and no conflict is broken. */
function checkConstraints(manifest: ResourceManifest, instance: LockedInstance, pointer: string, lock: ProjectLock, project: ProjectManifest, report: Report): void {
  const switchedOn = project.bindings.filter((binding) => sameResource(binding.target, instance)).flatMap((binding) => binding.features as string[]);
  const owed = new Map<string, number>();
  const edgeName = (type: string, range: string, feature: string | undefined, target: string) => JSON.stringify([type, range, feature ?? null, target]);
  for (const spec of manifest.dependencies) {
    const target = lock.instances.find((other) => sameResource(other, spec.target));
    if (spec.type === "conflict") {
      if (target && semver.satisfies(target.version, spec.range)) report("structure", pointer, "lock.conflictBroken");
      continue;
    }
    if (spec.type === "optional" && (spec.feature === undefined || !switchedOn.includes(spec.feature))) continue;
    if (!target) report("structure", pointer, "lock.missingDependency");
    else if (!semver.satisfies(target.version, spec.range)) report("structure", pointer, "lock.dependencyOutsideRange");
    const name = edgeName(spec.type, spec.range, spec.feature, target?.instanceId ?? "");
    owed.set(name, (owed.get(name) ?? 0) + 1);
  }
  instance.dependencies.forEach((edge, index) => {
    const name = edgeName(edge.type, edge.range, edge.feature, edge.targetInstanceId);
    const left = owed.get(name) ?? 0;
    if (left === 0) report("structure", `${pointer}/dependencies/${index}`, "lock.unexpectedEdge");
    else owed.set(name, left - 1);
  });
  if ([...owed.values()].some((left) => left > 0)) report("structure", `${pointer}/dependencies`, "lock.missingEdge");
}

/** A pinned binding keeps its exact release for as long as its own request still admits it. */
function checkPins(lock: ProjectLock, project: ProjectManifest, previous: ProjectLock | null, report: Report): void {
  const rootOf = (of: ProjectLock, bindingId: string) => {
    const id = of.roots.find((root) => root.bindingId === bindingId)?.instanceId;
    return of.instances.find((instance) => instance.instanceId === id);
  };
  for (const binding of project.bindings) {
    if (binding.updateMode !== "pinned" || !previous) continue;
    const old = rootOf(previous, binding.bindingId);
    if (!old || !sameResource(old, binding.target) || !semver.satisfies(old.version, binding.range)) continue;
    const now = rootOf(lock, binding.bindingId);
    if (now && (now.version !== old.version || now.revisionDigest !== old.revisionDigest)) {
      report("structure", `/roots/${lock.roots.findIndex((root) => root.bindingId === binding.bindingId)}`, "lock.pinnedReleaseChanged");
    }
  }
}

/** A dependency loop as `resource@version → …`, or null. Depth first, without recursion. */
function findLoop(lock: ProjectLock): string | null {
  const byId = new Map<string, LockedInstance>(lock.instances.map((instance) => [instance.instanceId, instance]));
  const finished = new Set<string>();
  for (const start of lock.instances) {
    const path: { instance: LockedInstance; next: number }[] = [{ instance: start, next: 0 }];
    const onPath = new Set<string>([start.instanceId]);
    while (path.length > 0) {
      const top = path[path.length - 1];
      const edge = top.instance.dependencies[top.next++];
      if (!edge || finished.has(top.instance.instanceId)) {
        finished.add(top.instance.instanceId);
        onPath.delete(top.instance.instanceId);
        path.pop();
      } else if (onPath.has(edge.targetInstanceId)) {
        const from = path.findIndex(({ instance }) => instance.instanceId === edge.targetInstanceId);
        const loop = [...path.slice(from), path[from]];
        return loop.map(({ instance }) => `${instance.libraryId}/${instance.resourceId}@${instance.version}`).join(" → ");
      } else {
        const target = byId.get(edge.targetInstanceId);
        if (target && !finished.has(target.instanceId)) {
          onPath.add(target.instanceId);
          path.push({ instance: target, next: 0 });
        }
      }
    }
  }
  return null;
}

/** The gravest issue as an error, or null for none. */
export function verificationError(issues: readonly VerificationIssue[]): StudioError | null {
  const kind = KINDS.find((name) => issues.some((issue) => issue.kind === name));
  if (!kind) return null;
  const found = issues.filter((issue) => issue.kind === kind);
  switch (kind) {
    case "integrity": return new StudioError("INTEGRITY_FAILED", { reason: "digestMismatch" });
    case "identity": return new StudioError("IDENTITY_CONFLICT", { reason: "releaseDigest" });
    case "stale": return new StudioError("PLAN_STALE", { changed: ["manifest"] });
    case "structure": return new StudioError("PLAN_INVALID", { issues: found.slice(0, MAX_ISSUES).map(({ pointer, rule }) => ({ pointer, rule })) });
    case "incomplete": return new StudioError("SOURCE_INCOMPLETE", { reason: "metadata" });
    case "missing": return new StudioError("SOURCE_UNAVAILABLE", { reason: "missingContent" });
    case "policy": return new StudioError("PERMISSION_DENIED", { reason: "policy" });
    case "capability": return new StudioError("UNSUPPORTED_CAPABILITY", { capability: found[0].detail!.slice(0, 200) });
    case "environment": return new StudioError("UNSATISFIABLE", { reason: "environment" });
    case "cycle": return new StudioError("UNSUPPORTED_CAPABILITY", { capability: "dependency.cycle" });
  }
}
