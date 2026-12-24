// Which project may read which libraries (M1-ADR-0027):
//
//   .studio/local/grants/00000001.json     one grant, or its withdrawal
//
// A project reads the shared libraries, its own private ones, and those of
// another project only while a grant says so. `readableLibraries` is the one
// place that decides this; searching, the snapshot and opening a release ask it.

import { Type, type Static } from "typebox";
import { evaluateGrants } from "#protocol/access.ts";
import { canonicalBytes } from "#protocol/canonical.ts";
import { parseDocument } from "#protocol/document.ts";
import { StudioError, invalid } from "#protocol/errors.ts";
import { EventIdSchema, GrantIdSchema, createId, isId, type StudioId } from "#protocol/ids.ts";
import { UtcTimestampSchema, type PolicyDigest } from "#protocol/schema/common.ts";
import { strictObject } from "#protocol/schema/strict-object.ts";
import { GrantSchema, type Grant } from "#protocol/scope.ts";
import { digestOf } from "#protocol/sha256.ts";
import { LOG_FIELDS, numberedLog, type LogPlace } from "#registry/numbered-log.ts";
import { projectIn, readProjects, type Project } from "#registry/projects.ts";
import { readSources } from "#registry/sources.ts";

const recorded = { eventId: EventIdSchema, recordedAt: UtcTimestampSchema };
const GrantEntrySchema = strictObject({
  ...LOG_FIELDS,
  change: Type.Union([
    strictObject({ ...recorded, action: Type.Literal("grant"), grant: GrantSchema }),
    strictObject({ ...recorded, action: Type.Literal("revoke"), grantId: GrantIdSchema }),
  ]),
});
type GrantEntry = Static<typeof GrantEntrySchema>;

const grantLog = numberedLog<GrantEntry>({ subject: "record of the grants between projects", documentType: "GrantEntry", schema: GrantEntrySchema });
const GRANTS: LogPlace<GrantEntry> = { path: ".studio/local/grants" };

const READ = "scope.read";
/** What a grant is given for. Should `scope.read` ever open more than this, the text changes, and no grant given before counts any more. */
const POLICY_DIGEST = digestOf<PolicyDigest>(canonicalBytes({ [READ]: "the releases in the private libraries of the scope's project" }));

interface Grants {
  grants: Grant[];
  revokedGrantIds: Set<string>;
}

function grantsOf(entries: readonly GrantEntry[]): Grants {
  const grants = new Map<string, Grant>();
  const revokedGrantIds = new Set<string>();
  for (const { change } of entries) {
    const isKnown = grants.has(change.action === "grant" ? change.grant.grantId : change.grantId);
    if (isKnown !== (change.action === "revoke")) throw grantLog.damaged();
    if (change.action === "grant") grants.set(change.grant.grantId, change.grant);
    else revokedGrantIds.add(change.grantId);
  }
  return { grants: [...grants.values()], revokedGrantIds };
}

const isAllowed = ({ grants, revokedGrantIds }: Grants, reader: Project, owner: Project) => evaluateGrants(
  { subjectId: reader.actorId, scopeId: owner.scopeId, permission: READ },
  { grants, revokedGrantIds, policyDigest: POLICY_DIGEST, now: new Date().toISOString() },
).allowed;

export interface ReadGrant {
  grantId: StudioId<"grant">;
  /** The project that may read. */
  readerId: StudioId<"project">;
  /** The project whose private libraries it may read. */
  ownerId: StudioId<"project">;
  expiresAt?: string;
  /** `lapsed`: it expired, or was given under another rule. */
  status: "inForce" | "withdrawn" | "lapsed";
}

function describe(all: Grants, projects: readonly Project[], grant: Grant): ReadGrant {
  const reader = projects.find(({ actorId }) => actorId === grant.subjectId);
  const owner = projects.find(({ scopeId }) => scopeId === grant.scopeId);
  // A grant is given to registered projects only, and those are never removed.
  if (!reader || !owner) throw grantLog.damaged();
  const status = all.revokedGrantIds.has(grant.grantId) ? "withdrawn" : isAllowed({ ...all, grants: [grant] }, reader, owner) ? "inForce" : "lapsed";
  return { grantId: grant.grantId, readerId: reader.projectId, ownerId: owner.projectId, ...(grant.expiresAt === undefined ? {} : { expiresAt: grant.expiresAt }), status };
}

