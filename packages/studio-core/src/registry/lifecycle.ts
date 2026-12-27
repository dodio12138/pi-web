// What became of a release after it was published (M1-ADR-0025):
//
//   .studio/catalog/events/<libraryId>/<resourceId>/00000001.json     one change of one release
//   .studio/catalog/releases/<libraryId>/<resourceId>/00000003.revoked.json
//
// The release record itself never changes. The second file is another name for
// the event that revoked release 3. Without it, losing the last event would
// silently turn a revoked release into a published one.

import { link } from "node:fs/promises";
import { join } from "node:path";
import { Type, type Static } from "typebox";
import { Compile } from "typebox/compile";
import { schemaIssues } from "#protocol/document.ts";
import { StudioError, invalid } from "#protocol/errors.ts";
import { EventIdSchema, LibraryIdSchema, ReleaseIdSchema, ResourceIdSchema, SourceIdSchema, createId, type ResourceKey, type StudioId } from "#protocol/ids.ts";
import { ExactReleaseRefSchema, type ReleaseRecord } from "#protocol/manifest.ts";
import { ReleaseVersionSchema, RevisionDigestSchema, UtcTimestampSchema, withRule } from "#protocol/schema/common.ts";
import { strictObject } from "#protocol/schema/strict-object.ts";
import { CATALOG_PATH, REVOKED_NAME, readReleases, releaseLog, releasesOf, type ReleaseEntry } from "#registry/catalog.ts";
import { LOG_FIELDS, entryName, notDurable, numberedLog, type LogListing, type LogPlace } from "#registry/numbered-log.ts";
import { assertSourceMay, readSources } from "#registry/sources.ts";
import { LifecycleSchema, type Lifecycle } from "#resolver/types.ts";
import { ensureDirectory, sync } from "#storage/files.ts";

export const EVENTS_PATH = `${CATALOG_PATH}/events`;
export const MAX_REASON_LENGTH = 500;

/** Counted in code points: JSON Schema's own `maxLength` counts what a reader sees as one character, which has no limit in bytes. */
const ReasonSchema = withRule(Type.String({ minLength: 1 }), "reason.tooLong", (value) => value.length <= 2 * MAX_REASON_LENGTH && [...value].length <= MAX_REASON_LENGTH);

const LifecycleEntrySchema = strictObject({
  ...LOG_FIELDS,
  event: strictObject({
    eventId: EventIdSchema,
    recordedAt: UtcTimestampSchema,
    /** The source that decided it, which need not be the one that published. */
    sourceId: SourceIdSchema,
    releaseId: ReleaseIdSchema,
    release: ExactReleaseRefSchema,
    state: LifecycleSchema,
    reason: Type.Optional(ReasonSchema),
  }),
});
export type LifecycleEntry = Static<typeof LifecycleEntrySchema>;
export type LifecycleEvent = LifecycleEntry["event"];

const eventLog = numberedLog<LifecycleEntry>({ subject: "lifecycle event in the catalog", documentType: "LifecycleEntry", schema: LifecycleEntrySchema });
const eventsOf = ({ libraryId, resourceId }: ResourceKey): LogPlace<LifecycleEntry> => ({
  path: `${EVENTS_PATH}/${libraryId}/${resourceId}`,
  owns: ({ event }) => event.release.libraryId === libraryId && event.release.resourceId === resourceId,
});
const revokedName = (sequence: number) => entryName(sequence).replace(".json", ".revoked.json");

/** How far a resource's files go: enough to read the same state later, since no file ever changes. */
export interface ResourceHeads {
  releases: number;
  events: number;
  /** The numbers of the releases marked as revoked. */
  revoked: number[];
}

/**
 * In this order, since other processes may be writing: a mark follows its event,
 * and an event its release. So whatever is found here refers to something that
 * is found, too, unless that was lost.
 */
