// M0-P07 on real session lines, ST-006 item 4.
import assert from "node:assert/strict";
import test from "node:test";
import { createId, parseDocument, textBlockBytes } from "../../studio-core/src/index.ts";
import { assertCode } from "../../studio-core/test/helpers.mjs";
import { SEED, seededRandom } from "../../studio-core/test/support/random.mjs";
import { contentOf, importSession, locateQuote, quoteText, readReference, textBlocksOf } from "../src/index.ts";
import { BRANCHY, bytes, entry, header, reply, text, user } from "./support/sessions.mjs";

const SESSION = createId("session");
const TEXT = "先用 Rust + ECS 👩🏽‍💻，再选 e\u0301。\n\t\"引号\"\\ \u0000\u2028 /路径/ é";
const pick = (value, quote) => ({ start: value.indexOf(quote), end: value.indexOf(quote) + quote.length });
const rawText = (cut, span) => Buffer.from(cut.snapshot.rawBytes(locateQuote(cut, span))).toString();

/** The same JSON with every character of its string values escaped as \uXXXX. */
const escapeAll = (json) => json.replace(/"(?:[^"\\]|\\.)*"(:?)/g, (token, colon) => (colon ? token : `"${JSON.parse(token).split("").map((unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`).join("")}"`));

test("M0-P07: a quote names the decoded text, and its raw bytes in the file decode to it", () => {
  const line = user("a", null, TEXT);
  for (const [form, lines] of Object.entries({ plain: [header(), line], escaped: [header(), escapeAll(JSON.stringify(line))] })) {
    const cut = importSession(bytes(lines)).cut("a");
    for (const quote of ["先", "Rust + ECS", "👩🏽‍💻", "👩", "e\u0301", "\u0301", "。\n\t\"引号\"\\", "\u0000\u2028", TEXT]) {
      const reference = quoteText(cut, SESSION, { entryId: "a", blockIndex: 0, ...pick(TEXT, quote) });
      assert.deepEqual(parseDocument("SourceSpan", reference.span), reference.span);
      assert.equal(readReference(cut, reference), quote);
      assert.equal(reference.span.endByte - reference.span.startByte, Buffer.byteLength(quote), "counts decoded bytes");
      const raw = rawText(cut, reference.span);
      assert.equal(JSON.parse(`"${raw}"`), quote);
      if (form === "plain") assert.equal(raw, JSON.stringify(quote).slice(1, -1));
      else assert.match(raw, /^(\\u[0-9a-f]{4})+$/);
    }
  }
});

test("M0-P07: the span is the same however the file spells the text", () => {
  const line = user("a", null, TEXT);
  const spans = [JSON.stringify(line), escapeAll(JSON.stringify(line))].map((form) => quoteText(importSession(bytes([header(), form])).cut("a"), SESSION, { entryId: "a", blockIndex: 0, ...pick(TEXT, "引号") }).span);
  assert.deepEqual(spans[0], spans[1]);
});

test("M0-P07: only text blocks can be quoted, and other blocks still count", () => {
  const content = [{ type: "thinking", thinking: "想" }, { type: "text", text: "甲" }, { type: "toolCall", id: "t", name: "x", arguments: { type: "text", text: "假" } }, null, 7, { type: "text", text: "乙" }];
  const cut = importSession(bytes([
    header(), reply("a", null, "", { content }), entry("message", "b", "a", { message: { role: "user", content: "整段" } }), entry("custom_message", "c", "b", { customType: "x", content: [{ type: "image" }, { type: "text", text: "注" }], display: true }),
    entry("compaction", "d", "c", { summary: "摘要", firstKeptEntryId: "a", tokensBefore: 1 }), entry("message", "e", "d", { message: { role: "user" } }),
  ])).cut("e");
  assert.deepEqual(cut.entries.map((item) => textBlocksOf(item).map(({ blockIndex, text: said }) => [blockIndex, said])), [[[1, "甲"], [5, "乙"]], [[0, "整段"]], [[1, "注"]], [], []]);
  const quote = (entryId, blockIndex) => quoteText(cut, SESSION, { entryId, blockIndex, start: 0, end: 1 });
  for (const [entryId, blockIndex, raw] of [["a", 1, "甲"], ["a", 5, "乙"], ["b", 0, "整"], ["c", 1, "注"]]) assert.equal(rawText(cut, quote(entryId, blockIndex).span), raw);
  for (const [entryId, blockIndex] of [["a", 0], ["a", 2], ["a", 3], ["a", 9], ["c", 0], ["d", 0], ["e", 0]]) assertCode(() => quote(entryId, blockIndex), "INVALID_SCHEMA", "span.notText");
});

test("ST-006: another branch can neither be quoted nor read back", () => {
  const snapshot = importSession(bytes(BRANCHY));
  const reference = quoteText(snapshot.cut("a2a"), SESSION, { entryId: "u2a", blockIndex: 0, start: 0, end: 2 });
  assert.equal(readReference(snapshot.cut("a2a"), reference), "分支");
  assertCode(() => readReference(snapshot.cut("u3b"), reference), "NOT_FOUND_OR_DENIED");
  assertCode(() => quoteText(snapshot.cut("u3b"), SESSION, { entryId: "u2a", blockIndex: 0, start: 0, end: 2 }), "NOT_FOUND_OR_DENIED");
});

test("ST-006: a reference survives appends and turns stale with any earlier change", () => {
  const snapshot = importSession(bytes(BRANCHY));
  const reference = quoteText(snapshot.cut("u1"), SESSION, { entryId: "u1", blockIndex: 0, ...pick("根：引擎用 Rust 🦀", "Rust") });
  const read = (content) => readReference(importSession(bytes(content)).cut("u1"), reference);
  assert.equal(read(text([...BRANCHY, user("next", "u3b")])), "Rust");
  // The quoted entry is untouched in each of these.
  for (const changed of [text(BRANCHY).replace("压缩后", "压缩前"), text(BRANCHY).slice(0, -1), text(BRANCHY, { newline: "\r\n" }), `\ufeff${text(BRANCHY)}`, text(BRANCHY).replace("/tmp/project", "/tmp/moved")]) {
    assert.equal(assertCode(() => read(changed), "INTEGRITY_FAILED").details.reason, "sourceRevisionMismatch");
  }
  const forged = { ...reference, span: { ...reference.span, startByte: reference.span.startByte + 1 } };
  assert.equal(assertCode(() => readReference(snapshot.cut("u1"), forged), "INTEGRITY_FAILED").details.reason, "quoteHashMismatch");
  for (const byteLength of [-1, 0.5, NaN, 0, 1]) assertCode(() => readReference(snapshot.cut("u1"), { ...reference, revision: { ...reference.revision, byteLength } }), "INTEGRITY_FAILED");
});

test("ST-006: text with a lone surrogate stays readable but cannot be quoted", () => {
  const cut = importSession(bytes([header(), user("a", null, "x\ud83d")])).cut("a");
  assert.equal(textBlocksOf(cut.entries[0])[0].text, "x\ud83d");
  assertCode(() => quoteText(cut, SESSION, { entryId: "a", blockIndex: 0, start: 0, end: 1 }), "INVALID_SCHEMA", "input.invalidUnicode");
});

test(`M0-P07: random text and ranges, plain and escaped (seed ${SEED})`, () => {
  const random = seededRandom();
  const alphabet = ["a", "\"", "\\", "/", "\n", "\u0001", "é", "e\u0301", "中", "文", "\u2028", "👋", "👩🏽‍💻", "\ufeff", "{\"text\":\"", "\\u4e2d"];
  for (let round = 0; round < 300; round++) {
    const blocks = Array.from({ length: 1 + random.below(3) }, () => Array.from({ length: 1 + random.below(20) }, () => random.pick(alphabet)));
    const json = JSON.stringify(reply("a", null, "", { content: blocks.map((parts) => ({ type: "text", text: parts.join("") })) }));
    const cut = importSession(bytes([header(), round % 2 ? json : escapeAll(json)])).cut("a");
    const blockIndex = random.below(blocks.length);
    const parts = blocks[blockIndex];
    const from = random.below(parts.length);
    const quote = parts.slice(from, from + 1 + random.below(parts.length - from)).join("");
    const start = parts.slice(0, from).join("").length;
    const reference = quoteText(cut, SESSION, { entryId: "a", blockIndex, start, end: start + quote.length });
    assert.equal(readReference(cut, reference), quote);
    assert.equal(Buffer.from(textBlockBytes(parts.join(""))).subarray(reference.span.startByte, reference.span.endByte).toString(), quote);
    assert.equal(JSON.parse(`"${rawText(cut, reference.span)}"`), quote);
  }
});

test("ST-303: an entry says who wrote it and what it answers, and only its text is given", () => {
  const { entries } = importSession(bytes([
    header(), user("u", null, "问"), reply("a", "u", "", { content: [{ type: "thinking", thinking: "MARKED" }, { type: "text", text: "答" }, { type: "toolCall", id: "c", name: "read", arguments: { path: "MARKED" } }, { type: "image", data: "MARKED" }, null, { type: "toolCall", name: "no ID" }] }),
    entry("message", "r", "a", { message: { role: "toolResult", toolCallId: "c", toolName: "read", content: "出", isError: true } }), entry("compaction", "s", "r", { summary: "MARKED", firstKeptEntryId: "a", tokensBefore: 1 }), entry("compaction", "x", "s", { summary: "MARKED", firstKeptEntryId: "x", tokensBefore: 1, fromHook: true }),
    entry("custom_message", "m", "x", { customType: "e", content: [{ type: "text", text: "入" }], display: true }), entry("model_change", "o", "m", { provider: "p", modelId: "MARKED" }), entry("new_thing", "n", "o", { body: "MARKED" }), entry("message", "b", "n", { message: { role: "bashExecution", command: "MARKED" } }),
    // The names of what every object has are no authors.
    entry("message", "t", "b", { message: { role: "toString", content: "字" } }),
  ]));
  const contents = entries.map(contentOf);
  assert.doesNotMatch(JSON.stringify(contents), /MARKED/);
  assert.deepEqual(contents.map(({ role, author, parts }) => [role, author, parts.map(({ kind, blockIndex, text: said }) => [blockIndex, said ?? kind])]), [
    ["message", "human", [[0, "问"]]], ["message", "agent", [[0, "thinking"], [1, "答"], [2, "toolCall"], [3, "image"], [4, "other"], [5, "other"]]], ["toolResult", "tool", [[0, "出"]]], ["summary", "agent", [[0, "other"]]], ["summary", null, [[0, "other"]]],
    ["message", null, [[0, "入"]]], [null, null, []], ["other", null, []], ["message", null, [[0, "other"]]], ["message", null, [[0, "字"]]],
  ]);
  assert.deepEqual([contents[2].result, contents[3].firstKeptEntryId], [{ callId: "c", name: "read", isError: true }, "a"]);
  for (const [index, item] of entries.entries()) assert.deepEqual(contents[index].parts.flatMap(({ kind, blockIndex, text: said }) => (kind === "text" ? [{ blockIndex, text: said }] : [])), textBlocksOf(item), "the same text that can be quoted");
});

test("ST-304: what cannot be quoted is given by its size, with what the host does with it, and never by its text", () => {
  const { entries } = importSession(bytes([
    header(), entry("message", "s", null, { message: { role: "system", content: "MARKED", sections: { a: "MARKED" }, toolsAdded: [{ name: "MARKED" }] } }),
    reply("a", "s", "", { usage: { input: 3, output: 4, cacheRead: 5, cacheWrite: 0 }, content: [{ type: "thinking", thinking: "想MARKED" }, { type: "thinking", thinking: "", thinkingSignature: "MARKED12" }, { type: "toolCall", id: "c", name: "read", arguments: { path: "MARKED" } }, { type: "image", data: "MARKED" }] }),
    reply("b", "a", "半", { stopReason: "error" }), entry("message", "x", "b", { message: { role: "bashExecution", command: "MARKED", output: "字", excludeFromContext: true } }), entry("branch_summary", "e", "x", { summary: "", fromId: "a" }),
    entry("compaction", "k", "e", { summary: "MARKED字", firstKeptEntryId: "a", tokensBefore: 1, systemMessage: { role: "system", content: "MARKED" } }),
    entry("context_edit", "g", "k", { targetId: "a", replacement: null }), entry("context_edit", "h", "g", { targetId: "a", replacement: { content: [{ type: "text", text: "MARKED字" }, { type: "image", data: "MARKED" }] } }), entry("context_edit", "i", "h", { targetId: "a", replacement: { content: "字字" } }),
  ]));
  const [s, a, b, x, e, k, g, h, i] = entries.map(contentOf);
  assert.doesNotMatch(JSON.stringify([a, b, x, e, k, g, h, i]), /MARKED/);
  const size = (letters, signs, wide) => ({ letters, signs, wide });
  assert.deepEqual(a.parts.map((part) => part.size), [size(6, 0, 1), size(6, 2, 0), size(14, 7, 0), undefined]);
  assert.deepEqual([s.fixed, k.fixed, a.fixed], [size(6 + 7 + 10, 7 + 9, 0), size(6, 0, 0), undefined]);
  assert.deepEqual([a.usage, b.usage, a.isKeptBack, b.isKeptBack, x.isKeptBack, e.isKeptBack, k.isKeptBack], [12, undefined, undefined, true, true, true, undefined]);
  assert.deepEqual([x.parts[0].size.wide, k.parts[0].size.wide], [1, 1]);
  assert.deepEqual([g.edit, h.edit, i.edit], [{ targetId: "a", size: null }, { targetId: "a", size: { ...size(6, 0, 1), images: 1 } }, { targetId: "a", size: { ...size(0, 0, 2), images: 0 } }]);
});
