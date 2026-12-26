// The rules of the view of a chat (UI-ADR-0043).
import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const view = await jiti.import("./context-view.ts");

const part = (id, depth) => ({ id, depth, shape: "item", title: id, isText: true });
const PARTS = [part("a", 0), part("a1", 1), part("a11", 2), part("a2", 1), part("b", 0), part("b1", 1)];
const pickAll = (...steps) => steps.reduce((trial, [entry, mode, node]) => view.pick(trial, node ? { entry, node } : { entry }, mode, node ? view.relativesOf(PARTS, node) : []), new Map());
const picked = (trial) => [...trial.values()].map(({ entry, node, mode }) => `${mode} ${node ?? entry}`).sort();

test("a pick is taken back by the same click, and the last word counts where two would contradict each other", () => {
  assert.deepEqual(picked(pickAll(["e1", "lock"])), ["lock e1"]);
  assert.deepEqual(picked(pickAll(["e1", "lock"], ["e1", "lock"])), []);
  assert.deepEqual(picked(pickAll(["e1", "lock"], ["e1", "exclude"])), ["exclude e1"]);
  assert.deepEqual(picked(pickAll(["e1", "lock"], ["e2", "exclude"])), ["exclude e2", "lock e1"], "another entry is no concern of it");
  assert.deepEqual(picked(pickAll(["e1", "exclude"], ["e1", "lock", "a1"])), ["lock a1"], "a part against its entry");
  assert.deepEqual(picked(pickAll(["e1", "exclude", "a1"], ["e1", "lock"])), ["lock e1"], "an entry against its part");
  assert.deepEqual(picked(pickAll(["e1", "exclude", "a11"], ["e1", "lock", "a"])), ["lock a"], "what it contains, however deep");
  assert.deepEqual(picked(pickAll(["e1", "exclude", "a"], ["e1", "lock", "a11"])), ["lock a11"], "what contains it");
  assert.deepEqual(picked(pickAll(["e1", "exclude", "a1"], ["e1", "lock", "a2"], ["e1", "lock", "b"])), ["exclude a1", "lock a2", "lock b"], "beside it");
  assert.deepEqual(picked(pickAll(["e1", "lock"], ["e1", "lock", "a1"])), ["lock a1", "lock e1"], "the same said twice is no contradiction");
  const trial = pickAll(["e1", "lock"], ["e2", "exclude", "b"]);
  assert.deepEqual([view.targetsOf(trial, "lock"), view.targetsOf(trial, "exclude")], [[{ entry: "e1" }], [{ entry: "e2", node: "b" }]]);
});

test("the relatives of a part are those above it and those in it", () => {
  assert.deepEqual(view.relativesOf(PARTS, "a11"), ["a1", "a"]);
  assert.deepEqual(view.relativesOf(PARTS, "a"), ["a1", "a11", "a2"]);
  assert.deepEqual(view.relativesOf(PARTS, "a2"), ["a"]);
  assert.deepEqual(view.relativesOf(PARTS, "b1"), ["b"]);
  assert.deepEqual(view.relativesOf(PARTS, "none"), []);
});

test("the room can be typed as people write it", () => {
  for (const [text, tokens] of [["200000", 200_000], ["200k", 200_000], [" 1M ", 1_000_000], ["1.5m", 1_500_000], ["128,000", 128_000], ["２００ｋ", 200_000], ["1", 1]]) assert.equal(view.roomOf(text), tokens, text);
  for (const text of ["", "0", "-5", "k", "lots", "1e5", "2000m", "1.2.3", "10 kb"]) assert.equal(view.roomOf(text), null, text);
});

const budget = (more) => ({ window: 1000, fixed: { tokens: 200, from: "given" }, reserve: { tokens: 300, from: "given" }, margin: 0, available: 500, newestMessage: 10, used: 100, shortBy: 0, ...more });
test("the meter shares out the whole window, and stays within it when there is too little room", () => {
  assert.deepEqual(view.meterOf(budget()), { fixed: 20, used: 10, free: 40, reserve: 30, freeTokens: 400 });
  const over = view.meterOf(budget({ used: 1500, shortBy: 1000 }));
  assert.equal(over.freeTokens, 0);
  assert.ok(Math.abs(over.fixed + over.used + over.free + over.reserve - 100) < 1e-9);
  assert.equal(view.meterOf(budget({ window: null, available: null })), null, "nobody knows the room, so nothing is drawn");
  assert.match(view.about(46_200), /~46k/);
});

