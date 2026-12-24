// The four content digests. All are `sha256:<hex>`, so the type and the field
// they stand in say which one it is. A digest identifies content; it is neither
// a signature nor permission to read that content.

import { canonicalBytes, canonicalize, compareCodeUnits } from "#protocol/canonical.ts";
import { parseDocument } from "#protocol/document.ts";
import { invalid } from "#protocol/errors.ts";
import type { ResourceManifest, TreeEntry, TreeManifest } from "#protocol/manifest.ts";
import { pathSetIssues } from "#protocol/path.ts";
import type { LockedDependency, LockedInstance, ProjectLock } from "#protocol/project.ts";
import type { BlobDigest, InstanceId, LockDigest, RevisionDigest, TreeDigest } from "#protocol/schema/common.ts";
import { digestOf } from "#protocol/sha256.ts";

export function blobDigest(bytes: Uint8Array): BlobDigest {
  return digestOf<BlobDigest>(bytes);
}

/** Orders set-like lists by their canonical form: a total order, so input order never shows. */
function sorted<T>(items: readonly T[]): T[] {
  return items
    .map((item) => ({ item, key: typeof item === "string" ? item : canonicalize(item) }))
    .sort((a, b) => compareCodeUnits(a.key, b.key))
    .map(({ item }) => item);
}

/** A checked tree manifest with its entries in path order (UTF-16 code units, as JCS orders keys). */
export function createTreeManifest(entries: readonly TreeEntry[]): TreeManifest {
  const issues = pathSetIssues(entries);
  if (issues.length > 0) throw invalid(issues, "TreeManifest");
  const ordered = [...entries].sort((a, b) => compareCodeUnits(a.path, b.path));
  return parseDocument("TreeManifest", { schemaVersion: 1, entries: ordered });
}

export function treeDigest(manifest: TreeManifest): TreeDigest {
  const { entries } = parseDocument("TreeManifest", manifest);
  return digestOf<TreeDigest>(canonicalBytes(createTreeManifest(entries)));
}

/**
 * The manifest in the form its digest covers: everything, extensions included.
 * Lists that mean a set are sorted; `authors` keeps its order, which credits people.
 */
export function revisionDigestInput(manifest: ResourceManifest): ResourceManifest {
  // Critical extensions decide who may use a manifest, not what its content is.
  const knownExtensions = new Set(Object.keys(manifest?.extensions ?? {}));
  const checked = parseDocument("ResourceManifest", manifest, { knownExtensions });
  const { environment, provenance } = checked;
  return {
    ...checked,
    metadata: { ...checked.metadata, tags: sorted(checked.metadata.tags) },
    dependencies: sorted(checked.dependencies),
    permissionsRequested: sorted(checked.permissionsRequested),
    ...(environment ? {
      environment: Object.fromEntries(Object.entries(environment).map(([name, value]) => [name, Array.isArray(value) ? sorted(value) : value])),
    } : {}),
    ...(provenance ? {
      provenance: {
        ...provenance,
        ...(provenance.sourceFiles ? { sourceFiles: sorted(provenance.sourceFiles) } : {}),
        ...(provenance.derivedFrom ? { derivedFrom: sorted(provenance.derivedFrom) } : {}),
      },
    } : {}),
  };
}

export function revisionDigest(manifest: ResourceManifest): RevisionDigest {
  return digestOf<RevisionDigest>(canonicalBytes(revisionDigestInput(manifest)));
}

/** Everything a lock digest covers. A field missing here does not count, so a new one must be added on purpose. */
export const LOCK_DIGEST_FIELDS = {
  lock: ["schemaVersion", "projectId", "inputDigest", "resolverVersion", "resolutionEnvironment", "instances", "roots"],
  instance: ["instanceId", "libraryId", "resourceId", "version", "revisionDigest", "dependencies"],
  dependency: ["targetInstanceId", "range", "type", "feature"],
  root: ["bindingId", "instanceId"],
} as const satisfies {
  lock: readonly (keyof ProjectLock)[];
  instance: readonly (keyof LockedInstance)[];
  dependency: readonly (keyof LockedDependency)[];
  root: readonly (keyof ProjectLock["roots"][number])[];
};

function pick<T extends object, K extends keyof T>(source: T, fields: readonly K[]): Pick<T, K> {
  const picked: Partial<T> = {};
  for (const field of fields) if (Object.hasOwn(source, field)) picked[field] = source[field];
  return picked as Pick<T, K>;
}

/** The part of a lock its digest covers, in canonical order. */
export function lockDigestInput(lock: ProjectLock): ProjectLock {
  const chosen = pick(lock, LOCK_DIGEST_FIELDS.lock);
  if (!Array.isArray(chosen.instances) || !Array.isArray(chosen.roots)) return parseDocument("ProjectLock", chosen);
  const projection = {
    ...chosen,
    instances: chosen.instances.map((instance) => {
      const kept = pick(Object(instance) as LockedInstance, LOCK_DIGEST_FIELDS.instance);
      if (!Array.isArray(kept.dependencies)) return kept;
      return { ...kept, dependencies: kept.dependencies.map((edge) => pick(Object(edge) as LockedDependency, LOCK_DIGEST_FIELDS.dependency)) };
    }),
    roots: chosen.roots.map((root) => pick(Object(root) as ProjectLock["roots"][number], LOCK_DIGEST_FIELDS.root)),
  };
  const checked = parseDocument("ProjectLock", projection);
  return {
    ...checked,
    instances: sorted(checked.instances.map((instance) => ({ ...instance, dependencies: sorted(instance.dependencies) }))),
    roots: sorted(checked.roots),
  };
}

/** Ignores a stored digest, times, host paths and anything else outside the whitelist. */
export function lockDigest(lock: ProjectLock): LockDigest {
  return digestOf<LockDigest>(canonicalBytes(lockDigestInput(lock)));
}

/** An instance's identity within a project: the same release in two projects gives two instances. */
export function lockInstanceId(
  release: { libraryId: string; resourceId: string; version: string; revisionDigest: string },
  namespace: string,
): InstanceId {
  const { libraryId, resourceId, version, revisionDigest: revision } = parseDocument("ExactReleaseRef", {
    libraryId: release.libraryId,
    resourceId: release.resourceId,
    version: release.version,
    revisionDigest: release.revisionDigest,
  });
  return digestOf<InstanceId>(canonicalBytes({ libraryId, resourceId, version, revisionDigest: revision, namespace }));
}
