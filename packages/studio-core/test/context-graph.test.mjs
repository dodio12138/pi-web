// ST-303, C01, C02: what a session says about its own structure, against simple models.
import assert from "node:assert/strict";
import { appendFileSync } from "node:fs";
import test from "node:test";
import { BRANCHY, entry, reply, text as fileText, user } from "../../studio-adapter-pi/test/support/sessions.mjs";
import { readSourceSpan, textBlockBytes } from "../src/index.ts";
import { readGraph, readSpanText } from "../src/context/index.ts";
import { graphOf } from "../src/context/graph.ts";
import { splitMarkdown } from "../src/context/markdown.ts";
import { assertCodeAsync } from "./helpers.mjs";
import { contextSetting, head } from "./support/contexts.mjs";
import { randomMarkdown, randomSession } from "./support/nodes.mjs";
import { SEED, seededRandom } from "./support/random.mjs";

const SESSION = "ses_33333333-3333-4333-8333-333333333333";
const BRANCH = "branch_33333333-3333-4333-8333-333333333333";
/** A message of the assistant with this text, as the graph gets it. */
const said = (text, author = "agent") => ({ entryId: "e", branchId: BRANCH, content: { role: "message", author, parts: [{ kind: "text", blockIndex: 0, text }] } });
const outline = (text) => {
  const show = ({ shape, start, end, parts }) => (parts.length > 0 ? [shape, parts.map(show)] : [shape, text.slice(start, end)]);
  return splitMarkdown(text).map(show);
};

test("ST-303: a text is split by its headings, items, code, tables and quotes", () => {
  const cases = {
    "# 引擎\n\n先说结论。\n\n## Rust\n- 快\n## C++": [["section", [["heading", "# 引擎"], ["paragraph", "先说结论。"], ["section", [["heading", "## Rust"], ["item", "- 快"]]], ["heading", "## C++"]]]],
    "1. 甲\n   - 乙\n   - 丙\n2. 丁": [["item", [["paragraph", "1. 甲"], ["item", "- 乙"], ["item", "- 丙"]]], ["item", "2. 丁"]],
    "- 甲\n\n  第二段\n\n外面": [["item", [["paragraph", "- 甲"], ["paragraph", "第二段"]]], ["paragraph", "外面"]],
    "```\n# 不是标题\n- 不是条目\n```\n后面": [["code", "```\n# 不是标题\n- 不是条目\n```"], ["paragraph", "后面"]],
    "````\n```\n还在里面\n````": [["code", "````\n```\n还在里面\n````"]],
    "- 代码：\n  ```\n  - x\n  ```\n- 下一条": [["item", [["paragraph", "- 代码："], ["code", "```\n  - x\n  ```"]]], ["item", "- 下一条"]],
    "```\n没有结束\n\n# 也在里面\n\n": [["code", "```\n没有结束\n\n# 也在里面"]],
    "$$\n- a\n$$\n价格 $$ 不是\n$$HOME 也不是": [["code", "$$\n- a\n$$"], ["paragraph", "价格 $$ 不是\n$$HOME 也不是"]],
    "前一行\n| 甲 | 乙 |\n|:--|--|\n| 1 | 2 |\n\n后": [["paragraph", "前一行"], ["table", "| 甲 | 乙 |\n|:--|--|\n| 1 | 2 |"], ["paragraph", "后"]],
    "标题\n===\n正文\n---": [["section", [["heading", "标题\n==="], ["heading", "正文\n---"]]]],
    "> 引用\n> ```\n接着\n\n后": [["quote", "> 引用\n> ```\n接着"], ["paragraph", "后"]],
    "- - 甲\n-\n\n  外": [["item", [["paragraph", "-"], ["item", "- 甲"]]], ["item", "-"], ["paragraph", "外"]],
    "甲\r\n\r\n- 乙\r\n  丙\r丁": [["paragraph", "甲"], ["item", "- 乙\r\n  丙\r丁"]],
    "　　全角缩进\n\n\t代码": [["paragraph", "　　全角缩进"], ["code", "\t代码"]],
    "": [], " \n\t\n　": [],
  };
  for (const [text, expected] of Object.entries(cases)) assert.deepEqual(outline(text), expected, text);
  // The number 1 and a dash begin a list also right after a line of text, another number does not.
  assert.deepEqual(outline("前\n3. 不是\n1. 是\n- 也是"), [["paragraph", "前\n3. 不是"], ["item", "1. 是"], ["item", "- 也是"]]);
});

