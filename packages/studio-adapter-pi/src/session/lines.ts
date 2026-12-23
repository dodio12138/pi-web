// A session file as physical lines. Splitting happens on bytes: 0x0A is never
// part of a longer UTF-8 character, so a damaged line cannot spill into the next.

import { scanJson, type ScanProblem } from "#adapter/session/json-scan.ts";

export interface SessionLimits {
  /** Whole file. */
  maxFileBytes: number;
  /** One line. Images are stored inline, so lines of several MiB are normal. */
  maxLineBytes: number;
  /** Nested JSON collections in one line. */
  maxDepth: number;
}

export const DEFAULT_SESSION_LIMITS: Readonly<SessionLimits> = Object.freeze({
  maxFileBytes: 256 * 1024 * 1024,
  maxLineBytes: 64 * 1024 * 1024,
  maxDepth: 256,
});

export interface RawLine {
  /** Counted from 1, blank lines included. */
  number: number;
  /** Byte offsets in the file; `end` is before the newline. */
  startByte: number;
  endByte: number;
  /** Whether a newline follows. Only the last line can lack one. */
  terminated: boolean;
}

/** The lines that hold more than JSON whitespace. `start` skips a byte order mark. */
export function* contentLines(bytes: Uint8Array, start: number): Generator<RawLine> {
  let number = 1;
  for (let startByte = start; startByte < bytes.length; number++) {
    const newline = bytes.indexOf(0x0a, startByte);
    const endByte = newline === -1 ? bytes.length : newline;
    if (!isBlank(bytes, startByte, endByte)) yield { number, startByte, endByte, terminated: newline !== -1 };
    startByte = endByte + 1;
  }
}

function isBlank(bytes: Uint8Array, start: number, end: number): boolean {
  for (let at = start; at < end; at++) if (bytes[at] !== 0x20 && bytes[at] !== 0x09 && bytes[at] !== 0x0d) return false;
  return true;
}

export type LineProblem = ScanProblem | "line.incomplete" | "line.tooLong" | "line.invalidUtf8" | "line.syntax" | "line.notObject";

const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** A line's text. Throws on bytes that are not UTF-8: replacing them would show text nobody wrote. */
export function lineText(bytes: Uint8Array, line: Pick<RawLine, "startByte" | "endByte">): string {
  return decoder.decode(bytes.subarray(line.startByte, line.endByte));
}

export function readLine(bytes: Uint8Array, line: RawLine, limits: SessionLimits): { value: Record<string, unknown> } | { problem: LineProblem } {
  if (line.endByte - line.startByte > limits.maxLineBytes) return { problem: "line.tooLong" };
  let text: string;
  let value: unknown;
  try {
    text = lineText(bytes, line);
  } catch {
    return { problem: line.terminated ? "line.invalidUtf8" : "line.incomplete" };
  }
  try {
    value = JSON.parse(text);
  } catch {
    // No proper prefix of a JSON object is itself valid JSON, so an unterminated
    // line that does parse is whole, and one that does not may still be growing.
    return { problem: line.terminated ? "line.syntax" : "line.incomplete" };
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return { problem: "line.notObject" };
  const problem = scanJson(text, limits.maxDepth);
  return problem ? { problem } : { value: value as Record<string, unknown> };
}
