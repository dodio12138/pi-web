// ST-006 item 3: on healthy files this adapter and the SDK see the same history.
// Every difference is on purpose and has a test here that shows both sides.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { SessionManager, buildContextEntries, convertToLlm, estimateTokens, getLastAssistantUsage, migrateSessionEntries, parseSessionEntries } from "@earendil-works/pi-coding-agent";
import { sizeOf } from "../../studio-core/src/index.ts";
import { assertCode } from "../../studio-core/test/helpers.mjs";
import { SEED, seededRandom } from "../../studio-core/test/support/random.mjs";
import { graphOf } from "../../studio-core/src/context/graph.ts";
import { NOTHING, addSizes, tokensOf } from "../../studio-core/src/context/tokens.ts";
import { checkedPlan } from "../../studio-core/test/support/plans-of-sessions.mjs";
import { contentOf, importSession } from "../src/index.ts";
import { shadowContext } from "../src/host.ts";
import { BRANCHY, T, bytes, entry, header, ids, reply, temporaryDirectory, text, user } from "./support/sessions.mjs";

/** The SDK's view of the same text, held in memory so that it writes nothing. */
const sdkView = (content) => SessionManager.inMemory("/tmp/project", undefined, parseSessionEntries(content));

/** A session Pi itself writes, with every entry type and many branches. */
function writeRandomSession(directory, random, steps) {
  const manager = SessionManager.create(directory, directory);
  const message = (role, content) => ({ role, content, timestamp: 1, ...(role === "assistant" ? { api: "x", provider: "stub", model: `m${random.below(3)}`, usage: reply("a", null).message.usage, stopReason: "stop" } : {}) });
  const written = [manager.appendMessage(message("user", "开始 👋"))];
  const actions = [
    () => manager.appendMessage(message("user", random.next() < 0.5 ? `问 ${written.length}` : [{ type: "text", text: `问 ${written.length}` }])),
    () => manager.appendMessage(message("assistant", [{ type: "thinking", thinking: "想" }, { type: "text", text: `答 ${written.length}` }, { type: "toolCall", id: `t${written.length}`, name: "bash", arguments: { command: "ls" } }])),
    () => manager.appendMessage({ role: "toolResult", toolCallId: "t", toolName: "bash", content: [{ type: "text", text: "输出" }], isError: random.next() < 0.5, timestamp: 1 }),
    () => manager.appendMessage({ role: "bashExecution", command: "ls", output: "x", exitCode: 0, cancelled: false, truncated: false, timestamp: 1 }),
    () => manager.appendModelChange("stub", `m${random.below(3)}`),
    () => manager.appendThinkingLevelChange(random.pick(["off", "high"])),
    () => manager.appendUsage("cache_warm", "stub", "m0", reply("a", null).message.usage).id,
    () => manager.appendCustomEntry("test.state", { n: written.length }),
    () => manager.appendCustomMessageEntry("test.note", "注", true),
    () => manager.appendSessionInfo(`名 ${written.length}`),
    () => manager.appendLabelChange(random.pick(written), random.next() < 0.7 ? `签 ${written.length}` : undefined),
    () => manager.appendCompaction("摘要", random.pick(ids(manager.getBranch())), 10),
    () => manager.appendCompaction("什么都不留", null, 10),
    () => { manager.branch(random.pick(written)); return null; },
    () => { manager.resetLeaf(); return null; },
    () => manager.branchWithSummary(random.pick(written), "离开的分支"),
    () => {
      const editable = manager.getBranch().filter(({ type, message: said }) => type === "custom_message" || (type === "message" && ["user", "assistant", "toolResult"].includes(said.role)));
      return editable.length === 0 ? null : manager.appendContextEdit(random.pick(editable).id, random.next() < 0.5 ? null : { content: "改" });
    },
  ];
  for (let step = 0; step < steps; step++) {
    const id = random.pick(actions)();
    if (id) written.push(id);
  }
  return { manager, written };
}

