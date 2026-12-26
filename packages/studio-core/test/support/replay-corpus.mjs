// The replay corpus (M3-ADR-0044) as Pi sessions. All of it was written for
// this and nothing was ever a real conversation.
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { entry, header, reply, user } from "../../../studio-adapter-pi/test/support/sessions.mjs";
import { graphOf } from "../../src/context/graph.ts";
import { createSourceSpan, decodeYaml, textBlockBytes, utf16RangeToBytes } from "../../src/index.ts";
import { BRANCH, SESSION, historyOf, idOf, noteId } from "./plans-of-sessions.mjs";

export const REPLAY = new URL("../fixtures/replay/", import.meta.url);
/** The second set, by another author (M3-ADR-0046). Each set has a manifest and recorded plans of its own. */
export const REPLAY_2 = new URL("../fixtures/replay-2/", import.meta.url);
const names = (folder) => readdirSync(folder).filter((name) => /^[a-z]\d+-.*\.yaml$/.test(name)).sort();
const read = (name, folder) => readFileSync(new URL(name, folder), "utf8");

/** SHA-256 over the names and texts of all files but the manifest, which holds it. */
export function corpusDigest(folder = REPLAY) {
  const files = readdirSync(folder).filter((name) => name.endsWith(".yaml") && name !== "manifest.yaml").sort();
  return `sha256:${createHash("sha256").update(JSON.stringify(files.map((name) => [name, read(name, folder)]))).digest("hex")}`;
}
export const readManifest = (folder = REPLAY) => decodeYaml(read("manifest.yaml", folder));

/** `×90 row #` stands for ninety lines, numbered from 1, so that a long output can be read here. */
const grown = (text) => text.replace(/^×(\d+) (.*)$/gm, (_, count, line) => Array.from({ length: Number(count) }, (__, index) => line.replaceAll("#", String(index + 1))).join("\n"));
/** `{ u4: words }`: these words in entry u4; `u4` alone: all of it. */
const placed = (mark) => (typeof mark === "string" ? { entryId: mark, quote: null } : { entryId: Object.keys(mark)[0], quote: Object.values(mark)[0] });

/** One line of the file for one entry. Its name begins with what it is: u, a, r or c. */
function lineOf([id, given], { calls, of, keeps }, parent) {
  const text = grown(given);
  if (id[0] === "u") return user(id, parent, text);
  if (id[0] === "c") return entry("compaction", id, parent, { summary: text, firstKeptEntryId: keeps, tokensBefore: 1 });
  if (id[0] === "r") return entry("message", id, parent, { message: { role: "toolResult", toolCallId: of, toolName: "bash", content: [{ type: "text", text }], isError: false } });
  return calls ? reply(id, parent, "", { stopReason: "toolUse", content: [{ type: "text", text }, ...Object.entries(calls).map(([call, command]) => ({ type: "toolCall", id: call, name: "bash", arguments: { command } }))] }) : reply(id, parent, text);
}

/** `work: work-a` stands for the entries of that file, `u1` as `u1w`. */
const workOf = ({ work }) => decodeYaml(read(`${work}.yaml`, REPLAY)).entries.map(({ calls, of, ...said }) => ({
  ...Object.fromEntries(Object.entries(said).map(([id, text]) => [`${id}w`, text])), ...(of ? { of: `${of}w` } : {}), ...(calls ? { calls: Object.fromEntries(Object.entries(calls).map(([id, command]) => [`${id}w`, command])) } : {}),
}));

