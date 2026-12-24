import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_DECODE_LIMITS, decodeJson, decodeYaml } from "../src/index.ts";
import { assertCode } from "./helpers.mjs";

/** Fails when rejecting (or accepting) an input takes unreasonably much work. In CPU time: on a busy machine the clock measures the other programs. */
function within(milliseconds, run) {
  const start = process.cpuUsage();
  const result = run();
  const { user, system } = process.cpuUsage(start);
  const elapsed = (user + system) / 1000;
  assert.ok(elapsed < milliseconds, `took ${elapsed.toFixed(0)} ms of CPU time`);
  return result;
}

test("ordinary YAML decodes to plain JSON data", () => {
  const text = "# comment\n---\nname: 中文 🎮\nversion: 1.4.0\nlist: [a, 'yes', \"012\", 1, -2.5, 1e3, true, null]\nblock: |\n  line 1\n  line 2\nfolded: >-\n  a\n  b\nempty: ''\nmap: {}\nseq: []\n";
  assert.deepEqual(decodeYaml(text), {
    name: "中文 🎮", version: "1.4.0", list: ["a", "yes", "012", 1, -2.5, 1000, true, null], block: "line 1\nline 2\n", folded: "a b", empty: "", map: {}, seq: [],
  });
  assert.deepEqual(decodeYaml(new TextEncoder().encode("\ufeffa: b\r\n")), { a: "b" });
  assert.equal(decodeYaml("just text"), "just text");
  assert.deepEqual(decodeYaml("{x: 1, y: 2, n: 3}"), { x: 1, y: 2, n: 3 });
});

test("M0-P05: aliases, anchors, tags, merge keys, directives and several documents are refused", () => {
  const cases = [
    ["a: &x 1\nb: *x", "yaml.anchor"], ["a: &x 1", "yaml.anchor"], ["&x a: 1", "yaml.anchor"], ["- &x [1]\n- *x", "yaml.anchor"], ["&x {a: *x}", "yaml.anchor"],
    ["a: !foo 1", "yaml.tag"], ["a: !!str 1", "yaml.tag"], ["a: !!js/function 'x'", "yaml.tag"], ["!!binary aGk=", "yaml.tag"], ["a: ! x", "yaml.tag"],
    ["a: !<tag:yaml.org,2002:str> x", "yaml.tag"], ["!!set {a, b}", "yaml.tag"], ["!foo {a: 1}", "yaml.tag"],
    ["<<: {a: 1}", "yaml.mergeKey"], ["a:\n  <<: [{b: 1}]", "yaml.mergeKey"],
    ["a: 1\n---\nb: 2", "yaml.multipleDocuments"], ["---\n---\n", "yaml.multipleDocuments"], ["%YAML 1.1\n---\na: 1", "yaml.directive"], ["%TAG !e! tag:x,1:\n---\na: 1", "yaml.directive"],
    ["", "input.empty"], ["# only a comment\n", "input.empty"], ["a: [1", "yaml.syntax"], ["a: b: c", "yaml.syntax"], ["\ta: 1", "yaml.syntax"], ["a: \"\\q\"", "yaml.syntax"],
    ["a: 1\u0000", "yaml.syntax"], ["a: \u0007", "yaml.syntax"],
  ];
  for (const [text, rule] of cases) assertCode(() => decodeYaml(text), "INVALID_SCHEMA", rule);
  assert.deepEqual(decodeYaml("'<<': 1"), { "<<": 1 }, "quoted, it is an ordinary key");
});

test("M0-P02 / M0-P05: duplicate keys are refused in YAML and JSON, however they are written", () => {
  for (const text of ["a: 1\na: 2", "{a: 1, a: 1}", "a: 1\n'a': 2", '"\\u0061": 1\na: 2', "x:\n  - {b: 1, \"b\": 2}"]) {
    assertCode(() => decodeYaml(text), "INVALID_SCHEMA", "key.duplicate");
  }
  for (const text of ['{"a":1,"a":2}', '{"a":1,"\\u0061":2}', '[{"x":{"b":1,"c":2,"b":3}}]', '{"":1,"":2}']) {
    assertCode(() => decodeJson(text), "INVALID_SCHEMA", "key.duplicate");
  }
  const error = assertCode(() => decodeJson('{"o":{"k/1":1,"k/1":2}}'), "INVALID_SCHEMA");
  assert.equal(error.details.issues[0].pointer, "/o/k~11");
  assert.deepEqual(decodeJson('{"a":{"a":1},"b":{"a":"{\\"a\\":"}}'), { a: { a: 1 }, b: { a: '{"a":' } });
});