test("ST-303: random texts come apart into the blocks they were written from", (t) => {
  t.diagnostic(`seed ${SEED}`);
  const random = seededRandom();
  const plain = ({ shape, start, end, parts }) => ({ shape, start, end, parts: parts.map(plain) });
  /** Without sections, which are what follows a heading up to the next one of its level or above. */
  const flat = (blocks) => blocks.flatMap((block) => (block.shape === "section" ? flat(block.parts) : [plain(block)]));
  for (let round = 0; round < 1500; round += 1) {
    const { text, blocks } = randomMarkdown(random);
    const found = splitMarkdown(text);
    assert.deepEqual(flat(found), blocks.map(plain), JSON.stringify(text));
    const sections = [];
    const look = (list) => { for (const block of list) if (block.shape === "section") { sections.push([block.start, block.end]); look(block.parts); } };
    look(found);
    const expected = blocks.flatMap((block, index) => {
      if (block.level === undefined) return [];
      const after = blocks.slice(index + 1);
      const next = after.findIndex(({ level }) => level !== undefined && level <= block.level);
      const under = next < 0 ? after : after.slice(0, next);
      return under.length > 0 ? [[block.start, under.at(-1).end]] : [];
    });
    assert.deepEqual(sections, expected, JSON.stringify(text));
  }
});

/** Every character that is not blank is in exactly one part without parts, and parts stand in order within what holds them. */
function assertNothingLost(text, blocks) {
  const held = new Uint8Array(text.length);
  const look = (list, from, to) => {
    let last = from;
    for (const { start, end, parts } of list) {
      if (start < last || end <= start || end > to || text.slice(start, end).trimEnd().length !== end - start) assert.fail(JSON.stringify(text));
      last = end;
      if (parts.length > 0) look(parts, start, end);
      else for (let at = start; at < end; at += 1) held[at] += 1;
    }
  };
  look(blocks, 0, text.length);
  for (let at = 0; at < text.length; at += 1) if (held[at] > 1 || (held[at] === 0 && text[at].trim() !== "")) assert.fail(`${JSON.stringify(text)} at ${at}`);
}

test("ST-303: nothing of a text gets lost, whatever it is, and hostile ones take no longer", () => {
  const { below, pick } = seededRandom();
  const pieces = ["\n", "\n", "\n\n", "\r\n", "\r", " ", "    ", "\t", "- ", "* ", "1. ", "7) ", "#", "## ", "```", "~~~", "$$", "> ", "|", "|---|", "---", "===", "***", "a", "字", "🦀", "　", "\\", "\ufeff", "é", "`"];
  for (let round = 0; round < 20_000; round += 1) {
    const text = Array.from({ length: below(24) }, () => pick(pieces)).join("");
    assertNothingLost(text, splitMarkdown(text));
  }
  const started = performance.now();
  for (const text of ["- ".repeat(50_000), `${"- ".repeat(5000)}\n`.repeat(20), "> ".repeat(50_000), "|".repeat(100_000), `a${"|".repeat(50_000)}\n${"-|".repeat(50_000)}`, "*".repeat(100_000) + "a", `${"* ".repeat(50_000)}a`, "`".repeat(100_000), " ".repeat(100_000) + "a", "# a\n".repeat(30_000), "a\n".repeat(100_000), `${"-".repeat(100_000)}:a`]) {
    assertNothingLost(text, splitMarkdown(text));
  }
  assert.ok(performance.now() - started < 5000, "in time that grows with the text");
});

test("ST-303, C01: the spans of the nodes are exact, and nothing that was only said is more than proposed", () => {
  const random = seededRandom();
  for (let round = 0; round < 200; round += 1) {
    const { text } = randomMarkdown(random);
    const bytes = textBlockBytes(text);
    const { nodes, edges } = graphOf(SESSION, BRANCH, [said(text)]);
    const read = nodes.map(({ span }) => readSourceSpan(span, bytes));
    assert.equal(read[0], text);
    const texts = [];
    const look = (list) => { for (const { start, end, parts } of list) { texts.push(text.slice(start, end)); look(parts); } };
    look(splitMarkdown(text));
    assert.deepEqual(read.slice(1), texts);
    assert.equal(new Set(nodes.map(({ nodeId }) => nodeId)).size, nodes.length);
    assert.equal(edges.length, nodes.length - 1, "each node but the message is in one other");
  }
  const claims = "# 已决定 Decided\n必须用 Vulkan. This is confirmed, a requirement and a fact.\n- 决定：Rust\n\n> 用户已确认\n\n| 决定 | 已确认 |\n|---|---|";
  const states = (author) => new Set(graphOf(SESSION, BRANCH, [said(claims, author)]).nodes.map(({ shape, kind, state }) => `${["message", "section", "heading"].includes(shape) ? "around" : "text"} ${kind} ${state}`));
  assert.deepEqual(states("agent"), new Set(["around null null", "text proposal proposed"]));
  assert.deepEqual(states("human"), new Set(["around null null", "text null null"]));
  assert.deepEqual(states(null), new Set(["around null null", "text null null"]));
});

