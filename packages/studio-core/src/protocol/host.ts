// What a host can do for Studio, as its adapter has proved it (spec chapter 13).
// One value covers every session and request of that host, so an ability that
// holds only sometimes is reported at the level that always holds.

import { Type, type Static } from "typebox";
import { strictObject } from "#protocol/schema/strict-object.ts";

const level = <T extends string>(...values: T[]) => Type.Union(values.map((value) => Type.Literal(value)) as [ReturnType<typeof Type.Literal<T>>]);

export const HostCapabilitiesSchema = strictObject({
  history: level("none", "events", "tree"),
  requestObservation: level("none", "estimated", "exact-client-request"),
  compaction: level("none", "observe", "replace"),
  contextInjection: level("none", "append", "replace-visible"),
  toolInterception: level("none", "observe", "enforce"),
  sessionResume: Type.Boolean(),
  branch: Type.Boolean(),
  cancellation: level("none", "request", "confirmed"),
});
export type HostCapabilities = Static<typeof HostCapabilitiesSchema>;

/** What to assume of a host nobody has tested. */
export const NO_HOST_CAPABILITIES: HostCapabilities = Object.freeze({
  history: "none",
  requestObservation: "none",
  compaction: "none",
  contextInjection: "none",
  toolInterception: "none",
  sessionResume: false,
  branch: false,
  cancellation: "none",
});
