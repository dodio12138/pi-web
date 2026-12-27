// Which sources may do what to which library, on this machine (M1-ADR-0024).
//
//   .studio/local/sources/00000001.json
//
// Every approval and withdrawal is an entry; the last one about a source says
// how it stands. A source without one may do nothing. Only a call to
// `approveSource` approves: nothing in a draft or the catalog can.
//
// They also say whose a library is (M1-ADR-0027): `local` sources make one that
// all projects share, `project` sources one that is private to their project.

import { Type, type Static } from "typebox";
import { Compile } from "typebox/compile";
import { compareCodeUnits } from "#protocol/canonical.ts";
import { schemaIssues } from "#protocol/document.ts";
import { StudioError, invalid } from "#protocol/errors.ts";
import { EventIdSchema, LibraryIdSchema, ProjectIdSchema, SourceIdSchema, createId, type StudioId } from "#protocol/ids.ts";
import { UtcTimestampSchema, withRule } from "#protocol/schema/common.ts";
import { strictObject } from "#protocol/schema/strict-object.ts";
import { LOG_FIELDS, numberedLog, type LogPlace } from "#registry/numbered-log.ts";
import { readProject } from "#registry/projects.ts";

/** `publish`: add releases to the library. `lifecycle`: change the state of any release in it. */
const SourceActionSchema = Type.Union([Type.Literal("publish"), Type.Literal("lifecycle")]);
export type SourceAction = Static<typeof SourceActionSchema>;
/** The spec's four (section 7.1). Only `local` and `project` work. */
const SourceTypeSchema = Type.Union([Type.Literal("local"), Type.Literal("project"), Type.Literal("git"), Type.Literal("oci")]);
export type SourceType = Static<typeof SourceTypeSchema>;

const approvalFields = {
  sourceId: SourceIdSchema,
  libraryId: LibraryIdSchema,
  type: SourceTypeSchema,
  /** The project that a `project` source belongs to. */
  projectId: Type.Optional(ProjectIdSchema),
  /** Everything it may do, not an addition to an earlier approval. */
  allow: Type.Array(SourceActionSchema, { minItems: 1, uniqueItems: true }),
};
const namesItsProject = ({ type, projectId }: { type: SourceType; projectId?: string }) => (type === "project") === (projectId !== undefined);
const recorded = { eventId: EventIdSchema, recordedAt: UtcTimestampSchema };
const SourceEntrySchema = strictObject({
  ...LOG_FIELDS,
  change: Type.Union([
    withRule(strictObject({ ...recorded, action: Type.Literal("approve"), ...approvalFields }), "source.projectAndType", namesItsProject),
    strictObject({ ...recorded, action: Type.Literal("withdraw"), sourceId: SourceIdSchema }),
  ]),
});
type SourceEntry = Static<typeof SourceEntrySchema>;

export interface Source {
  sourceId: StudioId<"source">;
  /** The one library it was approved for. This never changes. */
  libraryId: StudioId<"library">;
  type: SourceType;
  /** Only of a `project` source, and as fixed as its library. */
  projectId?: StudioId<"project">;
  status: "approved" | "withdrawn";
  /** Empty once withdrawn. */
  allow: SourceAction[];
  changedAt: string;
}

export const sourceLog = numberedLog<SourceEntry>({ subject: "record of the approved sources", documentType: "SourceEntry", schema: SourceEntrySchema });
export const SOURCES: LogPlace<SourceEntry> = { path: ".studio/local/sources" };

type Origin = Pick<Source, "libraryId" | "type" | "projectId">;
const isSameSource = (a: Origin, b: Origin) => a.libraryId === b.libraryId && a.type === b.type && a.projectId === b.projectId;
/** Whether a library would be shared and private at once, or private to two projects. A withdrawn approval counts: what was published under it is still there. */
const isOfAnother = (sources: Iterable<Source>, { libraryId, projectId }: Origin) => [...sources].some((source) => source.libraryId === libraryId && source.projectId !== projectId);

/** What these changes, from the first one on, make of the sources, in the order of their IDs. */
function sourcesOf(entries: readonly SourceEntry[]): Source[] {
  const sources = new Map<string, Source>();
  for (const { change } of entries) {
    const known = sources.get(change.sourceId);
    const { sourceId, recordedAt: changedAt } = change;
    if (change.action === "withdraw") {
      if (!known) throw sourceLog.damaged();
      sources.set(sourceId, { ...known, status: "withdrawn", allow: [], changedAt });
    } else {
      const { libraryId, type, projectId, allow } = change;
      if ((known && !isSameSource(known, change)) || isOfAnother(sources.values(), change)) throw sourceLog.damaged();
      sources.set(sourceId, { sourceId, libraryId, type, ...(projectId === undefined ? {} : { projectId }), status: "approved", allow, changedAt });
    }
  }
  return [...sources.values()].sort((a, b) => compareCodeUnits(a.sourceId, b.sourceId));
}

