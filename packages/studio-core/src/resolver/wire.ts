// The contract with the solver process: candidates are positions in a list,
// best first. No version or range crosses this line, so nothing on the other
// side can interpret one. packages/studio-solver/src/wire.rs is its other half.

import { Type, type Static } from "typebox";
import { Compile } from "typebox/compile";
import { decodeJson } from "#protocol/decode.ts";
import { strictObject } from "#protocol/schema/strict-object.ts";
import type { BlockingRule } from "#resolver/types.ts";

export const SOLVER_PROTOCOL = 1;

export interface SolverRequest {
  protocol: typeof SOLVER_PROTOCOL;
  maxSteps: number;
  explainSteps: number;
  /** The number of candidates of each package. */
  packages: number[];
  roots: { target: number; allowed: number[] }[];
  /** If `owner` is one of `candidates`, `target` is one of `allowed`, or absent where `orAbsent`. Only while one of `roots` counts, if given. */
  edges: { owner: number; candidates: number[]; target: number; allowed: number[]; orAbsent: boolean; roots?: number[] }[];
  exclusions: { package: number; candidates: number[]; kind: Exclude<BlockingRule, "cycle"> }[];
  first: number[];
  holds: { package: number; candidate: number }[];
}

const IndexSchema = Type.Integer({ minimum: 0, maximum: 0xffffffff });
const CountSchema = Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER });
const header = {
  protocol: Type.Literal(SOLVER_PROTOCOL),
  solver: Type.String({ minLength: 1, maxLength: 200 }),
  steps: CountSchema,
  solves: CountSchema,
};
const RuleSchema = Type.Union([Type.Literal("cycle"), Type.Literal("environment"), Type.Literal("policy"), Type.Literal("capability")]);
const IndexesSchema = Type.Array(IndexSchema, { uniqueItems: true });
const SolverAnswerSchema = Type.Union([
  strictObject({ ...header, status: Type.Literal("solved"), selected: Type.Array(Type.Union([IndexSchema, Type.Null()])) }),
  strictObject({
    ...header,
    status: Type.Literal("unsolvable"),
    blockedBy: Type.Array(RuleSchema, { uniqueItems: true }),
    core: strictObject({ roots: IndexesSchema, edges: IndexesSchema, exclusions: IndexesSchema, minimal: Type.Boolean() }),
    cycle: Type.Optional(Type.Array(Type.Array(IndexSchema, { minItems: 2, maxItems: 2 }), { minItems: 1 })),
  }),
  strictObject({ ...header, status: Type.Literal("stopped") }),
  strictObject({ ...header, status: Type.Literal("invalidRequest"), message: Type.String() }),
]);
export type SolverAnswer = Static<typeof SolverAnswerSchema>;
const answerValidator = Compile(SolverAnswerSchema);

export type DecodedAnswer = { ok: true; answer: SolverAnswer } | { ok: false; failure: "invalidAnswer" | "protocol"; found?: number; cause?: unknown };

/** Accepts only an answer that fits this very request. */
export function decodeSolverAnswer(bytes: Uint8Array, request: SolverRequest): DecodedAnswer {
  let value: unknown;
  try {
    value = decodeJson(bytes, { maxBytes: Math.max(bytes.byteLength, 1), maxDepth: 8, maxNodes: 10_000_000 });
  } catch (cause) {
    return { ok: false, failure: "invalidAnswer", cause };
  }
  // First of all: another protocol's answer may have any other shape.
  const header = value as { protocol?: unknown; status?: unknown } | null;
  const found = typeof header === "object" ? header?.protocol : undefined;
  if (typeof found === "number" && Number.isSafeInteger(found) && found >= 1 && (found !== SOLVER_PROTOCOL || header?.status === "unsupportedProtocol")) {
    return { ok: false, failure: "protocol", found };
  }
  if (!answerValidator.Check(value) || !fits(value as SolverAnswer, request)) return { ok: false, failure: "invalidAnswer" };
  return { ok: true, answer: value as SolverAnswer };
}

function fits(answer: SolverAnswer, request: SolverRequest): boolean {
  const candidate = (index: number, position: number) => position < (request.packages[index] ?? 0);
  if (answer.status === "solved") {
    return answer.selected.length === request.packages.length && answer.selected.every((position, index) => position === null || candidate(index, position));
  }
  if (answer.status !== "unsolvable") return true;
  const { core, cycle, blockedBy } = answer;
  const below = (list: number[], limit: number) => list.every((index) => index < limit);
  return core.roots.length > 0
    && below(core.roots, request.roots.length) && below(core.edges, request.edges.length) && below(core.exclusions, request.exclusions.length)
    && (cycle !== undefined) === (blockedBy.length === 1 && blockedBy[0] === "cycle")
    && (cycle ?? []).every(([index, position]) => candidate(index, position));
}
