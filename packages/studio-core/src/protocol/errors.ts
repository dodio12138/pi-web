// The one error contract. Each code has its own public details; anything
// sensitive stays in `cause`, which never leaves the process.
//
// Six outcomes that are easy to confuse stay apart: UNKNOWN (the outcome is not
// known), UNSUPPORTED_CAPABILITY / UNSUPPORTED_VERSION (we cannot do it),
// UNSATISFIABLE (proved to have no solution), SOURCE_INCOMPLETE (not enough
// data to decide), PLAN_INVALID (a plan or lock contradicts itself) and
// CANCELLED (stopped before an answer).

import { Type, type Static } from "typebox";
import { Compile } from "typebox/compile";
import { strictObject as strict } from "#protocol/schema/strict-object.ts";

/** Where a value breaks which rule. Never the value itself: it may be a path or a secret. */
export const IssueSchema = strict({
  pointer: Type.String({ maxLength: 512 }),
  rule: Type.String({ pattern: "^[a-z][A-Za-z0-9]*(\\.[a-z][A-Za-z0-9]*)*$", maxLength: 64 }),
  line: Type.Optional(Type.Integer({ minimum: 1 })),
  column: Type.Optional(Type.Integer({ minimum: 1 })),
});
export type Issue = Static<typeof IssueSchema>;

export const MAX_ISSUES = 50;
const IssuesSchema = Type.Array(IssueSchema, { minItems: 1, maxItems: MAX_ISSUES });
const TokenSchema = Type.String({ pattern: "^[A-Za-z][A-Za-z0-9.:/_-]*$", maxLength: 200 });
const reason = <T extends string>(...values: T[]) => Type.Union(values.map((value) => Type.Literal(value)) as [ReturnType<typeof Type.Literal<T>>]);

const DETAILS = {
  INVALID_SCHEMA: strict({ documentType: Type.Optional(TokenSchema), issues: IssuesSchema }),
  UNSUPPORTED_VERSION: strict({
    documentType: Type.Optional(TokenSchema),
    found: Type.Integer({ minimum: 1 }),
    supported: Type.Integer({ minimum: 1 }),
    direction: reason("older", "newer"),
  }),
  UNSUPPORTED_CAPABILITY: strict({ capability: TokenSchema }),
  SOURCE_UNAVAILABLE: strict({ reason: reason("unreachable", "missingBlob", "missingContent", "busy", "storageFull") }),
  SOURCE_INCOMPLETE: strict({ reason: reason("pagination", "timeout", "metadata") }),
  // Deliberately empty: saying more would reveal whether the object exists.
  NOT_FOUND_OR_DENIED: strict({}),
  IDENTITY_CONFLICT: strict({ reason: reason("releaseDigest", "immutableRelease", "duplicateId") }),
  UNSATISFIABLE: strict({ reason: reason("version", "environment") }),
  PLAN_INVALID: strict({ issues: IssuesSchema }),
  BUDGET_EXCEEDED: strict({ dimension: TokenSchema }),
  PERMISSION_DENIED: strict({ reason: reason("noGrant", "policy", "pathEscape", "hardLink") }),
  PLAN_STALE: strict({
    /** Absent when all that is known of the old plan is its digest. */
    changed: Type.Optional(Type.Array(reason("manifest", "lock", "policy", "source", "files"), { minItems: 1, uniqueItems: true })),
  }),
  DIRTY_CONFLICT: strict({ issues: IssuesSchema }),
  INTEGRITY_FAILED: strict({ reason: reason("digestMismatch", "sourceRevisionMismatch", "quoteHashMismatch", "corruptRecord") }),
  RECOVERY_REQUIRED: strict({ issues: Type.Optional(IssuesSchema) }),
  RECONCILIATION_REQUIRED: strict({}),
  RESYNC_REQUIRED: strict({}),
  CANCELLED: strict({ reason: reason("requested", "timeout") }),
  UNKNOWN: strict({}),
} as const satisfies Record<string, ReturnType<typeof strict>>;

export type ErrorCode = keyof typeof DETAILS;
export const ERROR_CODES = Object.keys(DETAILS) as ErrorCode[];
export type ErrorDetails<C extends ErrorCode> = Static<(typeof DETAILS)[C]>;

/** Says that something was withheld and why. `handle` is random and only links to a local log. */
export const RedactedRefSchema = strict({
  kind: reason("path", "content", "identity", "secret"),
  reason: reason("hostPrivate", "outOfScope", "sensitive"),
  handle: Type.Optional(Type.String({ pattern: "^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$" })),
});
export type RedactedRef = Static<typeof RedactedRefSchema>;