test("what differs from Pi, and in which direction", () => {
  const expected = {
    in: { sent: null, edited: "onlyPlan", replaced: "onlyPlan", leftOut: "onlyPlan" },
    part: { sent: "onlyPi", edited: "onlyPlan", replaced: "onlyPlan", leftOut: "onlyPlan" },
    out: { sent: "onlyPi", edited: "onlyPi", replaced: null, leftOut: null },
  };
  for (const [sign, byPi] of Object.entries(expected)) for (const [pi, difference] of Object.entries(byPi)) assert.equal(view.differenceOf({ sign, pi }), difference, `${sign}, ${pi}`);
  assert.equal(view.differenceOf({}), null, "nothing was planned");
  assert.deepEqual(view.countDifferences([{ sign: "out", pi: "sent" }, { sign: "in", pi: "replaced" }, { sign: "in", pi: "sent" }, { sign: "part", pi: "sent" }]), { onlyPi: 2, onlyPlan: 1 });
});

test("a tool's result is shown with its call, and Pi's instructions nowhere", () => {
  const rows = [{ id: "s", who: "system" }, { id: "u", who: "human" }, { id: "c", who: "agent", tools: ["read"] }, { id: "r1", who: "tool", tools: ["read"] }, { id: "r2", who: "tool", tools: ["read"] }, { id: "a", who: "agent" }];
  assert.deepEqual(rows.map(({ id }) => view.messageOf(rows, id)), [null, "u", "c", "c", "c", "a"]);
  assert.equal(view.messageOf(rows, "none"), null);
  assert.equal(view.messageOf([{ id: "r", who: "tool" }], "r"), null, "its call is gone");
});

test("of several notes the most pressing one is shown", () => {
  assert.equal(view.foremost(["superseded", "confirmed", "conflict"]), "conflict");
  assert.equal(view.foremost(["proposed", "confirmed"]), "confirmed");
  assert.equal(view.foremost(["invalid"]), "invalid");
});

test("a heading is shown without its marks, and nothing else changes", () => {
  assert.deepEqual(["## What", "#hash", "1. One", "####### seven"].map(view.plain), ["What", "#hash", "1. One", "####### seven"]);
});

test("a long list draws what is in view, wherever a row is open", () => {
  const plainWay = (layout, top, height) => Array.from({ length: layout.count }, (_, index) => index).filter((index) => {
    const start = view.topOf(layout, index);
    return start + layout.row + (layout.opened?.index === index ? layout.opened.height : 0) > top && start < top + height;
  });
  for (const opened of [null, { index: 0, height: 300 }, { index: 40, height: 900 }, { index: 99, height: 50 }]) {
    const layout = { count: 100, row: 36, opened };
    assert.equal(view.heightOf(layout), 3600 + (opened?.height ?? 0));
    for (let top = 0; top < view.heightOf(layout); top += 61) {
      const rows = view.rowsInView(layout, top, 400, null);
      for (const index of plainWay(layout, top, 400)) assert.ok(rows.includes(index), `row ${index} at ${top}`);
      assert.ok(rows.length <= 32, "and not many more");
    }
  }
  const layout = { count: 20_000, row: 36, opened: null };
  const kept = view.rowsInView(layout, 360_000, 400, 3);
  assert.equal(kept[0], 3, "the row with the focus stays");
  assert.deepEqual(view.rowsInView(layout, 0, 400, 19_999).at(-1), 19_999);
  assert.deepEqual(kept, [...new Set(kept)].sort((a, b) => a - b));
  assert.deepEqual(view.rowsInView({ ...layout, count: 0 }, 0, 400, -1), []);
  assert.ok(view.rowsInView({ ...layout, count: 2 }, 90_000, 400, null).every((index) => index < 2), "it was scrolled further than it is long now");
});

test("the keys lead along the list, and no further", () => {
  const to = (key, index) => view.rowForKey(key, index, 10, 4);
  assert.deepEqual([to("ArrowDown", 3), to("ArrowUp", 3), to("PageDown", 3), to("PageUp", 3), to("Home", 3), to("End", 3)], [4, 2, 7, 0, 0, 9]);
  assert.deepEqual([to("ArrowDown", 9), to("ArrowUp", 0), to("Tab", 3), view.rowForKey("End", 0, 0, 4)], [9, 0, null, null]);
  const layout = { count: 100, row: 36, opened: null };
  assert.equal(view.scrollFor(layout, 5, 0, 400), 0, "in view already");
  assert.equal(view.scrollFor(layout, 20, 0, 400), 21 * 36 - 400);
  assert.equal(view.scrollFor(layout, 2, 900, 400), 72);
});
