// Releases that were published in another Studio (M2-ADR-0033). Their records
// come as they are: ID, source and time say where a release is from. Whether
// its content is what the record says was checked before, and is in the store.

import { StudioError } from "#protocol/errors.ts";
import type { ReleaseRecord, ResourceManifest } from "#protocol/manifest.ts";
import { releaseLog, releasesOf } from "#registry/catalog.ts";
import { readResource, type ResourceHistory } from "#registry/lifecycle.ts";
import { outcomeOf, type PublishOutcome } from "#registry/publish.ts";
import { assertSourceMay } from "#registry/sources.ts";
import type { Lifecycle } from "#resolver/types.ts";

export interface ForeignRelease {
  record: ReleaseRecord;
  manifest: ResourceManifest;
  /** Where it was exported. A revoked release never is. */
  lifecycle: Exclude<Lifecycle, "revoked">;
}

/** As for publishing. `id`: another release of the resource has this release's ID, and its events would be this one's, too. */
export type ImportOutcome = Exclude<PublishOutcome, { status: "conflict" }> | { status: "conflict"; reason: "content" | "kind" | "id" };

function outcomeIn(history: ResourceHistory, { record, manifest }: ForeignRelease): ImportOutcome {
  const outcome = outcomeOf({ manifest, revisionDigest: record.revisionDigest }, history);
  const hasItsId = outcome.status === "new" && history.releases.some(({ entry }) => entry.record.releaseId === record.releaseId);
  return hasItsId ? { status: "conflict", reason: "id" } : outcome;
}

/** What importing it would do now. */
export const importOutcome = async (studioRoot: string, release: ForeignRelease): Promise<ImportOutcome> => outcomeIn(await readResource(studioRoot, release.record), release);

const REASONS = { content: "is published here with other content", kind: "is of another kind here", id: "has the ID of another release here" };

export function importConflict({ manifest: { identity: { slug }, version } }: ForeignRelease, reason: keyof typeof REASONS): StudioError {
  return new StudioError("IDENTITY_CONFLICT", { reason: reason === "content" ? "releaseDigest" : "duplicateId" }, { message: `${slug} ${version} ${REASONS[reason]}.` });
}

/**
 * Adds it to the catalog, in its state, in one step. Its source must be approved
 * by then. One that is there with the same content stays as it is, in the state
 * that it has here. Safe to repeat.
 */
export async function addForeignRelease(studioRoot: string, release: ForeignRelease): Promise<"added" | "identical"> {
  const { record, lifecycle, manifest: { kind, identity: { slug } } } = release;
  const place = releasesOf(record);
  for (;;) {
    const history = await readResource(studioRoot, record);
    const outcome = outcomeIn(history, release);
    if (outcome.status === "conflict") throw importConflict(release, outcome.reason);
    if (outcome.status === "identical") await releaseLog.confirm(studioRoot, place);
    // Somebody else was faster, so the answer may be another now.
    else if (!await releaseLog.append(studioRoot, place, history.heads.releases + 1, { kind, slug, record, ...(lifecycle === "published" ? {} : { stateOnImport: lifecycle }) },
      () => assertSourceMay(studioRoot, record.sourceId, "lifecycle", record.libraryId))) continue;
    await releaseLog.clearLeftovers(studioRoot, place);
    return outcome.status === "new" ? "added" : "identical";
  }
}
