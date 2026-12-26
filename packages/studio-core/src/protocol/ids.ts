// Studio IDs: `<prefix>_<uuid>`. Opaque and random; they carry no path, title or
// time. This table is the only list of prefixes.

import { randomUUID } from "node:crypto";
import { Type, type Static } from "typebox";
import { StudioError } from "#protocol/errors.ts";
import type { Brand } from "#protocol/schema/common.ts";
import { strictObject } from "#protocol/schema/strict-object.ts";

export const ID_PREFIXES = {
  studio: "studio",
  library: "lib",
  resource: "res",
  release: "rel",
  source: "src",
  project: "prj",
  binding: "bind",
  scope: "scope",
  grant: "grant",
  actor: "act",
  task: "task",
  attempt: "attempt",
  workspace: "ws",
  session: "ses",
  branch: "branch",
  run: "run",
  event: "evt",
  note: "note",
  artifact: "art",
  snapshot: "snap",
  generation: "gen",
  operation: "op",
  verification: "ver",
  workflow: "wf",
} as const;
export type IdKind = keyof typeof ID_PREFIXES;
export type StudioId<K extends IdKind> = Brand<`id:${K}`>;

/** Lower-case RFC 9562 UUID, version 4 or 7. */
const UUID_PATTERN = "[0-9a-f]{8}-[0-9a-f]{4}-[47][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}";

function idSchema<K extends IdKind>(kind: K) {
  return Type.Unsafe<StudioId<K>>(Type.String({ pattern: `^${ID_PREFIXES[kind]}_${UUID_PATTERN}$` }));
}

export const StudioIdSchema = idSchema("studio");
export const LibraryIdSchema = idSchema("library");
export const ResourceIdSchema = idSchema("resource");
export const ReleaseIdSchema = idSchema("release");
export const SourceIdSchema = idSchema("source");
export const ProjectIdSchema = idSchema("project");
export const BindingIdSchema = idSchema("binding");
export const ScopeIdSchema = idSchema("scope");
export const GrantIdSchema = idSchema("grant");
export const ActorIdSchema = idSchema("actor");
export const TaskIdSchema = idSchema("task");
export const SessionIdSchema = idSchema("session");
export const BranchIdSchema = idSchema("branch");
export const RunIdSchema = idSchema("run");
export const EventIdSchema = idSchema("event");
export const NoteIdSchema = idSchema("note");
export const GenerationIdSchema = idSchema("generation");

const KIND_BY_PREFIX = new Map<string, IdKind>(
  (Object.keys(ID_PREFIXES) as IdKind[]).map((kind) => [ID_PREFIXES[kind], kind]),
);
const ID_REGEXP = new RegExp(`^([a-z]+)_${UUID_PATTERN}$`);

/** The kind of a well-formed ID, or null for anything else, short example IDs included. */
export function idKind(value: unknown): IdKind | null {
  if (typeof value !== "string") return null;
  const match = ID_REGEXP.exec(value);
  return match ? KIND_BY_PREFIX.get(match[1]) ?? null : null;
}

export function isId<K extends IdKind>(kind: K, value: unknown): value is StudioId<K> {
  return idKind(value) === kind;
}

export function createId<K extends IdKind>(kind: K): StudioId<K> {
  return `${ID_PREFIXES[kind]}_${randomUUID()}` as StudioId<K>;
}

export const ResourceKeySchema = strictObject({ libraryId: LibraryIdSchema, resourceId: ResourceIdSchema });
export type ResourceKey = Static<typeof ResourceKeySchema>;

/** `<libraryId>/<resourceId>`, the one text form of a resource's identity. */
export type ResourceKeyText = Brand<"ResourceKey">;

export function formatResourceKey(key: ResourceKey): ResourceKeyText {
  if (!isId("library", key.libraryId) || !isId("resource", key.resourceId)) throw invalidKey();
  return `${key.libraryId}/${key.resourceId}` as ResourceKeyText;
}

export function parseResourceKey(text: string): ResourceKey {
  const [libraryId, resourceId, ...rest] = text.split("/");
  if (rest.length > 0 || !isId("library", libraryId) || !isId("resource", resourceId)) throw invalidKey();
  return { libraryId, resourceId };
}

function invalidKey(): StudioError {
  return new StudioError("INVALID_SCHEMA", { documentType: "ResourceKey", issues: [{ pointer: "", rule: "id.invalid" }] });
}
