// Resources and their releases. Identity (ResourceKey), publication
// (ReleaseRecord), content (ResourceManifest and its digests) and an installed
// copy (LockedInstance in project.ts) are four different things.

import { Type, type Static } from "typebox";
import { canonicalize } from "#protocol/canonical.ts";
import { LibraryIdSchema, ProjectIdSchema, ReleaseIdSchema, ResourceIdSchema, ResourceKeySchema, SourceIdSchema } from "#protocol/ids.ts";
import {
  BlobDigestSchema, EnvironmentRequirementSchema, LabelSchema, RelativePathSchema, ReleaseVersionSchema, RevisionDigestSchema,
  SchemaVersionSchema, TreeDigestSchema, UtcTimestampSchema, VersionRangeSchema, withRule,
} from "#protocol/schema/common.ts";
import { strictObject } from "#protocol/schema/strict-object.ts";
import { PermissionNameSchema } from "#protocol/scope.ts";
import { pathSetIssues } from "#protocol/path.ts";

export const RESOURCE_KINDS = ["asset", "knowledge", "skill", "template", "bundle", "workflow"] as const;
export const ResourceKindSchema = Type.Union([
  Type.Literal("asset"), Type.Literal("knowledge"), Type.Literal("skill"),
  Type.Literal("template"), Type.Literal("bundle"), Type.Literal("workflow"),
]);
export type ResourceKind = Static<typeof ResourceKindSchema>;

/** Display name and alias only: never an identity, never locked. */
export const SlugSchema = Type.String({ pattern: "^[a-z0-9]+(-[a-z0-9]+)*$", maxLength: 64 });
export const FeatureNameSchema = Type.String({ pattern: "^[a-z][a-z0-9-]{0,63}$" });

export const DependencySpecSchema = strictObject({
  target: ResourceKeySchema,
  range: VersionRangeSchema,
  type: Type.Union([Type.Literal("required"), Type.Literal("optional"), Type.Literal("conflict")]),
  feature: Type.Optional(FeatureNameSchema),
});
export type DependencySpec = Static<typeof DependencySpecSchema>;

const exactReleaseFields = {
  libraryId: LibraryIdSchema,
  resourceId: ResourceIdSchema,
  version: ReleaseVersionSchema,
  revisionDigest: RevisionDigestSchema,
};
export const ExactReleaseRefSchema = strictObject(exactReleaseFields);
export type ExactReleaseRef = Static<typeof ExactReleaseRefSchema>;

export const ReleaseRecordSchema = strictObject({
  schemaVersion: SchemaVersionSchema,
  releaseId: ReleaseIdSchema,
  ...exactReleaseFields,
  sourceId: SourceIdSchema,
  publishedAt: UtcTimestampSchema,
});
export type ReleaseRecord = Static<typeof ReleaseRecordSchema>;

/** A dotted, reverse-domain style namespace with an optional name: `org.example.tool/notes`. */
export const EXTENSION_NAME_PATTERN = "^[a-z][a-z0-9-]{0,62}(\\.[a-z0-9][a-z0-9-]{0,62}){1,7}(/[A-Za-z0-9][A-Za-z0-9._-]{0,63})?$";
/**
 * Extension data is kept and covered by the digest but never acted on. The
 * member `critical` is reserved: `true` means a reader that does not know this
 * extension must refuse the document.
 */
export const ExtensionsSchema = Type.Record(
  Type.String({ pattern: EXTENSION_NAME_PATTERN }),
  withRule(Type.Unknown(), "extension.criticalNotBoolean", (value) => {
    if (typeof value !== "object" || value === null || !Object.hasOwn(value, "critical")) return true;
    return typeof (value as { critical: unknown }).critical === "boolean";
  }),
  { additionalProperties: false },
);
export type Extensions = Static<typeof ExtensionsSchema>;

const noDuplicateDependency = (dependencies: readonly DependencySpec[]): boolean => {
  // Two constraints on one target are fine; stating the same one twice is not.
  const all = dependencies.map((dependency) => canonicalize(dependency));
  return new Set(all).size === all.length;
};

export const ResourceManifestSchema = strictObject({
  schemaVersion: SchemaVersionSchema,
  identity: strictObject({ libraryId: LibraryIdSchema, resourceId: ResourceIdSchema, slug: SlugSchema }),
  kind: ResourceKindSchema,
  version: ReleaseVersionSchema,
  metadata: strictObject({
    name: LabelSchema,
    description: Type.String({ maxLength: 4096 }),
    tags: Type.Array(LabelSchema, { uniqueItems: true }),
    authors: Type.Optional(Type.Array(LabelSchema)),
  }),
  entrypoints: Type.Record(Type.String({ pattern: "^[a-z][A-Za-z0-9-]{0,63}$" }), RelativePathSchema, { additionalProperties: false }),
  treeDigest: TreeDigestSchema,
  dependencies: withRule(Type.Array(DependencySpecSchema), "dependency.duplicate", noDuplicateDependency),
  environment: Type.Optional(EnvironmentRequirementSchema),
  permissionsRequested: Type.Array(PermissionNameSchema, { uniqueItems: true }),
  license: strictObject({
    expression: Type.Optional(LabelSchema),
    status: Type.Union([Type.Literal("declared"), Type.Literal("unknown")]),
    file: Type.Optional(RelativePathSchema),
    redistribution: Type.Optional(Type.Union([Type.Literal("allowed"), Type.Literal("restricted"), Type.Literal("unknown")])),
  }),
  provenance: Type.Optional(strictObject({
    sourceProjectId: Type.Optional(ProjectIdSchema),
    sourceCommit: Type.Optional(Type.String({ pattern: "^([0-9a-f]{40}|[0-9a-f]{64})$" })),
    sourceFiles: Type.Optional(Type.Array(RelativePathSchema, { uniqueItems: true })),
    derivedFrom: Type.Optional(Type.Array(ExactReleaseRefSchema, { uniqueItems: true })),
  })),
  extensions: Type.Optional(ExtensionsSchema),
});
export type ResourceManifest = Static<typeof ResourceManifestSchema>;

export const TreeEntrySchema = Type.Union([
  strictObject({
    type: Type.Literal("file"),
    path: RelativePathSchema,
    blobDigest: BlobDigestSchema,
    sizeBytes: Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
    executable: Type.Boolean(),
  }),
  /** Only for an empty directory that must be kept; others follow from their files. */
  strictObject({ type: Type.Literal("directory"), path: RelativePathSchema }),
]);
export type TreeEntry = Static<typeof TreeEntrySchema>;

export const TreeManifestSchema = strictObject({
  schemaVersion: SchemaVersionSchema,
  entries: withRule(Type.Array(TreeEntrySchema), "tree.conflictingPaths", (entries) => pathSetIssues(entries).length === 0),
});
export type TreeManifest = Static<typeof TreeManifestSchema>;
