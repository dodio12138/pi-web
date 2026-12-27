// From a draft to a release: content first, record last. A preview takes the
// same decisions and writes nothing.

import { StudioError, invalid } from "#protocol/errors.ts";
import { resolveInsideRoot } from "#protocol/fs-path.ts";
import { createId, isId, type StudioId } from "#protocol/ids.ts";
import type { ReleaseRecord } from "#protocol/manifest.ts";
import { assertOutsideAttempt } from "#protocol/person.ts";
import { CATALOG_PATH, releaseLog, releasesOf, resourcesWithSlug } from "#registry/catalog.ts";
import { storeDraft, type ContentStore } from "#registry/content-store.ts";
import type { DraftLimits, Finding } from "#registry/draft-files.ts";
import { validateDraft, type DraftReport, type GivenDraft, type ValidatedDraft } from "#registry/draft.ts";
import { readResource, type ResourceHistory } from "#registry/lifecycle.ts";
import { assertSourceMay } from "#registry/sources.ts";
import type { Lifecycle } from "#resolver/types.ts";

export type PublishOutcome =
  | { status: "new" }
  /** This version with this content is published already, and has been brought into this state since. */
  | { status: "identical"; record: ReleaseRecord; lifecycle: Lifecycle }
  /** `content`: this version is published with other content. `kind`: the resource is of another kind. */
  | { status: "conflict"; reason: "content" | "kind"; record: ReleaseRecord };

export interface PreviewOptions {
  /** The draft directory. */
  draft: string;
  studioRoot: string;
  /** The approved source to publish as. Without one the preview cannot say whether that is allowed, and warns. */
  sourceId?: StudioId<"source">;
  limits?: Partial<DraftLimits>;
}
export interface PublishPreview {
  report: DraftReport;
  /** Null when the draft is not valid. */
  outcome: PublishOutcome | null;
}

export interface PublishOptions extends PreviewOptions {
  sourceId: StudioId<"source">;
  store: ContentStore;
  /** For a directory that is no draft of its own. */
  given?: GivenDraft;
}
export interface PublishResult {
  status: "published" | "identical";
  record: ReleaseRecord;
  /** Publishing again changes no state: a revoked release stays revoked. */
  lifecycle: Lifecycle;
  draft: ValidatedDraft;
  exclusions: Finding[];
  warnings: Finding[];
}

function assertSourceId(sourceId: unknown): void {
  if (!isId("source", sourceId)) throw invalid([{ pointer: "/sourceId", rule: "id.invalid" }], "PublishOptions");
}

export function outcomeOf({ manifest, revisionDigest }: Pick<ValidatedDraft, "manifest" | "revisionDigest">, { releases }: ResourceHistory): PublishOutcome {
  const same = releases.find(({ entry }) => entry.record.version === manifest.version);
  if (same) {
    const { lifecycle, entry: { record } } = same;
    return record.revisionDigest === revisionDigest ? { status: "identical", record, lifecycle } : { status: "conflict", reason: "content", record };
  }
  // Projects bind a resource for what it is; another kind is another resource.
  const last = releases.at(-1)?.entry;
  return last && last.kind !== manifest.kind ? { status: "conflict", reason: "kind", record: last.record } : { status: "new" };
}

function assertNoConflict(outcome: PublishOutcome): asserts outcome is Exclude<PublishOutcome, { status: "conflict" }> {
  if (outcome.status !== "conflict") return;
  throw outcome.reason === "content"
    ? new StudioError("IDENTITY_CONFLICT", { reason: "releaseDigest" }, { message: "This version is already published with other content." })
    : new StudioError("IDENTITY_CONFLICT", { reason: "duplicateId" }, { message: "This resource is already published as another kind." });
}

/** A slug is only a name, so nothing about it stops a release. */
async function slugWarnings(studioRoot: string, { manifest }: ValidatedDraft, { releases }: ResourceHistory): Promise<Finding[]> {
  const { slug } = manifest.identity;
  const at = (rule: string): Finding => ({ path: "resource.yaml", rule, pointer: "/identity/slug" });
  const last = releases.at(-1)?.entry;
  const others = await resourcesWithSlug(studioRoot, manifest.identity, slug);
  return [
    ...(last && last.slug !== slug ? [at("slug.changed")] : []),
    ...(others === null ? [at("slug.notChecked")] : others.length > 0 ? [at("slug.shared")] : []),
  ];
}

const about = (rule: string): Finding => ({ path: "", rule });

/** What publishing would do now. Reads the draft, the catalog and the approved sources, and changes none of them. */
export async function previewPublish({ draft: directory, studioRoot, sourceId, limits }: PreviewOptions): Promise<PublishPreview> {
  if (sourceId !== undefined) assertSourceId(sourceId);
  const { type } = await resolveInsideRoot(studioRoot, CATALOG_PATH);
  const report = await validateDraft(directory, limits);
  if (!report.ok) return { report, outcome: null };
  const { draft } = report;
  if (sourceId !== undefined) await assertSourceMay(studioRoot, sourceId, "publish", draft.manifest.identity.libraryId);
  const resource = await readResource(studioRoot, draft.manifest.identity);
  report.warnings.push(
    ...(sourceId !== undefined ? [] : [about("source.notChecked")]),
    ...(type === "missing" ? [about("catalog.missing")] : []),
    ...(resource.leftovers.length > 0 ? [about("catalog.unfinishedPublish")] : []),
    ...await slugWarnings(studioRoot, draft, resource),
  );
  return { report, outcome: outcomeOf(draft, resource) };
}

/**
 * Publishes a draft as an approved source. It is safe to repeat after any
 * failure or crash: until the record appears nothing is published, and
 * afterwards the same draft gets the same record back.
 *
 * The approval is read from the disk, before anything is written and once more
 * when only the record's last step is left. One withdrawn within that step
 * comes too late (M1-ADR-0024).
 */
export async function publishDraft({ draft: directory, studioRoot, sourceId, store, limits, given }: PublishOptions): Promise<PublishResult> {
  assertOutsideAttempt();
  assertSourceId(sourceId);
  const report = await validateDraft(directory, limits, given);
  if (!report.ok) throw report.error;
  const { draft, exclusions, warnings } = report;
  const { manifest, revisionDigest } = draft;
  const { identity: { slug, ...key }, kind, version } = manifest;
  const assertAllowed = () => assertSourceMay(studioRoot, sourceId, "publish", key.libraryId);
  await assertAllowed();

  let resource = await readResource(studioRoot, key);
  assertNoConflict(outcomeOf(draft, resource));
  warnings.push(...await slugWarnings(studioRoot, draft, resource));
  // Also when the release exists: this puts back content that was lost.
  await storeDraft(store, directory, draft);

  for (;;) {
    resource = await readResource(studioRoot, key);
    const outcome = outcomeOf(draft, resource);
    assertNoConflict(outcome);
    const isIdentical = outcome.status === "identical";
    const record: ReleaseRecord = isIdentical ? outcome.record : {
      schemaVersion: 1, releaseId: createId("release"), ...key, version, revisionDigest, sourceId, publishedAt: new Date().toISOString(),
    };
    if (isIdentical) await releaseLog.confirm(studioRoot, releasesOf(key));
    // Somebody else published first, so the answer may be another now.
    else if (!await releaseLog.append(studioRoot, releasesOf(key), resource.heads.releases + 1, { kind, slug, record }, assertAllowed)) continue;
    await releaseLog.clearLeftovers(studioRoot, releasesOf(key));
    return { status: isIdentical ? "identical" : "published", record, lifecycle: isIdentical ? outcome.lifecycle : "published", draft, exclusions, warnings };
  }
}
