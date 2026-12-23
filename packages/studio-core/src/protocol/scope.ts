// Scopes and grants. A scope says where something belongs; only a grant lets an
// actor do anything there. Nothing is inherited, and everything not explicitly
// allowed is denied.

import { Type, type Static } from "typebox";
import { ActorIdSchema, GrantIdSchema, ProjectIdSchema, ScopeIdSchema, StudioIdSchema } from "#protocol/ids.ts";
import { PolicyDigestSchema, UtcTimestampSchema, withRule } from "#protocol/schema/common.ts";
import { strictObject } from "#protocol/schema/strict-object.ts";

export const PERMISSIONS = [
  "scope.read", "resource.publish", "project.read", "project.write", "process.execute",
  "network.request", "secret.use", "git.commit", "git.push", "external.publish",
] as const;
export type Permission = (typeof PERMISSIONS)[number];

/**
 * Any well-formed permission name, known or not: a newer Studio may define more.
 * An unknown one is kept and shown but matches nothing. There are no wildcards.
 */
export const PermissionNameSchema = Type.String({ pattern: "^[a-z][A-Za-z0-9]*(\\.[a-z][A-Za-z0-9]*)+$", maxLength: 128 });

export function isKnownPermission(name: unknown): name is Permission {
  return (PERMISSIONS as readonly unknown[]).includes(name);
}

export const ScopeKindSchema = Type.Union([
  Type.Literal("personal"), Type.Literal("studio"), Type.Literal("project"), Type.Literal("workspace"),
  Type.Literal("task"), Type.Literal("session"), Type.Literal("branch"), Type.Literal("run"), Type.Literal("agentProfile"),
]);
export type ScopeKind = Static<typeof ScopeKindSchema>;

const ScopeFieldsSchema = strictObject({
  scopeId: ScopeIdSchema,
  kind: ScopeKindSchema,
  ownerId: ActorIdSchema,
  studioId: Type.Optional(StudioIdSchema),
  projectId: Type.Optional(ProjectIdSchema),
  parentScopeId: Type.Optional(ScopeIdSchema),
});

/** Which owners a kind must name. A session may still be unassigned to a project. */
function namesItsOwners(scope: Static<typeof ScopeFieldsSchema>): boolean {
  switch (scope.kind) {
    case "personal":
    case "agentProfile":
      // Separate sources of authority, not the root of every studio.
      return scope.studioId === undefined && scope.projectId === undefined && scope.parentScopeId === undefined;
    case "studio":
      return scope.studioId !== undefined && scope.projectId === undefined;
    case "project":
    case "workspace":
    case "task":
      return scope.studioId !== undefined && scope.projectId !== undefined;
    default:
      return scope.projectId === undefined || scope.studioId !== undefined;
  }
}

export const ScopeSchema = withRule(
  withRule(ScopeFieldsSchema, "scope.ownersDoNotFitKind", namesItsOwners),
  "scope.ownParent",
  (scope) => scope.parentScopeId !== scope.scopeId,
);
export type Scope = Static<typeof ScopeSchema>;

export const GrantSchema = strictObject({
  grantId: GrantIdSchema,
  subjectId: ActorIdSchema,
  scopeId: ScopeIdSchema,
  permissions: Type.Array(PermissionNameSchema, { uniqueItems: true }),
  expiresAt: Type.Optional(UtcTimestampSchema),
  sourcePolicyDigest: PolicyDigestSchema,
});
export type Grant = Static<typeof GrantSchema>;
