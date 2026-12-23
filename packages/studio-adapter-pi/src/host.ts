// Everything here needs the Pi SDK, through its public exports only.

import {
  CURRENT_SESSION_VERSION, VERSION, buildSessionProjection, type ExtensionFactory, type SessionEntry as PiEntry, type SessionProjection,
} from "@earendil-works/pi-coding-agent";
import { StudioError, blobDigest, type BlobDigest, type FeatureFlags } from "#core";
import { piHostProfile, type PiHostProfile } from "#adapter/capabilities.ts";
import type { BranchCut } from "#adapter/session/snapshot.ts";

/** The profile of the SDK that is installed. */
export function probePiHost(): PiHostProfile {
  return piHostProfile(VERSION, CURRENT_SESSION_VERSION);
}

export interface ShadowContext {
  /** Entries that give the model something, in order, and how many messages each gives. */
  sources: { entryId: string; messageCount: number }[];
  messages: SessionProjection["messages"];
  model: SessionProjection["model"];
  thinkingLevel: string;
  /**
   * True if the newest compaction names a first kept entry that is not on this
   * branch. Pi then drops everything before the summary without saying so.
   */
  keptEntryMissing: boolean;
}

/**
 * What Pi would take from this branch for its next request, computed from the
 * file by the SDK's own function. A plan, not proof of what was sent: extensions
 * and the system prompt come later. Asks no model and writes nothing.
 */
export function shadowContext(cut: BranchCut): ShadowContext {
  const damagedForm = cut.entries.find(({ recognized, type }) => !recognized && type === "context_edit");
  // Pi would act on an edit this adapter cannot read, so the two views could differ.
  if (damagedForm) throw new StudioError("INTEGRITY_FAILED", { reason: "corruptRecord" });
  const projection = buildSessionProjection(cut.entries.map((entry) => entry.read() as unknown as PiEntry), cut.leafId);
  const compaction = cut.entries.findLast(({ type }) => type === "compaction");
  const firstKept = compaction?.read().firstKeptEntryId;
  const kept = compaction && cut.entries.findIndex(({ id }) => id === firstKept);
  return {
    sources: projection.entries.flatMap(({ sourceEntry, messages }) => (messages.length > 0 ? [{ entryId: sourceEntry.id, messageCount: messages.length }] : [])),
    messages: projection.messages,
    model: projection.model,
    thinkingLevel: projection.thinkingLevel,
    keptEntryMissing: compaction !== undefined && (kept === -1 || (kept as number) > cut.entries.indexOf(compaction)),
  };
}

export interface RequestObservation {
  /** SHA-256 of the request body as JSON; null if it has no JSON form. */
  digest: BlobDigest | null;
  byteLength: number;
}

/**
 * An extension that notes the digest of each request Pi is about to send, or
 * null while `contextShadow` is off, so that nothing is registered at all.
 *
 * It returns nothing, hands the payload to nobody and never throws, so it cannot
 * change the request. It cannot promise to see the final one either: a later
 * extension may still change it, and compaction summaries pass no hook.
 */
export function requestObserver(features: FeatureFlags, onRequest: (observation: RequestObservation) => unknown): ExtensionFactory | null {
  if (!features.contextShadow) return null;
  return (pi) => {
    pi.on("before_provider_request", ({ payload }) => {
      let observation: RequestObservation = { digest: null, byteLength: 0 };
      try {
        const body = new TextEncoder().encode(JSON.stringify(payload));
        observation = { digest: blobDigest(body), byteLength: body.byteLength };
      } catch {
        // Reported as null.
      }
      // The listener's failure, now or later, is not the request's problem.
      void (async () => onRequest(observation))().catch(() => {});
    });
  };
}
