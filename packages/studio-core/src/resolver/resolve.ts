// One resolution from request to result. `prepare` and `conclude` are pure:
// no clock, randomness, files or live data. Only the solver port in between
// may be a process, and its answer is never trusted without the verifier.

import { MAX_ISSUES, StudioError, toStudioError } from "#protocol/errors.ts";
import { lockDigest } from "#protocol/digest.ts";
import type { ProjectLock } from "#protocol/project.ts";
import { type Domain, SourceIncompleteError, buildDomain, incompleteness, planInvalid } from "#resolver/domain.ts";
import { draftDiagnostics, draftLock, explain, lockChanges } from "#resolver/draft.ts";
import { parseResolveRequest, resolutionInputs, withoutBindings } from "#resolver/input.ts";
import type { SolverPort, SolverReply } from "#resolver/process.ts";
import type { Diagnostic, LockProblem, ResolveRequest, ResolveResult, SolverFailure } from "#resolver/types.ts";
import { type VerificationIssue, verificationError, verifyLock } from "#resolver/verify.ts";
import { SOLVER_PROTOCOL, type SolverRequest } from "#resolver/wire.ts";

export const DEFAULT_MAX_STEPS = 2_000_000;
export const DEFAULT_EXPLAIN_STEPS = 100_000;

export type Prepared =
  | { done: ResolveResult }
  /** Send `solverRequest` to a solver and pass its reply to `conclude`. */
  | { solverRequest: SolverRequest; conclude: (reply: SolverReply) => ResolveResult };

function failed(error: StudioError, more: Partial<Extract<ResolveResult, { status: "failed" }>> = {}): ResolveResult {
  return { status: "failed", error: error.toPublic(), ...more };
}

/** A failure we can name becomes a result. Anything else is a bug and is thrown. */
function guarded<T>(run: () => T): T | { done: ResolveResult } {
  try {
    return run();
  } catch (error) {
    if (!(error instanceof StudioError)) throw error;
    return { done: failed(error, error instanceof SourceIncompleteError ? { incompleteLibraries: error.libraries } : {}) };
  }
}

export function prepare(value: unknown): Prepared {
  return guarded((): Prepared => {
    const request = parseResolveRequest(value);
    const { mode, snapshot, lock } = request;
    if (mode.type === "frozen") return { done: checkFrozen(request) };
    if (mode.type === "remove") {
      const known = new Set<string>(request.manifest.bindings.map((binding) => binding.bindingId));
      const unknown = mode.bindings.findIndex((bindingId) => !known.has(bindingId));
      if (unknown >= 0) throw planInvalid(`/mode/bindings/${unknown}`, "remove.unknownBinding");
    }
    const manifest = mode.type === "remove" ? withoutBindings(request.manifest, mode.bindings) : request.manifest;
    const domain = buildDomain({
      snapshot, manifest, lock, mode, maxSteps: request.maxSteps ?? DEFAULT_MAX_STEPS, explainSteps: request.explainSteps ?? DEFAULT_EXPLAIN_STEPS,
    });
    return {
      solverRequest: domain.request,
      conclude(reply) {
        const result = guarded(() => conclude(request, domain, reply));
        return "done" in result ? result.done : result;
      },
    };
  });
}

function conclude({ snapshot, lock: previousLock }: ResolveRequest, domain: Domain, reply: SolverReply): ResolveResult {
  if ("failure" in reply) return failed(solverError(reply.failure, reply.found), { solverFailure: reply.failure });
  const { answer } = reply;
  switch (answer.status) {
    // A budget spent is a stop like any other timeout (M0-ADR-0005).
    case "stopped": return failed(new StudioError("CANCELLED", { reason: "timeout" }, { message: "The step budget ran out before there was an answer." }));
    case "invalidRequest": return failed(solverError("rejectedRequest"), { solverFailure: "rejectedRequest" });
    case "unsolvable": {
      const explanation = explain(domain, answer);
      return failed(unsolvableError(explanation), { explanation });
    }
    case "solved": {
      const { manifest } = domain;
      const lock = draftLock(domain, answer.selected);
      if (verifyLock({ snapshot, manifest, lock, previousLock }).length > 0) return failed(solverError("unverified"), { solverFailure: "unverified" });
      return {
        status: "resolved",
        lock,
        lockDigest: lockDigest(lock),
        changes: lockChanges(previousLock, lock, manifest),
        diagnostics: draftDiagnostics(domain, answer.selected, previousLock),
        inputs: resolutionInputs(snapshot, manifest, previousLock),
        solver: { name: answer.solver, steps: answer.steps, solves: answer.solves },
      };
    }
  }
}

