// Strict decoding of YAML and JSON text into plain JSON data. Both formats let
// two readers see different data in one file (duplicate keys, aliases, YAML 1.1
// scalars, silently rounded integers); every such case is rejected here.

import {
  EVENT_ID, NOT_RESOLVED, SCALAR_STYLE, YAMLException,
  boolCoreTag, boolJsonTag, boolYaml11Tag, floatCoreTag, floatJsonTag, floatYaml11Tag, getScalarValue,
  intCoreTag, intJsonTag, intYaml11Tag, nullCoreTag, nullJsonTag, nullYaml11Tag, parseEvents, timestampTag,
} from "js-yaml";
import { pointerSegment, type JsonValue } from "#protocol/canonical.ts";
import { invalid, type StudioError } from "#protocol/errors.ts";

export interface DecodeLimits {
  /** Size of the UTF-8 text. */
  maxBytes: number;
  /** Nested collections; a scalar at the top has depth 0. */
  maxDepth: number;
  /** Collections, scalars and keys together. */
  maxNodes: number;
}

export const DEFAULT_DECODE_LIMITS: Readonly<DecodeLimits> = Object.freeze({
  maxBytes: 1024 * 1024,
  maxDepth: 32,
  maxNodes: 100_000,
});

type Where = { pointer?: string; line?: number; column?: number };
const fail = (rule: string, where: Where = {}, cause?: unknown): StudioError =>
  invalid([{ pointer: "", ...where, rule }], undefined, cause);

/** Strict UTF-8 text without its byte order mark, within the size limit. */
function readText(input: string | Uint8Array, limits: DecodeLimits): string {
  let text: string;
  if (typeof input === "string") {
    // A UTF-16 unit is at least one UTF-8 byte, so this bounds the exact count below.
    if (input.length > limits.maxBytes || Buffer.byteLength(input, "utf8") > limits.maxBytes) throw fail("input.tooLarge");
    if (!input.isWellFormed()) throw fail("input.invalidUnicode");
    text = input;
  } else {
    if (input.byteLength > limits.maxBytes) throw fail("input.tooLarge");
    try {
      text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(input);
    } catch (error) {
      throw fail("input.invalidUnicode", {}, error);
    }
  }
  return text.startsWith("\ufeff") ? text.slice(1) : text;
}

type Container = { pointer: string } & (
  | { kind: "document"; value: JsonValue | undefined }
  | { kind: "array"; value: JsonValue[] }
  | { kind: "object"; value: { [key: string]: JsonValue }; keys: Set<string>; key: string | null }
);

/** Builds the value while enforcing what YAML and JSON share: node count, depth and unique keys. */
class Builder {
  private readonly stack: Container[] = [{ kind: "document", pointer: "", value: undefined }];
  private nodes = 0;
  private readonly limits: DecodeLimits;

  constructor(limits: DecodeLimits) {
    this.limits = limits;
  }

  private get top(): Container {
    return this.stack[this.stack.length - 1];
  }

  get atKey(): boolean {
    return this.top.kind === "object" && this.top.key === null;
  }

  /** Where the next value goes. */
  get pointer(): string {
    const { top } = this;
    if (top.kind === "array") return `${top.pointer}/${top.value.length}`;
    if (top.kind === "object" && top.key !== null) return `${top.pointer}/${pointerSegment(top.key)}`;
    return top.pointer;
  }

  private count(): void {
    if (++this.nodes > this.limits.maxNodes) throw fail("input.tooManyNodes");
  }

  key(key: string): void {
    this.count();
    const { top } = this;
    if (top.kind !== "object") throw fail("input.syntax");
    if (!key.isWellFormed()) throw fail("input.invalidUnicode", { pointer: top.pointer });
    if (key === "__proto__") throw fail("key.reserved", { pointer: top.pointer });
    if (top.keys.has(key)) throw fail("key.duplicate", { pointer: `${top.pointer}/${pointerSegment(key)}` });
    top.keys.add(key);
    top.key = key;
  }

