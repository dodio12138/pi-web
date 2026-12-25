// Context API, apart from the protocol's: which session belongs to which project, and what was recorded of it.
export {
  type NewLog, type Restoring, type Upgrade, type UpgradeOptions, type RestoreContextOptions, backupContext, beginNewLog, restoreContext, upgradeContext,
} from "#context/copies.ts";
export { CONTEXT_FILE, contextDatabase } from "#context/database.ts";
export {
  type RecordedBranch, type RecordedSession, type Recording, type TextOptions, readEntryText, readRecorded, readSpanText, recordSession,
} from "#context/events.ts";
export {
  type AssignOptions, type Assignment, type Deletion, type ListedSession, type Removal, type SessionRequest, assignSession, deleteSession, listSessions, removeSession,
} from "#context/sessions.ts";
