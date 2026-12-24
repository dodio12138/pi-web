// Project API, apart from the others: what a registered project wants and has locked, its bindings, a preview of what they resolve to, and changing many of its files at once. It starts no process: the caller hands in the solver.
export { type BindOptions, type BindingChange, type UnbindOptions, bindResource, unbindResource } from "#project/bindings.ts";
export { type ApplyChangesOptions, type FileChange, type NewFile, applyChanges, recoverChanges } from "#project/file-changes.ts";
export { type ProjectFiles, readProjectFiles } from "#project/files.ts";
export { type PreviewMode, type PreviewResolutionOptions, type ResolutionPreview, previewResolution } from "#project/resolution.ts";
export { type ProjectLockOptions, type ProjectWriter, withProjectLock } from "#project/write-lock.ts";
