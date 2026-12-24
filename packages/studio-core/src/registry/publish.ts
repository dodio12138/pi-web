// From a draft to a release: content first, record last. A preview takes the
// same decisions and writes nothing.

import { StudioError, invalid } from "#protocol/errors.ts";
import { resolveInsideRoot } from "#protocol/fs-path.ts";
import { createId, isId, type StudioId } from "#protocol/ids.ts";
import type { ReleaseRecord } from "#protocol/manifest.ts";
import { CATALOG_PATH, appendRelease, clearLeftovers, confirmReleases, readReleaseLog, resourcesWithSlug, type ReleaseLog } from "#registry/catalog.ts";
import { storeDraft, type ContentStore } from "#registry/content-store.ts";
import type { DraftLimits, Finding } from "#registry/draft-files.ts";
import { validateDraft, type DraftReport, type ValidatedDraft } from "#registry/draft.ts";

/**
 * Where a release comes from and the one library that source may publish to.
 * The caller vouches for it; trust configuration is ST-103's.
 */
export interface PublishSource {
  sourceId: StudioId<"source">;
  libraryId: StudioId<"library">;
}

export type PublishOutcome =
  | { status: "new" }
  /** This version with this content is published already. */
  | { status: "identical"; record: ReleaseRecord }
  /** `content`: this version is published with other content. `kind`: the resource is of another kind. */
  | { status: "conflict"; reason: "content" | "kind"; record: ReleaseRecord };

export interface PreviewOptions {
  /** The draft directory. */
  draft: string;
  studioRoot: string;
  /** Without one the preview cannot say whether this library may be published to, and warns. */
  source?: PublishSource;
  limits?: Partial<DraftLimits>;
}
export interface PublishPreview {
  report: DraftReport;
  /** Null when the draft is not valid. */
  outcome: PublishOutcome | null;
}

export interface PublishOptions extends PreviewOptions {
  source: PublishSource;
  store: ContentStore;
}
export interface PublishResult {
  status: "published" | "identical";
  record: ReleaseRecord;
  draft: ValidatedDraft;
  exclusions: Finding[];
  warnings: Finding[];
}

function assertSource(source: PublishSource): void {
  const { sourceId, libraryId } = Object(source) as Partial<PublishSource>;
  const issues = [
    ...(isId("source", sourceId) ? [] : [{ pointer: "/sourceId", rule: "id.invalid" }]),
    ...(isId("library", libraryId) ? [] : [{ pointer: "/libraryId", rule: "id.invalid" }]),
  ];
  if (issues.length > 0) throw invalid(issues, "PublishSource");
}

function assertOwnLibrary(source: PublishSource, { manifest }: ValidatedDraft): void {
  if (manifest.identity.libraryId !== source.libraryId) throw new StudioError("PERMISSION_DENIED", { reason: "policy" }, { message: "This source may not publish to the draft's library." });
}

function outcomeOf({ manifest, revisionDigest }: ValidatedDraft, { entries }: ReleaseLog): PublishOutcome {
  const same = entries.find(({ record }) => record.version === manifest.version);
  if (same) return same.record.revisionDigest === revisionDigest ? { status: "identical", record: same.record } : { status: "conflict", reason: "content", record: same.record };
  // Projects bind a resource for what it is; another kind is another resource.
  const last = entries.at(-1);
  return last && last.kind !== manifest.kind ? { status: "conflict", reason: "kind", record: last.record } : { status: "new" };
}

function assertNoConflict(outcome: PublishOutcome): asserts outcome is Exclude<PublishOutcome, { status: "conflict" }> {
  if (outcome.status !== "conflict") return;
  throw outcome.reason === "content"
    ? new StudioError("IDENTITY_CONFLICT", { reason: "releaseDigest" }, { message: "This version is already published with other content." })
    : new StudioError("IDENTITY_CONFLICT", { reason: "duplicateId" }, { message: "This resource is already published as another kind." });
}

/** A slug is only a name, so nothing about it stops a release. */
async function slugWarnings(studioRoot: string, { manifest }: ValidatedDraft, { entries }: ReleaseLog): Promise<Finding[]> {
  const { slug } = manifest.identity;
  const at = (rule: string): Finding => ({ path: "resource.yaml", rule, pointer: "/identity/slug" });
  const last = entries.at(-1);
  const others = await resourcesWithSlug(studioRoot, manifest.identity, slug);
  return [
    ...(last && last.slug !== slug ? [at("slug.changed")] : []),
    ...(others === null ? [at("slug.notChecked")] : others.length > 0 ? [at("slug.shared")] : []),
  ];
}

const about = (rule: string): Finding => ({ path: "", rule });

/** What publishing would do now. Reads the draft and the catalog, and changes neither. */
export async function previewPublish({ draft: directory, studioRoot, source, limits }: PreviewOptions): Promise<PublishPreview> {
  if (source) assertSource(source);
  const { type } = await resolveInsideRoot(studioRoot, CATALOG_PATH);
  const report = await validateDraft(directory, limits);
  if (!report.ok) return { report, outcome: null };
  const { draft } = report;
  if (source) assertOwnLibrary(source, draft);
  const log = await readReleaseLog(studioRoot, draft.manifest.identity);
  report.warnings.push(
    ...(source ? [] : [about("source.notChecked")]),
    ...(type === "missing" ? [about("catalog.missing")] : []),
    ...(log.leftovers.length > 0 ? [about("catalog.unfinishedPublish")] : []),
    ...await slugWarnings(studioRoot, draft, log),
  );
  return { report, outcome: outcomeOf(draft, log) };
}

/**
 * Publishes a draft. It is safe to repeat after any failure or crash: until the
 * record appears nothing is published, and afterwards the same draft gets the
 * same record back.
 */
export async function publishDraft({ draft: directory, studioRoot, source, store, limits }: PublishOptions): Promise<PublishResult> {
  assertSource(source);
  const report = await validateDraft(directory, limits);
  if (!report.ok) throw report.error;
  const { draft, exclusions, warnings } = report;
  assertOwnLibrary(source, draft);
  const { manifest, revisionDigest } = draft;
  const { identity: { slug, ...key }, kind, version } = manifest;

  let log = await readReleaseLog(studioRoot, key);
  assertNoConflict(outcomeOf(draft, log));
  warnings.push(...await slugWarnings(studioRoot, draft, log));
  // Also when the release exists: this puts back content that was lost.
  await storeDraft(store, directory, draft);

  for (;;) {
    log = await readReleaseLog(studioRoot, key);
    const outcome = outcomeOf(draft, log);
    assertNoConflict(outcome);
    const record: ReleaseRecord = outcome.status === "identical" ? outcome.record : {
      schemaVersion: 1, releaseId: createId("release"), ...key, version, revisionDigest, sourceId: source.sourceId, publishedAt: new Date().toISOString(),
    };
    if (outcome.status === "identical") await confirmReleases(studioRoot, key);
    // Somebody else published first, so the answer may be another now.
    else if (!await appendRelease(studioRoot, { sequence: log.entries.length + 1, kind, slug, record })) continue;
    await clearLeftovers(studioRoot, key);
    return { status: outcome.status === "identical" ? "identical" : "published", record, draft, exclusions, warnings };
  }
}
