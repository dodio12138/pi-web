// What the resolver takes and returns. Plain JSON throughout, so a request can
// be stored, replayed and sent to another process.

import { Type, type Static } from "typebox";
import type { InputDigest, LockDigest } from "#protocol/schema/common.ts";
import { RevisionDigestSchema, SchemaVersionSchema } from "#protocol/schema/common.ts";
import type { PublicError } from "#protocol/errors.ts";
import { BindingIdSchema, LibraryIdSchema, SourceIdSchema, type ResourceKey } from "#protocol/ids.ts";
import { EXTENSION_NAME_PATTERN, type ResourceManifest } from "#protocol/manifest.ts";
import type { ProjectLock, ProjectManifest } from "#protocol/project.ts";
import { strictObject } from "#protocol/schema/strict-object.ts";
import { PermissionNameSchema } from "#protocol/scope.ts";

/**
 * | lifecycle  | newly chosen           | already in the project's lock |
 * |------------|------------------------|-------------------------------|
 * | published  | yes                    | yes                           |
 * | deprecated | after every published  | yes                           |
 * | yanked     | no                     | yes                           |
 * | archived   | no                     | yes                           |
 * | revoked    | no                     | no                            |
 */
export const LifecycleSchema = Type.Union([
  Type.Literal("published"), Type.Literal("deprecated"), Type.Literal("yanked"), Type.Literal("archived"), Type.Literal("revoked"),
]);
export type Lifecycle = Static<typeof LifecycleSchema>;

export const SnapshotSourceSchema = strictObject({
  sourceId: SourceIdSchema,
  libraryId: LibraryIdSchema,
  generation: Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
  /** Whether every release of this source is in the snapshot. */
  complete: Type.Boolean(),
  /** Why not. `metadata` if unstated. */
  incompleteReason: Type.Optional(Type.Union([Type.Literal("pagination"), Type.Literal("timeout"), Type.Literal("metadata")])),
});

export const SnapshotReleaseSchema = strictObject({
  sourceId: SourceIdSchema,
  revisionDigest: RevisionDigestSchema,
  lifecycle: LifecycleSchema,
  /** A ResourceManifest; checked against its digest while reading. */
  manifest: Type.Unknown(),
});

export const ResolverPolicySchema = strictObject({
  /** A release that asks for anything else is not eligible. Listing a name grants nothing. */
  allowedPermissions: Type.Array(PermissionNameSchema, { uniqueItems: true }),
  unknownLicense: Type.Union([Type.Literal("allow"), Type.Literal("deny")]),
  /** Extensions this Studio implements; a release with another critical one is not eligible. */
  supportedExtensions: Type.Array(Type.String({ pattern: EXTENSION_NAME_PATTERN }), { uniqueItems: true }),
});
export type ResolverPolicy = Static<typeof ResolverPolicySchema>;

/** Everything the resolver may know about releases, fixed before it starts. */
export const CatalogSnapshotSchema = strictObject({
  sources: Type.Array(SnapshotSourceSchema),
  releases: Type.Array(SnapshotReleaseSchema),
  policy: ResolverPolicySchema,
});
export interface SnapshotRelease extends Omit<Static<typeof SnapshotReleaseSchema>, "manifest"> { manifest: ResourceManifest }
export interface CatalogSnapshot extends Omit<Static<typeof CatalogSnapshotSchema>, "releases"> { releases: SnapshotRelease[] }

const BindingIdsSchema = Type.Array(BindingIdSchema, { minItems: 1, uniqueItems: true });
export const ResolveModeSchema = Type.Union([
  /** Keeps what is locked and adds what is missing. */
  strictObject({ type: Type.Literal("install") }),
  /** Moves these roots to their best release and changes only what that requires. */
  strictObject({ type: Type.Literal("update"), bindings: BindingIdsSchema }),
  /** Chooses everything again except pinned roots. */
  strictObject({ type: Type.Literal("updateAll") }),
  /** Takes these bindings out of the manifest, then installs. */
  strictObject({ type: Type.Literal("remove"), bindings: BindingIdsSchema }),
  /** Checks the lock and returns it. Never chooses. */
  strictObject({ type: Type.Literal("frozen") }),
]);
export type ResolveMode = Static<typeof ResolveModeSchema>;

