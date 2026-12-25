// Exact quotes from a session. A span counts the UTF-8 bytes of the *decoded*
// text block (M0-ADR-0008), which is what a person saw. The file holds the same
// text JSON-escaped, so `locateQuote` also gives the raw bytes it came from.

import {
  StudioError, createSourceSpan, invalid, readSourceSpan, textBlockBytes, utf16RangeToBytes, type EntryContent, type EntryPart, type SourceSpan, type StudioId,
} from "#core";
import { scanJson } from "#adapter/session/json-scan.ts";
import { lineText } from "#adapter/session/lines.ts";
import type { SessionRevision } from "#adapter/session/revision.ts";
import type { BranchCut, SessionEntry } from "#adapter/session/snapshot.ts";

export interface TextBlock {
  /** Position in the content list, other kinds of block counted. 0 when the content is one string. */
  blockIndex: number;
  text: string;
}

/** A quote and the state of the file it was taken from. */
export interface SessionReference {
  span: SourceSpan;
  revision: SessionRevision;
}

type Fields = Record<string, unknown>;

/** Where an entry's content stands. Only these two entry types have blocks a span can name. */
const CONTENT_PATHS: Record<string, readonly string[]> = { message: ["message", "content"], custom_message: ["content"] };

/** The text blocks of an entry. Thinking, images and tool calls are blocks too, but not text. */
export function textBlocksOf(entry: SessionEntry): TextBlock[] {
  const path = Object.hasOwn(CONTENT_PATHS, entry.type) ? CONTENT_PATHS[entry.type] : null;
  if (!path) return [];
  const content = path.reduce<unknown>((value, key) => (value as Fields)[key], entry.read());
  if (typeof content === "string") return [{ blockIndex: 0, text: content }];
  if (!Array.isArray(content)) return [];
  return content.flatMap((block: Fields | null, blockIndex) =>
    block?.type === "text" && typeof block.text === "string" ? [{ blockIndex, text: block.text }] : []);
}

const AUTHORS: Record<string, EntryContent["author"]> = { user: "human", assistant: "agent", toolResult: "tool" };

/** What an entry says, by the kinds of its parts. */
export function contentOf(entry: SessionEntry): EntryContent {
  if (!entry.recognized) return { role: "other", author: null, parts: [] };
  const value = entry.read();
  if (entry.type === "compaction" || entry.type === "branch_summary") {
    // An extension may write one, and need not ask a model. A span cannot name its text (M0-ADR-0008).
    return {
      role: "summary", author: value.fromHook === true ? null : "agent", parts: [{ kind: "other", blockIndex: 0 }],
      ...(entry.type === "compaction" ? { firstKeptEntryId: value.firstKeptEntryId as string } : {}),
    };
  }
  if (!Object.hasOwn(CONTENT_PATHS, entry.type)) return { role: null, author: null, parts: [] };
  const message = (entry.type === "message" ? value.message : value) as Fields;
  const { role, content, toolCallId, toolName, isError } = message;
  const isText = (item: unknown): item is string => typeof item === "string";
  const author = entry.type === "message" && Object.hasOwn(AUTHORS, role as string) ? AUTHORS[role as string] : null;
  const partOf = (block: Fields | null, blockIndex: number): EntryPart => {
    const kind = block?.type;
    if (kind === "text" && isText(block?.text)) return { kind, blockIndex, text: block.text };
    if (kind === "toolCall" && author === "agent" && isText(block?.id) && isText(block.name)) return { kind, blockIndex, callId: block.id, name: block.name };
    return { kind: kind === "thinking" || kind === "image" ? kind : "other", blockIndex };
  };
  return {
    role: author === "tool" ? "toolResult" : "message", author,
    // A command that the person ran has its text elsewhere.
    parts: isText(content) ? [{ kind: "text", blockIndex: 0, text: content }] : Array.isArray(content) ? content.map(partOf) : author === null ? [{ kind: "other", blockIndex: 0 }] : [],
    ...(author === "tool" && isText(toolCallId) ? { result: { callId: toolCallId, name: isText(toolName) ? toolName : "", isError: isError === true } } : {}),
  };
}

function entryOf(cut: BranchCut, entryId: string): SessionEntry {
  const entry = cut.entries.find(({ id }) => id === entryId);
  // On another branch or not there at all: the caller learns no more than that.
  if (!entry) throw new StudioError("NOT_FOUND_OR_DENIED", {});
  return entry;
}

