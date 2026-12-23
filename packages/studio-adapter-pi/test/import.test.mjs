// M0-H01, ST-006 items 2 and 3: every line is checked, damage stays where it is,
// and a branch is whole or refused.
import assert from "node:assert/strict";
import test from "node:test";
import { assertCode } from "../../studio-core/test/helpers.mjs";
import { SEED, seededRandom } from "../../studio-core/test/support/random.mjs";
import { importSession } from "../src/index.ts";
import { BRANCHY, T, bytes, entry, header, ids, reply, text, user } from "./support/sessions.mjs";

const CHAIN = [header(), user("a", null), reply("b", "a"), user("c", "b"), reply("d", "c")];
const damageOf = (snapshot) => snapshot.issues.filter(({ severity }) => severity === "damage").map(({ line, rule }) => `${line} ${rule}`);
const readable = (snapshot) => ids(snapshot.entries);

test("M0-H01: a cut holds exactly the leaf's ancestors, never a sibling", () => {
  const snapshot = importSession(bytes(BRANCHY));
  assert.deepEqual(snapshot.issues, []);
  assert.deepEqual(ids(snapshot.cut("a2a").entries), ["u1", "a1", "u2a", "a2a"]);
  assert.deepEqual(ids(snapshot.cut("u3b").entries), ["u1", "a1", "u2b", "a2b", "c1", "u3b"], "a compaction hides nothing from the history");
  assert.deepEqual(ids(snapshot.cut("u1").entries), ["u1"]);
  assert.equal(snapshot.lastEntryId, "u3b");
  assertCode(() => snapshot.cut("nope"), "NOT_FOUND_OR_DENIED");
});

test("M0-H01: branches are named by their first entry and know their fork cutoff", () => {
  const snapshot = importSession(bytes(BRANCHY));
  assert.deepEqual(snapshot.branches, [
    { key: "u1", parent: null, tipEntryId: "a2a" },
    { key: "u2b", parent: { key: "u1", cutoffEntryId: "a1" }, tipEntryId: "u3b" },
  ]);
  // Own entries plus each ancestor branch up to its cutoff: the same history as the cut.
  const visible = (key, cutoff) => {
    const { parent } = snapshot.branches.find((branch) => branch.key === key);
    const own = snapshot.entries.filter(({ branchKey }) => branchKey === key);
    return [...(parent ? visible(parent.key, parent.cutoffEntryId) : []), ...ids(own.slice(0, own.findIndex(({ id }) => id === cutoff) + 1))];
  };
  for (const branch of snapshot.branches) assert.deepEqual(visible(branch.key, branch.tipEntryId), ids(snapshot.cut(branch.tipEntryId).entries));
  // A second root is legitimate: the user rewrote the first message.
  const second = importSession(bytes([...CHAIN, user("r", null)]));
  assert.deepEqual(second.branches.map(({ key }) => key), ["a", "r"]);
  assert.deepEqual(ids(second.cut("r").entries), ["r"]);
});

test("M0-H01: names and labels come from the branch itself", () => {
  const snapshot = importSession(bytes([
    ...BRANCHY, entry("session_info", "n1", "u3b", { name: " 乙线 " }), entry("label", "l1", "n1", { targetId: "u1", label: "起点" }),
    entry("label", "l2", "l1", { targetId: "a1", label: "x" }), entry("label", "l3", "l2", { targetId: "a1" }), entry("session_info", "n2", "a2a", { name: "甲线" }),
  ]));
  const [one, other] = [snapshot.cut("l3"), snapshot.cut("n2")];
  assert.deepEqual([one.name, [...one.labels]], ["乙线", [["u1", "起点"]]]);
  assert.deepEqual([other.name, [...other.labels]], ["甲线", []]);
  assert.equal(snapshot.cut("a2a").name, null);
});

test("ST-006: unknown entry types and odd metadata are kept in place and reported", () => {
  const odd = { ...entry("hologram", "x", "a"), data: { 深: [1, null] } };
  const snapshot = importSession(bytes([header(), user("a", null), odd, entry("label", "y", "x", { targetId: 5 }), entry("constructor", "__proto__", "y"), reply("z", "__proto__")]));
  assert.equal(snapshot.damaged, false);
  assert.deepEqual(snapshot.issues.map(({ line, rule, severity, entryId }) => [line, rule, severity, entryId]), [
    [3, "entry.unknownType", "notice", "x"], [4, "entry.unexpectedShape", "notice", "y"], [5, "entry.unknownType", "notice", "__proto__"],
  ]);
  const cut = snapshot.cut("z");
  assert.deepEqual(ids(cut.entries), ["a", "x", "y", "__proto__", "z"]);
  assert.deepEqual(cut.entries[1].read(), odd);
  assert.deepEqual(cut.entries.map(({ recognized }) => recognized), [true, false, false, false, true]);
});

