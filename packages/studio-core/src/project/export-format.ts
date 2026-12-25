// What an export of a project looks like (M2-ADR-0033): a plain directory with
// the exact releases of its lock. The project's own files travel by Git.
//
//   export.json                                                what is in it, and what is not and why
//   <blobs|trees|manifests>/sha256/<first two digits>/<64 digits>   as in the content store
//
// Whoever imports one knows nothing about who made it, so everything that this
// file says is checked against the content, by the same rules that made it.

import { Type, type Static } from "typebox";
import { Compile } from "typebox/compile";
import { canonicalBytes, compareCodeUnits } from "#protocol/canonical.ts";
import { MAX_ISSUES, StudioError, invalid, type Issue } from "#protocol/errors.ts";
import { LibraryIdSchema, ProjectIdSchema, formatResourceKey } from "#protocol/ids.ts";
import { ExactReleaseRefSchema, ReleaseRecordSchema, ResourceKindSchema, ResourceManifestSchema, SlugSchema, type ResourceManifest } from "#protocol/manifest.ts";
import { DIGEST_PATTERN, LockDigestSchema, SchemaVersionSchema } from "#protocol/schema/common.ts";
import { strictObject } from "#protocol/schema/strict-object.ts";
import { digestOf } from "#protocol/sha256.ts";
import type { ContentRef } from "#registry/content-store.ts";
import { parseSealed } from "#registry/numbered-log.ts";

export const EXPORT_FILE = "export.json";

/** Kept by whoever writes an export, too, so that none is written that cannot be read. */
export const EXPORT_LIMITS = { objects: 100_000, contentBytes: 2 ** 36, fileBytes: 64 * 1024 * 1024 };
const DECODE_LIMITS = { maxBytes: EXPORT_LIMITS.fileBytes, maxDepth: 8, maxNodes: 2_000_000 };

type License = ResourceManifest["license"];
/** What a license says about passing the resource on. `unclear`: nobody has said that it is allowed. */
export type Redistribution = "allowed" | "unclear" | "restricted";
/** The terms themselves are any text (M2-ADR-0028) and are not interpreted. */
export function redistributionOf({ status, expression, file, redistribution }: License): Redistribution {
  if (redistribution === "restricted" || redistribution === "allowed") return redistribution;
  const hasTerms = status === "declared" && (expression !== undefined || file !== undefined);
  // `unknown` is a word about it, too.
  return hasTerms && redistribution === undefined ? "allowed" : "unclear";
}

const ObjectSchema = strictObject({
  kind: Type.Union([Type.Literal("blob"), Type.Literal("tree"), Type.Literal("manifest")]),
  digest: Type.String({ pattern: DIGEST_PATTERN }),
  sizeBytes: Type.Integer({ minimum: 0, maximum: EXPORT_LIMITS.contentBytes }),
});

const ExportedReleaseSchema = strictObject({
  /** As it stands in the catalog that it is from. */
  record: ReleaseRecordSchema,
  kind: ResourceKindSchema,
  slug: SlugSchema,
  /** Not `revoked`: such a release is never exported. */
  lifecycle: Type.Union([Type.Literal("published"), Type.Literal("deprecated"), Type.Literal("yanked"), Type.Literal("archived")]),
  license: ResourceManifestSchema.properties.license,
  /** Why it may be in here: its license allows it, or the person who exported it said so. */
  includedBy: Type.Union([Type.Literal("license"), Type.Literal("person")]),
});
export type ExportedRelease = Static<typeof ExportedReleaseSchema>;

const LeftOutSchema = strictObject({
  ...ExactReleaseRefSchema.properties,
  slug: SlugSchema,
  reason: Type.Union([Type.Literal("restricted"), Type.Literal("unclear")]),
});
export type LeftOutRelease = Static<typeof LeftOutSchema>;

const ProjectExportSchema = strictObject({
  schemaVersion: SchemaVersionSchema,
  projectId: ProjectIdSchema,
  /** The lock that it was made for, which travels with the project. */
  lockDigest: LockDigestSchema,
  /** Whether every release of the lock is in it. */
  isComplete: Type.Boolean(),
  /** Whether a library was shared by all projects or private to one; which one is not said. */
  libraries: Type.Array(strictObject({ libraryId: LibraryIdSchema, isPrivate: Type.Boolean() })),
  releases: Type.Array(ExportedReleaseSchema),
  leftOut: Type.Array(LeftOutSchema),
  objects: Type.Array(ObjectSchema, { maxItems: EXPORT_LIMITS.objects }),
  exportDigest: Type.String({ pattern: DIGEST_PATTERN }),
});
export type ProjectExport = Static<typeof ProjectExportSchema>;
export type ExportContent = Omit<ProjectExport, "exportDigest">;

