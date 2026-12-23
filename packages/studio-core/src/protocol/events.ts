import { Type, type Static } from "typebox";
import { BranchIdSchema, EventIdSchema, ProjectIdSchema, RunIdSchema, SessionIdSchema } from "#protocol/ids.ts";
import { EXTENSION_NAME_PATTERN } from "#protocol/manifest.ts";
import { BlobDigestSchema, SchemaVersionSchema, UtcTimestampSchema, withRule } from "#protocol/schema/common.ts";
import { strictObject } from "#protocol/schema/strict-object.ts";

export const CORE_EVENT_TYPES = [
  "session.created", "branch.created", "run.started", "message.started", "message.delta", "message.completed",
  "tool.requested", "tool.approved", "tool.started", "tool.completed", "tool.failed",
  "context.observed", "context.compacted", "usage.reported",
  "run.paused", "run.completed", "run.failed", "run.cancelled",
] as const;
export type CoreEventType = (typeof CORE_EVENT_TYPES)[number];

const EXTENSION_EVENT = new RegExp(EXTENSION_NAME_PATTERN);

/** Only a core event may drive a state machine. An extension event (`org.example.tool/started`) is recorded, nothing more. */
export function isCoreEventType(type: string): type is CoreEventType {
  return (CORE_EVENT_TYPES as readonly string[]).includes(type);
}

const EventTypeSchema = withRule(
  Type.String({ minLength: 3, maxLength: 256 }),
  "event.unknownType",
  // The slash is required, so `run.finished` cannot pass for either kind.
  (type) => isCoreEventType(type) || (type.includes("/") && EXTENSION_EVENT.test(type)),
);

/** Events that exist only because Studio ran something. An imported history has no such run, so it can hold none of them. */
const needsRun = (type: string) => isCoreEventType(type) && (type.startsWith("run.") || type === "tool.approved");

const RuntimeEventFieldsSchema = strictObject({
  schemaVersion: SchemaVersionSchema,
  eventId: EventIdSchema,
  /** The Studio run that produced the event. Absent for history a host recorded on its own. */
  runId: Type.Optional(RunIdSchema),
  /** Absent until the user assigns the session to a project. It then belongs to no project, not to the current one. */
  projectId: Type.Optional(ProjectIdSchema),
  sessionId: SessionIdSchema,
  /** Absent only for `session.created`, which comes before every branch. */
  branchId: Type.Optional(BranchIdSchema),
  /** Strictly increasing within the run, or within the session when there is no run. Times never decide the order. */
  seq: Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
  occurredAt: UtcTimestampSchema,
  recordedAt: UtcTimestampSchema,
  /** The host's own ID, opaque and unique only within its session. */
  hostEventId: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
  parentEventId: Type.Optional(EventIdSchema),
  type: EventTypeSchema,
  payloadRef: Type.Optional(BlobDigestSchema),
  payload: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
});

export const RuntimeEventSchema = withRule(
  withRule(RuntimeEventFieldsSchema, "event.runMissing", (event) => event.runId !== undefined || !needsRun(event.type)),
  "event.branchMissing",
  (event) => event.branchId !== undefined || event.type === "session.created",
);
export type RuntimeEvent = Static<typeof RuntimeEventSchema>;
