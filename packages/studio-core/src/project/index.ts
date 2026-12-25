// Project API, apart from the others: what a registered project wants and has locked, its bindings, what they resolve to and which files that needs, applying it, and changing many files at once. It starts no process: the caller hands in the solver.
export { type AppliedPlan, type ApplyPlanOptions, type PreviewApplyOptions, type ProjectPreview, applyPlan, previewApply, recoverProject } from "#project/apply.ts";
export { type BindOptions, type BindingChange, type UnbindOptions, bindResource, unbindResource } from "#project/bindings.ts";
export { type ApplyChangesOptions, type FileChange, type NewFile, applyChanges, recoverChanges } from "#project/file-changes.ts";
export type { ConflictChoice, ConflictChoices } from "#project/choices.ts";
export { type ProjectFiles, readProjectFiles } from "#project/files.ts";
export type { ConflictDecision, FileConflict, FileOperation, PlanNote, ProjectPlan } from "#project/plan.ts";
export { type PreviewMode, type PreviewResolutionOptions, type ResolutionPreview, previewResolution } from "#project/resolution.ts";
export { type ProjectLockOptions, type ProjectWriter, withProjectLock } from "#project/write-lock.ts";