test("ST-006: other format versions and files without a sound header are refused whole", () => {
  const refused = (first, code, rule) => assertCode(() => importSession(bytes([first, ...CHAIN.slice(1)])), code, rule);
  for (const [version, found, direction] of [[undefined, 1, "older"], [1, 1, "older"], [2, 2, "older"], [4, 4, "newer"]]) {
    assert.deepEqual(refused(header({ version }), "UNSUPPORTED_VERSION").details, { documentType: "PiSession", found, supported: 3, direction });
  }
  for (const version of [0, -1, 1.5, "3", null, true, 2 ** 53]) refused(header({ version }), "INVALID_SCHEMA", "version.invalid");
  refused(header({ id: 7 }), "INVALID_SCHEMA", "session.invalidId");
  refused(header({ timestamp: "yesterday" }), "INVALID_SCHEMA", "session.invalidTimestamp");
  refused(header({ parentSession: {} }), "INVALID_SCHEMA", "session.invalidParent");
  refused("{broken", "INVALID_SCHEMA", "line.syntax");
  refused("[]", "INVALID_SCHEMA", "line.notObject");
  assertCode(() => importSession(bytes(CHAIN.slice(1))), "INVALID_SCHEMA", "session.missingHeader");
  for (const blank of ["", "\n", " \r\n\t\n"]) assertCode(() => importSession(bytes(blank)), "INVALID_SCHEMA", "input.empty");
  assertCode(() => importSession(bytes(JSON.stringify(header()).slice(0, -1))), "SOURCE_INCOMPLETE");
  assert.deepEqual(importSession(bytes([header()])).entries, []);
});

const broken = (item) => JSON.stringify(item).slice(0, -5);
const without = (item, key) => Object.fromEntries(Object.entries(item).filter(([name]) => name !== key));
const [, a, b, c, d] = CHAIN;
/** [name, lines after the header, damage, readable entries] */
const DAMAGE = [
  ["corrupt middle line", [a, broken(b), c, d], ["3 line.syntax", "4 entry.missingParent"], ["a"]],
  ["corrupt line beside the branch", [a, b, broken(user("s", "a")), c, d], ["4 line.syntax"], ["a", "b", "c", "d"]],
  ["corrupt last line", [a, b, c, broken(d)], ["5 line.syntax"], ["a", "b", "c"]],
  ["missing parent", [a, user("s", "gone"), reply("t", "s"), b], ["3 entry.missingParent"], ["a", "b"]],
  ["no parentId field", [a, without(b, "parentId"), c], ["3 entry.invalidParent"], ["a"]],
  ["parentId of another type", [a, { ...b, parentId: 0 }, { ...c, id: "e", parentId: "" }], ["3 entry.invalidParent", "4 entry.invalidParent"], ["a"]],
  ["duplicate id", [a, b, c, user("b", "a"), d, reply("s", "a")], ["3 entry.duplicateId", "5 entry.duplicateId"], ["a", "s"]],
  ["the same line twice", [a, b, b, c], ["3 entry.duplicateId", "4 entry.duplicateId"], ["a"]],
  ["an unreadable duplicate", [a, b, { ...b, timestamp: 0 }, c], ["3 entry.duplicateId", "4 entry.duplicateId"], ["a"]],
  ["own parent", [a, user("s", "s"), b], ["3 entry.parentCycle"], ["a", "b"]],
  ["cycle", [a, user("s", "t"), reply("t", "v"), user("v", "s"), reply("w", "v"), b], ["3 entry.parentCycle", "4 entry.parentCycle"], ["a", "b"]],
  ["leads into a cycle", [a, user("s", "t"), reply("t", "v"), user("v", "t")], ["3 entry.parentAfterChild", "4 entry.parentCycle"], ["a"]],
  ["child before parent", [a, c, b, d], ["3 entry.parentAfterChild"], ["a", "b"]],
  ["no id", [a, without(b, "id"), c], ["3 entry.invalidId", "4 entry.missingParent"], ["a"]],
  ["id a span cannot name", [a, { ...b, id: "编号" }], ["3 entry.invalidId"], ["a"]],
  ["no type", [a, without(b, "type"), c], ["3 entry.invalidType"], ["a"]],
  ["impossible time", [a, { ...b, timestamp: "2026-02-30T00:00:00Z" }, c], ["3 entry.invalidTimestamp"], ["a"]],
  ["message without a message", [a, entry("message", "b", "a"), c], ["3 entry.invalidShape"], ["a"]],
  ["compaction without a summary", [a, entry("compaction", "b", "a", { firstKeptEntryId: "a" }), c], ["3 entry.invalidShape"], ["a"]],
  ["not an object", [a, "null", "7", '"x"', "[1]", b], ["3 line.notObject", "4 line.notObject", "5 line.notObject", "6 line.notObject"], ["a", "b"]],
  ["one key twice", [a, `${JSON.stringify(b).slice(0, -1)},"p\\u0061rentId":null}`, c], ["3 line.duplicateKey", "4 entry.missingParent"], ["a"]],
  ["two entries on one line", [a, JSON.stringify(b) + JSON.stringify(c), d], ["3 line.syntax", "4 entry.missingParent"], ["a"]],
  ["zero bytes from a crash", [a, `\0\0\0\0${JSON.stringify(b)}`, c], ["3 line.syntax", "4 entry.missingParent"], ["a"]],
  ["byte order mark in the middle", [a, `\ufeff${JSON.stringify(b)}`, c], ["3 line.syntax", "4 entry.missingParent"], ["a"]],
  ["a second session appended", [a, b, header({ id: "other" }), user("x", null), reply("y", "x"), c], ["4 line.unexpectedHeader", "5 entry.foreignRoot"], ["a", "b", "c"]],
];