function assertSameView(manager, content) {
  const snapshot = importSession(bytes(content));
  assert.deepEqual(snapshot.issues, []);
  assert.deepEqual(snapshot.entries.map((item) => item.read()), manager.getEntries());
  assert.equal(snapshot.lastEntryId, manager.getEntries().at(-1)?.id ?? null);
  for (const { id } of snapshot.entries) {
    const cut = snapshot.cut(id);
    assert.deepEqual(cut.entries.map((item) => item.read()), manager.getBranch(id));
    manager.branch(id);
    const [ours, theirs] = [shadowContext(cut), manager.buildSessionProjection()];
    assert.deepEqual(ours.messages, theirs.messages);
    assert.deepEqual([ours.model, ours.thinkingLevel, ours.keptEntryMissing], [theirs.model, theirs.thinkingLevel, false]);
    assert.deepEqual(ours.sources.map(({ entryId }) => entryId), theirs.entries.filter(({ messages }) => messages.length > 0).map(({ sourceEntry }) => sourceEntry.id));
  }
  return snapshot;
}

test(`ST-006: sessions written by the SDK read the same here, on every branch (seed ${SEED})`, (t) => {
  const random = seededRandom();
  const types = new Set();
  let branches = 0;
  for (let round = 0; round < 12; round++) {
    const { manager, written } = writeRandomSession(temporaryDirectory(t), random, 60);
    const path = manager.getSessionFile();
    const snapshot = assertSameView(sdkView(readFileSync(path, "utf8")), readFileSync(path, "utf8"));
    for (const { type } of snapshot.entries) types.add(type);
    branches += snapshot.branches.length;

    // A fork is a new file that names its source and holds the path up to the cutoff.
    const before = readFileSync(path);
    const leaf = random.pick(written);
    const expected = ids(manager.getBranch(leaf).filter(({ type }) => type !== "label"));
    // Without its folder Pi would write the fork among the real sessions of whoever runs this.
    const forkPath = SessionManager.open(path, dirname(path)).createBranchedSession(leaf);
    assert.equal(dirname(forkPath), dirname(path));
    if (statSync(forkPath, { throwIfNoEntry: false })) {
      const fork = assertSameView(sdkView(readFileSync(forkPath, "utf8")), readFileSync(forkPath, "utf8"));
      assert.equal(fork.header.parentSession, path);
      assert.deepEqual(ids(fork.entries.filter(({ type }) => type !== "label")), expected);
    }
    assert.deepEqual(readFileSync(path), before);
  }
  assert.deepEqual([...types].sort(), ["branch_summary", "compaction", "context_edit", "custom", "custom_message", "label", "message", "model_change", "session_info", "thinking_level_change", "usage"]);
  assert.ok(branches > 60, `${branches} branches`);
});

test("M0-H01: a compaction keeps the full history here and shows what the model still sees", () => {
  const context = shadowContext(importSession(bytes(BRANCHY)).cut("u3b"));
  assert.deepEqual(context.sources.map(({ entryId }) => entryId), ["c1", "u2b", "a2b", "u3b"]);
  assert.equal(shadowContext(importSession(bytes(BRANCHY)).cut("a2b")).messages.length, 4);
});

test("difference: where the SDK returns a shortened history, this adapter refuses", () => {
  const [head, a, b, c] = [header(), user("a", null), reply("b", "a"), user("c", "b")];
  const cases = {
    "corrupt middle line": [head, a, JSON.stringify(b).slice(0, -5), c],
    "missing parent": [head, a, c],
    "duplicate id": [head, a, b, { ...b, parentId: null }, c],
  };
  for (const [name, lines] of Object.entries(cases)) {
    assert.ok(sdkView(text(lines)).getBranch("c").length < 3, `${name}: the SDK says nothing`);
    assertCode(() => importSession(bytes(lines)).cut("c"), "INTEGRITY_FAILED");
  }
});

test("difference: a parent below its child, or an absent parentId, is damage here and accepted by the SDK", () => {
  const [head, a, b] = [header(), user("a", null), reply("b", "a")];
  assert.deepEqual(ids(sdkView(text([head, b, a])).getBranch("b")), ["a", "b"]);
  assertCode(() => importSession(bytes([head, b, a])).cut("b"), "INTEGRITY_FAILED");
  assert.deepEqual(ids(sdkView(text([head, a, { ...b, parentId: undefined }])).getBranch("b")), ["b"]);
  assertCode(() => importSession(bytes([head, a, { ...b, parentId: undefined }])).cut("b"), "INTEGRITY_FAILED");
});