export async function headsOf(studioRoot: string, key: ResourceKey): Promise<{ heads: ResourceHeads; leftovers: LogListing["leftovers"] }> {
  const { others } = await releaseLog.list(studioRoot, releasesOf(key));
  const events = (await eventLog.list(studioRoot, eventsOf(key))).last;
  const { last: releases, leftovers } = await releaseLog.list(studioRoot, releasesOf(key));
  return { heads: { releases, events, revoked: others.map((name) => Number(REVOKED_NAME.exec(name)![1])).sort((a, b) => a - b) }, leftovers };
}

export interface ReleaseState {
  entry: ReleaseEntry;
  lifecycle: Lifecycle;
  /** Everything that happened to it, oldest first. */
  events: LifecycleEntry[];
}
export interface ResourceHistory {
  /** In the order they were published. */
  releases: ReleaseState[];
  heads: ResourceHeads;
  /** Files of publishes that did not finish. Never releases. */
  leftovers: LogListing["leftovers"];
}

/** Every release of a resource and its state. Damage is an error, never a state. */
export async function readResource(studioRoot: string, key: ResourceKey, upTo?: ResourceHeads): Promise<ResourceHistory> {
  const { heads, leftovers } = upTo ? { heads: upTo, leftovers: [] } : await headsOf(studioRoot, key);
  const entries = await readReleases(studioRoot, key, heads.releases);
  const releases = entries.map((entry): ReleaseState => ({ entry, lifecycle: entry.stateOnImport ?? "published", events: [] }));
  const events = await eventLog.read(studioRoot, eventsOf(key), heads.events);
  for (const entry of events) {
    const { event } = entry;
    const release = releases.find((known) => known.entry.record.releaseId === event.releaseId);
    if (!release || release.entry.record.version !== event.release.version || release.entry.record.revisionDigest !== event.release.revisionDigest) throw eventLog.damaged();
    if (release.lifecycle === "revoked") throw eventLog.damaged();
    release.lifecycle = event.state;
    release.events.push(entry);
  }
  for (const sequence of heads.revoked) {
    const mark = await eventLog.readFile(studioRoot, `${releasesOf(key).path}/${revokedName(sequence)}`);
    const isKept = events[mark.sequence - 1]?.entryDigest === mark.entryDigest;
    if (!isKept || mark.event.state !== "revoked" || releases[sequence - 1]?.entry.record.releaseId !== mark.event.releaseId) throw eventLog.damaged();
  }
  return { releases, heads, leftovers };
}

export interface LifecycleOptions {
  studioRoot: string;
  /** Must be approved to change the lifecycle of releases in this library. */
  sourceId: StudioId<"source">;
  /** The exact release. A digest, if given, must be the one recorded. */
  release: ResourceKey & { version: string; revisionDigest?: string };
  /** `revoked` is final. Every other state can be changed again. */
  state: Lifecycle;
  /** For whoever looks at the history later. */
  reason?: string;
}
export interface LifecycleResult {
  /** `unchanged`: it was in this state already, and no event was written. */
  status: "changed" | "unchanged";
  previous: Lifecycle;
  state: Lifecycle;
  record: ReleaseRecord;
  /** The event that brought it into this state; null when it never had one. */
  event: LifecycleEvent | null;
}

const requestValidator = Compile(strictObject({
  sourceId: SourceIdSchema,
  release: strictObject({ libraryId: LibraryIdSchema, resourceId: ResourceIdSchema, version: ReleaseVersionSchema, revisionDigest: Type.Optional(RevisionDigestSchema) }),
  state: LifecycleSchema,
  reason: Type.Optional(ReasonSchema),
}));

/** Gives the event that revoked a release its second name. */
async function markRevoked(studioRoot: string, key: ResourceKey, release: number, event: number): Promise<void> {
  try {
    const [events, releases] = [await ensureDirectory(studioRoot, eventsOf(key).path), await ensureDirectory(studioRoot, releasesOf(key).path)];
    await link(join(events, entryName(event)), join(releases, revokedName(release))).catch((error: NodeJS.ErrnoException) => { if (error.code !== "EEXIST") throw error; });
    await sync(releases);
  } catch (error) {
    // It is revoked all the same. What is missing protects against losing the event.
    throw notDurable(error);
  }
}