function sessionOf(name, index, folder) {
  const { about, project, entries, notes = [], questions } = decodeYaml(read(name, folder));
  let last = null;
  const lines = entries.flatMap((one) => (one.work ? workOf(one) : [one])).map(({ after, calls, of, keeps, ...said }) => {
    const [first] = Object.entries(said);
    const line = lineOf(first, { calls, of, keeps }, after ?? last);
    last = line.id;
    return line;
  });
  return {
    name: name.replace(".yaml", ""), about, project,
    // Every question is a branch of its own, so none sees another one.
    lines: [header({ id: `00000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}` }), ...lines, ...questions.map(({ id, ask, after }) => user(`q-${id}`, after ?? last, ask))],
    notes: notes.map(({ at, ...note }) => ({ ...note, ...placed(at) })),
    questions: questions.map(({ gold, not = {}, replaced = [], lock = [], exclude = [], ...question }) => ({
      ...question, name: `${name.slice(0, 3)}/${question.id}`, leaf: `q-${question.id}`, gold: gold.map(placed), replaced: replaced.map(({ old, new: now }) => ({ old: placed(old), now: placed(now) })),
      not: Object.entries(not).flatMap(([why, marks]) => marks.map((mark) => ({ why, ...placed(mark) }))),
      directives: [...lock.map((mark) => ({ mode: "lock", ...placed(mark) })), ...exclude.map((mark) => ({ mode: "exclude", ...placed(mark) }))],
    })),
  };
}
export const readCorpus = (folder = REPLAY) => names(folder).map((name, index) => sessionOf(name, index, folder));

/** What the file says of each entry, read without the adapter: its texts by block, and what it calls or answers. */
export function rawEntries(lines) {
  return new Map(lines.slice(1).map(({ id, type, parentId, message, summary, firstKeptEntryId }) => {
    const blocks = Array.isArray(message?.content) ? message.content : [];
    return [id, {
      id, parentId, role: type === "compaction" ? "summary" : message?.role ?? null, keeps: firstKeptEntryId,
      texts: summary !== undefined ? [summary] : blocks.map((block) => (block.type === "text" ? block.text : null)),
      calls: blocks.filter(({ type: kind }) => kind === "toolCall").map((block) => block.id), answers: message?.toolCallId ?? null,
    }];
  }));
}
/** From the first entry to this one, by their parents. */
export function pathTo(raw, leaf) {
  const path = [];
  for (let at = raw.get(leaf); at; at = raw.get(at.parentId)) path.unshift(at);
  return path;
}

/** The notes that this history sees, as ADR-0041 says it, written once more: replay-corpus compares it with the database. */
function notesFor(history, notes) {
  const ids = new Map(notes.map(({ id }, index) => [id, noteId(index + 1)]));
  const seen = notes.filter(({ entryId }) => history.some((one) => one.entryId === entryId));
  const isSeen = (id) => seen.some((note) => note.id === id);
  const linked = (list = []) => list.filter(isSeen).map((id) => ids.get(id)).sort();
  const heads = (of) => seen.filter((note) => note.state === "confirmed" && note.supersedes?.includes(of.id));
  const stateOf = (note) => (heads(note).length > 0 ? "superseded" : note.state);
  const conflicts = (note) => seen.filter((other) => other !== note && [note, other].every((one) => stateOf(one) === "confirmed") && (note.contradicts?.includes(other.id) || other.contradicts?.includes(note.id)));
  return seen.map((note) => {
    const { entryId, quote, blockIndex = 0, start } = note;
    const { text } = history.find((one) => one.entryId === entryId).content.parts.find((part) => part.blockIndex === blockIndex);
    const at = start ?? text.indexOf(quote);
    const now = { revision: 1, recordedAt: "2026-01-01T00:00:00.000Z", author: "human", text: note.text ?? "", kind: note.kind ?? null, state: note.state, followUp: false, supersedes: linked(note.supersedes), derivedFrom: linked(note.derivedFrom), contradicts: linked(note.contradicts) };
    return {
      noteId: ids.get(note.id), sessionId: SESSION, branchId: BRANCH, entryId, nodeId: null,
      span: createSourceSpan(textBlockBytes(text), { target: { kind: "sessionText", sessionId: SESSION, entryId, blockIndex }, ...utf16RangeToBytes(text, at, at + quote.length) }),
      now, revisions: [now], state: stateOf(note), supersededBy: heads(note).map(({ id }) => ids.get(id)), conflictsWith: conflicts(note).map(({ id }) => ids.get(id)).sort(),
    };
  }).sort((a, b) => history.findIndex(({ entryId }) => entryId === a.entryId) - history.findIndex(({ entryId }) => entryId === b.entryId) || (a.noteId < b.noteId ? -1 : 1));
}

