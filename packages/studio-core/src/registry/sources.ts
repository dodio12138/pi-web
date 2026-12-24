// Which sources may do what to which library, on this machine (M1-ADR-0024).
//
//   .studio/local/sources/00000001.json
//
// Every approval and withdrawal is an entry; the last one about a source says
// how it stands. A source without one may do nothing. Only a call to
// `approveSource` approves: nothing in a draft or the catalog can.

import { Type, type Static } from "typebox";
import { Compile } from "typebox/compile";
import { compareCodeUnits } from "#protocol/canonical.ts";
import { schemaIssues } from "#protocol/document.ts";
import { StudioError, invalid } from "#protocol/errors.ts";
import { EventIdSchema, LibraryIdSchema, SourceIdSchema, createId, type StudioId } from "#protocol/ids.ts";
import { UtcTimestampSchema } from "#protocol/schema/common.ts";
import { strictObject } from "#protocol/schema/strict-object.ts";
import { LOG_FIELDS, numberedLog, type LogPlace } from "#registry/numbered-log.ts";

/** `publish`: add releases to the library. `lifecycle`: change the state of any release in it. */
const SourceActionSchema = Type.Union([Type.Literal("publish"), Type.Literal("lifecycle")]);
export type SourceAction = Static<typeof SourceActionSchema>;
/** The spec's four (section 7.1). Only `local` works. */
const SourceTypeSchema = Type.Union([Type.Literal("local"), Type.Literal("project"), Type.Literal("git"), Type.Literal("oci")]);
export type SourceType = Static<typeof SourceTypeSchema>;

const approvalFields = {
  sourceId: SourceIdSchema,
  libraryId: LibraryIdSchema,
  type: SourceTypeSchema,
  /** Everything it may do, not an addition to an earlier approval. */
  allow: Type.Array(SourceActionSchema, { minItems: 1, uniqueItems: true }),
};
const recorded = { eventId: EventIdSchema, recordedAt: UtcTimestampSchema };
const SourceEntrySchema = strictObject({
  ...LOG_FIELDS,
  change: Type.Union([
    strictObject({ ...recorded, action: Type.Literal("approve"), ...approvalFields }),
    strictObject({ ...recorded, action: Type.Literal("withdraw"), sourceId: SourceIdSchema }),
  ]),
});
type SourceEntry = Static<typeof SourceEntrySchema>;

export interface Source {
  sourceId: StudioId<"source">;
  /** The one library it was approved for. This never changes. */
  libraryId: StudioId<"library">;
  type: SourceType;
  status: "approved" | "withdrawn";
  /** Empty once withdrawn. */
  allow: SourceAction[];
  changedAt: string;
}

export const sourceLog = numberedLog<SourceEntry>({ subject: "record of the approved sources", documentType: "SourceEntry", schema: SourceEntrySchema });
export const SOURCES: LogPlace<SourceEntry> = { path: ".studio/local/sources" };

function applied(sources: Map<string, Source>, { change }: SourceEntry): void {
  const known = sources.get(change.sourceId);
  const { sourceId, recordedAt: changedAt } = change;
  if (change.action === "withdraw") {
    if (!known) throw sourceLog.damaged();
    sources.set(sourceId, { ...known, status: "withdrawn", allow: [], changedAt });
  } else {
    if (known && !isSameSource(known, change)) throw sourceLog.damaged();
    sources.set(sourceId, { sourceId, libraryId: change.libraryId, type: change.type, status: "approved", allow: change.allow, changedAt });
  }
}
const isSameSource = (a: Pick<Source, "libraryId" | "type">, b: Pick<Source, "libraryId" | "type">) => a.libraryId === b.libraryId && a.type === b.type;

/** The sources after the first `last` changes, in the order of their IDs; after all of them if unstated. */
export async function readSources(studioRoot: string, last?: number): Promise<Source[]> {
  const sources = new Map<string, Source>();
  for (const entry of await sourceLog.read(studioRoot, SOURCES, last ?? (await sourceLog.list(studioRoot, SOURCES)).last)) applied(sources, entry);
  return [...sources.values()].sort((a, b) => compareCodeUnits(a.sourceId, b.sourceId));
}

