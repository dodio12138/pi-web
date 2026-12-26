// ST-304b: what a page asks for that shows a session: a line for each entry, the
// parts of one, and the notes as they were at that point.
import assert from "node:assert/strict";
import test from "node:test";
import { entry, reply, user } from "../../studio-adapter-pi/test/support/sessions.mjs";
import { addNote, readEntryNodes, readGraph, readNotes, readOutline } from "../src/context/index.ts";
import { contextSetting, head } from "./support/contexts.mjs";

const LINES = [
  head(), user("u1", null, "\n\n问一\n第二行"), reply("a1", "u1", "", { content: [{ type: "text", text: "  " }, { type: "text", text: " " }, { type: "toolCall", id: "c", name: "read", arguments: {} }, { type: "toolCall", id: "d", name: "bash", arguments: {} }] }),
  entry("message", "r1", "a1", { message: { role: "toolResult", toolCallId: "c", toolName: "read", content: [{ type: "text", text: "# 内容" }], isError: false } }),
  user("u2", "r1", "甲"), entry("session_info", "n1", "u2", { name: "名字" }), entry("label", "n2", "n1", { targetId: "u1", label: "x" }), reply("a2", "n2", "# 标题\n\n- 一\n  - 二\n\n正文"),
  user("u3", "r1", "乙"), reply("a3", "u3", "乙答"),
];

test("ST-304b: the outline has a line for each entry up to the one asked for, and none of another branch", async (t) => {
  const { at, projects, file, assign, record } = await contextSetting(t, ["a"]);
  const { sessionId } = await assign(file(LINES), "a");
  await record(sessionId);
  const of = { ...at, projectId: projects.a, sessionId };
  const at2 = await readOutline({ ...of, entryId: "u2" });
  assert.deepEqual(at2.entries.map(({ entryId, author, title, tools }) => [entryId, author, title, tools]), [
    ["u1", "human", "问一", []], ["a1", "agent", null, ["read", "bash"]], ["r1", "tool", "# 内容", ["read"]], ["u2", "human", "甲", []],
  ]);
  assert.equal(at2.cutoffEntryId, "n2", "the settings after it belong to it, and the answer after them does not");
  const [first, second] = [await readOutline({ ...of, entryId: "a2" }), await readOutline({ ...of, entryId: "a3" })];
  assert.deepEqual([first, second].map(({ entries }) => entries.map(({ entryId }) => entryId)), [["u1", "a1", "r1", "u2", "a2"], ["u1", "a1", "r1", "u3", "a3"]]);
  assert.notEqual(first.branchId, second.branchId);

  // The IDs are those of the graph, so that they can be named to the compiler.
  const graph = await readGraph({ ...of, branchId: first.branchId });
  const known = new Set(graph.nodes.map(({ nodeId }) => nodeId));
  assert.ok(first.entries.every(({ nodeId }) => known.has(nodeId)));
  assert.deepEqual(first.entries.map(({ isQuotable }) => isQuotable), first.entries.map(({ nodeId }) => graph.nodes.find((node) => node.nodeId === nodeId).span !== null), "said without splitting the text");
  assert.deepEqual(first.entries.filter(({ isQuotable }) => !isQuotable).map(({ entryId }) => entryId), ["a1"], "two texts are no single quote");
  for (const { entryId } of first.entries) {
    assert.deepEqual((await readEntryNodes({ ...of, entryId })).map(({ node }) => node.nodeId), graph.nodes.filter((node) => node.entryId === entryId).map(({ nodeId }) => nodeId), entryId);
  }
  assert.deepEqual((await readEntryNodes({ ...of, entryId: "a2" })).map(({ node: { shape }, depth }) => [shape, depth]), [["message", 0], ["section", 1], ["heading", 2], ["item", 2], ["paragraph", 3], ["item", 3], ["paragraph", 2]]);
  assert.deepEqual(await readEntryNodes({ ...of, entryId: "n1" }), [], "a setting has none");
});

test("ST-304b: notes up to an entry are as they were for it: what a later one says does not count", async (t) => {
  const { at, projects, file, assign, record } = await contextSetting(t, ["a"]);
  const { sessionId } = await assign(file(LINES), "a");
  await record(sessionId);
  const of = { ...at, projectId: projects.a, sessionId };
  const { branchId, entries } = await readOutline({ ...of, entryId: "a2" });
  const note = async (id, change) => (await addNote({ ...of, by: "human", on: { nodeId: entries.find(({ entryId }) => entryId === id).nodeId }, change: { state: "confirmed", ...change }, apply: true })).noteId;
  const old = await note("u1", {});
  await note("a2", { supersedes: [old] });
  const states = async (cutoffEntryId) => (await readNotes({ ...of, branchId, ...(cutoffEntryId ? { cutoffEntryId } : {}) })).map(({ entryId, state }) => [entryId, state]);
  assert.deepEqual(await states(), [["u1", "superseded"], ["a2", "confirmed"]]);
  assert.deepEqual(await states("a2"), [["u1", "superseded"], ["a2", "confirmed"]]);
  assert.deepEqual(await states("u2"), [["u1", "confirmed"]]);
  await assert.rejects(states("a3"), { code: "NOT_FOUND_OR_DENIED" }, "of another branch");
});