test("difference: the SDK shows a label or name set on another branch, this adapter does not", () => {
  const lines = [...BRANCHY, entry("label", "l1", "a2a", { targetId: "a1", label: "甲的标签" }), entry("session_info", "n1", "l1", { name: "甲" })];
  const manager = sdkView(text(lines));
  const cut = importSession(bytes(lines)).cut("u3b");
  assert.deepEqual([manager.getLabel("a1"), manager.getSessionName()], ["甲的标签", "甲"]);
  assert.deepEqual([cut.labels.size, cut.name], [0, null]);
});

test("difference: a compaction whose first kept entry is not on the branch is flagged", () => {
  const lines = [header(), user("a", null), entry("compaction", "c", "a", { summary: "s", firstKeptEntryId: "gone", tokensBefore: 1 }), user("b", "c")];
  const context = shadowContext(importSession(bytes(lines)).cut("b"));
  assert.equal(context.keptEntryMissing, true);
  assert.deepEqual(context.sources.map(({ entryId }) => entryId), ["c", "b"], "as Pi does it");
});

test("why not the SDK's loader: opening completes, migrates or fills a file, and refuses a byte order mark", (t) => {
  const directory = join(temporaryDirectory(t), "sessions");
  mkdirSync(directory);
  const changedBy = (name, content) => {
    writeFileSync(join(directory, name), content);
    SessionManager.open(join(directory, name));
    return readFileSync(join(directory, name), "utf8") !== content;
  };
  assert.equal(changedBy("whole.jsonl", text(BRANCHY)), false);
  assert.equal(changedBy("no-newline.jsonl", text(BRANCHY, { end: "" })), true);
  assert.equal(changedBy("v1.jsonl", text([header({ version: undefined }), { type: "message", timestamp: T, message: { role: "user", content: "旧", timestamp: 1 } }])), true);
  assert.equal(changedBy("empty.jsonl", ""), true);
  assert.throws(() => changedBy("mark.jsonl", `\ufeff${text(BRANCHY)}`), /not a valid/);
});

test("why not version 1: the SDK gives its entries new IDs on every read", () => {
  const read = () => {
    const entries = parseSessionEntries(text([header({ version: undefined }), { type: "message", timestamp: T, message: { role: "user", content: "旧" } }]));
    migrateSessionEntries(entries);
    return entries[1].id;
  };
  assert.notEqual(read(), read());
});

test("ST-303: a summary comes from what Pi itself no longer shows", (t) => {
  t.diagnostic(`seed ${SEED}`);
  const random = seededRandom();
  const directory = temporaryDirectory(t);
  let checked = 0;
  for (let round = 0; round < 12; round += 1) {
    const { manager } = writeRandomSession(directory, random, 60);
    const { entries, branches } = importSession(bytes([manager.getHeader(), ...manager.getEntries()]));
    for (const { tipEntryId } of branches) {
      const path = manager.getBranch(tipEntryId);
      const last = path.findLastIndex(({ type }) => type === "compaction");
      if (last < 0) continue;
      const known = new Map(entries.map((item) => [item.id, item]));
      const { nodes, edges } = graphOf("ses_x", "branch_x", path.map(({ id }) => ({ entryId: id, branchId: "branch_x", content: contentOf(known.get(id)) })));
      const entryOf = new Map(nodes.map(({ nodeId, entryId }) => [nodeId, entryId]));
      const from = new Set([path[last].id]);
      // In the order of the file a summary stands after what it comes from.
      for (const { type, from: summary, to } of edges.toReversed()) if (type === "derivedFrom" && from.has(entryOf.get(summary))) from.add(entryOf.get(to));
      from.delete(path[last].id);
      const shown = new Set(ids(buildContextEntries(manager.getEntries(), tipEntryId)));
      const talk = new Set(nodes.map(({ entryId }) => entryId));
      const summaries = new Set(ids(path.filter(({ type }) => type === "compaction")));
      const hidden = ids(path.slice(0, last)).filter((id) => talk.has(id) && !shown.has(id) && !summaries.has(id));
      for (const id of hidden) assert.ok(from.has(id), `${id} is hidden and in no summary`);
      // A later summary may keep more than the one before, and so show again what that one had replaced.
      const starts = path.flatMap(({ type, firstKeptEntryId }, index) => { const at = path.findIndex(({ id }) => id === firstKeptEntryId); return type === "compaction" ? [at < 0 || at > index ? index : at] : []; });
      if (starts.some((start, index) => index > 0 && start < starts[index - 1])) continue;
      assert.deepEqual([...from].filter((id) => !summaries.has(id)).sort(), [...hidden].sort());
      checked += 1;
    }
  }
  assert.ok(checked > 3, `${checked}`);
});