test("keys must be strings and cannot reach a prototype", () => {
  for (const text of ["1: a", "true: a", "null: a", "1.5: a"]) assertCode(() => decodeYaml(text), "INVALID_SCHEMA", "key.notString");
  for (const text of ["? [a]\n: 1", "? {a: 1}\n: 1", "[a]: 1"]) assertCode(() => decodeYaml(text), "INVALID_SCHEMA", "key.notString");
  assertCode(() => decodeYaml("__proto__: {x: 1}"), "INVALID_SCHEMA", "key.reserved");
  assertCode(() => decodeJson('{"__proto__":{"x":1}}'), "INVALID_SCHEMA", "key.reserved");
  assert.deepEqual(Object.keys(decodeYaml("constructor: 1\ntoString: 2")), ["constructor", "toString"]);
});

test("M0-P05: plain scalars another YAML reader would see differently must be quoted", () => {
  const surprising = [
    "2026-12-23", "2026-12-23T00:00:00Z", "2001-12-14 21:59:43.10 -5", "yes", "No", "on", "OFF", "True", "~", "Null", "NULL", "", "0x1F", "0o17", "017", "0b11",
    "1_000", "1:30", "190:20:30", "+1", ".5", ".inf", "-.INF", ".nan",
  ];
  for (const text of surprising) {
    assertCode(() => decodeYaml(`a: ${text}`), "INVALID_SCHEMA", "yaml.ambiguousScalar");
    assert.deepEqual(decodeYaml(`a: "${text}"`), { a: text }, "quoted, it is just text");
  }
  assertCode(() => decodeYaml("on: push"), "INVALID_SCHEMA", "yaml.ambiguousScalar");
  assert.deepEqual(decodeYaml("a: 2026-12-23-notes\nb: nothing\nc: 1.4.0-beta\nd: ^1.2.0"), { a: "2026-12-23-notes", b: "nothing", c: "1.4.0-beta", d: "^1.2.0" });
  const error = assertCode(() => decodeYaml("x: 1\nwhen:\n  at: 2026-12-23"), "INVALID_SCHEMA");
  assert.deepEqual(error.details.issues, [{ pointer: "/when/at", rule: "yaml.ambiguousScalar", line: 3, column: 7 }]);
});

test("M0-P02: numbers that JavaScript would change are refused", () => {
  for (const decode of [(text) => decodeYaml(`[${text}]`), (text) => decodeJson(`[${text}]`)]) {
    assert.deepEqual(decode("9007199254740991"), [Number.MAX_SAFE_INTEGER]);
    assert.deepEqual(decode("0.0"), [0]);
    const unsafe = [
      "9007199254740993", "-9007199254740992", "12345678901234567890", "9007199254740993.0", "9007199254740993e0", "90071992547409930e-1", "-9007199254740993.000",
      "0.9007199254740993e16", "9007199254740992E+0", "1e21", "1e16", "1.7976931348623157e308", `${"9".repeat(300)}`, "9007199254740993.5",
    ];
    for (const text of unsafe) assertCode(() => decode(text), "INVALID_SCHEMA", "number.unsafeInteger");
    // The same notations inside the range, and fractions with their usual rounding.
    for (const [text, value] of [
      ["9007199254740991.0", Number.MAX_SAFE_INTEGER], ["-90071992547409910e-1", Number.MIN_SAFE_INTEGER], ["9.007199254740991e15", Number.MAX_SAFE_INTEGER],
      ["1e15", 1e15], ["100e-2", 1], ["0e999999999", 0], ["0.1", 0.1], ["123456789.123456789123", 123456789.12345679], ["5e-324", 5e-324],
      [`0.${"3".repeat(1000)}`, 1 / 3], [`1.${"0".repeat(1000)}`, 1],
    ]) assert.deepEqual(decode(text), [value], text);
    for (const text of ["1e999", "-1e999", "1e-999", "1e999999999", "1e-999999999", `1e${"9".repeat(1000)}`]) assertCode(() => decode(text), "INVALID_SCHEMA", "number.outOfRange");
  }
  for (const text of ["NaN", "Infinity", "-Infinity", "undefined", "[1,]", "{'a':1}", "01", "// x\n1", ""]) assertCode(() => decodeJson(text), "INVALID_SCHEMA", "json.syntax");
});

test("invalid Unicode is refused, not replaced", () => {
  for (const decode of [decodeYaml, decodeJson]) {
    assertCode(() => decode(Uint8Array.of(0x22, 0xff, 0x22)), "INVALID_SCHEMA", "input.invalidUnicode");
    assertCode(() => decode(Uint8Array.of(0x22, 0xed, 0xa0, 0x80, 0x22)), "INVALID_SCHEMA", "input.invalidUnicode");
    assertCode(() => decode('"\ud800"'), "INVALID_SCHEMA", "input.invalidUnicode");
    assertCode(() => decode('{"a":"\\ud800"}'), "INVALID_SCHEMA", "input.invalidUnicode");
    assertCode(() => decode('{"\\udc00":1}'), "INVALID_SCHEMA", "input.invalidUnicode");
    assert.deepEqual(decode('"\\ud83c\\udfae"'), "🎮");
  }
});

