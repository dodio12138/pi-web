// SourceSpan: a quote's exact place in an immutable source. Offsets are UTF-8
// bytes, half open: [startByte, endByte).
//
// The bytes counted depend on the target:
//   blob         the blob's raw bytes, a byte order mark included.
//   sessionText  the UTF-8 encoding of one *decoded* text block. A session file
//                holds the text JSON-escaped, so its raw bytes are never used.
// `sourceRevision` is the SHA-256 of exactly those bytes. For a blob that is its
// BlobDigest; for a text block it stays valid while the session file grows.

import { Type, type Static } from "typebox";
import { digestOf } from "#protocol/sha256.ts";
import { StudioError, invalid } from "#protocol/errors.ts";
import { SessionIdSchema } from "#protocol/ids.ts";
import { QuoteHashSchema, SourceRevisionSchema, withRule, type QuoteHash, type SourceRevision } from "#protocol/schema/common.ts";
import { strictObject } from "#protocol/schema/strict-object.ts";

const OffsetSchema = Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER });

export const SpanTargetSchema = Type.Union([
  strictObject({ kind: Type.Literal("blob") }),
  strictObject({
    kind: Type.Literal("sessionText"),
    sessionId: SessionIdSchema,
    /** The host's own persisted entry ID; opaque to Studio. */
    entryId: Type.String({ pattern: "^[!-~]{1,128}$" }),
    /** Index in the message's content list, non-text blocks counted. 0 when the content is one string. */
    blockIndex: OffsetSchema,
  }),
]);
export type SpanTarget = Static<typeof SpanTargetSchema>;

export const SourceSpanSchema = withRule(
  strictObject({
    target: SpanTargetSchema,
    sourceRevision: SourceRevisionSchema,
    startByte: OffsetSchema,
    endByte: OffsetSchema,
    quoteHash: QuoteHashSchema,
    /** A hint for people, such as a file path at a commit. Never used to find the text. */
    locator: Type.Optional(Type.String({ minLength: 1, maxLength: 1024 })),
  }),
  "span.emptyOrReversed",
  (span) => span.startByte < span.endByte,
);
export type SourceSpan = Static<typeof SourceSpanSchema>;

/** The bytes a `sessionText` span counts. A lone surrogate has no UTF-8 form, so it is refused rather than replaced. */
export function textBlockBytes(text: string): Uint8Array {
  if (!text.isWellFormed()) throw invalid([{ pointer: "", rule: "input.invalidUnicode" }]);
  return new TextEncoder().encode(text);
}

function quotedBytes(source: Uint8Array, startByte: number, endByte: number): Uint8Array {
  const issue = (rule: string, pointer: string) => invalid([{ pointer, rule }], "SourceSpan");
  if (!Number.isSafeInteger(startByte) || startByte < 0) throw issue("span.outOfRange", "/startByte");
  if (!Number.isSafeInteger(endByte) || endByte > source.byteLength) throw issue("span.outOfRange", "/endByte");
  if (startByte >= endByte) throw issue("span.emptyOrReversed", "");
  // 10xxxxxx continues a character that began earlier.
  const splits = (offset: number) => offset < source.byteLength && (source[offset] & 0xc0) === 0x80;
  if (splits(startByte)) throw issue("span.splitsCharacter", "/startByte");
  if (splits(endByte)) throw issue("span.splitsCharacter", "/endByte");
  return source.subarray(startByte, endByte);
}

function selectQuote(source: Uint8Array, startByte: number, endByte: number): { bytes: Uint8Array; text: string } {
  const bytes = quotedBytes(source, startByte, endByte);
  try {
    return { bytes, text: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes) };
  } catch (error) {
    throw invalid([{ pointer: "", rule: "input.invalidUnicode" }], "SourceSpan", error);
  }
}

/** Makes many spans of one text, which is digested once. `source` must be UTF-8 throughout, as from `textBlockBytes`. */
export function spansOf(source: Uint8Array, target: SpanTarget): (startByte: number, endByte: number) => SourceSpan {
  const sourceRevision = digestOf<SourceRevision>(source);
  return (startByte, endByte) => {
    const quote = quotedBytes(source, startByte, endByte);
    // All of it has the digest that is known already.
    return { target, sourceRevision, startByte, endByte, quoteHash: quote.length === source.length ? sourceRevision as string as QuoteHash : digestOf<QuoteHash>(quote) };
  };
}

export function createSourceSpan(
  source: Uint8Array,
  span: { target: SpanTarget; startByte: number; endByte: number; locator?: string },
): SourceSpan {
  selectQuote(source, span.startByte, span.endByte);
  return { ...spansOf(source, span.target)(span.startByte, span.endByte), ...(span.locator === undefined ? {} : { locator: span.locator }) };
}

/** The quoted text, only if `source` is the revision the span was made from. */
export function readSourceSpan(span: SourceSpan, source: Uint8Array): string {
  if (digestOf(source) !== span.sourceRevision) {
    throw new StudioError("INTEGRITY_FAILED", { reason: "sourceRevisionMismatch" });
  }
  const quote = selectQuote(source, span.startByte, span.endByte);
  if (digestOf(quote.bytes) !== span.quoteHash) throw new StudioError("INTEGRITY_FAILED", { reason: "quoteHashMismatch" });
  return quote.text;
}

/** Converts UTF-16 offsets, as JavaScript and ContextScope count, into byte offsets. */
export function utf16RangeToBytes(text: string, start: number, end: number): { startByte: number; endByte: number } {
  const encoded = textBlockBytes(text);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end > text.length || start > end) {
    throw invalid([{ pointer: "", rule: "span.outOfRange" }], "SourceSpan");
  }
  const splits = (offset: number) => /^[\ud800-\udbff][\udc00-\udfff]$/.test(text.slice(Math.max(offset - 1, 0), offset + 1));
  if (splits(start) || splits(end)) throw invalid([{ pointer: "", rule: "span.splitsCharacter" }], "SourceSpan");
  const startByte = Buffer.byteLength(text.slice(0, start), "utf8");
  const endByte = end === text.length ? encoded.byteLength : startByte + Buffer.byteLength(text.slice(start, end), "utf8");
  return { startByte, endByte };
}