const StepsSchema = Type.Integer({ minimum: 1, maximum: 1_000_000_000 });
export const ResolveRequestSchema = strictObject({
  schemaVersion: SchemaVersionSchema,
  snapshot: CatalogSnapshotSchema,
  /** ProjectManifest and ProjectLock, checked as protocol documents. */
  manifest: Type.Unknown(),
  lock: Type.Unknown(),
  mode: ResolveModeSchema,
  /** Steps the solver may take before it gives up. */
  maxSteps: Type.Optional(StepsSchema),
  /** Further steps for shrinking the explanation of a certain failure. */
  explainSteps: Type.Optional(StepsSchema),
});
export interface ResolveRequest {
  schemaVersion: 1;
  snapshot: CatalogSnapshot;
  manifest: ProjectManifest;
  lock: ProjectLock | null;
  mode: ResolveMode;
  maxSteps?: number;
  explainSteps?: number;
}

/** The kinds of rule that can stand between a project and a solution, apart from ranges. */
export type BlockingRule = "cycle" | "environment" | "policy" | "capability";

export interface ExplainedRoot {
  bindingId: string;
  target: ResourceKey;
  range: string;
  /** Features the binding switches on. */
  features?: string[];
  /** The version an existing lock pins this binding to. */
  pinnedTo?: string;
  /** Every version in the snapshot that the constraint admits. */
  matching: string[];
}
export type ExplainedFact =
  | { type: "required" | "optional" | "conflict"; owner: ResourceKey; versions: string[]; target: ResourceKey; range: string; feature?: string; matching: string[] }
  /** `reason` names the rule, such as `revoked`, `environment:godot` or `permission:git.push`. */
  | { type: "excluded"; owner: ResourceKey; versions: string[]; rule: Exclude<BlockingRule, "cycle">; reason: string };

/**
 * Why there is no solution. With `minimal`, the named roots and facts cannot
 * all hold, and dropping any one of them would make the others possible.
 */
export interface Explanation {
  /** Rules without which there would be a solution; empty when the ranges alone contradict each other. */
  blockedBy: BlockingRule[];
  roots: ExplainedRoot[];
  /** In the order they are met from the roots. Empty for a cycle, which `cycle` describes. */
  facts: ExplainedFact[];
  cycle?: { resource: ResourceKey; version: string }[];
  minimal: boolean;
}

export interface LockChange {
  resource: ResourceKey;
  change: "added" | "removed" | "upgraded" | "downgraded";
  from?: string;
  to?: string;
  /** Whether a binding names the resource itself. */
  direct: boolean;
}

export interface Diagnostic {
  code:
    /** The lock's release can no longer be used, so another one was chosen. `detail` says why. */
    | "lockedReleaseReplaced"
    /** A pinned binding asks for something its locked release does not satisfy, so it was chosen anew. */
    | "pinReleased"
    /** The chosen release is `detail`: deprecated, yanked or archived. */
    | "releaseNotCurrent"
    /** `detail` was switched on, but the chosen release has no such feature. */
    | "featureNotProvided"
    /** The chosen release has an optional dependency that nothing can switch on. */
    | "optionalWithoutFeature"
    /** The lock was checked against what is known; `detail` is a library that was not read completely. */
    | "sourceIncomplete";
  resource?: ResourceKey;
  version?: string;
  bindingId?: string;
  detail?: string;
}

/** One reason why a lock cannot be used as it stands. */
export interface LockProblem {
  /** The verifier's rule, such as `release.revoked`. */
  rule: string;
  /** The locked release, unless it is about the lock as a whole. */
  resource?: ResourceKey;
  version?: string;
  detail?: string;
}

/** What went wrong with the solver itself. None of these says anything about the project. */
export type SolverFailure =
  | "missing" | "crashed" | "invalidAnswer" | "outputTooLarge" | "inputTooLarge" | "protocol"
  | "timeout" | "aborted" | "rejectedRequest" | "unverified";

/** Digests of what an answer was computed from, for noticing later that a plan is stale. */
export interface ResolutionInputs {
  manifest: InputDigest;
  snapshot: string;
  baseLock: LockDigest | null;
}

export type ResolveResult =
  | {
    status: "resolved";
    /** A draft in canonical order; nothing has been written. */
    lock: ProjectLock;
    lockDigest: LockDigest;
    changes: LockChange[];
    diagnostics: Diagnostic[];
    inputs: ResolutionInputs;
    /** Absent in frozen mode, which does not solve. */
    solver?: { name: string; steps: number; solves: number };
  }
  | {
    status: "failed";
    error: PublicError;
    explanation?: Explanation;
    /** Frozen mode only, where no solver explains anything. The first of them if there are many. */
    lockProblems?: LockProblem[];
    /** Libraries that have to be read completely before there can be an answer. */
    incompleteLibraries?: string[];
    solverFailure?: SolverFailure;
  };

