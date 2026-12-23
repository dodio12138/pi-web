// RFC 8785 JSON Canonicalization Scheme. ECMAScript's own number and string
// serialisation is what the RFC specifies, so the work here is ordering keys by
// UTF-16 code unit and refusing everything that is not a JSON value.

import { invalid } from "#protocol/errors.ts";

/** Deeper input is refused with a stable error instead of overflowing the stack. */
export const MAX_JSON_DEPTH = 256;

export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

/** Orders strings by UTF-16 code unit, the order RFC 8785 gives keys. Used for every sorted set in the protocol. */
export function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function pointerSegment(key: string): string {
  return key.replace(/~/g, "~0").replace(/\//g, "~1");
}

export function canonicalize(value: unknown): string {
  return write(value, "", 0);
}

export function canonicalBytes(value: unknown): Uint8Array {
  return new TextEncoder().encode(canonicalize(value));
}

/** Throws unless `value` is plain JSON data. */
export function assertJsonValue(value: unknown): asserts value is JsonValue {
  canonicalize(value);
}

function write(value: unknown, pointer: string, depth: number): string {
  if (value === null) return "null";
  switch (typeof value) {
    case "boolean":
      return value ? "true" : "false";
    case "number":
      if (!Number.isFinite(value)) throw refuse(pointer, "json.nonFiniteNumber");
      return JSON.stringify(value);
    case "string":
      return writeString(value, pointer);
    case "object":
      break;
    default:
      // undefined, function, symbol and bigint
      throw refuse(pointer, "json.unsupportedType");
  }
  // Cycles end here as well.
  if (depth >= MAX_JSON_DEPTH) throw refuse(pointer, "json.tooDeep");
  return Array.isArray(value) ? writeArray(value, pointer, depth) : writeObject(value, pointer, depth);
}

function writeString(value: string, pointer: string): string {
  // JSON.stringify would escape a lone surrogate; the RFC requires an error.
  if (!value.isWellFormed()) throw refuse(pointer, "json.loneSurrogate");
  return JSON.stringify(value);
}

function writeArray(value: unknown[], pointer: string, depth: number): string {
  // One own key per element plus `length`: no holes and no extra properties.
  if (Reflect.ownKeys(value).length !== value.length + 1) throw refuse(pointer, "json.irregularArray");
  const parts: string[] = [];
  for (let index = 0; index < value.length; index++) {
    parts.push(write(ownData(value, String(index), pointer), `${pointer}/${index}`, depth + 1));
  }
  return `[${parts.join(",")}]`;
}

function writeObject(value: object, pointer: string, depth: number): string {
  const prototype = Object.getPrototypeOf(value) as object | null;
  // Date, Map, class instances and anything that inherits data.
  if (prototype !== null && prototype !== Object.prototype) throw refuse(pointer, "json.notPlainObject");
  const keys = Reflect.ownKeys(value);
  if (keys.some((key) => typeof key === "symbol")) throw refuse(pointer, "json.symbolKey");
  const parts = (keys as string[]).sort(compareCodeUnits).map((key) => {
    const at = `${pointer}/${pointerSegment(key)}`;
    return `${writeString(key, pointer)}:${write(ownData(value, key, at), at, depth + 1)}`;
  });
  return `{${parts.join(",")}}`;
}

/** The value of a plain data property. An accessor could answer differently next time. */
function ownData(holder: object, key: string, pointer: string): unknown {
  const property = Object.getOwnPropertyDescriptor(holder, key);
  if (!property || !("value" in property) || !property.enumerable) throw refuse(pointer, "json.notDataProperty");
  return property.value;
}

function refuse(pointer: string, rule: string) {
  // A lone surrogate in a key would make the error itself unserialisable.
  return invalid([{ pointer: pointer.toWellFormed(), rule }]);
}
