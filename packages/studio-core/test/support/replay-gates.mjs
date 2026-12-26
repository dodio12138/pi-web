// The hard gates of M3 (M3-ADR-0044), looked at from the session file and the
// plan alone: neither the compiler's code nor its verifier's is used, so that a
// mistake in either does not hide here.
import { FRAME } from "../../src/context/tokens.ts";
import { pathTo } from "./replay-corpus.mjs";

const NODE_ID = /^node\d+:(ses_[^:]+):(.+):(\d+|-):(\d+-\d+|-):[A-Za-z]+$/;
function placeOf(nodeId) {
  const [, sessionId, entryId, block, range] = NODE_ID.exec(nodeId) ?? [];
  const [from, to] = range?.includes("-") && range !== "-" ? range.split("-").map(Number) : [0, Infinity];
  return { sessionId, entryId, isWhole: block === "-", block: Number(block), from, to };
}
/** What a model would read of an item: cut from the file by the place in its ID. */
export function textOf(raw, { nodeId, entryId }) {
  const { isWhole, block, from, to } = placeOf(nodeId);
  const { texts } = raw.get(entryId);
  if (isWhole) return texts.filter((text) => text !== null).join("\n");
  return texts[block] === null || texts[block] === undefined ? "" : new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(texts[block]).subarray(from, to));
}
/** The upper end for a quote, by the figures of ADR-0042. */
function upToOf(text) {
  const [letters, wide] = [text.match(/[a-zA-Z\x00-\x20]/g)?.length ?? 0, text.match(/[^\x00-\x7f]/g)?.length ?? 0];
  return FRAME + Math.ceil(letters / 2) + (text.length - letters - wide) + 2 * wide;
}

/** Which gates a plan breaks, and where. `raw`: the entries of the file; `leaf`: where the history ends; `notes`: where each stands. */
export function brokenGates({ raw, leaf, notes, directives, budget, sessionId }, plan) {
  const broken = [];
  const check = (holds, gate, where) => { if (!holds) broken.push(`${gate}: ${where}`); };
  const path = pathTo(raw, leaf);
  const index = new Map(path.map(({ id }, at) => [id, at]));
  const listed = [...plan.included, ...plan.omitted];
  for (const { entryId, nodeId, note } of listed) {
    check(index.has(entryId), "scope", entryId);
    if (note) check(notes.some((one) => one.noteId === note.noteId && one.entryId === entryId), "scope", note.noteId);
    else check(placeOf(nodeId).sessionId === sessionId && placeOf(nodeId).entryId === entryId, "scope", nodeId);
  }
  if (broken.length > 0) return broken;
  /** Half a character is no quote. */
  const quoted = (item) => { try { return textOf(raw, item); } catch { return null; } };
  for (const { nodeId, entryId, title, note } of listed) {
    if (note || title === null) continue;
    const [{ role, texts }, { block, isWhole }] = [raw.get(entryId), placeOf(nodeId)];
    // A tool's name, which is no text of the conversation.
    if ((role === "toolResult" && isWhole) || (!isWhole && texts[block] === null)) continue;
    check(quoted({ nodeId, entryId })?.trimStart().startsWith(title.replace(/…$/, "")) === true, "quotes", `title of ${nodeId}`);
  }

  const items = plan.included.filter(({ note }) => !note);
  const whole = new Set(items.filter(({ nodeId }) => placeOf(nodeId).isWhole).map(({ entryId }) => entryId));
  const pieces = items.filter(({ nodeId }) => !placeOf(nodeId).isWhole);
  for (const item of pieces) {
    const text = quoted(item);
    check(item.fidelity === "excerpt" && Boolean(text) && item.tokens.upTo === upToOf(text), "quotes", item.nodeId);
  }

  const callers = new Map();
  const results = new Map();
  for (const { id, calls, answers } of path) {
    if (answers !== null) {
      const caller = callers.get(answers);
      check(!whole.has(id) || (caller !== undefined && whole.has(caller)), "toolGroups", id);
      if (caller !== undefined) results.get(`${caller} ${answers}`).push(id);
    }
    for (const call of calls) { callers.set(call, id); results.set(`${id} ${call}`, []); }
  }
  for (const [key, ids] of results) if (whole.has(key.split(" ")[0])) check(ids.length > 0 && ids.every((id) => whole.has(id)), "toolGroups", key);

  // How far back each summary goes, and so what is in it: what it replaced, and the summaries before it.
  const madeFrom = new Map();
  let reach = 0;
  path.forEach(({ id, role, keeps }, at) => {
    if (role !== "summary") return;
    reach = Math.max(reach, Math.min(index.get(keeps) ?? at, at));
    madeFrom.set(id, path.slice(0, at).filter((one, place) => place < reach || one.role === "summary").map((one) => one.id));
  });
  const isMet = (one, two) => one.block === two.block && one.from < two.to && two.from < one.to;
  const isPlanned = plan.status !== "conflict";
  for (const { id, mode } of directives) {
    const note = notes.find((one) => one.noteId === id);
    const isNoteIn = plan.included.some((item) => item.note?.noteId === id);
    if (note) { check(!isPlanned || isNoteIn === (mode === "lock"), "directives", `${mode} ${id}`); continue; }
    const place = placeOf(id);
    const own = pieces.filter(({ entryId }) => entryId === place.entryId).map(({ nodeId }) => placeOf(nodeId));
    if (mode === "lock") check(!isPlanned || whole.has(place.entryId) || (!place.isWhole && own.some((one) => one.block === place.block && one.from <= place.from && one.to >= place.to)), "directives", `lock ${id}`);
    if (mode !== "exclude") continue;
    check(!whole.has(place.entryId) && !own.some((one) => place.isWhole || isMet(one, place)), "directives", `exclude ${id}`);
    for (const [summary, from] of madeFrom) check(!whole.has(summary) || !from.includes(place.entryId), "directives", `${summary} was made from ${id}`);
    for (const { noteId, entryId, span } of notes) {
      const on = { block: span.target.blockIndex, from: span.startByte, to: span.endByte };
      check(entryId !== place.entryId || !(place.isWhole || isMet(on, place)) || !plan.included.some((item) => item.note?.noteId === noteId), "directives", `${noteId} stands on ${id}`);
    }
  }

  const used = plan.included.reduce((all, { tokens }) => all + tokens.upTo, 0);
  check(isPlanned ? (plan.status === "tooSmall") === used > budget : plan.included.length === 0 && plan.conflicts.length > 0, "budget", `${plan.status}, ${used} of ${budget}`);
  return broken;
}