/** What is wrong with an export, by the place in it. */
export const exportError = (issues: Issue[]) => invalid(issues, "ProjectExport");

const damaged = (cause?: unknown) => new StudioError("INTEGRITY_FAILED", { reason: "corruptRecord" }, { message: `${EXPORT_FILE} is damaged, or not of an export.`, cause });
const validator = Compile(ProjectExportSchema);

/** Where the document contradicts itself. */
function contradictions({ isComplete, libraries, releases, leftOut, objects }: ProjectExport): Issue[] {
  const issues: Issue[] = [];
  const report = (pointer: string, rule: string) => { if (issues.length < MAX_ISSUES) issues.push({ pointer, rule }); };
  const unique = (pointer: string, names: readonly string[]) => {
    const seen = new Set<string>();
    for (const [index, name] of names.entries()) {
      if (seen.has(name)) report(`${pointer}/${index}`, "export.duplicate");
      seen.add(name);
    }
  };
  if (isComplete !== (leftOut.length === 0)) report("/isComplete", "export.completeness");
  // A lock has one release of a resource.
  unique("/releases", [...releases.map(({ record }) => record), ...leftOut].map((release) => formatResourceKey(release)));
  unique("/releases", releases.map(({ record }) => record.releaseId));
  unique("/libraries", libraries.map(({ libraryId }) => libraryId));
  unique("/objects", objects.map(({ kind, digest }) => `${kind} ${digest}`));

  const [known, used, sources] = [new Set<string>(libraries.map(({ libraryId }) => libraryId)), new Set<string>(), new Map<string, string>()];
  for (const [index, { record: { libraryId, sourceId }, license, includedBy }] of releases.entries()) {
    used.add(libraryId);
    if (!known.has(libraryId)) report(`/releases/${index}`, "export.unknownLibrary");
    if ((sources.get(sourceId) ?? libraryId) !== libraryId) report(`/releases/${index}`, "export.sourceOfOtherLibrary");
    sources.set(sourceId, libraryId);
    const says = redistributionOf(license);
    if (says === "restricted" || (says === "allowed") !== (includedBy === "license")) report(`/releases/${index}/license`, "export.notPermitted");
  }
  for (const [index, { libraryId }] of libraries.entries()) if (!used.has(libraryId)) report(`/libraries/${index}`, "export.unusedLibrary");
  return issues;
}

/** Whatever says that it is an export, checked as far as that is possible without the content. */
export function parseExport(bytes: Uint8Array): ProjectExport {
  const document = parseSealed<ProjectExport>(bytes, { documentType: "ProjectExport", validator, digestField: "exportDigest", damaged, limits: DECODE_LIMITS });
  const issues = contradictions(document);
  if (issues.length > 0) throw exportError(issues);
  if (contentBytes(document) > EXPORT_LIMITS.contentBytes) throw new StudioError("BUDGET_EXCEEDED", { dimension: "export.bytes" });
  return document;
}

export const contentBytes = ({ objects }: Pick<ExportContent, "objects">) => objects.reduce((sum, { sizeBytes }) => sum + sizeBytes, 0);

const byName = <T>(items: readonly T[], nameOf: (item: T) => string): T[] => [...items].sort((a, b) => compareCodeUnits(nameOf(a), nameOf(b)));

/** The same bytes for the same content: no time, and nothing about where it was made. */
export function exportBytes(content: ExportContent): Uint8Array {
  if (content.objects.length > EXPORT_LIMITS.objects) throw new StudioError("BUDGET_EXCEEDED", { dimension: "export.objects" });
  const body = {
    ...content,
    libraries: byName(content.libraries, ({ libraryId }) => libraryId),
    releases: byName(content.releases, ({ record }) => formatResourceKey(record)),
    leftOut: byName(content.leftOut, (release) => formatResourceKey(release)),
    objects: byName(content.objects, ({ kind, digest }) => `${kind} ${digest}`),
  };
  const bytes = Buffer.from(`${JSON.stringify({ ...body, exportDigest: digestOf(canonicalBytes(body)) }, null, 2)}\n`);
  if (bytes.length > EXPORT_LIMITS.fileBytes) throw new StudioError("BUDGET_EXCEEDED", { dimension: "export.bytes" });
  parseExport(bytes);
  return bytes;
}

export const refOf = ({ kind, digest, sizeBytes }: Static<typeof ObjectSchema>) => ({ kind, digest, sizeBytes }) as ContentRef;
