// The policy that a project's `policyRef` names. Only one is built in, and
// there are no policy files yet (M2-ADR-0029).

import { StudioError } from "#protocol/errors.ts";
import type { ProjectManifest } from "#protocol/project.ts";
import { PERMISSIONS } from "#protocol/scope.ts";
import { DEFAULT_POLICY } from "#registry/projects.ts";
import type { ResolverPolicy } from "#resolver/types.ts";

/**
 * Lets through whatever only has to be seen: a permission that is asked for is
 * not given by choosing the release, and an unknown license forbids passing the
 * content on, not using it here. No extension is implemented, so none is supported.
 */
const BUILT_IN: ResolverPolicy = { allowedPermissions: [...PERMISSIONS], unknownLicense: "allow", supportedExtensions: [] };

export function policyOf({ policyRef }: ProjectManifest): ResolverPolicy {
  if (policyRef !== DEFAULT_POLICY) {
    throw new StudioError("UNSUPPORTED_CAPABILITY", { capability: `policy:${policyRef}` }, { message: `project.yaml names the policy ${policyRef}. Only ${DEFAULT_POLICY} exists so far.` });
  }
  return BUILT_IN;
}