for (const [name, lines, expectedDamage, expectedReadable] of DAMAGE) {
  test(`ST-006 damage: ${name}`, () => {
    const snapshot = importSession(bytes([header(), ...lines]));
    // An entry whose parent is blocked has no damage of its own, so it is not listed.
    assert.deepEqual(damageOf(snapshot), expectedDamage);
    assert.deepEqual([snapshot.damaged, snapshot.incompleteTail], [true, false]);
    assert.deepEqual(readable(snapshot), expectedReadable);
    const parents = new Map(lines.filter((line) => typeof line === "object").map((line) => [line.id, line.parentId]));
    for (const id of new Set(ids(lines.filter((line) => typeof line === "object" && typeof line.id === "string")))) {
      if (!expectedReadable.includes(id)) {
        assertCode(() => snapshot.cut(id), "INTEGRITY_FAILED");
        continue;
      }
      const chain = [];
      for (let at = id; at !== null; at = parents.get(at)) chain.unshift(at);
      assert.deepEqual(ids(snapshot.cut(id).entries), chain);
      assert.equal(snapshot.problemOf(id), null);
    }
  });
}

test("ST-006 damage: a blocked entry names the line at fault, and an unknown ID is not called absent", () => {
  const snapshot = importSession(bytes([header(), a, broken(b), c, d]));
  assert.deepEqual(snapshot.problemOf("d"), { line: 4, rule: "entry.missingParent", severity: "damage", entryId: "c" });
  assertCode(() => snapshot.cut("b"), "INTEGRITY_FAILED");
  assert.equal(importSession(bytes([header(), a, broken(b)])).lastEntryId, null, "Pi's current leaf cannot be known");
  assert.equal(importSession(bytes([header(), a, { ...b, timestamp: 1 }])).lastEntryId, "b");
});

test("ST-006: bytes that are not UTF-8 damage their line only and are never replaced", () => {
  const damaged = Buffer.from(bytes([header(), a, reply("s", "a", "坏"), b]));
  damaged[damaged.indexOf("坏") + 1] = 0xff;
  const snapshot = importSession(damaged);
  assert.deepEqual(damageOf(snapshot), ["3 line.invalidUtf8"]);
  assert.deepEqual(readable(snapshot), ["a", "b"]);
});