/** What the graph of a path must be, found the slow way. */
function modelOf(path) {
  const talk = path.filter(({ type }) => type !== "setting");
  const edges = [];
  talk.forEach((one, index) => { if (index > 0) edges.push(`follows ${one.id} ${talk[index - 1].id}`); });
  for (const [index, one] of path.entries()) {
    if (one.answers) edges.push(`answers ${one.id} ${one.answers}`);
    if (one.type !== "compaction") continue;
    // What Pi showed right before: the newest summary, what it kept, and what came after.
    const summaries = path.slice(0, index).filter(({ type }) => type === "compaction");
    if (summaries.length > 0) edges.push(`derivedFrom ${one.id} ${summaries.at(-1).id}`);
    const startOf = (summary) => { const at = path.indexOf(summary); const kept = path.findIndex(({ id }) => id === summary.keeps); return kept < 0 || kept > at ? at : kept; };
    const begin = Math.max(0, ...summaries.map(startOf));
    for (const old of path.slice(begin, startOf(one))) if (!["setting", "compaction"].includes(old.type)) edges.push(`derivedFrom ${one.id} ${old.id}`);
  }
  const outcomes = {};
  for (const one of path) for (const call of one.calls ?? []) outcomes[call] = "unfinished";
  for (const one of path) if (one.answers) outcomes[one.answers] = one.isError ? "failed" : "completed";
  return { entries: talk.map(({ id }) => id), edges: edges.sort(), outcomes };
}

test("ST-303, C02: random sessions give what a simple model says of each branch, and nothing of another one", { timeout: 60_000 }, async (t) => {
  const random = seededRandom();
  const { at, projects, file, assign, record, read } = await contextSetting(t, ["a"]);
  for (let round = 0; round < 10; round += 1) {
    const { lines, made } = randomSession(random, 14 + random.below(20));
    const cut = 1 + Math.floor(lines.length / 2);
    const path = file(lines.slice(0, cut), `r${round}.jsonl`);
    const { sessionId } = await assign(path, "a");
    await record(sessionId);
    const graphs = async () => Object.fromEntries(await Promise.all((await read(sessionId)).branches.map(async ({ branchId, firstEntryId }) => [firstEntryId, await readGraph({ ...at, projectId: projects.a, sessionId, branchId })])));
    const before = await graphs();
    appendFileSync(path, fileText(lines.slice(cut)));
    await record(sessionId);
    const after = await graphs();
    assert.deepEqual(await graphs(), after, "the same again, byte for byte");
    for (const [first, { nodes }] of Object.entries(before)) {
      const still = (list) => list.slice(0, nodes.length).map((node) => ({ ...node, outcome: null }));
      assert.deepEqual(still(after[first].nodes), still(nodes), "growth changes no node but the outcome of a call");
    }
    for (const [first, graph] of Object.entries(after)) {
      // The last entry of the branch: from its first one always the oldest child.
      let tip = made.find(({ id }) => id === first);
      for (let next = tip; next; next = made.find(({ parent }) => parent === tip)) tip = next;
      const line = [];
      for (let one = tip; one; one = one.parent) line.unshift(one);
      const expected = modelOf(line);
      const nameOf = new Map(graph.nodes.map((node) => [node.nodeId, ["message", "toolResult", "summary"].includes(node.shape) ? node.entryId : node]));
      const calls = graph.nodes.filter(({ shape }) => shape === "toolCall");
      const callIds = line.flatMap((one) => one.calls ?? []);
      calls.forEach((node, index) => nameOf.set(node.nodeId, callIds[index]));
      assert.deepEqual([...nameOf.values()].filter((name) => typeof name === "string" && !name.includes(":")), expected.entries);
      assert.deepEqual(graph.edges.filter(({ type }) => type !== "contains").map(({ type, from, to }) => `${type} ${nameOf.get(from)} ${nameOf.get(to)}`).sort(), expected.edges, `seed ${SEED}`);
      assert.deepEqual(Object.fromEntries(calls.map((node, index) => [callIds[index], node.outcome])), expected.outcomes);
      // A call and all of its results are one group, and nothing else is in one.
      for (const node of graph.nodes) {
        const own = line.find(({ id }) => id === node.entryId);
        const call = node.shape === "toolCall" ? node.nodeId : own.answers ? calls[callIds.lastIndexOf(own.answers)].nodeId : null;
        assert.equal(node.group, call);
      }
      const written = JSON.stringify(graph);
      for (const other of made.filter((one) => !line.includes(one))) assert.ok(!written.includes(`"${other.id}"`), "an entry of another branch");
      assert.doesNotMatch(written, /MARKED/, "thinking, images, arguments and summaries are known by their kind alone");
    }
  }
});

