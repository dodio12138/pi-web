import type { ContextMark, ContextPart, ContextRow, ContextView, NoteSays, Reason, Sign, Target } from "@/lib/studio-context-child";
import type { MessageKey } from "@/lib/i18n/types";
import { formatCompactCount } from "@/lib/session-stats-format";

// The rules of the Studio tab's view of a chat (UI-ADR-0043): no requests and
// no state here, as in studio-view.ts.

// What a person tries out

export type Mode = "lock" | "exclude";
export interface Picked extends Target { mode: Mode }
/** By `keyOfTarget()`. It lives as long as the view of this chat, and is stored nowhere. */
export type Trial = ReadonlyMap<string, Picked>;
export const keyOfTarget = ({ entry, node }: Target): string => node ?? entry;
export const modeOf = (trial: Trial, target: Target): Mode | null => trial.get(keyOfTarget(target))?.mode ?? null;

/**
 * Sets it, or takes back what was set. To Studio the same thing cannot be locked
 * and excluded, also not by way of what contains it. The last word counts, so
 * whatever says the opposite goes. `relatives`: the parts above and below this one.
 */
export function pick(trial: Trial, target: Target, mode: Mode, relatives: readonly string[] = []): Trial {
  const key = keyOfTarget(target);
  const next = new Map(trial);
  if (modeOf(trial, target) === mode) {
    next.delete(key);
    return next;
  }
  for (const [other, picked] of trial) {
    const isRelated = picked.entry === target.entry && (target.node === undefined || picked.node === undefined || relatives.includes(picked.node));
    if (isRelated && picked.mode !== mode) next.delete(other);
  }
  return next.set(key, { ...target, mode });
}
export const targetsOf = (trial: Trial, mode: Mode): Target[] => [...trial.values()].filter((picked) => picked.mode === mode).map(({ entry, node }) => (node === undefined ? { entry } : { entry, node }));

/** The parts that contain this one, and those that it contains. They are listed each before what it contains. */
export function relativesOf(parts: readonly ContextPart[], id: string): string[] {
  const at = parts.findIndex((part) => part.id === id);
  if (at < 0) return [];
  const { depth } = parts[at];
  let end = at + 1;
  while (end < parts.length && parts[end].depth > depth) end += 1;
  const above: string[] = [];
  for (let index = at - 1, limit = depth; index >= 0 && limit > 0; index -= 1) {
    if (parts[index].depth >= limit) continue;
    limit = parts[index].depth;
    above.push(parts[index].id);
  }
  return [...above, ...parts.slice(at + 1, end).map((part) => part.id)];
}

// The room

/** "200k", "1M" or "128,000" in tokens. Null for what is no number of them. */
export function roomOf(text: string): number | null {
  const [, digits, unit] = /^(\d+(?:\.\d+)?)([km]?)$/.exec(text.normalize("NFKC").toLowerCase().replace(/[\s,_]/g, "")) ?? [];
  if (digits === undefined) return null;
  const tokens = Math.round(Number(digits) * ({ k: 1e3, m: 1e6 }[unit] ?? 1));
  return tokens >= 1 && tokens <= 1e9 ? tokens : null;
}

/** Estimated, and it has to look like that: never more digits than the estimate is worth. Kept together in Arabic text, too. */
export const about = (tokens: number): string => `\u2066~${formatCompactCount(tokens)}\u2069`;

export interface Meter {
  /** Shares of the whole window, in percent. */
  fixed: number;
  used: number;
  free: number;
  reserve: number;
  freeTokens: number;
}
/** Null when nobody knows how much room there is. */
export function meterOf({ window, fixed, reserve, used, available }: ContextView["budget"]): Meter | null {
  if (window === null || available === null || window <= 0) return null;
  const freeTokens = Math.max(0, available - used);
  // With too little room it is more than the window, and the bar still ends at its end.
  const whole = Math.max(window, fixed.tokens + reserve.tokens + used);
  const share = (tokens: number) => (tokens / whole) * 100;
  return { fixed: share(fixed.tokens), used: share(used), free: share(freeTokens), reserve: share(reserve.tokens), freeTokens };
}

// Against what Pi sends

