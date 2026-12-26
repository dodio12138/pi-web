// Context API, apart from the protocol's: which session belongs to which project, and what was recorded of it.
export {
  type NewLog, type Restoring, type Upgrade, type UpgradeOptions, type RestoreContextOptions, backupContext, beginNewLog, restoreContext, upgradeContext,
} from "#context/copies.ts";
export { CONTEXT_FILE, contextDatabase } from "#context/database.ts";
export {
  type RecordedBranch, type RecordedSession, type Recording, type TextOptions, readEntryText, readRecorded, readSpanText, recordSession,
} from "#context/events.ts";
export {
  type AssignOptions, type Assignment, type Deletion, type ListedSession, type Removal, type SessionRequest, assignSession, deleteSession, findSession, listSessions, removeSession,
} from "#context/sessions.ts";
export {
  type EntryOptions, type GraphEdge, type GraphNode, type GraphOptions, type NodeShape, type Outline, type OutlineEntry, type SessionGraph, readEntryNodes, readGraph, readOutline,
} from "#context/graph.ts";
export {
  type Note, type NoteChange, type NoteContent, type NoteDeletion, type NoteKind, type NoteRequest, type NoteRevision, type NoteState, type NoteWriting, type NotesOptions, type WrittenNote,
  NOTE_KINDS, NOTE_LINKS, NOTE_STATES, addNote, deleteNote, readNotes, reviseNote,
} from "#context/notes.ts";
export { type SearchHit, type SearchOptions, type SearchResult, MAX_HITS, searchSessions } from "#context/search.ts";
export {
  type ContextPlan, type Directive, type Fidelity, type IncludedItem, type InReason, type OutReason, type PlanBudget, type PlanConflict, type PlanItem, type PlanOptions, FIDELITIES, planContext,
} from "#context/plan.ts";
export type { Tokens } from "#context/tokens.ts";