/** Grants before projects: the projects of a grant were registered before it, so they are found, too. */
async function readRights(studioRoot: string): Promise<{ all: Grants; projects: Project[]; list: ReadGrant[] }> {
  const all = grantsOf(await grantLog.readAll(studioRoot, GRANTS));
  const projects = await readProjects(studioRoot);
  return { all, projects, list: all.grants.map((grant) => describe(all, projects, grant)) };
}

/** Every grant that was ever given, oldest first. */
export async function readGrants(studioRoot: string): Promise<ReadGrant[]> {
  return (await readRights(studioRoot)).list;
}

/**
 * The libraries a project may read now. Whoever reads for a project asks this
 * last, after everything is read: what is in these libraries by then, it may
 * have. Asked only before, a withdrawal and a new release could come in between.
 */
export async function readableLibraries(studioRoot: string, projectId: StudioId<"project">): Promise<ReadonlySet<string>> {
  const { all, projects } = await readRights(studioRoot);
  const reader = projectIn(projects, projectId);
  const owners = new Set(projects.filter((owner) => owner === reader || isAllowed(all, reader, owner)).map((owner) => owner.projectId));
  // Whose a library is never changes. One that only sources of an unsupported type name is nobody's.
  const isReadable = ({ type, projectId: owner }: { type: string; projectId?: StudioId<"project"> }) => type === "local" || (owner !== undefined && owners.has(owner));
  return new Set((await readSources(studioRoot)).filter(isReadable).map(({ libraryId }) => libraryId));
}

export interface GrantChange {
  /** `unchanged`: it stood like this already, and nothing was written. */
  status: "changed" | "unchanged";
  grant: ReadGrant;
}

export interface GrantOptions {
  studioRoot: string;
  readerId: StudioId<"project">;
  ownerId: StudioId<"project">;
  /** UTC. Without it the grant holds until it is withdrawn. */
  expiresAt?: string;
}

/** Lets one project read the private libraries of another, those it gets later included. The same again gives the grant that is in force. */
export async function grantRead({ studioRoot, readerId, ownerId, expiresAt }: GrantOptions): Promise<GrantChange> {
  const projects = await readProjects(studioRoot);
  const [reader, owner] = [projectIn(projects, readerId), projectIn(projects, ownerId)];
  if (reader === owner) throw invalid([{ pointer: "/ownerId", rule: "grant.sameProject" }], "Grant");
  const grant = parseDocument("Grant", {
    grantId: createId("grant"), subjectId: reader.actorId, scopeId: owner.scopeId, permissions: [READ], ...(expiresAt === undefined ? {} : { expiresAt }), sourcePolicyDigest: POLICY_DIGEST,
  });
  // More likely a slip than a wish.
  if (!isAllowed({ grants: [grant], revokedGrantIds: new Set() }, reader, owner)) throw invalid([{ pointer: "/expiresAt", rule: "grant.alreadyExpired" }], "Grant");

  let { grantId } = grant;
  const { isChanged, entries } = await grantLog.change(studioRoot, GRANTS, (before) => {
    const all = grantsOf(before);
    const same = all.grants.find((known) => known.subjectId === grant.subjectId && known.scopeId === grant.scopeId && known.expiresAt === grant.expiresAt && isAllowed({ ...all, grants: [known] }, reader, owner));
    if (same) grantId = same.grantId;
    return same ? null : { change: { eventId: createId("event"), recordedAt: new Date().toISOString(), action: "grant", grant } };
  });
  const all = grantsOf(entries);
  return { status: isChanged ? "changed" : "unchanged", grant: describe(all, projects, all.grants.find((known) => known.grantId === grantId)!) };
}

/** Takes a grant back, for good. Once this has returned, nothing can be opened by it. Safe to repeat. */
export async function revokeGrant({ studioRoot, grantId }: { studioRoot: string; grantId: StudioId<"grant"> }): Promise<GrantChange> {
  if (!isId("grant", grantId)) throw invalid([{ pointer: "/grantId", rule: "id.invalid" }], "Grant");
  const { isChanged, entries } = await grantLog.change(studioRoot, GRANTS, (before) => {
    const { grants, revokedGrantIds } = grantsOf(before);
    if (!grants.some((known) => known.grantId === grantId)) throw new StudioError("NOT_FOUND_OR_DENIED", {}, { message: "No grant with this ID was ever given." });
    return revokedGrantIds.has(grantId) ? null : { change: { eventId: createId("event"), recordedAt: new Date().toISOString(), action: "revoke", grantId } };
  });
  const all = grantsOf(entries);
  return { status: isChanged ? "changed" : "unchanged", grant: describe(all, await readProjects(studioRoot), all.grants.find((known) => known.grantId === grantId)!) };
}
