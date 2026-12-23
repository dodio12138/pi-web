// A project's intent (ProjectManifest) and the exact closure chosen for it
// (ProjectLock).

import { Type, type Static } from "typebox";
import { BindingIdSchema, ProjectIdSchema, ResourceKeySchema, StudioIdSchema } from "#protocol/ids.ts";
import { ExactReleaseRefSchema, FeatureNameSchema } from "#protocol/manifest.ts";
import {
  ConfigRefSchema, EnvironmentSchema, InputDigestSchema, InstanceIdSchema, LabelSchema, RelativePathSchema,
  ReleaseVersionSchema, SchemaVersionSchema, VersionRangeSchema, withRule,
} from "#protocol/schema/common.ts";
import { strictObject } from "#protocol/schema/strict-object.ts";

export const MountSchema = Type.Union([
  /** Read by agents only, so there is nowhere to put it. */
  strictObject({ mode: Type.Literal("agent-only") }),
  strictObject({ mode: Type.Literal("managed-asset"), path: RelativePathSchema }),
  /** Without a path, files start at the project's root. */
  strictObject({ mode: Type.Literal("seed"), path: Type.Optional(RelativePathSchema) }),
]);
export type Mount = Static<typeof MountSchema>;

export const BindingSchema = strictObject({
  bindingId: BindingIdSchema,
  target: ResourceKeySchema,
  range: VersionRangeSchema,
  features: Type.Array(FeatureNameSchema, { uniqueItems: true }),
  updateMode: Type.Union([Type.Literal("manual"), Type.Literal("pinned")]),
  mount: MountSchema,
});
export type Binding = Static<typeof BindingSchema>;

export const ProjectManifestSchema = strictObject({
  schemaVersion: SchemaVersionSchema,
  projectId: ProjectIdSchema,
  studioId: StudioIdSchema,
  name: LabelSchema,
  bindings: withRule(
    Type.Array(BindingSchema),
    "binding.duplicateId",
    (bindings) => new Set(bindings.map((binding) => binding.bindingId)).size === bindings.length,
  ),
  environment: EnvironmentSchema,
  policyRef: ConfigRefSchema,
  runtimeProfileRef: ConfigRefSchema,
});
export type ProjectManifest = Static<typeof ProjectManifestSchema>;

/** An edge that was really installed. Conflicts and disabled optionals are not edges. */
export const LockedDependencySchema = strictObject({
  targetInstanceId: InstanceIdSchema,
  range: VersionRangeSchema,
  type: Type.Union([Type.Literal("required"), Type.Literal("optional")]),
  feature: Type.Optional(FeatureNameSchema),
});
export type LockedDependency = Static<typeof LockedDependencySchema>;

export const LockedInstanceSchema = strictObject({
  instanceId: InstanceIdSchema,
  ...ExactReleaseRefSchema.properties,
  dependencies: Type.Array(LockedDependencySchema),
});
export type LockedInstance = Static<typeof LockedInstanceSchema>;

export const LockRootSchema = strictObject({ bindingId: BindingIdSchema, instanceId: InstanceIdSchema });

/**
 * Shape only: whether the closure holds together is `lockIssues` in lock.ts.
 * The lock's own digest and any time or host path belong outside this document.
 */
export const ProjectLockSchema = strictObject({
  schemaVersion: SchemaVersionSchema,
  projectId: ProjectIdSchema,
  inputDigest: InputDigestSchema,
  resolverVersion: ReleaseVersionSchema,
  resolutionEnvironment: EnvironmentSchema,
  instances: Type.Array(LockedInstanceSchema),
  roots: Type.Array(LockRootSchema),
});
export type ProjectLock = Static<typeof ProjectLockSchema>;