test("ST-006: CRLF, blank lines, a leading byte order mark and a missing last newline change nothing that was said", () => {
  const plain = importSession(bytes(BRANCHY));
  const said = (snapshot) => snapshot.entries.map((item) => item.read());
  for (const [name, input] of Object.entries({
    crlf: text(BRANCHY, { newline: "\r\n", end: "\r\n" }), blank: text(BRANCHY, { newline: "\n\n \t\r\n" }), noNewline: text(BRANCHY, { end: "" }), mark: `\ufeff${text(BRANCHY)}`,
  })) {
    const snapshot = importSession(bytes(input));
    assert.deepEqual(said(snapshot), said(plain), name);
    assert.deepEqual([snapshot.damaged, snapshot.incompleteTail], [false, false], name);
    assert.deepEqual(snapshot.issues.map(({ rule }) => rule), name === "mark" ? ["file.byteOrderMark"] : [], name);
    for (const item of snapshot.entries) assert.deepEqual(JSON.parse(Buffer.from(snapshot.rawBytes(item)).toString()), item.read(), name);
  }
});

test("ST-006: size, line and depth limits", () => {
  const input = bytes(CHAIN);
  assertCode(() => importSession(input, { maxFileBytes: input.length - 1 }), "INVALID_SCHEMA", "input.tooLarge");
  assert.equal(importSession(input, { maxFileBytes: input.length }).entries.length, 4);
  const long = [header(), a, reply("s", "a", "x".repeat(5000)), reply("t", "s"), b];
  const snapshot = importSession(bytes(long), { maxLineBytes: 1000 });
  assert.deepEqual(damageOf(snapshot), ["3 line.tooLong", "4 entry.missingParent"]);
  assert.deepEqual(readable(snapshot), ["a", "b"]);
  assert.equal(importSession(bytes(long)).damaged, false);
  const nested = (depth) => `${JSON.stringify(entry("custom", "n", "a", { customType: "x" })).slice(0, -1)},"data":${"[".repeat(depth)}${"]".repeat(depth)}}`;
  assert.equal(importSession(bytes([header(), a, nested(255)])).damaged, false);
  assert.deepEqual(damageOf(importSession(bytes([header(), a, nested(256)]))), ["3 line.tooDeep"]);
  assert.deepEqual(damageOf(importSession(bytes([header(), a, nested(200_000)]))), ["3 line.tooDeep"]);
});

test("ST-006: large and awkward files take time in proportion to their size", { timeout: 30_000 }, () => {
  const id = (index) => index.toString(16).padStart(8, "0");
  const chain = Array.from({ length: 40_000 }, (_, index) => entry("custom", id(index), index === 0 ? null : id(index - 1), { customType: "x" }));
  assert.equal(importSession(bytes([header(), ...chain])).cut(id(39_999)).entries.length, 40_000);
  assert.deepEqual(readable(importSession(bytes([header(), ...chain.reverse()]))), [id(0)]);
  const awkward = `${'\\"'.repeat(500_000)}${"\\".repeat(1_000_001)}`;
  assert.equal(importSession(bytes([header(), user("a", null, awkward)])).cut("a").entries[0].read().message.content[0].text, awkward);
});

test("M0-H01: any prefix of a growing file is a consistent earlier state", () => {
  const whole = bytes(BRANCHY);
  const full = importSession(whole);
  const headerEnd = whole.indexOf(10);
  for (let length = 1; length <= whole.length; length++) {
    const prefix = whole.subarray(0, length);
    if (length < headerEnd) {
      assertCode(() => importSession(prefix), "SOURCE_INCOMPLETE");
      continue;
    }
    const snapshot = importSession(prefix);
    const written = full.entries.filter(({ endByte }) => endByte <= length);
    const cutOff = ![headerEnd, ...full.entries.map(({ endByte }) => endByte)].some((end) => length === end || length === end + 1);
    assert.equal(snapshot.damaged, false);
    assert.equal(snapshot.incompleteTail, cutOff, `length ${length}`);
    assert.deepEqual(readable(snapshot), ids(written));
    assert.equal(snapshot.lastEntryId, written.at(-1)?.id ?? null);
    for (const { id, branchKey } of written) {
      assert.deepEqual(ids(snapshot.cut(id).entries), ids(full.cut(id).entries));
      assert.equal(snapshot.entries.find((item) => item.id === id).branchKey, branchKey, "a branch keeps its name as the file grows");
    }
    if (cutOff) assertCode(() => snapshot.cut("u3b"), "SOURCE_INCOMPLETE");
    assert.equal(full.changeSince(snapshot.revision), length === whole.length ? "same" : "appended");
  }
});

