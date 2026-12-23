import { Compile } from "typebox/compile";
import { isUtcTimestamp, type PolicyDigest } from "#protocol/schema/common.ts";
import type { StudioId } from "#protocol/ids.ts";
import { GrantSchema, isKnownPermission, type Grant } from "#protocol/scope.ts";

export interface AccessRequest {
  subjectId: string;
  scopeId: string;
  permission: string;
}

export interface AccessContext {
  grants: readonly Grant[];
  /** Digest of the policy in force now; a grant issued under another one no longer counts. */
  policyDigest: PolicyDigest;
  /** Grants withdrawn since they were issued. */
  revokedGrantIds: ReadonlySet<string>;
  /** UTC timestamp of the decision. */
  now: string;
}

export type AccessDecision =
  | { allowed: true; grantId: StudioId<"grant"> }
  | { allowed: false; reason: "unknownPermission" | "invalidContext" | "noGrant" };

const grantValidator = Compile(GrantSchema);

/**
 * Whether one grant allows exactly this permission in exactly this scope. It is
 * the grant term only: the resource binding, the task's scope and explicit
 * policy denials still have to agree before anything runs.
 */
export function evaluateGrants(request: AccessRequest, context: AccessContext): AccessDecision {
  if (!isKnownPermission(request.permission)) return { allowed: false, reason: "unknownPermission" };
  if (!isUtcTimestamp(context.now)) return { allowed: false, reason: "invalidContext" };
  const now = Date.parse(context.now);
  const match = context.grants.find((grant) =>
    // A malformed grant grants nothing, whatever it seems to say.
    grantValidator.Check(grant)
    && grant.subjectId === request.subjectId
    && grant.scopeId === request.scopeId
    && (grant.permissions as string[]).includes(request.permission)
    && grant.sourcePolicyDigest === context.policyDigest
    && !context.revokedGrantIds.has(grant.grantId)
    && (grant.expiresAt === undefined || Date.parse(grant.expiresAt) > now));
  return match ? { allowed: true, grantId: match.grantId } : { allowed: false, reason: "noGrant" };
}