/** The smallest node that holds these words, or the one of the whole entry. */
function nodeFor(history, { entryId, quote }) {
  if (quote === null) return idOf(history, entryId);
  const { parts } = history.find((one) => one.entryId === entryId).content;
  const { blockIndex, text } = parts.find((part) => part.kind === "text" && part.text.includes(quote));
  const start = Buffer.byteLength(text.slice(0, text.indexOf(quote)));
  const holding = graphOf(SESSION, BRANCH, history).nodes.filter(({ entryId: id, span, nodeId }) => id === entryId && span?.target.blockIndex === blockIndex && !nodeId.includes(":-:-:") && span.startByte <= start && span.endByte >= start + Buffer.byteLength(quote));
  return holding.reduce((least, node) => (node.span.endByte - node.span.startByte < least.span.endByte - least.span.startByte ? node : least)).nodeId;
}

/** What the compiler is given for a question, or for any entry of a session. The budget is all for the conversation. */
export function inputFor({ lines, notes }, leaf, directives, budget) {
  const history = historyOf(lines, leaf);
  return {
    sessionId: SESSION, branchId: BRANCH, history, notes: notesFor(history, notes),
    directives: directives.map(({ mode, nodeId, ...mark }) => ({ id: nodeId ?? nodeFor(history, mark), mode })), budget: { window: budget, fixed: 0, reserve: 0 },
  };
}

/** Everything that is wrong with the marks of the corpus. */
export function wrongMarks(corpus) {
  const wrong = [];
  for (const session of corpus) {
    const raw = rawEntries(session.lines);
    const saysIt = (one, quote) => one?.texts.some((text) => text?.includes(quote)) === true;
    for (const { entryId, quote, id } of session.notes) if ((raw.get(entryId)?.texts[0].split(quote).length ?? 0) !== 2) wrong.push(`${session.name}: note ${id} does not stand once in ${entryId}`);
    for (const { name, leaf, ask, gold, not, replaced, directives } of session.questions) {
      const path = pathTo(raw, leaf);
      const check = (holds, what) => { if (!holds) wrong.push(`${name}: ${what}`); };
      const isSeen = ({ entryId, quote }) => path.some((one) => one.id === entryId && saysIt(one, quote));
      check(gold.length > 0 && new Set(gold.map(({ quote }) => quote)).size === gold.length, "gold evidence");
      for (const mark of gold) check(isSeen(mark) && !mark.quote.includes("\n") && !ask.includes(mark.quote) && raw.get(mark.entryId).role !== "summary", `gold "${mark.quote}"`);
      for (const { old, now } of replaced) check(isSeen(old) && isSeen(now) && path.findIndex(({ id }) => id === old.entryId) < path.findIndex(({ id }) => id === now.entryId) && gold.some(({ entryId }) => entryId === now.entryId), `replaced "${old.quote}"`);
      for (const mark of directives) check(path.some((one) => one.id === mark.entryId && (mark.quote === null || saysIt(one, mark.quote))), `directive on ${mark.entryId}`);
      for (const { why, entryId, quote } of not) {
        const excluded = directives.filter(({ mode }) => mode === "exclude").map((mark) => mark.entryId);
        if (why === "excluded") check(excluded.includes(entryId) && isSeen({ entryId, quote }) && path.every((one) => !saysIt(one, quote) || excluded.includes(one.id) || one.role === "summary"), `excluded "${quote}"`);
        else {
          const [id, of] = entryId.split("/").reverse();
          const other = of ? corpus.find((one) => one.name === of) : session;
          const line = other && rawEntries(other.lines);
          const isLater = !of && pathTo(raw, id).some((one) => one.id === raw.get(leaf).parentId);
          check(saysIt(line?.get(id), quote) && !path.some((one) => saysIt(one, quote)), `${why} "${quote}"`);
          check(why === (of ? "otherProject" : isLater ? "later" : "otherBranch") && (!of || other.project !== session.project), `${entryId} is not ${why}`);
        }
      }
    }
  }
  return wrong;
}
