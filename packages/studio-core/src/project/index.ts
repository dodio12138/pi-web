// Project API, apart from the others: what a registered project wants and has locked, its bindings, what several more would come to, and keeping them as a bundle, what they resolve to and which files that needs, applying it, taking its releases to another Studio, and changing many files at once. It starts no process: the caller hands in the solver.
export { type AdoptOptions, type Adoption, adoptProject } from "#project/adopt.ts";
export { type AppliedPlan, type ApplyPlanOptions, type PreviewApplyOptions, type ProjectPreview, applyPlan, previewApply, recoverProject } from "#project/apply.ts";
export { type AppliedSkills, type AppliedSkillsOptions, type LeftOutReason, readAppliedSkills } from "#project/applied-skills.ts";
export { type BundleOptions, type BundlePart, type BundleTrial, type BundleWords, type PublishBundleOptions, publishBundle, tryBundle } from "#project/bundle.ts";
export { type BindOptions, type BindingChange, type UnbindOptions, bindResource, unbindResource } from "#project/bindings.ts";
export { type ApplyChangesOptions, type FileChange, type NewFile, applyChanges, recoverChanges } from "#project/file-changes.ts";
export type { ConflictChoice, ConflictChoices } from "#project/choices.ts";
export { type ExportDecision, type ExportOptions, type ExportPlan, type ExportPreview, type PreviewExportOptions, exportProject, previewExport } from "#project/export.ts";
export { type ProjectFiles, type ProjectPlace, readProjectFiles } from "#project/files.ts";
export { type ImportDecision, type ImportOptions, type ImportPreview, type ImportResult, importProject, previewImport } from "#project/import.ts";
export { type BindingOverview, type ListedProject, type LocateOptions, type LocatedProject, type NeededResource, type ProjectOverview, createProjectFrom, listProjects, listTemplates, locateProject, readNeeds, readProjectOverview } from "#project/overview.ts";
export type { ConflictDecision, FileConflict, FileOperation, PlanNote, ProjectPlan } from "#project/plan.ts";
export { type PreviewMode, type PreviewResolutionOptions, type ResolutionPreview, previewResolution } from "#project/resolution.ts";
export { type AddedSelection, type AddSelectionOptions, type AlongResource, type ChosenResource, type NeededBy, type SelectedResource, type SelectionOptions, type SelectionTrial, addSelection, trySelection } from "#project/selection.ts";
export { type ProjectLockOptions, type ProjectWriter, withProjectLock } from "#project/write-lock.ts";