/** The sources after the first `last` changes; after all of them if unstated. */
export async function readSources(studioRoot: string, last?: number): Promise<Source[]> {
  return sourcesOf(await (last === undefined ? sourceLog.readAll(studioRoot, SOURCES) : sourceLog.read(studioRoot, SOURCES, last)));
}

const denied = (message: string) => new StudioError("PERMISSION_DENIED", { reason: "policy" }, { message });
export const isSupported = (type: SourceType) => type === "local" || type === "project";
export const unsupportedType = (type: SourceType) => new StudioError("UNSUPPORTED_CAPABILITY", { capability: `source.${type}` }, { message: "Only local and project sources are supported." });

/** Throws unless the source may do this to the library now. It is asked again right before anything becomes visible. */
export async function assertSourceMay(studioRoot: string, sourceId: string, action: SourceAction, libraryId: string): Promise<void> {
  const source = (await readSources(studioRoot)).find((entry) => entry.sourceId === sourceId);
  if (!source) throw denied("This source is not approved.");
  if (source.status === "withdrawn") throw denied("The approval of this source was withdrawn.");
  if (!isSupported(source.type)) throw unsupportedType(source.type);
  if (source.libraryId !== libraryId) throw denied("This source is approved for another library.");
  if (!source.allow.includes(action)) throw denied(action === "publish" ? "This source may not publish." : "This source may not change the lifecycle of a release.");
}

export interface SourceChange {
  /** `unchanged`: it stood like this already, and nothing was written. */
  status: "changed" | "unchanged";
  source: Source;
}

/** Adds the change that `decide` makes of the source as it stands among all the others. */
async function change(studioRoot: string, sourceId: string, decide: (known: Source | undefined, sources: Source[]) => SourceEntry["change"] | null): Promise<SourceChange> {
  const find = (sources: Source[]) => sources.find((source) => source.sourceId === sourceId);
  const { isChanged, entries } = await sourceLog.change(studioRoot, SOURCES, (before) => {
    const sources = sourcesOf(before);
    const decision = decide(find(sources), sources);
    return decision && { change: decision };
  });
  return { status: isChanged ? "changed" : "unchanged", source: find(sourcesOf(entries))! };
}

const approvalValidator = Compile(withRule(strictObject(approvalFields), "source.projectAndType", namesItsProject));
const withdrawalValidator = Compile(strictObject({ sourceId: SourceIdSchema }));

export interface ApproveOptions {
  studioRoot: string;
  /** From `createId("source")` for a new one. Approving it again replaces what it may do. */
  sourceId: StudioId<"source">;
  libraryId: StudioId<"library">;
  /** `project` when a project is given, otherwise `local`. Nothing else works for now. */
  type?: SourceType;
  /** The registered project whose private library this is. Without one the library is shared by all. */
  projectId?: StudioId<"project">;
  allow: SourceAction[];
}

/** Lets a source act on one library. The first approval also settles for good whether that is shared or private, and whose. Safe to repeat. */
export async function approveSource({ studioRoot, sourceId, libraryId, projectId, type = projectId === undefined ? "local" : "project", allow }: ApproveOptions): Promise<SourceChange> {
  const approval = { sourceId, libraryId, type, ...(projectId === undefined ? {} : { projectId }), allow };
  if (!approvalValidator.Check(approval)) throw invalid(schemaIssues(approvalValidator.Errors(approval)), "SourceApproval");
  if (!isSupported(type)) throw unsupportedType(type);
  if (projectId !== undefined) await readProject(studioRoot, projectId);
  const wanted = [...allow].sort(compareCodeUnits);
  return change(studioRoot, sourceId, (known, sources) => {
    // Its releases say where they came from, so the ID must go on meaning the same source.
    if (known && !isSameSource(known, approval)) throw new StudioError("IDENTITY_CONFLICT", { reason: "duplicateId" }, { message: "This source is already approved for another library, type or project." });
    if (isOfAnother(sources, approval)) throw new StudioError("IDENTITY_CONFLICT", { reason: "duplicateId" }, { message: "This library is already shared, or private to another project. That cannot change." });
    if (known && known.allow.join() === wanted.join()) return null;
    return { eventId: createId("event"), recordedAt: new Date().toISOString(), action: "approve", ...approval, allow: wanted };
  });
}