  value(value: JsonValue): void {
    this.count();
    const { top } = this;
    if (typeof value === "string" && !value.isWellFormed()) throw fail("input.invalidUnicode", { pointer: this.pointer });
    if (top.kind === "array") top.value.push(value);
    else if (top.kind === "object") {
      if (top.key === null) throw fail("input.syntax");
      top.value[top.key] = value;
      top.key = null;
    } else top.value = value;
  }

  open(kind: "array" | "object"): void {
    // The document itself is the first stack entry.
    if (this.stack.length > this.limits.maxDepth) throw fail("input.tooDeep");
    const { pointer } = this;
    if (kind === "array") {
      const value: JsonValue[] = [];
      this.value(value);
      this.stack.push({ kind, pointer, value });
    } else {
      const value: { [key: string]: JsonValue } = {};
      this.value(value);
      this.stack.push({ kind, pointer, value, keys: new Set(), key: null });
    }
  }

  close(): void {
    this.stack.pop();
  }

  result(): JsonValue {
    const root = this.stack[0];
    if (root.kind !== "document" || root.value === undefined) throw fail("input.empty");
    return root.value;
  }
}

/**
 * Refuses a literal that cannot be trusted as a double: too large, rounded to
 * zero, or at 2^53 and beyond, where doubles skip integers. The last test looks
 * at the value, not the notation: every integer outside the safe range reads as
 * a double outside it, however it was written, so no digits need examining.
 * Fractions inside the range keep their usual rounding to the nearest double.
 */
function numberProblem(literal: string, value: number): string | null {
  if (!Number.isFinite(value)) return "number.outOfRange";
  if (value === 0 && /[1-9]/.test(literal.split(/e/i, 1)[0])) return "number.outOfRange";
  if (Math.abs(value) > Number.MAX_SAFE_INTEGER) return "number.unsafeInteger";
  return null;
}

/** YAML's JSON schema: what we read a plain scalar as. */
const JSON_READINGS = [nullJsonTag, boolJsonTag, intJsonTag, floatJsonTag];
/** What other YAML readers may take a plain scalar for. */
const OTHER_READINGS = [
  nullCoreTag, boolCoreTag, intCoreTag, floatCoreTag,
  nullYaml11Tag, boolYaml11Tag, intYaml11Tag, floatYaml11Tag, timestampTag,
];

/**
 * A plain (unquoted) scalar under YAML's JSON schema. Text that a YAML 1.1 or
 * core-schema reader would take for something else (`no`, `~`, `012`, `1:30`,
 * a date, an empty value) is rejected: the author must quote it.
 */
function plainScalar(text: string): JsonValue {
  let value: null | boolean | number | string = text;
  for (const tag of JSON_READINGS) {
    const read = tag.resolve(text, false, tag.tagName);
    if (read === NOT_RESOLVED) continue;
    value = read as null | boolean | number;
    break;
  }
  if (typeof value === "number") {
    const problem = numberProblem(text, value);
    if (problem) throw fail(problem);
  } else if (value === text && /^-?[0-9]+(\.[0-9]*)?([eE][-+]?[0-9]+)?$/.test(text) && !Number.isFinite(Number(text))) {
    throw fail("number.outOfRange");
  }
  // `y` and `n` are booleans in the YAML 1.1 text only; its common readers keep them as strings.
  if (!/^[yn]$/i.test(text)) {
    for (const tag of OTHER_READINGS) {
      const other: unknown = tag.resolve(text, false, tag.tagName);
      if (other !== NOT_RESOLVED && other !== value) throw fail("yaml.ambiguousScalar");
    }
  }
  return value;
}

