// Release records on disk: one numbered file per release, per resource.
//
//   .studio/catalog/releases/<libraryId>/<resourceId>/00000001.json
//
// What became of a release afterwards is kept apart from it, in lifecycle.ts.

import { Type, type Static } from "typebox";
import { StudioError } from "#protocol/errors.ts";
import { isId, type ResourceKey } from "#protocol/ids.ts";
import { ReleaseRecordSchema, ResourceKindSchema, SlugSchema } from "#protocol/manifest.ts";
import { strictObject } from "#protocol/schema/strict-object.ts";
import { LOG_FIELDS, namesIn, numberedLog, type LogListing, type LogPlace } from "#registry/numbered-log.ts";

export const CATALOG_PATH = ".studio/catalog";
export const RELEASES_PATH = `${CATALOG_PATH}/releases`;

const ReleaseEntrySchema = strictObject({
  ...LOG_FIELDS,
  /** Copied from the manifest, so that the catalog can be checked without the content store. */
  kind: ResourceKindSchema,
  slug: SlugSchema,
  record: ReleaseRecordSchema,
  /** The state it had where it was exported (M2-ADR-0033). It stands here, not in an event, so that the release is never seen without it. Absent for `published`. */
  stateOnImport: Type.Optional(Type.Union([Type.Literal("deprecated"), Type.Literal("yanked"), Type.Literal("archived")])),
});
export type ReleaseEntry = Static<typeof ReleaseEntrySchema>;

export interface ReleaseLog {
  /** In the order they were published. */
  entries: ReleaseEntry[];
  /** Files of publishes that did not finish. Never releases. */
  leftovers: LogListing["leftovers"];
}

export const releaseLog = numberedLog<ReleaseEntry>({ subject: "release record in the catalog", documentType: "ReleaseEntry", schema: ReleaseEntrySchema });

/** Stands beside the release with the same number once that is revoked; see lifecycle.ts. */
export const REVOKED_NAME = /^(\d{8})\.revoked\.json$/;

export const releasesOf = ({ libraryId, resourceId }: ResourceKey): LogPlace<ReleaseEntry> => ({
  path: `${RELEASES_PATH}/${libraryId}/${resourceId}`,
  owns: ({ record }) => record.libraryId === libraryId && record.resourceId === resourceId,
  others: REVOKED_NAME,
});

/** The first `last` releases of a resource. */
export async function readReleases(studioRoot: string, key: ResourceKey, last: number): Promise<ReleaseEntry[]> {
  const entries = await releaseLog.read(studioRoot, releasesOf(key), last);
  if (new Set(entries.map((entry) => entry.record.version)).size < entries.length || new Set(entries.map((entry) => entry.kind)).size > 1) throw releaseLog.damaged();
  return entries;
}

/** All releases of a resource, whatever became of them since: `readResource` tells that. Damage is an error, never a shorter list. */
export async function readReleaseLog(studioRoot: string, key: ResourceKey): Promise<ReleaseLog> {
  const { last, leftovers } = await releaseLog.list(studioRoot, releasesOf(key));
  return { entries: await readReleases(studioRoot, key, last), leftovers };
}

/** Other resources of the library whose latest release has this slug. Null when some could not be read. */
export async function resourcesWithSlug(studioRoot: string, key: ResourceKey, slug: string): Promise<string[] | null> {
  const found: string[] = [];
  try {
    for (const resourceId of await namesIn(studioRoot, `${RELEASES_PATH}/${key.libraryId}`, releaseLog.damaged)) {
      if (!isId("resource", resourceId) || resourceId === key.resourceId) continue;
      const other = releasesOf({ libraryId: key.libraryId, resourceId });
      const { last } = await releaseLog.list(studioRoot, other);
      if (last > 0 && (await releaseLog.readOne(studioRoot, other, last)).slug === slug) found.push(resourceId);
    }
  } catch (error) {
    if (error instanceof StudioError) return null;
    throw error;
  }
  return found;
}
