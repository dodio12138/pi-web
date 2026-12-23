// Pi's live events, in the process or over Pi Web's SSE stream. Only a user
// message's entry ID is announced (`user_message_entry`), and not again after a
// reconnect; other frames have none, are repeated then and may leave deltas out,
// so nothing here can become a RuntimeEvent. A frame is either something to show for now or
// a sign that the session file is worth reading again. Frames come parsed: a
// browser's EventSource splits the stream, `session.subscribe()` needs no splitting.

export type LiveSignal =
  /** Text to add to what is shown. */
  | { kind: "delta"; block: "text" | "thinking" | "toolCall"; contentIndex: number; text: string }
  /** What is shown must be replaced: a message begins, or is repeated after a reconnect. */
  | { kind: "replace"; role: string }
  /** Something may have been stored. Only the file says what. */
  | { kind: "reread" }
  | { kind: "other" };

const DELTAS: Record<string, "text" | "thinking" | "toolCall"> = { text_delta: "text", thinking_delta: "thinking", toolcall_delta: "toolCall" };
const REREAD = new Set([
  // `connected`: whatever was stored while nobody listened.
  "connected", "message_end", "user_message_entry", "turn_end", "tool_execution_end", "entry_appended", "compaction_end", "agent_end", "agent_settled", "prompt_done",
]);

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;

export function toLiveSignal(frame: unknown): LiveSignal {
  if (!isObject(frame) || typeof frame.type !== "string") return { kind: "other" };
  if (REREAD.has(frame.type)) return { kind: "reread" };
  if (frame.type === "message_start" && isObject(frame.message) && typeof frame.message.role === "string") return { kind: "replace", role: frame.message.role };
  if (frame.type === "message_update" && isObject(frame.assistantMessageEvent)) {
    const { type, contentIndex, delta } = frame.assistantMessageEvent;
    if (typeof type === "string" && Object.hasOwn(DELTAS, type) && Number.isSafeInteger(contentIndex) && typeof delta === "string") {
      return { kind: "delta", block: DELTAS[type], contentIndex: contentIndex as number, text: delta };
    }
  }
  return { kind: "other" };
}
