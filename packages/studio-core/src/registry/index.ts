// Registry API, apart from the protocol's: making a Studio and its projects, drafts, approved sources, releases with their lifecycle, the resolver's snapshot of them, the index to search them, and who may read what.
export { type ReleaseEntry, type ReleaseLog, readReleaseLog } from "#registry/catalog.ts";
export type { ContentLookup, ContentRef, ContentStore } from "#registry/content-store.ts";
export { openDiskStore } from "#registry/disk-store.ts";
export { DEFAULT_DRAFT_LIMITS, type DraftLimits, type Finding } from "#registry/draft-files.ts";
export { type DraftReport, type ValidatedDraft, validateDraft } from "#registry/draft.ts";
export { type GrantChange, type GrantOptions, type ReadGrant, grantRead, readGrants, readableLibraries, revokeGrant } from "#registry/grants.ts";
export {
  type LifecycleEntry, type LifecycleEvent, type LifecycleOptions, type LifecycleResult, MAX_REASON_LENGTH, type ReleaseState, type ResourceHeads, type ResourceHistory, changeLifecycle, readResource,
} from "#registry/lifecycle.ts";
export {
  type FilesFrom, type FilesLook, type KeepWords, type KeptRelease, type LastRelease, type LookOptions, type PublishFilesOptions, LARGE_FILE_BYTES, ORIGIN, lookAtFiles, publishFiles,
} from "#registry/keep.ts";
export { type NewDraft, type NewDraftOptions, createDraft } from "#registry/new-draft.ts";
export { type Project, type RegisterOptions, type Registration, createProject, readProjects, registerProject } from "#registry/projects.ts";
export { type PreviewOptions, type PublishOptions, type PublishOutcome, type PublishPreview, type PublishResult, previewPublish, publishDraft } from "#registry/publish.ts";
export {
  type FoundResource, type IndexProblem, type RebuildIndexOptions, type RebuildReport, type SearchOptions, type SearchReport, rebuildRegistryIndex, searchRegistry,
} from "#registry/registry-index.ts";
export { type OpenManyOptions, type OpenOptions, type OpenedRelease, type OpenedReleases, type ReadFile, openRelease, openReleases } from "#registry/release-reader.ts";
export { type CatalogMemory, type SnapshotOptions, type SnapshotProblem, type SnapshotReport, catalogLibraries, readCatalogSnapshot } from "#registry/snapshot.ts";
export { type ApproveOptions, type Source, type SourceAction, type SourceChange, type SourceType, approveSource, ownSource, readSources, withdrawSource } from "#registry/sources.ts";
export type { OwnWords } from "#registry/text-scan.ts";
export { type InitOptions, initStudio, readStudio } from "#registry/studio.ts";