test("ST-303: what cannot be quoted or is not known is named by its kind, and a changed file proves nothing", async (t) => {
  const { at, projects, file, assign, record, read } = await contextSetting(t, ["a"]);
  const lines = [
    head(), user("u1", null, "\ud800 半个字"), reply("a1", "u1", "", { content: [{ type: "text", text: "一" }, { type: "text", text: "- 二\n- 三" }, null, { type: "toolCall", id: 7, name: "x" }] }),
    entry("custom_message", "c1", "a1", { customType: "x", content: "# 来自扩展\n- a", display: true }), entry("message", "b1", "c1", { message: { role: "bashExecution", command: "MARKED", output: "MARKED" } }),
    entry("something_new", "n1", "b1", { body: "MARKED" }), entry("message", "r1", "n1", { message: { role: "toolResult", toolCallId: "none", toolName: "read", content: "孤立的结果", isError: false } }), entry("label", "l1", "r1", { targetId: "u1", label: "MARKED" }),
    entry("branch_summary", "s1", "l1", { summary: "MARKED", fromId: "elsewhere" }),
  ];
  const path = file(lines);
  const { sessionId } = await assign(path, "a");
  await record(sessionId);
  const [{ branchId }] = (await read(sessionId)).branches;
  const options = { ...at, projectId: projects.a, sessionId, branchId };
  const graph = await readGraph(options);
  assert.doesNotMatch(JSON.stringify(graph), /MARKED|elsewhere/);
  assert.deepEqual(graph.nodes.map(({ entryId, shape, author, kind, span }) => [entryId, shape, author, kind, span !== null]), [
    ["u1", "message", "human", null, false], ["u1", "text", "human", null, false],
    ["a1", "message", "agent", null, false], ["a1", "paragraph", "agent", "proposal", true], ["a1", "item", "agent", "proposal", true], ["a1", "item", "agent", "proposal", true], ["a1", "other", "agent", null, false], ["a1", "other", "agent", null, false],
    ["c1", "message", null, null, true], ["c1", "text", null, null, true], ["b1", "message", null, null, false], ["b1", "other", null, null, false],
    ["n1", "unknown", null, null, false], ["r1", "toolResult", "tool", "toolEvidence", true], ["r1", "text", "tool", "toolEvidence", true], ["s1", "summary", "agent", "summary", false],
  ]);
  assert.ok(graph.nodes.every(({ group }) => group === null));
  for (const { span } of graph.nodes.filter((node) => node.span)) await readSpanText({ ...at, projectId: projects.a, span });

  file([...lines.slice(0, -1), user("x", "l1")]);
  assert.equal((await assertCodeAsync(readGraph(options), "INTEGRITY_FAILED")).details.reason, "sourceRevisionMismatch");
  file([...lines, user("u1", "s1")]);
  assert.equal((await assertCodeAsync(readGraph(options), "INTEGRITY_FAILED")).details.reason, "corruptRecord", "an ID that is used twice");
});

test("ST-303, C02: a branch shows where it left and nothing that came there later, and no ID can be mistaken for another", async (t) => {
  const { at, projects, file, assign, record, read } = await contextSetting(t, ["a"]);
  const { sessionId } = await assign(file([...BRANCHY, user("u3b:0:-:text", "u3b", "- a"), reply("later", "a2a", "以后的")]), "a");
  await record(sessionId);
  const { branches } = await read(sessionId);
  const [first, second] = await Promise.all(branches.map(({ branchId }) => readGraph({ ...at, projectId: projects.a, sessionId, branchId })));
  const entries = ({ nodes }) => [...new Set(nodes.map(({ entryId }) => entryId))];
  assert.deepEqual([entries(first), entries(second)], [["u1", "a1", "u2a", "a2a", "later"], ["u1", "a1", "u2b", "a2b", "c1", "u3b", "u3b:0:-:text"]]);
  // The branch point: an edge between two nodes of different branches.
  const branchOf = new Map(second.nodes.map(({ nodeId, branchId }) => [nodeId, branchId]));
  assert.deepEqual(second.edges.filter(({ from, to }) => branchOf.get(from) !== branchOf.get(to)).map(({ type, from, to }) => [type, from.split(":")[2], to.split(":")[2]]), [["follows", "u2b", "a1"], ["derivedFrom", "c1", "u1"], ["derivedFrom", "c1", "a1"]]);
  assert.equal(new Set(second.nodes.map(({ nodeId }) => nodeId)).size, second.nodes.length);
});
