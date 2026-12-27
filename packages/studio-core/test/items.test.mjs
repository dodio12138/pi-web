// ST-605: the table of the 44 items (docs/architecture/m6/items.md) names what there really is: every item of the specification, and every test by its very name, none of which is skipped without a word.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const read = (path) => readFileSync(join(ROOT, path), "utf8");
const RESULTS = ["满足", "满足，有写明的限制", "已关闭", "不满足"];
const [SOLVER, SOMETIMES] = ["求解", "可能跳过"];

/** Every test of a file: what its name can be, whether it needs the solver, and whether it can be, or always is, passed over. */
function testsIn(path, text = read(path)) {
  const file = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
  const found = [];
  const own = (node) => (ts.isStringLiteralLike(node) ? { is: (name) => name === node.text } : ts.isTemplateExpression(node) ? { is: (name) => new RegExp(`^${[node.head.text, ...node.templateSpans.map(({ literal }) => literal.text)].map((part) => part.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&")).join(".+")}$`, "u").test(name) } : null);
  function visit(node, inside) {
    let one = inside;
    if (ts.isCallExpression(node)) {
      const called = node.expression.getText(file);
      const [, by, how] = /^(?:t\.)?(test|solverTest|it|describe)(?:\.(\w+))?$/.exec(called) ?? [];
      const name = by && node.arguments[0] && own(node.arguments[0]);
      if (name) {
        one = { ...name, needsSolver: by === "solverTest" || Boolean(inside?.needsSolver), isSkipped: Boolean(inside?.isSkipped) || ["skip", "todo"].includes(how), maySkip: Boolean(inside?.maySkip) };
        found.push(one);
        for (const option of node.arguments.filter(ts.isObjectLiteralExpression).flatMap(({ properties }) => [...properties])) {
          if (!["skip", "todo"].includes(option.name?.getText(file))) continue;
          const value = option.initializer;
          // A condition is one that can be false; a word or `true` is none.
          if (!value || ts.isStringLiteralLike(value) || value.kind === ts.SyntaxKind.TrueKeyword) one.isSkipped = true;
          else one.maySkip = true;
        }
      } else if (/^\w+\.(skip|todo)$/.test(called) && inside) inside.maySkip = true;
    }
    ts.forEachChild(node, (child) => visit(child, one));
  }
  visit(file, null);
  return found;
}

/** The sections of the table by their IDs, each with its result and what it names: a file, and a test of it or words that stand there. */
function itemsOf(text) {
  return new Map([...text.matchAll(/^### ([A-Z]+\d+) .*\n([\s\S]*?)(?=^##|$(?![\s\S]))/gm)].map(([, id, body]) => [id, {
    result: /^结果：\*\*(.+?)\*\*/m.exec(body)?.[1], isOpen: /^没有测：\S/m.test(body), asks: /^要求：\S/m.test(body),
    proofs: [...body.matchAll(/`([\w./-]+\.mjs)` → `([^`]+)`((?:〔[^〕]+〕)*)/g)].map(([, path, name, marks]) => ({ path: path.includes("/") ? path : `packages/studio-core/test/${path}`, name, marks: [...marks.matchAll(/〔([^〕]+)〕/g)].map(([, mark]) => mark) })),
    arrows: body.split("→").length - 1,
  }]));
}
const known = new Map();
function faultsOf({ path, name, marks }) {
  if (!path.endsWith(".test.mjs")) return read(path).includes(name) ? [] : ["these words are not in it"];
  if (!known.has(path)) known.set(path, testsIn(path));
  const found = known.get(path).filter(({ is }) => is(name));
  if (found.length !== 1) return [found.length === 0 ? "there is no such test" : "there are several"];
  const [{ needsSolver, isSkipped, maySkip }] = found;
  return [...(isSkipped ? ["it is skipped"] : []), ...(needsSolver !== marks.includes(SOLVER) ? [`${SOLVER}: ${needsSolver}`] : []), ...(maySkip !== marks.includes(SOMETIMES) ? [`${SOMETIMES}: ${maySkip}`] : [])];
}

test("ST-605: each of the 44 items of the specification has its result, its proofs and what was not tested, and every proof exists by its very name", () => {
  const specification = /^# 29\. [\s\S]*?(?=^# 30\. )/m.exec(read("docs/architecture/Studio_Architecture_V1.0.md"))[0];
  const wanted = [...specification.matchAll(/^\| ([A-Z]+\d+) \|/gm)].map(([, id]) => id);
  assert.equal(wanted.length, 44);
  const text = read("docs/architecture/m6/items.md");
  const items = itemsOf(text);
  assert.deepEqual([...items.keys()], wanted);
  const counts = Object.fromEntries(RESULTS.map((result) => [result, 0]));
  for (const [id, { result, isOpen, asks, proofs, arrows }] of items) {
    assert.ok(RESULTS.includes(result), `${id}: ${result}`);
    counts[result] += 1;
    assert.ok(asks && isOpen && (proofs.length > 0 || result === "不满足"), id);
    assert.equal(proofs.length, arrows, `${id}: every arrow is read`);
    assert.deepEqual(proofs.flatMap((proof) => faultsOf(proof).map((fault) => `${proof.path}: ${proof.name}: ${fault}`)), [], id);
  }
  // The gates below the table name their proofs in the same way.
  const gates = /^## 关键 gate[\s\S]*?(?=^## |$(?![\s\S]))/m.exec(text)[0];
  const [[, { proofs, arrows }]] = itemsOf(gates.replace(/^## 关键 gate/, "### G1 x"));
  assert.ok(proofs.length > 5 && proofs.length === arrows);
  assert.deepEqual(proofs.flatMap((proof) => faultsOf(proof).map((fault) => `${proof.path}: ${proof.name}: ${fault}`)), []);
  // The sum at the top is that of the sections.
  for (const [result, count] of Object.entries(counts)) assert.ok(text.includes(`| ${result} | ${count} |`), `${result}: ${count}`);
});

test("ST-605: the check of the table finds a test that is gone, renamed, skipped or passed over without a word", () => {
  const source = `import test from "node:test";
test("plain", () => {});
test("with \${no} hole", { timeout: 1 }, () => {});
test(\`from \${a} to \${b}\`, () => {});
test("off", { skip: "later" }, () => {});
test("off, too", { skip: true }, () => {});
test("not written", { todo: true }, () => {});
test.skip("away", () => {});
test("on some", { skip: process.platform === "win32" }, () => {});
test("finds out", (t) => { if (!disk) return t.skip("no disk"); });
solverTest("hard", async (t) => { await t.test("a part", () => {}); });
`;
  const file = "x.test.mjs";
  known.set(file, testsIn(file, source));
  const faults = (name, ...marks) => faultsOf({ path: file, name, marks });
  for (const name of ["plain", "with ${no} hole", "from here to there"]) assert.deepEqual(faults(name), [], name);
  for (const name of ["plai", "plain ", "Plain", "from to", "x from here to there"]) assert.deepEqual(faults(name), ["there is no such test"], name);
  for (const name of ["off", "off, too", "not written", "away"]) assert.deepEqual(faults(name), ["it is skipped"], name);
  for (const name of ["on some", "finds out"]) assert.deepEqual([faults(name), faults(name, SOMETIMES)], [[`${SOMETIMES}: true`], []], name);
  for (const name of ["hard", "a part"]) assert.deepEqual([faults(name), faults(name, SOLVER)], [[`${SOLVER}: true`], []], name);
  assert.deepEqual(faults("plain", SOLVER), [`${SOLVER}: false`]);
});