const errorVariant = <C extends ErrorCode>(code: C) =>
  strict({
    code: Type.Literal(code),
    message: Type.String({ minLength: 1, maxLength: 500 }),
    details: DETAILS[code],
    redactedRefs: Type.Optional(Type.Array(RedactedRefSchema, { maxItems: MAX_ISSUES })),
    /** Set by the operation's adapter. Absent means nobody promised a retry is safe. */
    retryable: Type.Optional(Type.Boolean()),
  });

/** What a caller outside the process may see; discriminated by `code`. */
export type PublicError = {
  [C in ErrorCode]: {
    code: C;
    message: string;
    details: ErrorDetails<C>;
    redactedRefs?: RedactedRef[];
    retryable?: boolean;
  };
}[ErrorCode];
export const PublicErrorSchema = Type.Unsafe<PublicError>(Type.Union(ERROR_CODES.map((code) => errorVariant(code))));
const publicErrorValidator = Compile(PublicErrorSchema);

const MESSAGES: Record<ErrorCode, string> = {
  INVALID_SCHEMA: "The data does not match the Studio protocol.",
  UNSUPPORTED_VERSION: "This data uses a schema version that this build cannot read.",
  UNSUPPORTED_CAPABILITY: "This capability is not supported.",
  SOURCE_UNAVAILABLE: "The source or its content is not available.",
  SOURCE_INCOMPLETE: "The source was not read completely, so no conclusion can be drawn.",
  NOT_FOUND_OR_DENIED: "Not found, or access is not allowed.",
  IDENTITY_CONFLICT: "The same identity refers to different content.",
  UNSATISFIABLE: "No solution satisfies all constraints.",
  PLAN_INVALID: "The plan or lock is not consistent.",
  BUDGET_EXCEEDED: "The budget is exceeded.",
  PERMISSION_DENIED: "Permission denied.",
  PLAN_STALE: "The plan is out of date and must be computed again.",
  DIRTY_CONFLICT: "Local changes conflict with this operation.",
  INTEGRITY_FAILED: "The content does not match its recorded digest.",
  RECOVERY_REQUIRED: "An interrupted operation must be recovered first.",
  RECONCILIATION_REQUIRED: "An external operation's result must be checked before continuing.",
  RESYNC_REQUIRED: "The event position is no longer available; load a fresh snapshot.",
  CANCELLED: "The operation stopped before it finished.",
  UNKNOWN: "The outcome is unknown. It must not be treated as success.",
};

export interface StudioErrorOptions {
  message?: string;
  redactedRefs?: RedactedRef[];
  retryable?: boolean;
  /** Private: for local logs only, never part of the public form. */
  cause?: unknown;
}

export class StudioError<C extends ErrorCode = ErrorCode> extends Error {
  readonly code: C;
  readonly details: ErrorDetails<C>;
  readonly redactedRefs?: RedactedRef[];
  readonly retryable?: boolean;