/** The text and pictures of what Pi hands to the provider's part, which is no longer its own. */
const sizeOfMessages = (messages) => messages.flatMap(({ content }) => (typeof content === "string" ? [{ type: "text", text: content }] : content ?? [])).reduce((size, block) => addSizes(size, block.type === "image" ? { ...NOTHING, images: 1 }
  : sizeOf(block.type === "text" ? block.text : block.type === "thinking" ? block.thinking : `${block.name}${JSON.stringify(block.arguments)}`)), NOTHING);

test("ST-304: beside a plan stands what Pi itself would send, entry by entry", (t) => {
  t.diagnostic(`seed ${SEED}`);
  const random = seededRandom();
  const directory = temporaryDirectory(t);
  const seen = {};
  for (let round = 0; round < 12; round += 1) {
    const { manager, written } = writeRandomSession(directory, random, 60);
    // Two that the generator does not write: an answer that broke off, and a command that the person kept back.
    manager.appendMessage({ role: "assistant", content: [{ type: "text", text: "半" }], api: "x", provider: "stub", model: "m", usage: reply("a", null).message.usage, stopReason: "aborted", timestamp: 1 });
    manager.appendMessage({ role: "bashExecution", command: "ls", output: "x", exitCode: 0, cancelled: false, truncated: false, timestamp: 1, excludeFromContext: true });
    const { entries } = importSession(bytes([manager.getHeader(), ...manager.getEntries()]));
    const known = new Map(entries.map((item) => [item.id, item]));
    for (const leaf of [manager.getLeafId(), ...Array.from({ length: 12 }, () => random.pick(written))]) {
      manager.branch(leaf);
      const branch = manager.getBranch();
      const { host, included, omitted } = checkedPlan({ history: branch.map(({ id }) => ({ entryId: id, branchId: "branch_33333333-3333-4333-8333-333333333333", content: contentOf(known.get(id)) })), budget: { window: 1e9 } });
      const sent = manager.buildSessionProjection().entries.flatMap(({ sourceEntry, messages }) => {
        // The provider's part of the SDK drops an answer that broke off.
        const left = convertToLlm(messages).filter(({ stopReason }) => !["aborted", "error"].includes(stopReason));
        return left.length > 0 ? [{ id: sourceEntry.id, left }] : [];
      });
      const ours = new Map([...included, ...omitted].map((item) => [item.entryId, item.host]));
      for (const kind of ours.values()) seen[kind] = (seen[kind] ?? 0) + 1;
      assert.deepEqual([...ours].filter(([, kind]) => kind === "sent" || kind === "edited").map(([id]) => id).sort(), sent.map(({ id }) => id).sort());
      const edited = new Set(branch.filter(({ type }) => type === "context_edit").map(({ targetId }) => targetId));
      assert.deepEqual([...ours].filter(([, kind]) => kind === "edited").map(([id]) => id).sort(), sent.map(({ id }) => id).filter((id) => edited.has(id)).sort());
      const theirs = sent.map(({ left }) => tokensOf(sizeOfMessages(left)));
      const sum = (key) => theirs.reduce((all, one) => all + one[key], 0);
      // More by what the SDK's text does not show, IDs of calls and the frame of a summary, but never less.
      assert.ok(host.tokens.upTo >= sum("upTo") && host.tokens.estimate >= sum("estimate") && host.tokens.estimate <= sum("estimate") + 60 * sent.length, JSON.stringify([host.tokens, sum("estimate")]));
      const last = branch.findLastIndex(({ type }) => type === "compaction" || type === "context_edit");
      assert.equal(host.counted?.tokens, getLastAssistantUsage(branch.slice(last + 1))?.totalTokens);
    }
  }
  assert.ok(["sent", "edited", "replaced", "leftOut"].every((kind) => seen[kind] > 0), JSON.stringify(seen));
});

test("why not the SDK's estimate: it takes four Chinese characters for one token", () => {
  const estimates = (said) => [estimateTokens({ role: "user", content: said }), tokensOf(addSizes(NOTHING, sizeOf(said))).estimate];
  assert.deepEqual(estimates("The renderer keeps a list of tiles. ".repeat(100)), [900, 900]);
  assert.deepEqual(estimates("渲染器保存一份图块列表。".repeat(100)), [300, 1200]);
});
