// Getting a session's bytes. This is the only file here that touches the disk,
// and the handle it uses is opened for reading only.

import { StudioError, invalid, readFromStart, withFileInsideRoot } from "#core";
import { DEFAULT_SESSION_LIMITS } from "#adapter/session/lines.ts";

const ATTEMPTS = 3;

/**
 * The bytes of `fileName` in `directory` as they were at one moment. Pi may be
 * appending: the result is then a prefix of the file. If the bytes change while
 * they are read, no such moment can be proved and the read is refused. A writer
 * that pauses halfway through a rewrite cannot be noticed: the file is then
 * really in that state, and only an earlier revision shows that it changed.
 */
export async function readSessionBytes(
  directory: string, fileName: string, maxBytes: number = DEFAULT_SESSION_LIMITS.maxFileBytes,
): Promise<Uint8Array> {
  return withFileInsideRoot(directory, fileName, {}, (handle) => readUnchanged(handle, maxBytes));
}

type ReadableHandle = Parameters<typeof readFromStart>[0];

/** Exported for tests, which cannot time a real writer to the byte. */
export async function readUnchanged(handle: ReadableHandle, maxBytes: number): Promise<Uint8Array> {
  for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
    const { size } = await handle.stat({ bigint: true });
    if (size > BigInt(maxBytes)) throw invalid([{ pointer: "", rule: "input.tooLarge" }], "PiSession");
    // Read twice: an append leaves these bytes alone, a rewrite does not. File
    // times would be cheaper, but some systems update them only every few milliseconds.
    const first = Buffer.alloc(Number(size));
    const second = Buffer.alloc(first.length);
    if ((await readFromStart(handle, first)) < first.length || (await readFromStart(handle, second)) < first.length) continue;
    if (first.equals(second)) return first;
  }
  throw new StudioError("SOURCE_UNAVAILABLE", { reason: "busy" }, { retryable: true });
}