const denied = (message: string) => new StudioError("PERMISSION_DENIED", { reason: "policy" }, { message });
export const unsupportedType = (type: SourceType) => new StudioError("UNSUPPORTED_CAPABILITY", { capability: `source.${type}` }, { message: "Only local sources are supported." });

/** Throws unless the source may do this to the library now. It is asked again right before anything becomes visible. */
export async function assertSourceMay(studioRoot: string, sourceId: string, action: SourceAction, libraryId: string): Promise<void> {
  const source = (await readSources(studioRoot)).find((entry) => entry.sourceId === sourceId);
  if (!source) throw denied("This source is not approved.");
  if (source.status === "withdrawn") throw denied("The approval of this source was withdrawn.");
  if (source.type !== "local") throw unsupportedType(source.type);
  if (source.libraryId !== libraryId) throw denied("This source is approved for another library.");
  if (!source.allow.includes(action)) throw denied(action === "publish" ? "This source may not publish." : "This source may not change the lifecycle of a release.");
}

export interface SourceChange {
  /** `unchanged`: it stood like this already, and nothing was written. */
  status: "changed" | "unchanged";
  source: Source;
}

/** Adds the change that `decide` makes of the source as it stands, deciding again whenever another process was faster. */
async function change(studioRoot: string, sourceId: string, decide: (known: Source | undefined) => SourceEntry["change"] | null): Promise<SourceChange> {
  for (;;) {
    const { last } = await sourceLog.list(studioRoot, SOURCES);
    const sources = await readSources(studioRoot, last);
    const known = sources.find((source) => source.sourceId === sourceId);
    const decision = decide(known);
    if (decision && !await sourceLog.append(studioRoot, SOURCES, last + 1, { change: decision })) continue;
    if (!decision) await sourceLog.confirm(studioRoot, SOURCES);
    await sourceLog.clearLeftovers(studioRoot, SOURCES);
    const source = decision ? (await readSources(studioRoot, last + 1)).find((entry) => entry.sourceId === sourceId)! : known!;
    return { status: decision ? "changed" : "unchanged", source };
  }
}

const approvalValidator = Compile(strictObject(approvalFields));
const withdrawalValidator = Compile(strictObject({ sourceId: SourceIdSchema }));

export interface ApproveOptions {
  studioRoot: string;
  /** From `createId("source")` for a new one. Approving it again replaces what it may do. */
  sourceId: StudioId<"source">;
  libraryId: StudioId<"library">;
  /** `local` if unstated, and nothing else for now. */
  type?: SourceType;
  allow: SourceAction[];
}

/** Lets a source act on one library. Safe to repeat. */
export async function approveSource({ studioRoot, sourceId, libraryId, type = "local", allow }: ApproveOptions): Promise<SourceChange> {
  const approval = { sourceId, libraryId, type, allow };
  if (!approvalValidator.Check(approval)) throw invalid(schemaIssues(approvalValidator.Errors(approval)), "SourceApproval");
  if (type !== "local") throw unsupportedType(type);
  const wanted = [...allow].sort(compareCodeUnits);
  return change(studioRoot, sourceId, (known) => {
    // Its releases say where they came from, so the ID must go on meaning the same source.
    if (known && !isSameSource(known, approval)) throw new StudioError("IDENTITY_CONFLICT", { reason: "duplicateId" }, { message: "This source is already approved for another library or type." });
    if (known && known.allow.join() === wanted.join()) return null;
    return { eventId: createId("event"), recordedAt: new Date().toISOString(), action: "approve", ...approval, allow: wanted };
  });
}

/** Takes an approval back. Safe to repeat; what became visible before stays. */
export async function withdrawSource({ studioRoot, sourceId }: Pick<ApproveOptions, "studioRoot" | "sourceId">): Promise<SourceChange> {
  const withdrawal = { sourceId };
  if (!withdrawalValidator.Check(withdrawal)) throw invalid(schemaIssues(withdrawalValidator.Errors(withdrawal)), "SourceWithdrawal");
  return change(studioRoot, sourceId, (known) => {
    if (!known) throw new StudioError("NOT_FOUND_OR_DENIED", {}, { message: "No source with this ID was ever approved." });
    return known.status === "withdrawn" ? null : { eventId: createId("event"), recordedAt: new Date().toISOString(), action: "withdraw", sourceId };
  });
}
