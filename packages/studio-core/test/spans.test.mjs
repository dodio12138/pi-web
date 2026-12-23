import assert from "node:assert/strict";
import test from "node:test";
import { blobDigest, createSourceSpan, parseDocument, readSourceSpan, textBlockBytes, utf16RangeToBytes } from "../src/index.ts";
import { assertCode, fixtureJson } from "./helpers.mjs";

const TEXT = "先用 Rust + ECS 👩🏽‍💻，再选 e\u0301 与 Vulkan。\n\"引号\"\\";
const source = textBlockBytes(TEXT);
const target = fixtureJson("valid/records.json").SourceSpan.target;
const spanOf = (quote) => {
  const start = TEXT.indexOf(quote);
  return createSourceSpan(source, { target, ...utf16RangeToBytes(TEXT, start, start + quote.length) });
};

test("M0-P07: Chinese, emoji and combining text is quoted exactly", () => {
  for (const quote of ["先", "Rust + ECS", "👩🏽‍💻", "👩", "e\u0301", "，再选", "。\n\"引号\"\\", TEXT]) {
    const span = spanOf(quote);
    assert.equal(readSourceSpan(span, source), quote);
    assert.equal(span.endByte - span.startByte, Buffer.byteLength(quote));
    assert.deepEqual(parseDocument("SourceSpan", span), span);
  }
  assert.equal(readSourceSpan(fixtureJson("valid/records.json").SourceSpan, textBlockBytes("你好👋world")), "好👋");
});

test("M0-P07: every offset either starts a character or is refused", () => {
  const boundaries = new Set([0]);
  let offset = 0;
  for (const character of TEXT) boundaries.add(offset += Buffer.byteLength(character));
  for (let byte = 1; byte < source.length; byte++) {
    const cut = () => createSourceSpan(source, { target, startByte: 0, endByte: byte });
    const tail = () => createSourceSpan(source, { target, startByte: byte, endByte: source.length });
    if (boundaries.has(byte)) assert.equal(readSourceSpan(cut(), source) + readSourceSpan(tail(), source), TEXT);
    else for (const run of [cut, tail]) assertCode(run, "INVALID_SCHEMA", "span.splitsCharacter");
  }
});

test("M0-P07: wrong offsets are refused", () => {
  const make = (startByte, endByte) => () => createSourceSpan(source, { target, startByte, endByte });
  for (const [start, end] of [[-1, 3], [0, source.length + 1], [0.5, 3], [0, NaN], [0, Infinity], ["0", 3]]) assertCode(make(start, end), "INVALID_SCHEMA", "span.outOfRange");
  for (const [start, end] of [[3, 3], [6, 3]]) assertCode(make(start, end), "INVALID_SCHEMA", "span.emptyOrReversed");
  assertCode(() => parseDocument("SourceSpan", { ...spanOf("Rust"), endByte: 0 }), "INVALID_SCHEMA", "span.emptyOrReversed");
});

test("M0-P07: a changed source or a forged quote is refused", () => {
  const span = spanOf("Rust");
  const changed = assertCode(() => readSourceSpan(span, textBlockBytes(`${TEXT} `)), "INTEGRITY_FAILED");
  assert.equal(changed.details.reason, "sourceRevisionMismatch");
  const forged = assertCode(() => readSourceSpan({ ...span, quoteHash: spanOf("ECS").quoteHash }, source), "INTEGRITY_FAILED");
  assert.equal(forged.details.reason, "quoteHashMismatch");
  const moved = assertCode(() => readSourceSpan({ ...span, startByte: span.startByte + 1 }, source), "INTEGRITY_FAILED");
  assert.equal(moved.details.reason, "quoteHashMismatch");
});

test("M0-P07: a span over message text counts the decoded block, not the session file's bytes", () => {
  const line = JSON.stringify({ type: "message", id: "a1b2c3d4", message: { role: "user", content: [{ type: "text", text: TEXT }] } });
  const block = JSON.parse(line).message.content[target.blockIndex].text;
  const span = spanOf("\"引号\"\\");
  assert.equal(readSourceSpan(span, textBlockBytes(block)), "\"引号\"\\");
  assertCode(() => readSourceSpan(span, new TextEncoder().encode(line)), "INTEGRITY_FAILED");
});

test("M0-P07: a blob span counts raw bytes, byte order mark included, and its revision is the blob digest", () => {
  const bytes = new TextEncoder().encode("\ufeff中文");
  const span = createSourceSpan(bytes, { target: { kind: "blob" }, startByte: 3, endByte: 6, locator: "docs/a.md" });
  assert.equal(readSourceSpan(span, bytes), "中");
  assert.equal(span.sourceRevision, blobDigest(bytes));
  assert.equal(readSourceSpan(createSourceSpan(bytes, { target: { kind: "blob" }, startByte: 0, endByte: 6 }), bytes), "\ufeff中");
  assertCode(() => createSourceSpan(Uint8Array.of(0x61, 0xff, 0x62), { target: { kind: "blob" }, startByte: 0, endByte: 3 }), "INVALID_SCHEMA", "input.invalidUnicode");
});

test("text without a UTF-8 form cannot be a source", () => {
  assertCode(() => textBlockBytes("a\ud83d"), "INVALID_SCHEMA", "input.invalidUnicode");
});

test("UTF-16 ranges convert to bytes, but never inside a surrogate pair", () => {
  assert.deepEqual(utf16RangeToBytes("a👋中", 1, 4), { startByte: 1, endByte: 8 });
  assert.deepEqual(utf16RangeToBytes("a👋中", 0, 0), { startByte: 0, endByte: 0 });
  assertCode(() => utf16RangeToBytes("a👋", 2, 3), "INVALID_SCHEMA", "span.splitsCharacter");
  assertCode(() => utf16RangeToBytes("a👋", 0, 2), "INVALID_SCHEMA", "span.splitsCharacter");
  assertCode(() => utf16RangeToBytes("a", 0, 2), "INVALID_SCHEMA", "span.outOfRange");
});
