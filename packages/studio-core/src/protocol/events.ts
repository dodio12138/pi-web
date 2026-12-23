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

export const RuntimeEventSchema = strictObject({
  schemaVersion: SchemaVersionSchema,
  eventId: EventIdSchema,
  runId: RunIdSchema,
  projectId: ProjectIdSchema,
  sessionId: SessionIdSchema,
  branchId: BranchIdSchema,
  /** Strictly increasing within a run. Times never decide the order. */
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
export type RuntimeEvent = Static<typeof RuntimeEventSchema>;