test("M0-P05: size, depth and node limits are exact", () => {
  const { maxDepth } = DEFAULT_DECODE_LIMITS;
  const limits = { maxBytes: 100, maxDepth: 3, maxNodes: 5 };
  for (const decode of [decodeYaml, decodeJson]) {
    const nested = (depth) => "[".repeat(depth) + "]".repeat(depth);
    assert.ok(decode(nested(maxDepth)));
    assertCode(() => decode(nested(maxDepth + 1)), "INVALID_SCHEMA", "input.tooDeep");
    assert.ok(decode("[[[]]]", limits));
    assertCode(() => decode("[[[[]]]]", limits), "INVALID_SCHEMA", "input.tooDeep");
    assert.ok(decode("[1,2,3,4]", limits));
    assertCode(() => decode("[1,2,3,4,5]", limits), "INVALID_SCHEMA", "input.tooManyNodes");
    assertCode(() => decode('{"a":1,"b":2,"c":3}', limits), "INVALID_SCHEMA", "input.tooManyNodes");
    assert.ok(decode(`"${"é".repeat(49)}"`, limits), "exactly 100 bytes");
    assertCode(() => decode(`"${"é".repeat(49)}x"`, limits), "INVALID_SCHEMA", "input.tooLarge");
  }
  const block = (depth) => Array.from({ length: depth }, (_, level) => `${" ".repeat(level)}a:\n`).join("") + `${" ".repeat(depth)}x`;
  assert.ok(decodeYaml(block(maxDepth)));
  assertCode(() => decodeYaml(block(maxDepth + 1)), "INVALID_SCHEMA", "input.tooDeep");
});

test("M0-P05: bombs are refused quickly", () => {
  const max = DEFAULT_DECODE_LIMITS.maxBytes;
  const laughs = ["a0: &a0 [x, x, x, x, x, x, x, x, x, x]"];
  for (let level = 1; level < 30; level++) laughs.push(`a${level}: &a${level} [${Array(10).fill(`*a${level - 1}`).join(", ")}]`);
  within(500, () => assertCode(() => decodeYaml(laughs.join("\n")), "INVALID_SCHEMA", "yaml.anchor"));
  within(500, () => assertCode(() => decodeYaml("x".repeat(50 * max)), "INVALID_SCHEMA", "input.tooLarge"));
  for (const opener of ["[", "{", "- ", "? ", "{a: ", "[["]) {
    within(500, () => assertCode(() => decodeYaml(opener.repeat(Math.floor(max / opener.length))), "INVALID_SCHEMA", "input.tooDeep"));
  }
  within(2000, () => assertCode(() => decodeJson("[".repeat(max / 2) + "]".repeat(max / 2)), "INVALID_SCHEMA", "input.tooDeep"));
  // Full-size inputs of many small parts: linear work, so generous but firm bounds.
  const many = (part) => part.repeat(Math.floor(max / part.length) - 2);
  within(5000, () => assertCode(() => decodeYaml(`[${many("a,")}]`), "INVALID_SCHEMA", "input.tooManyNodes"));
  within(5000, () => assertCode(() => decodeYaml(many("- a\n")), "INVALID_SCHEMA", "input.tooManyNodes"));
  within(5000, () => assertCode(() => decodeJson(`[${many("1,")}1]`), "INVALID_SCHEMA", "input.tooManyNodes"));
  within(5000, () => assert.equal(decodeJson(`"${"\\n".repeat(max / 2 - 1)}"`).length, max / 2 - 1));
  within(5000, () => assert.ok(decodeYaml(`"${"\\n".repeat(max / 2 - 1)}"`)));
  for (const decode of [decodeYaml, decodeJson]) {
    for (const literal of ["9".repeat(max - 10), `1e${"9".repeat(max - 10)}`, `0.${"0".repeat(max - 10)}1`]) {
      within(2000, () => assertCode(() => decode(literal), "INVALID_SCHEMA", "number.outOfRange"));
    }
    within(2000, () => assert.equal(decode(`1.${"0".repeat(max - 10)}`), 1));
  }
  within(5000, () => assert.ok(decodeYaml(many("a\n"))));
  within(5000, () => assert.ok(decodeYaml(`a: ${"1_".repeat(max / 4)}x`)));
});