export function decodeYaml(input: string | Uint8Array, limits: DecodeLimits = DEFAULT_DECODE_LIMITS): JsonValue {
  const text = readText(input, limits);
  let events: ReturnType<typeof parseEvents>;
  try {
    // js-yaml counts a nested scalar as a level too. Its limit only has to stop
    // runaway nesting early; the builder below applies the exact one.
    events = parseEvents(text, { maxDepth: limits.maxDepth + 2 });
  } catch (error) {
    if (!(error instanceof YAMLException)) throw fail("yaml.syntax", {}, error);
    const where = error.mark ? { line: error.mark.line + 1, column: error.mark.column + 1 } : {};
    throw fail(/maxDepth/.test(error.reason) ? "input.tooDeep" : "yaml.syntax", where, error);
  }

  // Before any value exists: an alias bomb must never be expanded.
  let documents = 0;
  for (const event of events) {
    if (event.type === EVENT_ID.POP) continue;
    if (event.type === EVENT_ID.DOCUMENT) {
      if (++documents > 1) throw fail("yaml.multipleDocuments");
      if (event.directives.length > 0) throw fail("yaml.directive");
      continue;
    }
    if (event.type === EVENT_ID.ALIAS) throw fail("yaml.alias", position(text, event.anchorStart));
    if (event.anchorStart !== -1) throw fail("yaml.anchor", position(text, event.anchorStart));
    if (event.tagStart !== -1) throw fail("yaml.tag", position(text, event.tagStart));
  }

  const builder = new Builder(limits);
  const open: ("document" | "collection")[] = [];
  for (const event of events) {
    switch (event.type) {
      case EVENT_ID.DOCUMENT:
        open.push("document");
        break;
      case EVENT_ID.SEQUENCE:
      case EVENT_ID.MAPPING:
        if (builder.atKey) throw fail("key.notString", position(text, event.start));
        builder.open(event.type === EVENT_ID.SEQUENCE ? "array" : "object");
        open.push("collection");
        break;
      case EVENT_ID.SCALAR: {
        const source = getScalarValue(text, event);
        const isPlain = event.style === SCALAR_STYLE.PLAIN;
        // Finding a line takes a scan, so only a failure looks for it.
        const where = () => position(text, event.valueStart);
        if (builder.atKey) {
          if (isPlain && source === "<<") throw fail("yaml.mergeKey", where());
          const key = isPlain ? withPosition(where, () => plainScalar(source)) : source;
          if (typeof key !== "string") throw fail("key.notString", where());
          builder.key(key);
        } else {
          builder.value(isPlain ? withPosition(() => ({ ...where(), pointer: builder.pointer }), () => plainScalar(source)) : source);
        }
        break;
      }
      case EVENT_ID.POP:
        if (open.pop() === "collection") builder.close();
        break;
      default:
        throw fail("yaml.syntax");
    }
  }
  return builder.result();
}

function position(text: string, offset: number): Where {
  if (offset < 0) return {};
  const before = text.slice(0, offset);
  return { line: before.split(/\r\n|\r|\n/).length, column: offset - Math.max(before.lastIndexOf("\n"), before.lastIndexOf("\r")) };
}

/** Adds where it happened to a problem found in a bare scalar. */
function withPosition<T>(where: () => Where, read: () => T): T {
  try {
    return read();
  } catch (error) {
    const details = (error as StudioError).details as { issues?: { rule: string }[] };
    if (!details?.issues) throw error;
    throw fail(details.issues[0].rule, where());
  }
}

export function decodeJson(input: string | Uint8Array, limits: DecodeLimits = DEFAULT_DECODE_LIMITS): JsonValue {
  const text = readText(input, limits);
  try {
    // Decides the grammar; the scan below then only sees valid tokens.
    JSON.parse(text);
  } catch (error) {
    throw fail("json.syntax", {}, error);
  }
  const builder = new Builder(limits);
  for (const [token] of text.matchAll(/"(?:[^"\\]|\\.)*"|[{}[\]]|[^\s{}[\]:,"]+/g)) {
    if (token === "{") builder.open("object");
    else if (token === "[") builder.open("array");
    else if (token === "}" || token === "]") builder.close();
    else {
      const value = JSON.parse(token) as string | number | boolean | null;
      if (builder.atKey) builder.key(value as string);
      else {
        const problem = typeof value === "number" ? numberProblem(token, value) : null;
        if (problem) throw fail(problem, { pointer: builder.pointer });
        builder.value(value);
      }
    }
  }
  return builder.result();
}
