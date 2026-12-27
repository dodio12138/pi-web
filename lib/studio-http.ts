import type { PublicError } from "@/packages/studio-core/src/protocol/errors";
import { hasJsonContentType, isApiRequestAllowed } from "./request-security";
import { isDamageError, noteDamage } from "./studio-trouble";

// How a Studio route answers (docs/agents/studio.md): always JSON, and an error
// as Studio's public one. The import above is a type only: this file must not
// load Studio's code.

type ErrorCode = PublicError["code"];

const STATUS: Record<ErrorCode, number> = {
  // What was asked for, or what stands in the project, does not hold together.
  INVALID_SCHEMA: 422,
  UNSUPPORTED_VERSION: 422,
  UNSUPPORTED_CAPABILITY: 422,
  UNSATISFIABLE: 422,
  PLAN_INVALID: 422,
  SOURCE_INCOMPLETE: 422,
  BUDGET_EXCEEDED: 422,
  PERMISSION_DENIED: 403,
  NOT_FOUND_OR_DENIED: 404,
  // Something else is there, or happened since: look again.
  PLAN_STALE: 409,
  DIRTY_CONFLICT: 409,
  IDENTITY_CONFLICT: 409,
  RECOVERY_REQUIRED: 409,
  RECONCILIATION_REQUIRED: 409,
  RESYNC_REQUIRED: 409,
  SOURCE_UNAVAILABLE: 503,
  CANCELLED: 503,
  INTEGRITY_FAILED: 500,
  UNKNOWN: 500,
};

/** SOURCE_UNAVAILABLE has one reason of its own: somebody holds the project's lock. */
export function studioErrorStatus(error: PublicError): number {
  return error.code === "SOURCE_UNAVAILABLE" && error.details.reason === "busy" ? 409 : STATUS[error.code];
}

/** An error of Pi Web's own part, in the same form as Studio's. The message must hold no path. */
export class StudioRequestError extends Error {
  constructor(readonly status: number, readonly code: ErrorCode, message: string, readonly details: Record<string, unknown> = {}, options?: ErrorOptions) {
    super(message, options);
  }
  toPublic(): PublicError {
    return { code: this.code, message: this.message, details: this.details } as PublicError;
  }
}

export interface StudioAnswer {
  status?: number;
  /** A string is JSON already. */
  body: object | string;
}

const json = ({ status = 200, body }: StudioAnswer) => new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });

export const isStudioError = (error: unknown): error is Error & { toPublic(): PublicError } => error instanceof Error && typeof (error as { toPublic?: unknown }).toPublic === "function";

function failure(error: unknown): StudioAnswer {
  if (!isStudioError(error)) {
    // Its text may hold a path of this machine, so it goes to the server's own log only.
    console.error("[studio]", error);
    return { status: 500, body: { error: { code: "UNKNOWN", message: "Something went wrong in Studio. The server's log says more.", details: {} } } };
  }
  const known = error.toPublic();
  // Pi Web's own says all there is to say.
  if (error instanceof StudioRequestError) return { status: error.status, body: { error: known } };
  const status = studioErrorStatus(known);
  if (status === 500) console.error("[studio]", error);
  return { status, body: { error: known } };
}

/**
 * Refuses whatever does not say that it comes from a page of Pi Web. A browser
 * puts the origin on every POST and lets no page change it, so this keeps out
 * other sites, previews, and a program that did not think of it. It proves
 * nothing: whoever wants to can write the same header (M4-ADR-0068).
 */
export function assertFromPage(request: Request): void {
  if (!request.headers.get("origin") || (request.headers.get("sec-fetch-site") ?? "same-origin") !== "same-origin") throw new StudioRequestError(403, "PERMISSION_DENIED", "Only Pi Web's own page may ask for this.", { reason: "policy" });
}

/** What was damaged in what somebody has just asked for: that is all that the settings know of it, until the person has it looked into. */
function learnFrom(settings: unknown, body: StudioAnswer["body"]): void {
  const studioRoot = (settings as { studioRoot?: unknown } | null | undefined)?.studioRoot;
  if (typeof studioRoot !== "string" || typeof body === "string") return;
  const { error, problems } = body as { error?: PublicError; problems?: unknown };
  const met = [error, ...(Array.isArray(problems) ? problems.map((problem: { error?: PublicError }) => problem.error) : [])];
  if (met.some((one) => one && isDamageError(one))) noteDamage(studioRoot);
}

/**
 * One request: the checks of every route that changes files, then `work`, and
 * its result or error as JSON. `before` comes ahead of the body: it says whether
 * Studio is on, and what `work` gets first.
 */
export async function answerStudio<T>(request: Request, before: () => T, work: (settings: T, body: unknown) => Promise<StudioAnswer>): Promise<Response> {
  let given: T | undefined;
  try {
    if (!isApiRequestAllowed(request)) throw new StudioRequestError(403, "PERMISSION_DENIED", "Untrusted API request", { reason: "policy" });
    const settings = given = before();
    const answered = async (body: unknown) => { const answer = await work(settings, body); learnFrom(settings, answer.body); return json(answer); };
    if (request.method === "GET" || request.method === "HEAD") return await answered(undefined);
    if (!hasJsonContentType(request)) throw new StudioRequestError(415, "INVALID_SCHEMA", "Content-Type must be application/json", { issues: [{ pointer: "", rule: "request.contentType" }] });
    const body: unknown = await request.json().catch((cause: unknown) => {
      throw new StudioRequestError(400, "INVALID_SCHEMA", "The request is not JSON.", { issues: [{ pointer: "", rule: "request.notJson" }] }, { cause });
    });
    return await answered(body);
  } catch (error) {
    if (isStudioError(error)) learnFrom(given, { error: error.toPublic() });
    return json(failure(error));
  }
}
