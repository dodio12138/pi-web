// Building blocks every protocol schema shares. TypeBox is the only schema
// source: the TypeScript types and the committed JSON Schema both derive from it.

import { Type, type Static, type TSchema } from "typebox";
import semver from "semver";
import { relativePathProblem } from "#protocol/path.ts";

export const RULES_KEYWORD = "x-studio-rules";

/**
 * Adds a check JSON Schema cannot express. The rule name is what a failed check
 * reports, and it is written into the generated schema under `x-studio-rules`
 * so another implementation knows which checks it still owes.
 */
export function withRule<T extends TSchema>(schema: T, rule: string, check: (value: Static<T>) => boolean) {
  const refined = Type.Refine(schema, (value) => check(value as Static<T>), () => rule);
  const known = (schema as Record<string, unknown>)[RULES_KEYWORD];
  Object.assign(refined, { [RULES_KEYWORD]: [...(Array.isArray(known) ? known : []), rule] });
  return refined;
}

declare const brand: unique symbol;
/** A string type that a plain string, or another brand, is not assignable to. */
export type Brand<Name extends string> = string & { readonly [brand]: Name };

export const DIGEST_PATTERN = "^sha256:[0-9a-f]{64}$";
function digestSchema<Name extends string>(title: Name) {
  return Type.Unsafe<Brand<Name>>(Type.String({ pattern: DIGEST_PATTERN, title }));
}

/** SHA-256 of raw bytes. */
export const BlobDigestSchema = digestSchema("BlobDigest");
export type BlobDigest = Static<typeof BlobDigestSchema>;
/** Digest of a canonical tree manifest. */
export const TreeDigestSchema = digestSchema("TreeDigest");
export type TreeDigest = Static<typeof TreeDigestSchema>;
/** Digest of a canonical ResourceManifest. */
export const RevisionDigestSchema = digestSchema("RevisionDigest");
export type RevisionDigest = Static<typeof RevisionDigestSchema>;
/** Digest of the whitelisted fields of a ProjectLock. */
export const LockDigestSchema = digestSchema("LockDigest");
export type LockDigest = Static<typeof LockDigestSchema>;
/** Digest of the resolver's fixed input; how it is computed belongs to the resolver. */
export const InputDigestSchema = digestSchema("InputDigest");
export type InputDigest = Static<typeof InputDigestSchema>;
/** Digest of the policy a grant was issued under. */
export const PolicyDigestSchema = digestSchema("PolicyDigest");
export type PolicyDigest = Static<typeof PolicyDigestSchema>;
/** A locked instance's identity: derived from its content, so not a random ID. */
export const InstanceIdSchema = digestSchema("InstanceId");
export type InstanceId = Static<typeof InstanceIdSchema>;
/** SHA-256 of exactly the bytes a SourceSpan's offsets count. */
export const SourceRevisionSchema = digestSchema("SourceRevision");
export type SourceRevision = Static<typeof SourceRevisionSchema>;
/** SHA-256 of the bytes a SourceSpan selects. */
export const QuoteHashSchema = digestSchema("QuoteHash");
export type QuoteHash = Static<typeof QuoteHashSchema>;

export const SchemaVersionSchema = Type.Literal(1);

/** A path inside a package or project; the full rules are in path.ts. */
export const RelativePathSchema = withRule(
  Type.String({ minLength: 1, maxLength: 1024, pattern: "^[^/\\\\]+(/[^/\\\\]+)*$" }),
  "path.unsafe",
  (value) => relativePathProblem(value) === null,
);

/** A published version: canonical SemVer without build metadata. */
export const ReleaseVersionSchema = withRule(
  Type.String({ minLength: 5, maxLength: 256, pattern: "^[0-9]+\\.[0-9]+\\.[0-9]+(-[0-9A-Za-z.-]+)?$" }),
  "version.notCanonicalSemver",
  (value) => semver.valid(value) === value,
);

/** A node-semver range. Tags such as `latest`, URLs and blank text are not ranges. */
export const VersionRangeSchema = withRule(
  Type.String({ minLength: 1, maxLength: 256 }),
  "range.notNodeSemver",
  (value) => value.trim() === value && semver.validRange(value) !== null,
);

/** UTC only, so two records of one instant cannot differ by zone. */
export const UtcTimestampSchema = withRule(
  Type.String({ maxLength: 30, pattern: "^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\\.[0-9]{1,9})?Z$" }),
  "timestamp.notUtcInstant",
  isUtcTimestamp,
);

export function isUtcTimestamp(value: string): boolean {
  const match = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.\d{1,9})?Z$/.exec(value);
  if (!match) return false;
  // Date rolls 30 February over to March; a real instant reads back unchanged.
  const time = Date.parse(`${match[1]}Z`);
  return !Number.isNaN(time) && new Date(time).toISOString().slice(0, 19) === match[1];
}

/** Human-readable text for display. */
export const LabelSchema = Type.String({ minLength: 1, maxLength: 256 });

/** A name that refers to local configuration, such as a policy or a runtime profile. */
export const ConfigRefSchema = Type.String({ pattern: "^[a-z0-9][a-z0-9._-]{0,127}$" });

export const ENVIRONMENT_KEY_PATTERN = "^[a-z][A-Za-z0-9._-]{0,63}$";
const EnvironmentValueSchema = Type.String({ minLength: 1, maxLength: 256 });
export const EnvironmentSchema = Type.Record(Type.String({ pattern: ENVIRONMENT_KEY_PATTERN }), EnvironmentValueSchema, {
  additionalProperties: false,
});
export const EnvironmentRequirementSchema = Type.Record(
  Type.String({ pattern: ENVIRONMENT_KEY_PATTERN }),
  Type.Union([EnvironmentValueSchema, Type.Array(EnvironmentValueSchema, { minItems: 1, uniqueItems: true })]),
  { additionalProperties: false },
);
