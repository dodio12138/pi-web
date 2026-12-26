// ST-405: what stands out in the work of an agent, by names and kinds alone.
import assert from "node:assert/strict";
import test from "node:test";
import { CHANGE_MARKS } from "../src/execution/index.ts";
import { markedChanges } from "../src/execution/change-rules.ts";

const side = (mode = "100644") => ({ mode, id: "x" });
const change = (path, more = {}) => ({ path, kind: "changed", before: side(), after: side(), added: 1, removed: 0, isScript: false, ...more });
const marksOf = (one, { prefix = "", allowedChanges = ["./"], criteria = [] } = {}) => markedChanges({ prefix, changes: [one] }, { allowedChanges, criteria })[0].marks;
const command = (run, more = {}) => ({ criterionId: "c", kind: "command", description: "d", run, timeoutSeconds: 1, ...more });

test("ST-405: whatever runs or decides without anybody looking stands out, and ordinary files do not", () => {
  const marked = {
    settings: ["package.json", "sub/tsconfig.json", ".github/workflows/x.yml", ".husky/pre-commit", ".pi/extensions/x.ts", ".gitattributes", ".gitmodules", "Makefile", "Dockerfile", "vite.config.ts", "conftest.py", "setup.py", "build.rs", "Cargo.toml", "project.godot", "icon.png.import", "app/build.gradle.kts", "requirements-dev.txt", "CMakeLists.txt", "yarn.lock"],
    instructions: ["AGENTS.md", "deep/CLAUDE.md", "skills/x/SKILL.md", "GEMINI.md"],
  };
  for (const [mark, paths] of Object.entries(marked)) for (const path of paths) assert.ok(marksOf(change(path)).includes(mark), path);
  for (const path of ["src/dig.gd", "README.md", "docs/system-design.md", "src/profile.ts", "art/hero.png", "src/attest.ts", "src/contest/x.ts", "src/latest.ts"]) assert.deepEqual(marksOf(change(path, { removed: 5 })), [], path);
  assert.deepEqual(marksOf(change("run", { after: side("100755") })), ["program"]);
  assert.deepEqual(marksOf(change("run", { isScript: true })), ["program"]);
  assert.deepEqual(marksOf(change("run", { kind: "deleted", after: null, before: side("100755") })), []);
  assert.deepEqual([marksOf(change("l", { after: side("120000") })), marksOf(change("m", { after: side("160000") })), marksOf(change("m", { kind: "deleted", before: side("160000"), after: null }))], [["link"], ["module"], ["module"]]);
});

test("ST-405: a test that is gone or has fewer lines stands out, and one that only grew does not", () => {
  for (const path of ["test/a.mjs", "src/a.test.ts", "src/a_test.go", "tests/x/y.py", "spec/a.rb", "src/DigTests.cs", "src/__tests__/a.js", "test/fixtures/a.txt"]) {
    assert.deepEqual(marksOf(change(path, { kind: "deleted", after: null, removed: 9 })), ["testGone"], path);
    assert.deepEqual(marksOf(change(path, { removed: 1 })), ["testLess"], path);
    assert.deepEqual(marksOf(change(path, { removed: null, added: null })), ["testLess"], `${path}, which nobody can count`);
    assert.deepEqual([marksOf(change(path)), marksOf(change(path, { kind: "added", before: null }))], [[], []], path);
  }
});

test("ST-405: what a check names stands out, however it names it, and what the task does not allow comes first", () => {
  const names = (run, path, more) => marksOf(change(path), { criteria: [command(run, more)] }).includes("check");
  for (const [run, path, more] of [[["sh", "src/run.sh"], "src/run.sh"], [["sh", "-c", "cd x && ./src/run.sh;echo"], "src/run.sh"], [["node", "--import=./hooks/a.mjs", "x"], "hooks/a.mjs"], [["pytest", "checks/"], "checks/deep/a.py"], [["sh", "../run.sh"], "run.sh", { directory: "game" }], [["sh", "run.sh"], "game/run.sh", { directory: "game" }]]) assert.ok(names(run, path, more), run.join(" "));
  for (const [run, path, more] of [[["npm", "test", "."], "src/a.ts"], [["sh", "/src/run.sh"], "src/run.sh"], [["sh", "run.sh"], "run.sh", { directory: "game" }], [["sh", "src/run"], "src/run.sh"]]) assert.ok(!names(run, path, more), run.join(" "));

  const task = { allowedChanges: ["src/", "a.txt"], criteria: [command(["sh", "src/run.sh"])] };
  const result = { prefix: "game/", changes: ["game/src/z.gd", "game/src/run.sh", "game/b.txt", "game/a.txt", "other/src/x", "game/src/.env", "game/src/.git", "game/.studio/x"].map((path) => change(path)) };
  assert.deepEqual(markedChanges(result, task).map(({ path, marks }) => `${path} ${marks[0] ?? "-"}`), ["game/.studio/x outside", "game/b.txt outside", "game/src/.env outside", "game/src/.git outside", "other/src/x outside", "game/src/run.sh check", "game/a.txt -", "game/src/z.gd -"]);
  assert.equal(CHANGE_MARKS[0], "outside");
});