/** What may publish to a library that all projects share, the oldest first. */
export const ownSources = (sources: readonly Source[]) => sources.filter(({ type, allow }) => type === "local" && allow.includes("publish")).sort((a, b) => compareCodeUnits(a.changedAt, b.changedAt) || compareCodeUnits(a.sourceId, b.sourceId));

/**
 * The person's own library, which is made when there is none: one that all
 * projects share, with a source on this machine (M5-ADR-0070). Two that ask at
 * the same time get the same. Not when every approval was withdrawn: whoever
 * did that did not want anything published.
 */
export async function ownSource(studioRoot: string): Promise<Source> {
  const { entries } = await sourceLog.change(studioRoot, SOURCES, (before) => {
    const sources = sourcesOf(before);
    if (ownSources(sources).length > 0) return null;
    if (sources.some(({ type, status }) => type === "local" && status === "withdrawn")) throw denied("The approval to publish to the shared library was withdrawn. Approve a source again: studio source approve");
    return { change: { eventId: createId("event"), recordedAt: new Date().toISOString(), action: "approve", sourceId: createId("source"), libraryId: createId("library"), type: "local", allow: ["lifecycle", "publish"] } };
  });
  return ownSources(sourcesOf(entries))[0];
}

/** A source whose releases an export holds (M2-ADR-0033). */
export interface ImportedSource {
  sourceId: StudioId<"source">;
  libraryId: StudioId<"library">;
  /** Whether the library was private where it was exported. */
  isPrivate: boolean;
  /** The project that was exported. */
  projectId: StudioId<"project">;
}

/**
 * The approval that lets its releases stand in the catalog, or null when there
 * is one. Throws when they may not. It may not publish here, so what is
 * published here never says that it came from there. And nobody may read more
 * than before: a library that was private is private to the exported project,
 * registered or not, and whose a library is here does not change.
 */
export function importApproval(sources: readonly Source[], { sourceId, libraryId, isPrivate, projectId }: ImportedSource): Omit<ApproveOptions, "studioRoot"> | null {
  const known = sources.find((source) => source.sourceId === sourceId);
  if (known && known.libraryId !== libraryId) throw new StudioError("IDENTITY_CONFLICT", { reason: "duplicateId" }, { message: `${sourceId} is approved for another library here.` });
  const there = sources.find((source) => source.libraryId === libraryId);
  if (there && !isSupported(there.type)) throw unsupportedType(there.type);
  if (there && (there.projectId === undefined ? isPrivate : there.projectId !== projectId)) {
    throw new StudioError("IDENTITY_CONFLICT", { reason: "duplicateId" }, {
      message: `${libraryId} is ${there.projectId === undefined ? "shared here, but was private where it was exported" : "private to another project here"}. That cannot change, so nothing can be added to it.`,
    });
  }
  if (known?.status === "withdrawn") throw denied(`The approval of ${sourceId} was withdrawn here, so nothing more is taken from it.`);
  if (known?.allow.includes("publish")) throw denied(`${sourceId} publishes here, and never published what the export says it did. To take it all the same, approve this source for lifecycle alone first.`);
  if (known) return null;
  const owner = there ? there.projectId : isPrivate ? projectId : undefined;
  return { sourceId, libraryId, type: owner === undefined ? "local" : "project", ...(owner === undefined ? {} : { projectId: owner }), allow: ["lifecycle"] };
}

/** Approves the source of imported releases, if it is not yet. Safe to repeat. */
export const approveImported = (studioRoot: string, source: ImportedSource): Promise<SourceChange> => change(studioRoot, source.sourceId, (_, sources) => {
  const approval = importApproval(sources, source);
  return approval && { eventId: createId("event"), recordedAt: new Date().toISOString(), action: "approve", ...approval, type: approval.type! };
});

/** Takes an approval back. Safe to repeat; what became visible before stays. */
export async function withdrawSource({ studioRoot, sourceId }: Pick<ApproveOptions, "studioRoot" | "sourceId">): Promise<SourceChange> {
  const withdrawal = { sourceId };
  if (!withdrawalValidator.Check(withdrawal)) throw invalid(schemaIssues(withdrawalValidator.Errors(withdrawal)), "SourceWithdrawal");
  return change(studioRoot, sourceId, (known) => {
    if (!known) throw new StudioError("NOT_FOUND_OR_DENIED", {}, { message: "No source with this ID was ever approved." });
    return known.status === "withdrawn" ? null : { eventId: createId("event"), recordedAt: new Date().toISOString(), action: "withdraw", sourceId };
  });
}