function unsolvableError({ blockedBy, facts }: Extract<ResolveResult, { status: "failed" }>["explanation"] & object): StudioError {
  // Where only several rules together allow a solution, the one that is hardest to lift gives the code.
  if (blockedBy.includes("policy")) return new StudioError("PERMISSION_DENIED", { reason: "policy" });
  if (blockedBy.includes("capability")) {
    const fact = facts.find((entry) => entry.type === "excluded" && entry.rule === "capability");
    return new StudioError("UNSUPPORTED_CAPABILITY", { capability: fact?.type === "excluded" ? fact.reason.slice(0, 200) : "extension" });
  }
  if (blockedBy.includes("environment")) return new StudioError("UNSATISFIABLE", { reason: "environment" });
  if (blockedBy.includes("cycle")) return new StudioError("UNSUPPORTED_CAPABILITY", { capability: "dependency.cycle" });
  return new StudioError("UNSATISFIABLE", { reason: "version" });
}

function solverError(failure: SolverFailure, found?: number): StudioError {
  switch (failure) {
    case "missing": return new StudioError("UNSUPPORTED_CAPABILITY", { capability: "resolver.solver" }, { message: "The solver program is not installed or cannot be started." });
    case "protocol": return new StudioError("UNSUPPORTED_VERSION", {
      documentType: "SolverAnswer", found: found ?? 1, supported: SOLVER_PROTOCOL, direction: (found ?? 1) > SOLVER_PROTOCOL ? "newer" : "older",
    }, { message: "The solver program belongs to another version of Studio." });
    case "timeout": return new StudioError("CANCELLED", { reason: "timeout" });
    case "aborted": return new StudioError("CANCELLED", { reason: "requested" });
    case "inputTooLarge": return new StudioError("BUDGET_EXCEEDED", { dimension: "solver.inputBytes" });
    case "outputTooLarge": return new StudioError("BUDGET_EXCEEDED", { dimension: "solver.outputBytes" });
    default: return new StudioError("UNKNOWN", {}, { message: "The solver failed, so nothing is known about the project." });
  }
}

/** The verifier's finding with the release it is about, instead of its place in the lock. */
function lockProblem({ instances }: ProjectLock, { pointer, rule, detail }: VerificationIssue): LockProblem {
  const instance = instances[Number(/^\/instances\/(\d+)/.exec(pointer)?.[1])];
  const release = instance && { resource: { libraryId: instance.libraryId, resourceId: instance.resourceId }, version: instance.version };
  return { rule, ...release, ...(detail === undefined ? {} : { detail }) };
}

/** Frozen: the lock is right as it stands, or there is an error. Another release is never chosen. */
function checkFrozen({ snapshot, manifest, lock }: ResolveRequest): ResolveResult {
  if (!lock) throw planInvalid("/lock", "frozen.lockRequired");
  const issues = verifyLock({ snapshot, manifest, lock, previousLock: lock });
  const error = verificationError(issues);
  if (error) {
    const unread = issues.filter(({ kind }) => kind === "incomplete").flatMap((issue) => lockProblem(lock, issue).resource?.libraryId ?? []);
    return failed(error, {
      lockProblems: issues.slice(0, MAX_ISSUES).map((issue) => lockProblem(lock, issue)),
      ...(error.code === "SOURCE_INCOMPLETE" ? { incompleteLibraries: [...new Set<string>(unread)].sort() } : {}),
    });
  }
  const libraries = [...new Set(lock.instances.map((instance) => instance.libraryId as string))].sort();
  const diagnostics: Diagnostic[] = libraries.filter((libraryId) => incompleteness(snapshot, libraryId)).map((libraryId) => ({ code: "sourceIncomplete", detail: libraryId }));
  return { status: "resolved", lock, lockDigest: lockDigest(lock), changes: [], diagnostics, inputs: resolutionInputs(snapshot, manifest, lock) };
}

export interface ResolveOptions {
  solver: SolverPort;
  signal?: AbortSignal;
}

/** Resolves a request. Failures come back as results, never as "no solution" unless that was proved. */
export async function resolveProject(request: unknown, { solver, signal }: ResolveOptions): Promise<ResolveResult> {
  if (signal?.aborted) return failed(solverError("aborted"), { solverFailure: "aborted" });
  const prepared = prepare(request);
  if ("done" in prepared) return prepared.done;
  let reply: SolverReply;
  try {
    reply = await solver.solve(prepared.solverRequest, { signal });
  } catch (cause) {
    return failed(toStudioError(cause), { solverFailure: "crashed" });
  }
  return prepared.conclude(reply);
}
