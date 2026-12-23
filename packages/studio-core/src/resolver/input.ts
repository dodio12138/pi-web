// Reading a request: every document checked, every digest recomputed. Nothing
// here decides anything about versions.

import { Compile } from "typebox/compile";
import { assertJsonValue, canonicalBytes, canonicalize, compareCodeUnits } from "#protocol/canonical.ts";
import { lockDigest, revisionDigest } from "#protocol/digest.ts";
import { parseDocument, schemaIssues } from "#protocol/document.ts";
import { StudioError, invalid } from "#protocol/errors.ts";
import { formatResourceKey } from "#protocol/ids.ts";
import type { ResourceManifest } from "#protocol/manifest.ts";
import type { ProjectLock, ProjectManifest } from "#protocol/project.ts";
import type { InputDigest } from "#protocol/schema/common.ts";
import { digestOf } from "#protocol/sha256.ts";
import { SCHEMA_VERSION, assessSchemaVersion } from "#protocol/version.ts";
import { CatalogSnapshotSchema, ResolveRequestSchema, type CatalogSnapshot, type ResolutionInputs, type ResolveRequest } from "#resolver/types.ts";

/** Fixes how candidates are ordered. A change to the preference order must raise it. */
export const RESOLVER_VERSION = "0.1.0";

const requestValidator = Compile(ResolveRequestSchema);
const snapshotValidator = Compile(CatalogSnapshotSchema);

export function parseResolveRequest(value: unknown): ResolveRequest {
  assertJsonValue(value);
  const found = typeof value === "object" && value !== null ? (value as { schemaVersion?: unknown }).schemaVersion : undefined;
  if (assessSchemaVersion(found) === "newer") {
    throw new StudioError("UNSUPPORTED_VERSION", { documentType: "ResolveRequest", found: found as number, supported: SCHEMA_VERSION, direction: "newer" });
  }
  if (!requestValidator.Check(value)) throw invalid(schemaIssues(requestValidator.Errors(value)), "ResolveRequest");
  const request = value as unknown as ResolveRequest;
  parseDocument("ProjectManifest", request.manifest);
  if (request.lock !== null) parseDocument("ProjectLock", request.lock);
  checkReleases(request.snapshot);
  return request;
}

/** The shape alone. A verifier recomputes the digests it relies on. */
export function parseSnapshotShape(value: unknown): CatalogSnapshot {
  assertJsonValue(value);
  if (!snapshotValidator.Check(value)) throw invalid(schemaIssues(snapshotValidator.Errors(value)), "CatalogSnapshot");
  return value as unknown as CatalogSnapshot;
}

/** Each release belongs to a listed source of its own library and is what its digest says. */
function checkReleases(snapshot: CatalogSnapshot): void {
  const libraries = new Map<string, string>();
  snapshot.sources.forEach((source, index) => {
    if (libraries.has(source.sourceId)) throw invalid([{ pointer: `/snapshot/sources/${index}`, rule: "snapshot.duplicateSource" }], "ResolveRequest");
    libraries.set(source.sourceId, source.libraryId);
  });
  const digests = new Map<string, string>();
  snapshot.releases.forEach((release, index) => {
    const pointer = `/snapshot/releases/${index}`;
    const digest = digestAt(release.manifest, `${pointer}/manifest`);
    if (digest !== release.revisionDigest) throw new StudioError("INTEGRITY_FAILED", { reason: "digestMismatch" }, { message: "A release in the snapshot does not match its digest." });
    const { identity, version } = release.manifest;
    if (libraries.get(release.sourceId) !== identity.libraryId) {
      throw invalid([{ pointer: `${pointer}/sourceId`, rule: libraries.has(release.sourceId) ? "snapshot.sourceOfOtherLibrary" : "snapshot.unknownSource" }], "ResolveRequest");
    }
    // The same release from two sources is a mirror; different content under one version is a conflict.
    const name = `${formatResourceKey(identity)}@${version}`;
    if ((digests.get(name) ?? digest) !== digest) throw new StudioError("IDENTITY_CONFLICT", { reason: "releaseDigest" });
    digests.set(name, digest);
  });
}

function digestAt(manifest: ResourceManifest, pointer: string): string {
  try {
    return revisionDigest(manifest);
  } catch (error) {
    if (!(error instanceof StudioError) || error.code !== "INVALID_SCHEMA") throw error;
    const { details } = error as StudioError<"INVALID_SCHEMA">;
    throw invalid(details.issues.map((issue) => ({ ...issue, pointer: `${pointer}${issue.pointer}` })), "ResourceManifest", error);
  }
}

/**
 * The part of a manifest that decides whether a lock still answers it. Names,
 * mounts, update modes and references to policy or profile are left out: none
 * of them makes a lock wrong.
 */
export function manifestInputDigest(manifest: ProjectManifest): InputDigest {
  const bindings = manifest.bindings
    .map(({ bindingId, target, range, features }) => ({
      bindingId, range, target: { libraryId: target.libraryId, resourceId: target.resourceId }, features: [...features].sort(compareCodeUnits),
    }))
    .sort((a, b) => compareCodeUnits(a.bindingId, b.bindingId));
  return digestOf<InputDigest>(canonicalBytes({ projectId: manifest.projectId, environment: manifest.environment, bindings }));
}

/** Covers sources, releases with their lifecycle, and the policy; the order of any list does not count. */
export function snapshotDigest(snapshot: CatalogSnapshot): string {
  const set = (items: readonly unknown[]) => [...new Set(items.map(canonicalize))].sort(compareCodeUnits);
  const { policy } = snapshot;
  return digestOf(canonicalBytes({
    sources: set(snapshot.sources),
    releases: set(snapshot.releases.map(({ sourceId, revisionDigest: digest, lifecycle }) => ({ sourceId, revisionDigest: digest, lifecycle }))),
    policy: { ...policy, allowedPermissions: set(policy.allowedPermissions), supportedExtensions: set(policy.supportedExtensions) },
  }));
}

export function resolutionInputs(snapshot: CatalogSnapshot, manifest: ProjectManifest, lock: ProjectLock | null): ResolutionInputs {
  return { manifest: manifestInputDigest(manifest), snapshot: snapshotDigest(snapshot), baseLock: lock && lockDigest(lock) };
}

/** The manifest that `remove` resolves, and that its lock answers. */
export function withoutBindings(manifest: ProjectManifest, bindingIds: readonly string[]): ProjectManifest {
  return { ...manifest, bindings: manifest.bindings.filter((binding) => !bindingIds.includes(binding.bindingId)) };
}
