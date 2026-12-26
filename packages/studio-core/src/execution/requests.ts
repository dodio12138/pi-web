// A request that may be sent twice is done once (M4-ADR-0069, acceptance A01): a
// page that lost the answer asks again with the same ID. The ID is written down
// in the first transaction that changes something for it, so after a kill it is
// either there with that change, or neither is.

import { randomUUID } from "node:crypto";
import { StudioError, invalid } from "#protocol/errors.ts";
import { canonicalBytes } from "#protocol/canonical.ts";
import { digestOf } from "#protocol/sha256.ts";
import { type ReadHandle, keptExecution, requested } from "#execution/database.ts";

/** Nobody asks again after that long, and an ID tells nothing by itself. */
const KEPT_DAYS = 30;

export interface AskedOnce {
  studioRoot: string;
  /** Made up by whoever asks, for this one request. */
  requestId: string;
  /** All of what is asked for. The same ID with something else is refused. */
  content: unknown;
}

/**
 * Does `work`, unless it was done before for the same request. `isRepeated`: it
 * was, or somebody else is just at it; what became of it is to be seen where it
 * always is. A request that changed nothing leaves nothing behind, and may be
 * sent again.
 */
export async function doOnce<T>({ studioRoot, requestId, content }: AskedOnce, work: () => Promise<T>): Promise<{ isRepeated: false; value: T } | { isRepeated: true }> {
  if (!/^[\w-]{16,64}$/.test(requestId)) throw invalid([{ pointer: "/request", rule: "id.invalid" }], "Request");
  const digest = digestOf(canonicalBytes(content));
  const token = randomUUID();
  const rowIn = (handle: ReadHandle) => handle.get<{ digest: string; token: string }>("SELECT digest, token FROM requests WHERE request_id = ?", requestId);
  /** Whether somebody else has done it, or begun to. */
  const isDone = async () => {
    const row = await keptExecution.read(studioRoot, rowIn);
    if (row && row.digest !== digest) throw new StudioError("IDENTITY_CONFLICT", { reason: "duplicateId" }, { message: "This request was sent before with another content." });
    return Boolean(row) && row!.token !== token;
  };
  if (await isDone()) return { isRepeated: true };
  try {
    return {
      isRepeated: false, value: await requested.run((handle) => {
        const row = rowIn(handle);
        if (row?.token === token) return;
        if (row) throw new StudioError("IDENTITY_CONFLICT", { reason: "duplicateId" }, { message: "This request is being done already." });
        const now = Date.now();
        handle.run("DELETE FROM requests WHERE asked_at < ?", new Date(now - KEPT_DAYS * 86_400_000).toISOString());
        handle.run("INSERT INTO requests (request_id, digest, token, asked_at) VALUES (?, ?, ?, ?)", requestId, digest, token, new Date(now).toISOString());
      }, work),
    };
  } catch (error) {
    // Somebody was faster with the same, and that may be all that was wrong.
    if (await isDone()) return { isRepeated: true };
    throw error;
  }
}
