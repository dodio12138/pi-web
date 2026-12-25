// Which bytes of a session file something was read from. Pi only appends, so an
// older revision stays good exactly as long as it is still the file's beginning.

import { blobDigest, type RevisionChange, type SessionRevision } from "#core";

export type { RevisionChange, SessionRevision };

export function revisionOf(bytes: Uint8Array): SessionRevision {
  return Object.freeze({ byteLength: bytes.byteLength, digest: blobDigest(bytes) });
}

/** How the file got from `earlier` to `bytes`. A shorter file, or any changed byte below the old end, is stale. */
export function compareRevision(
  earlier: SessionRevision, bytes: Uint8Array, digestOfPrefix = (length: number) => blobDigest(bytes.subarray(0, length)),
): RevisionChange {
  const { byteLength, digest } = earlier;
  if (!Number.isSafeInteger(byteLength) || byteLength < 0 || byteLength > bytes.byteLength) return "stale";
  if (digestOfPrefix(byteLength) !== digest) return "stale";
  return byteLength === bytes.byteLength ? "same" : "appended";
}