  constructor(code: C, details: ErrorDetails<C>, options: StudioErrorOptions = {}) {
    super(options.message ?? MESSAGES[code], options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "StudioError";
    this.code = code;
    this.details = details;
    if (options.redactedRefs) this.redactedRefs = options.redactedRefs;
    if (options.retryable !== undefined) this.retryable = options.retryable;
    // A programming error, so not a StudioError: undeclared details could leak.
    if (!publicErrorValidator.Check(this.toPublic())) throw new TypeError(`Invalid public details for ${String(code)}`);
  }

  toPublic(): PublicError {
    return {
      code: this.code,
      message: this.message,
      details: this.details,
      ...(this.redactedRefs ? { redactedRefs: this.redactedRefs } : {}),
      ...(this.retryable === undefined ? {} : { retryable: this.retryable }),
    } as PublicError;
  }

  toJSON(): PublicError {
    return this.toPublic();
  }
}

/** Anything thrown, as a StudioError. An unclassified failure is UNKNOWN, with the original kept private. */
export function toStudioError(error: unknown): StudioError {
  if (error instanceof StudioError) return error;
  const name = error instanceof Error ? error.name : "";
  if (name === "AbortError") return new StudioError("CANCELLED", { reason: "requested" }, { cause: error });
  if (name === "TimeoutError") return new StudioError("CANCELLED", { reason: "timeout" }, { cause: error });
  return new StudioError("UNKNOWN", {}, { cause: error });
}

export function invalid(issues: Issue[], documentType?: string, cause?: unknown): StudioError<"INVALID_SCHEMA"> {
  const shown = issues.slice(0, MAX_ISSUES).map((issue) => ({ ...issue, pointer: issue.pointer.slice(0, 512) }));
  return new StudioError("INVALID_SCHEMA", { ...(documentType ? { documentType } : {}), issues: shown }, { cause });
}

interface SpecName {
  code: ErrorCode;
  /** The details that keep what the spec's name said. */
  details?: string;
  sections: string;
}

/**
 * Every error or status name the architecture spec uses, and the code it became
 * (M0-ADR-0005 holds the same table with reasons; a test keeps them equal).
 */
export const SPEC_ERROR_NAMES: Record<string, SpecName> = {
  INVALID_SCHEMA: { code: "INVALID_SCHEMA", sections: "5.4" },
  UNSUPPORTED_VERSION: { code: "UNSUPPORTED_VERSION", sections: "5.4" },
  SOURCE_UNAVAILABLE: { code: "SOURCE_UNAVAILABLE", sections: "5.4" },
  METADATA_INCOMPLETE: { code: "SOURCE_INCOMPLETE", details: "reason=metadata", sections: "5.4" },
  NOT_FOUND_OR_DENIED: { code: "NOT_FOUND_OR_DENIED", sections: "5.4" },
  IDENTITY_CONFLICT: { code: "IDENTITY_CONFLICT", sections: "5.4, 8.1, 9.3" },
  UNSATISFIABLE: { code: "UNSATISFIABLE", sections: "5.4" },
  PLAN_INVALID: { code: "PLAN_INVALID", sections: "5.4" },
  BUDGET_EXCEEDED: { code: "BUDGET_EXCEEDED", sections: "5.4" },
  PERMISSION_DENIED: { code: "PERMISSION_DENIED", sections: "5.4" },
  PLAN_STALE: { code: "PLAN_STALE", sections: "5.4, 9.3" },
  DIRTY_CONFLICT: { code: "DIRTY_CONFLICT", sections: "5.4" },
  INTEGRITY_FAILED: { code: "INTEGRITY_FAILED", sections: "5.4" },
  RECOVERY_REQUIRED: { code: "RECOVERY_REQUIRED", sections: "5.4, 10.3" },
  RECONCILIATION_REQUIRED: { code: "RECONCILIATION_REQUIRED", sections: "5.4" },
  CANCELLED: { code: "CANCELLED", sections: "5.4, 9.3, 29" },
  UNSUPPORTED_CAPABILITY: { code: "UNSUPPORTED_CAPABILITY", sections: "5.4" },
  UNKNOWN: { code: "UNKNOWN", sections: "5.4" },
  IMMUTABLE_RELEASE: { code: "IDENTITY_CONFLICT", details: "reason=immutableRelease", sections: "8.3" },
  VERSION_UNSAT: { code: "UNSATISFIABLE", details: "reason=version", sections: "9.3" },
  ENVIRONMENT_UNSAT: { code: "UNSATISFIABLE", details: "reason=environment", sections: "9.3" },
  SOURCE_INCOMPLETE: { code: "SOURCE_INCOMPLETE", sections: "9.2, 9.3" },
  MISSING_BLOB: { code: "SOURCE_UNAVAILABLE", details: "reason=missingBlob", sections: "9.3" },
  INVALID_MANIFEST: { code: "INVALID_SCHEMA", details: "documentType", sections: "9.3" },
  CYCLE_UNSUPPORTED: { code: "UNSUPPORTED_CAPABILITY", details: "capability=dependency.cycle", sections: "9.3" },
  UNSUPPORTED_CONSTRAINT: { code: "UNSUPPORTED_CAPABILITY", details: "capability=dependency.conflict", sections: "9.3" },
  MOUNT_COLLISION: { code: "PLAN_INVALID", details: "rule=mount.collision", sections: "9.3" },
  POLICY_DENIED: { code: "PERMISSION_DENIED", details: "reason=policy", sections: "9.3" },
  NEEDS_RECONCILIATION: { code: "RECONCILIATION_REQUIRED", sections: "20" },
  RESYNC_REQUIRED: { code: "RESYNC_REQUIRED", sections: "24" },
  UNSAT: { code: "UNSATISFIABLE", sections: "9.3, 29" },
  INCOMPLETE: { code: "SOURCE_INCOMPLETE", sections: "29" },
};
