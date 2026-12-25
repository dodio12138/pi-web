// Answers of the Studio routes, as small as the tests can have them.
const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
export const LIBRARY = `lib_${uuid(1)}`;
export const target = (n) => ({ libraryId: LIBRARY, resourceId: `res_${uuid(n)}` });
export const key = (n) => `${LIBRARY}/res_${uuid(n)}`;

/** The nth resource as the project has it. */
export const binding = (n, changes = {}) => ({
  bindingId: `bind_${n}`, target: target(n), range: "^1.0.0", features: [], updateMode: "manual", mount: { mode: "agent-only" },
  slug: `slug-${n}`, name: `Name ${n}`, kind: "skill", lockedVersion: "1.0.0", bestVersion: "1.0.0", newer: null, isLicenseUnknown: false, ...changes,
});
export const project = (bindings, changes = {}) => ({ state: "ready", projectId: "prj_1", name: "Game", hasLock: true, isInterrupted: false, bindings, problems: [], ...changes });

export const operation = (path, kind = "create", bindingId = "bind_1") => ({ kind, path, bindingId, old: null, next: null });
export const conflict = (path, changes = {}) => ({ path, bindingId: "bind_1", rule: "file.changed", ...changes });
export const decision = (path, choice, changes = {}) => ({ path, bindingId: "bind_1", rule: "file.changed", choice, isWanted: true, ...changes });
export const change = (n, kind = "added", changes = {}) => ({ resource: target(n), change: kind, direct: true, ...(kind === "removed" ? {} : { to: "1.0.0" }), ...changes });
export const release = (n, changes = {}) => ({ ...target(n), version: "1.0.0", name: `Name ${n}`, lifecycle: "published", license: { status: "declared", expression: "MIT" }, permissionsRequested: [], ...changes });

export function preview({ plan = {}, changes = [], diagnostics = [], instances = [], releases = [], slugs = {} } = {}) {
  const parts = { digest: `sha256:${"0".repeat(64)}`, operations: [], takenOver: [], conflicts: [], decisions: [], directories: [], notes: [], ...plan };
  const isCurrent = plan.isCurrent ?? (changes.length + parts.operations.length + parts.conflicts.length + parts.decisions.length === 0);
  return { result: { status: "resolved", lock: { instances, roots: [] }, changes, diagnostics }, slugs, problems: [], plan: { ...parts, isCurrent }, releases };
}
export const failedPreview = (error, more = {}) => ({ result: { status: "failed", error, ...more }, slugs: {}, problems: [], plan: null, releases: [] });
