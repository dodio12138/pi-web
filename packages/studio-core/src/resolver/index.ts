// Resolver API, apart from the protocol's: only this entry can start a process.
export { describeExplanation } from "#resolver/draft.ts";
export { RESOLVER_VERSION, manifestInputDigest, snapshotDigest, withoutBindings } from "#resolver/input.ts";
export { type ProcessSolverOptions, type SolverPort, type SolverReply, processSolver } from "#resolver/process.ts";
export { DEFAULT_EXPLAIN_STEPS, DEFAULT_MAX_STEPS, type Prepared, type ResolveOptions, prepare, resolveProject } from "#resolver/resolve.ts";
export type {
  BlockingRule, CatalogSnapshot, Diagnostic, ExplainedFact, ExplainedRoot, Explanation, Lifecycle, LockChange, LockProblem, ResolutionInputs,
  ResolveMode, ResolveRequest, ResolveResult, ResolverPolicy, SnapshotRelease, SolverFailure,
} from "#resolver/types.ts";
export { type VerificationIssue, type VerificationKind, type VerifyInput, verificationError, verifyLock } from "#resolver/verify.ts";
export { SOLVER_PROTOCOL, type SolverAnswer, type SolverRequest, decodeSolverAnswer } from "#resolver/wire.ts";