/**
 * Changes the state of one release. Safe to repeat after any failure or crash.
 * The event is decided against every earlier one of the resource, so no two
 * processes together can do what one alone could not.
 */
export async function changeLifecycle({ studioRoot, sourceId, release, state, reason }: LifecycleOptions): Promise<LifecycleResult> {
  const request = { sourceId, release, state, ...(reason === undefined ? {} : { reason }) };
  if (!requestValidator.Check(request)) throw invalid(schemaIssues(requestValidator.Errors(request)), "LifecycleChange");
  const { libraryId, resourceId, version, revisionDigest } = release;
  const key = { libraryId, resourceId };
  const assertAllowed = () => assertSourceMay(studioRoot, sourceId, "lifecycle", libraryId);
  await assertAllowed();

  for (;;) {
    const { releases, heads } = await readResource(studioRoot, key);
    const index = releases.findIndex(({ entry }) => entry.record.version === version);
    if (index < 0) throw new StudioError("NOT_FOUND_OR_DENIED", {}, { message: "This version is not published." });
    const { entry: { record }, lifecycle: previous, events } = releases[index];
    if (revisionDigest !== undefined && record.revisionDigest !== revisionDigest) {
      throw new StudioError("IDENTITY_CONFLICT", { reason: "releaseDigest" }, { message: "This version is published with other content." });
    }
    if (previous === "revoked" && state !== "revoked") throw new StudioError("IDENTITY_CONFLICT", { reason: "immutableRelease" }, { message: "This release is revoked, which is final." });

    const last = events.at(-1);
    let event = last?.event ?? null;
    if (previous === state) {
      if (last) await eventLog.confirm(studioRoot, eventsOf(key));
    } else {
      event = {
        eventId: createId("event"), recordedAt: new Date().toISOString(), sourceId, releaseId: record.releaseId,
        release: { ...key, version: record.version, revisionDigest: record.revisionDigest }, state, ...(reason === undefined ? {} : { reason }),
      };
      if (!await eventLog.append(studioRoot, eventsOf(key), heads.events + 1, { event }, assertAllowed)) continue;
    }
    // Also when it was revoked before: that call may have been stopped between the event and its mark.
    if (state === "revoked") await markRevoked(studioRoot, key, index + 1, previous === state ? last!.sequence : heads.events + 1);
    await eventLog.clearLeftovers(studioRoot, eventsOf(key));
    return { status: previous === state ? "unchanged" : "changed", previous, state, record, event };
  }
}

/**
 * Revokes in one Studio what was revoked in another copy of it since
 * (M6-ADR-0077). It was decided there, so nobody is asked again. Nobody else may
 * be writing here.
 */
export async function carryRevocations(from: string, to: string, key: ResourceKey): Promise<void> {
  const revoked = (await readResource(from, key)).releases.filter(({ lifecycle }) => lifecycle === "revoked");
  if (revoked.length === 0) return;
  const { releases, heads } = await readResource(to, key);
  const sources = await readSources(to);
  let { events: last } = heads;
  for (const { entry: { record }, events } of revoked) {
    const index = releases.findIndex(({ entry }) => entry.record.releaseId === record.releaseId);
    if (index < 0 || releases[index].lifecycle === "revoked") continue;
    const { event } = events.at(-1)!;
    // One that was approved since is not known here, and a release with an event of a stranger counts as damaged.
    const isKnown = sources.some(({ sourceId, libraryId }) => sourceId === event.sourceId && libraryId === key.libraryId);
    await eventLog.append(to, eventsOf(key), last += 1, { event: { ...event, sourceId: isKnown ? event.sourceId : record.sourceId } });
    await markRevoked(to, key, index + 1, last);
  }
}