test("ST-006: no single changed byte shortens a history without an error", () => {
  const whole = bytes(BRANCHY);
  const chains = new Map(importSession(whole).entries.map(({ id }) => [id, ids(importSession(whole).cut(id).entries)]));
  const parentValues = [...text(BRANCHY).matchAll(/"parentId":("?)(\w+)\1/g)];
  const starts = parentValues.map((match) => [Buffer.byteLength(text(BRANCHY).slice(0, match.index)) + 11, match[1].length * 2 + match[2].length]);
  for (let at = whole.indexOf(10) + 1; at < whole.length; at++) {
    for (const value of [0x0a, [0x00, 0x22, 0x61, 0xff][at % 4]]) {
      if (whole[at] === value) continue;
      const changed = whole.slice();
      changed[at] = value;
      const snapshot = importSession(changed);
      // One valid ID replaced by another is a different, equally valid file; only the digest can tell.
      if (starts.some(([start, length]) => at >= start && at < start + length)) continue;
      for (const [id, chain] of chains) {
        let entries;
        try {
          ({ entries } = snapshot.cut(id));
        } catch (error) {
          assert.ok(["INTEGRITY_FAILED", "SOURCE_INCOMPLETE", "NOT_FOUND_OR_DENIED"].includes(error.code), String(error));
          continue;
        }
        assert.deepEqual(ids(entries), chain, `byte ${at} set to ${value}`);
      }
    }
  }
});

test(`ST-006: random damage is judged as a slow, separate check judges it (seed ${SEED})`, () => {
  const random = seededRandom();
  let refused = 0;
  let cuts = 0;
  for (let round = 0; round < 400; round++) {
    const entries = Array.from({ length: 1 + random.below(14) }, (_, index) => user(`e${index}`, index === 0 || random.below(12) === 0 ? null : `e${random.below(index)}`));
    const lines = entries.map((item) => ({ item, sound: true }));
    for (let hits = random.below(4); hits > 0; hits--) {
      const line = random.pick(lines);
      const other = random.pick(lines);
      switch (random.below(6)) {
        case 0: line.sound = false; break;
        case 1: line.item = { ...line.item, parentId: other.item.id }; break;
        case 2: line.item = { ...line.item, id: other.item.id }; break;
        case 3: lines.splice(lines.indexOf(line), 1); break;
        case 4: [lines[lines.indexOf(line)], lines[lines.indexOf(other)]] = [other, line]; break;
        case 5: lines.splice(random.below(lines.length + 1), 0, { ...line }); break;
      }
      if (lines.length === 0) break;
    }
    const snapshot = importSession(bytes([header(), ...lines.map(({ item, sound }) => (sound ? item : broken(item)))]));
    /** The chain by definition, straight from the lines; null if it is not certain. */
    const chainOf = (id, before = lines.length) => {
      const uses = lines.flatMap(({ item, sound }, index) => (sound && item.id === id ? [index] : []));
      if (uses.length !== 1 || uses[0] >= before) return null;
      const { parentId } = lines[uses[0]].item;
      if (parentId === null) return [id];
      const rest = chainOf(parentId, uses[0]);
      return rest && [...rest, id];
    };
    for (const id of new Set(ids(lines.map(({ item }) => item)))) {
      const expected = chainOf(id);
      cuts++;
      if (expected) assert.deepEqual(ids(snapshot.cut(id).entries), expected);
      else {
        refused++;
        assertCode(() => snapshot.cut(id), "INTEGRITY_FAILED");
      }
    }
  }
  assert.ok(refused > 300 && cuts - refused > 1000, `${refused} of ${cuts} refused`);
});

test("a snapshot does not change when the caller's buffer or a result does", () => {
  const input = Buffer.from(bytes(BRANCHY));
  const snapshot = importSession(input);
  const first = snapshot.entries[0].read();
  first.message.content[0].text = "changed";
  snapshot.rawBytes(snapshot.entries[0]).fill(0);
  input.fill(0);
  assert.equal(snapshot.entries[0].read().message.content[0].text, "根：引擎用 Rust 🦀");
  assert.throws(() => { snapshot.entries[0].id = "x"; }, TypeError);
  assert.throws(() => { snapshot.damaged = true; }, TypeError);
  assert.equal(snapshot.header.timestamp, T);
});