function textOf(entry: SessionEntry, blockIndex: number): string {
  const block = textBlocksOf(entry).find((candidate) => candidate.blockIndex === blockIndex);
  if (!block) throw invalid([{ pointer: "/target/blockIndex", rule: "span.notText" }], "SourceSpan");
  return block.text;
}

/** Quotes text on this branch. `start` and `end` are UTF-16 offsets, as JavaScript counts them. */
export function quoteText(
  cut: BranchCut, sessionId: StudioId<"session">, quote: { entryId: string; blockIndex: number; start: number; end: number; locator?: string },
): SessionReference {
  const { entryId, blockIndex, start, end, locator } = quote;
  const text = textOf(entryOf(cut, entryId), blockIndex);
  const target = { kind: "sessionText", sessionId, entryId, blockIndex } as const;
  const span = createSourceSpan(textBlockBytes(text), { target, ...utf16RangeToBytes(text, start, end), ...(locator === undefined ? {} : { locator }) });
  return { span, revision: cut.snapshot.revision };
}

/**
 * The quoted text, if the file still begins with the bytes it was taken from.
 * Any change below that point makes the reference stale, even one that left this
 * text alone: what came before it may no longer be what it was.
 */
export function readReference(cut: BranchCut, { span, revision }: SessionReference): string {
  if (cut.snapshot.changeSince(revision) === "stale") throw new StudioError("INTEGRITY_FAILED", { reason: "sourceRevisionMismatch" });
  return readSpan(cut, span).text;
}

function readSpan(cut: BranchCut, span: SourceSpan) {
  const { target } = span;
  if (target.kind !== "sessionText") throw new StudioError("UNSUPPORTED_CAPABILITY", { capability: "span.blobInSession" });
  const entry = entryOf(cut, target.entryId);
  return { entry, target, text: readSourceSpan(span, textBlockBytes(textOf(entry, target.blockIndex))) };
}

/**
 * The raw bytes of the file that spell the quote: JSON string content, without
 * the surrounding quotation marks. Decoding them as JSON gives the quote again.
 */
export function locateQuote(cut: BranchCut, span: SourceSpan): { startByte: number; endByte: number } {
  const { entry, target, text: quote } = readSpan(cut, span);
  const line = lineText(cut.snapshot.rawBytes(entry), { startByte: 0, endByte: entry.endByte - entry.startByte });
  const base = CONTENT_PATHS[entry.type];
  // The content is one string, or a list of blocks.
  const wanted = [base, [...base, target.blockIndex, "text"]];
  let start = -1;
  scanJson(line, Infinity, (path, at) => {
    if (wanted.some((candidate) => candidate.length === path.length && candidate.every((part, index) => part === path[index]))) start = at + 1;
  });

  if (start === -1) throw new StudioError("UNKNOWN", {});

  let decodedBytes = 0;
  let at = start;
  const advanceTo = (byte: number) => {
    while (decodedBytes < byte) {
      const { length, bytes } = characterAt(line, at);
      at += length;
      decodedBytes += bytes;
    }
    return at;
  };
  const from = advanceTo(span.startByte);
  const to = advanceTo(span.endByte);
  if (JSON.parse(`"${line.slice(from, to)}"`) !== quote) throw new StudioError("UNKNOWN", {});
  const startByte = entry.startByte + Buffer.byteLength(line.slice(0, from));
  return { startByte, endByte: startByte + Buffer.byteLength(line.slice(from, to)) };
}

/** One character of a JSON string as written: its length there, and its UTF-8 length once decoded. */
function characterAt(json: string, at: number): { length: number; bytes: number } {
  if (json[at] !== "\\") {
    const codePoint = json.codePointAt(at) as number;
    return { length: codePoint > 0xffff ? 2 : 1, bytes: utf8Length(codePoint) };
  }
  if (json[at + 1] !== "u") return { length: 2, bytes: 1 };
  const unit = Number.parseInt(json.slice(at + 2, at + 6), 16);
  // Lone surrogates were refused with the text, so a high one has its other half next.
  return unit >= 0xd800 && unit <= 0xdbff ? { length: 12, bytes: 4 } : { length: 6, bytes: utf8Length(unit) };
}

const utf8Length = (codePoint: number) => (codePoint < 0x80 ? 1 : codePoint < 0x800 ? 2 : codePoint < 0x10000 ? 3 : 4);
