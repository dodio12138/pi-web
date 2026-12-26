// The entry point for reading any protocol document: version first, then the
// schema with its rules, then critical extensions.

import type { Static } from "typebox";
import { Compile } from "typebox/compile";
import { assertJsonValue } from "#protocol/canonical.ts";
import { decodeJson, decodeYaml, type DecodeLimits } from "#protocol/decode.ts";
import { StudioError, invalid, MAX_ISSUES, type Issue } from "#protocol/errors.ts";
import { RuntimeEventSchema } from "#protocol/events.ts";
import { HostCapabilitiesSchema } from "#protocol/host.ts";
import { DependencySpecSchema, ExactReleaseRefSchema, ReleaseRecordSchema, ResourceManifestSchema, TreeManifestSchema } from "#protocol/manifest.ts";
import { BindingSchema, ProjectLockSchema, ProjectManifestSchema } from "#protocol/project.ts";
import { GrantSchema, ScopeSchema } from "#protocol/scope.ts";
import { SourceSpanSchema } from "#protocol/spans.ts";
import { StudioManifestSchema } from "#protocol/studio.ts";
import { TaskSchema } from "#protocol/task.ts";
import { SCHEMA_VERSION, assessSchemaVersion } from "#protocol/version.ts";
import { WorkflowSchema } from "#protocol/workflow.ts";

export const DOCUMENT_SCHEMAS = {
  ResourceManifest: ResourceManifestSchema,
  TreeManifest: TreeManifestSchema,
  ReleaseRecord: ReleaseRecordSchema,
  StudioManifest: StudioManifestSchema,
  ProjectManifest: ProjectManifestSchema,
  ProjectLock: ProjectLockSchema,
  Task: TaskSchema,
  Workflow: WorkflowSchema,
  RuntimeEvent: RuntimeEventSchema,
  // Parts of the documents above, or records whose container carries the version.
  ExactReleaseRef: ExactReleaseRefSchema,
  DependencySpec: DependencySpecSchema,
  Binding: BindingSchema,
  Scope: ScopeSchema,
  Grant: GrantSchema,
  SourceSpan: SourceSpanSchema,
  HostCapabilities: HostCapabilitiesSchema,
} as const;
export type DocumentType = keyof typeof DOCUMENT_SCHEMAS;
export type DocumentOf<T extends DocumentType> = Static<(typeof DOCUMENT_SCHEMAS)[T]>;

export interface ParseOptions {
  /** Extensions the caller implements. Only a critical extension missing here is an error. */
  knownExtensions?: ReadonlySet<string>;
}

interface Validator {
  Check(value: unknown): boolean;
  Errors(value: unknown): Iterable<{ keyword: string; instancePath: string; message: string }>;
}
const validators = new Map<DocumentType, Validator>();

function validatorFor(type: DocumentType): Validator {
  let validator = validators.get(type);
  if (!validator) {
    validator = Compile(DOCUMENT_SCHEMAS[type]) as unknown as Validator;
    validators.set(type, validator);
  }
  return validator;
}

/** Checks plain data and returns it typed. Unknown ordinary extensions stay in place untouched. */
export function parseDocument<T extends DocumentType>(type: T, value: unknown, options: ParseOptions = {}): DocumentOf<T> {
  if (!Object.hasOwn(DOCUMENT_SCHEMAS, type)) throw new StudioError("UNSUPPORTED_CAPABILITY", { capability: "document.unknownType" });
  assertJsonValue(value);
  if ("schemaVersion" in DOCUMENT_SCHEMAS[type].properties) checkVersion(type, value);
  const validator = validatorFor(type);
  if (!validator.Check(value)) throw invalid(schemaIssues(validator.Errors(value)), type);
  const extensions = (value as { extensions?: Record<string, unknown> }).extensions ?? {};
  for (const [name, extension] of Object.entries(extensions)) {
    const isCritical = (extension as { critical?: unknown } | null)?.critical === true;
    if (isCritical && !options.knownExtensions?.has(name)) {
      throw new StudioError("UNSUPPORTED_CAPABILITY", { capability: `extension:${name}` });
    }
  }
  return value as DocumentOf<T>;
}

export function parseYamlDocument<T extends DocumentType>(
  type: T, input: string | Uint8Array, options?: ParseOptions, limits?: DecodeLimits,
): DocumentOf<T> {
  return parseDocument(type, decodeYaml(input, limits), options);
}

export function parseJsonDocument<T extends DocumentType>(
  type: T, input: string | Uint8Array, options?: ParseOptions, limits?: DecodeLimits,
): DocumentOf<T> {
  return parseDocument(type, decodeJson(input, limits), options);
}

/** Before the schema: a newer document fails for being newer, not for its unknown fields. */
function checkVersion(documentType: DocumentType, value: unknown): void {
  const found = typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as { schemaVersion?: unknown }).schemaVersion
    : undefined;
  const status = assessSchemaVersion(found);
  if (status === "current") return;
  if (status === "invalid") throw invalid([{ pointer: "/schemaVersion", rule: "version.invalid" }], documentType);
  throw new StudioError("UNSUPPORTED_VERSION", {
    documentType,
    found: found as number,
    supported: SCHEMA_VERSION,
    direction: status === "newer" ? "newer" : "older",
  });
}

const RULE_NAME = /^[a-z][A-Za-z0-9]*(\.[a-z][A-Za-z0-9]*)+$/;

/** A validator's errors as public issues: where and which rule, never the value. */
export function schemaIssues(errors: Iterable<{ keyword: string; instancePath: string; message: string }>): Issue[] {
  const issues = new Map<string, Issue>();
  for (const { keyword, instancePath: pointer, message } of errors) {
    // Its companion "boolean" error points at the unknown field itself.
    if (keyword === "additionalProperties") continue;
    const rule = keyword === "boolean" ? "schema.unknownField"
      : keyword === "~refine" && RULE_NAME.test(message) ? message
      : `schema.${keyword.replace(/[^A-Za-z0-9]/g, "")}`;
    issues.set(`${pointer} ${rule}`, { pointer, rule });
    if (issues.size >= MAX_ISSUES) break;
  }
  return issues.size > 0 ? [...issues.values()] : [{ pointer: "", rule: "schema.invalid" }];
}