export type Difference = "onlyPi" | "onlyPlan";
/** What the list can be cut down to: what differs, or what the person wants to come back to. */
export type Filter = Difference | "later";
/** `onlyPi`: Pi sends something of it that the plan leaves out. `onlyPlan`: the plan has something that Pi does not send. */
export function differenceOf({ sign, pi }: Pick<ContextRow, "sign" | "pi">): Difference | null {
  if (sign === undefined || pi === undefined) return null;
  const isSent = pi === "sent" || pi === "edited";
  if (sign === "out") return isSent ? "onlyPi" : null;
  if (pi === "sent") return sign === "part" ? "onlyPi" : null;
  return "onlyPlan";
}
export function countDifferences(rows: readonly ContextRow[]): Record<Difference, number> {
  const count = { onlyPi: 0, onlyPlan: 0 };
  for (const row of rows) {
    const difference = differenceOf(row);
    if (difference) count[difference] += 1;
  }
  return count;
}

/** The notes by the entry that they stand on. */
export function marksByEntry(notes: readonly ContextMark[]): ReadonlyMap<string, ContextMark[]> {
  const found = new Map<string, ContextMark[]>();
  for (const mark of notes) found.set(mark.entry, [...(found.get(mark.entry) ?? []), mark]);
  return found;
}
export const isLater = (marks: readonly ContextMark[] | undefined): boolean => marks?.some(({ followUp }) => followUp) ?? false;

// Rows

/**
 * The message to go to for a row: its own, for a tool's result the one that
 * called the tool, since the chat shows them together. Null for Pi's own
 * instructions, which the chat does not show.
 */
export function messageOf(rows: readonly ContextRow[], id: string): string | null {
  let at = rows.findIndex((row) => row.id === id);
  if (at < 0 || rows[at].who === "system") return null;
  if (rows[at].who !== "tool") return id;
  while (at >= 0 && !(rows[at].who === "agent" && rows[at].tools)) at -= 1;
  return rows[at]?.id ?? null;
}

export const NOTE_ORDER: NoteSays[] = ["conflict", "disputed", "confirmed", "proposed", "superseded", "invalid"];
/** Of several notes the one that a person should know about first. */
export const foremost = (notes: readonly NoteSays[]): NoteSays => NOTE_ORDER.find((says) => notes.includes(says)) ?? notes[0];

export const signKey = (sign: Sign): MessageKey => `studio.context.sign.${sign}`;
export const reasonKey = (reason: Reason): MessageKey => `studio.context.why.${reason}`;
export const piKey = (pi: NonNullable<ContextRow["pi"]>): MessageKey => `studio.context.pi.${pi}`;
export const noteKey = (says: NoteSays): MessageKey => `studio.context.note.${says}`;

/** The first line of something, without the marks of a heading. */
export const plain = (title: string): string => title.replace(/^#{1,6}[ \t]+/, "");

// A long list draws only what is on the screen

export interface Opened { index: number; height: number }
export interface Layout { count: number; row: number; opened: Opened | null }
export const topOf = ({ row, opened }: Layout, index: number): number => index * row + (opened && index > opened.index ? opened.height : 0);
export const heightOf = (layout: Layout): number => topOf(layout, layout.count);
/** The first row that reaches below `y`. */
function rowAt(layout: Layout, y: number): number {
  const { row, opened, count } = layout;
  const flat = Math.floor(y / row);
  const index = !opened || flat <= opened.index ? flat : Math.max(opened.index, Math.floor((y - opened.height) / row));
  return Math.min(count - 1, Math.max(0, index));
}
const SPARE_ROWS = 8;
/** The rows to draw, in order: those in view, some around them, and `kept`, which has the focus and must not go. */
export function rowsInView(layout: Layout, top: number, height: number, kept: number | null): number[] {
  if (layout.count === 0) return [];
  const first = Math.max(0, rowAt(layout, top) - SPARE_ROWS);
  const last = Math.min(layout.count - 1, rowAt(layout, top + height) + SPARE_ROWS);
  const rows = Array.from({ length: last - first + 1 }, (_, index) => first + index);
  if (kept !== null && kept >= 0 && kept < first) rows.unshift(kept);
  if (kept !== null && kept > last && kept < layout.count) rows.push(kept);
  return rows;
}
/** Where to scroll so that a row can be seen: nowhere when it can be already. */
export function scrollFor(layout: Layout, index: number, top: number, height: number): number {
  const start = topOf(layout, index);
  if (start < top) return start;
  return Math.max(top, start + layout.row - height);
}
/** The row that a key leads to, or null for any other key. */
export function rowForKey(key: string, index: number, count: number, page: number): number | null {
  const to = { ArrowDown: index + 1, ArrowUp: index - 1, PageDown: index + page, PageUp: index - page, Home: 0, End: count - 1 }[key];
  return to === undefined || count === 0 ? null : Math.min(count - 1, Math.max(0, to));
}
