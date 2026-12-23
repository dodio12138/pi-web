// What a line must hold to be an entry of a Pi session (format version 3), as
// the SDK's public types declare it. The SDK itself checks none of this.

import { StudioError, invalid, isUtcTimestamp } from "#core";

export const PI_SESSION_VERSION = 3;

export interface SessionHeader {
  /** Pi's own session ID. */
  hostSessionId: string;
  timestamp: string;
  /** Not needed to read the history, so a header without it is accepted. */
  cwd?: string;
  /** Path of the session this one was forked from. A path on this machine: never publish it, never open it. */
  parentSession?: string;
}

type Fields = Record<string, unknown>;
const isText = (value: unknown): value is string => typeof value === "string";
const isObject = (value: unknown): value is Fields => typeof value === "object" && value !== null && !Array.isArray(value);
/** Pi reads a missing or null content as empty. */
const isContent = (value: unknown) => value === undefined || value === null || isText(value) || Array.isArray(value);

/** The ID forms a SourceSpan can name. Pi writes 8 hex digits, or a UUID after repeated collisions. */
const ENTRY_ID = /^[!-~]{1,128}$/;
export const isEntryId = (value: unknown): value is string => isText(value) && ENTRY_ID.test(value);

/**
 * Entries that carry what was said. One that does not fit its type cannot be
 * shown, so it is damage. Any other entry is kept as it is and only reported.
 */
const CONVERSATION: Record<string, (entry: Fields) => boolean> = {
  message: ({ message }) => isObject(message) && isText(message.role) && isContent(message.content),
  custom_message: ({ customType, content }) => isText(customType) && isContent(content),
  compaction: ({ summary, firstKeptEntryId }) => isText(summary) && isText(firstKeptEntryId),
  branch_summary: ({ summary, fromId }) => isText(summary) && isText(fromId),
};
const METADATA: Record<string, (entry: Fields) => boolean> = {
  thinking_level_change: ({ thinkingLevel }) => isText(thinkingLevel),
  model_change: ({ provider, modelId }) => isText(provider) && isText(modelId),
  usage: ({ kind, provider, model }) => isText(kind) && isText(provider) && isText(model),
  custom: ({ customType }) => isText(customType),
  context_edit: ({ targetId, replacement }) => isText(targetId) && (replacement === null || isObject(replacement)),
  label: ({ targetId, label }) => isText(targetId) && (label === undefined || label === null || isText(label)),
  session_info: ({ name }) => name === undefined || name === null || isText(name),
};

export type EntryProblem = "entry.invalidId" | "entry.invalidParent" | "entry.invalidType" | "entry.invalidTimestamp" | "entry.invalidShape";
export type EntryNotice = "entry.unknownType" | "entry.unexpectedShape";

export interface EntryFields {
  id: string;
  parentId: string | null;
  type: string;
  timestamp: string;
}

export function readEntryFields(value: Fields): { fields: EntryFields; notice?: EntryNotice } | { problem: EntryProblem; id?: string; parentId?: string } {
  const { id, parentId, type, timestamp } = value;
  if (!isEntryId(id)) return { problem: "entry.invalidId" };
  // Whatever else is wrong, this line did use the ID and did follow its parent.
  const known = { id, ...(isEntryId(parentId) ? { parentId } : {}) };
  // Pi writes null for a root. An absent field is a lost one, not a root.
  if (parentId !== null && !isEntryId(parentId)) return { problem: "entry.invalidParent", ...known };
  if (!isText(type) || type === "") return { problem: "entry.invalidType", ...known };
  if (!isText(timestamp) || !isUtcTimestamp(timestamp)) return { problem: "entry.invalidTimestamp", ...known };
  const fields = { id, parentId, type, timestamp };
  if (Object.hasOwn(CONVERSATION, type)) return CONVERSATION[type](value) ? { fields } : { problem: "entry.invalidShape", ...known };
  if (Object.hasOwn(METADATA, type)) return METADATA[type](value) ? { fields } : { fields, notice: "entry.unexpectedShape" };
  return { fields, notice: "entry.unknownType" };
}

export function readHeader(value: Fields): SessionHeader {
  const refuse = (rule: string, pointer = "") => invalid([{ pointer, rule, line: 1 }], "PiSession");
  if (value.type !== "session") throw refuse("session.missingHeader");
  // Pi's first format had no version field.
  const version = value.version === undefined ? 1 : value.version;
  if (!Number.isSafeInteger(version) || (version as number) < 1) throw refuse("version.invalid", "/version");
  if (version !== PI_SESSION_VERSION) {
    throw new StudioError("UNSUPPORTED_VERSION", {
      documentType: "PiSession",
      found: version as number,
      supported: PI_SESSION_VERSION,
      direction: (version as number) > PI_SESSION_VERSION ? "newer" : "older",
    });
  }
  const { id, timestamp, cwd, parentSession } = value;
  if (!isEntryId(id)) throw refuse("session.invalidId", "/id");
  if (!isText(timestamp) || !isUtcTimestamp(timestamp)) throw refuse("session.invalidTimestamp", "/timestamp");
  if (cwd !== undefined && !isText(cwd)) throw refuse("session.invalidCwd", "/cwd");
  if (parentSession !== undefined && !isText(parentSession)) throw refuse("session.invalidParent", "/parentSession");
  return Object.freeze({ hostSessionId: id, timestamp, ...(cwd === undefined ? {} : { cwd }), ...(parentSession === undefined ? {} : { parentSession }) });
}
