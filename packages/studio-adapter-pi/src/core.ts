// The one place that says where studio-core is. The repository has no npm
// workspaces, so the package name does not resolve; Node needs the extension.

// @ts-expect-error TS5097: the root tsconfig does not allow `.ts` in a relative import.
export * from "../../studio-core/src/index.ts";
