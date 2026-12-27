// ST-401: the file of a task: what is refused and where, what comes back, and that no error repeats it.
import assert from "node:assert/strict";
import { symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { StudioError, createId, decodeYaml, parseYamlDocument } from "../src/index.ts";
import { readTaskFile, taskFileOf } from "../src/execution/index.ts";
import { taskContent } from "../src/execution/task-content.ts";
import { assertCode, assertCodeAsync } from "./helpers.mjs";
import { temporaryDirectory } from "./support/databases.mjs";
import { SEED, seededRandom } from "./support/random.mjs";
import { MARK, criterion, requires, task } from "./support/tasks.mjs";

const issuesOf = (value) => assertCode(() => taskContent(value), "INVALID_SCHEMA").details.issues.map(({ pointer, rule }) => `${pointer} ${rule}`);

test("ST-401: a command is a list with a limit, in a directory of the project, and nothing a shell would have to read", () => {
  const of = (more) => issuesOf(task({ criteria: [criterion(more)] }));
  assert.deepEqual(of({ run: "npm test" }), ["/criteria/0/run schema.type"]);
  assert.deepEqual(of({ run: [] }), ["/criteria/0/run schema.minItems"]);
  assert.deepEqual(of({ run: ["", "x"] }), ["/criteria/0/run command.noProgram"]);
  assert.deepEqual(of({ run: ["a\0b"] }), ["/criteria/0/run/0 text.nul"]);
  // As long as a command of an agent may be, quotes and all.
  const long = (letters) => ["x", "é".repeat(letters / 2)];
  assert.deepEqual([of({ run: long(16_384 - 4 + 2) }), taskContent(task({ criteria: [criterion({ run: long(16_384 - 4) })] })).criteria.length], [["/criteria/0/run command.tooLong"], 1]);
  assert.deepEqual(of({ timeoutSeconds: undefined }), ["/criteria/0 criterion.fieldsDoNotFitKind"]);
  for (const timeoutSeconds of [0, -1, 1.5, 86_401, "60"]) assert.match(of({ timeoutSeconds })[0], /^\/criteria\/0\/timeoutSeconds /);
  for (const directory of ["..", "a/../b", "/tmp", "~/../x", "a\\b", ".", "", "C:/x", "a//b", "a/"]) assert.ok(of({ directory }).some((issue) => /^\/criteria\/0\/directory (path\.unsafe|schema\.\w+)$/.test(issue)), directory);
  for (const directory of [".git", "a/.GIT/hooks", ".studio/db", "x/.ssh"]) assert.deepEqual(of({ directory }), ["/criteria/0/directory path.notForTasks"]);
  const kept = ["sh", "-c", "echo \"$HOME\" | cat; rm x", "", " ", "\n"];
  assert.deepEqual(taskContent(task({ criteria: [criterion({ run: kept })] })).criteria[0].run, kept, "each argument as it is");

  assert.deepEqual(of({ kind: "file" }), ["/criteria/0 criterion.fieldsDoNotFitKind"]);
  for (const bad of [{ kind: "file" }, { kind: "manual", path: "a" }, { kind: "manual", timeoutSeconds: 1 }, { kind: "file", path: "a", directory: "b" }]) {
    assert.deepEqual(issuesOf(task({ criteria: [{ criterionId: "x", description: "d", ...bad }] })), ["/criteria/0 criterion.fieldsDoNotFitKind"]);
  }
  assert.ok(of({ kind: "metric" }).every((issue) => issue.startsWith("/criteria/0/kind ")));
  assert.deepEqual(issuesOf(task({ criteria: [criterion(), criterion()] })), ["/criteria criterion.duplicateId"]);
});

test("ST-401: only safe places in the project can be changed or needed, and no wildcard passes for a name", () => {
  for (const path of ["/", ".", "..", "../x/", "src/*.ts", "**", "/etc/", "a/../../b", "src//", "a\\", "./src/", "con", "x\u202ey", "e\u0301"]) assert.deepEqual(issuesOf(task({ allowedChanges: ["ok", path] })), ["/allowedChanges/1 path.unsafe"], path);
  for (const path of [".git/", ".GIT/config", "a/.git/", ".studio/", ".env", "conf/.env.local", "id_rsa", "keys/a.p12", ".SSH/"]) {
    assert.deepEqual(issuesOf(task({ allowedChanges: [path] })), ["/allowedChanges/0 path.notForTasks"], path);
    if (!path.endsWith("/")) assert.deepEqual(issuesOf(task({ inputs: [path] })), ["/inputs/0 path.notForTasks"], path);
  }
  for (const pair of [["src/", "src/"], ["src/", "SRC"], ["é", "É"]]) assert.deepEqual(issuesOf(task({ allowedChanges: pair })), ["/allowedChanges path.duplicate"]);
  assert.ok(issuesOf(task({ inputs: ["src/"] })).every((issue) => issue.startsWith("/inputs/0 ")), "an input is a file");
  assert.deepEqual(taskContent(task({ allowedChanges: ["src/", "./", "a.md", ".env.example", ".gitignore"] })).allowedChanges, ["./", ".env.example", ".gitignore", "a.md", "src/"]);
});

test("ST-401: dependencies, limits and words that are not right are refused where they stand", () => {
  const id = createId("task");
  assert.deepEqual(issuesOf(task({ dependencies: [{ taskId: id, type: "consumes" }] })), ["/dependencies/0 dependency.artifactKind"]);
  assert.deepEqual(issuesOf(task({ dependencies: [{ taskId: id, type: "requires", artifactKind: "patch" }] })), ["/dependencies/0 dependency.artifactKind"]);
  assert.deepEqual(issuesOf(task({ dependencies: requires(id, id) })), ["/dependencies dependency.duplicate"]);
  assert.match(issuesOf(task({ dependencies: requires(createId("project")) }))[0], /^\/dependencies\/0\/taskId /);
  assert.equal(taskContent(task({ dependencies: [...requires(id), { taskId: id, type: "consumes", artifactKind: "patch" }] })).dependencies.length, 2);
  for (const limits of [{}, { attempts: 1, minutes: 1 }, { attempts: 0, minutes: 1, tokens: 1 }, { attempts: 1, minutes: 1, tokens: 1e15 }, null]) assert.ok(issuesOf(task({ limits })).every((issue) => issue.startsWith("/limits")));
  for (const [field, value] of [["title", " "], ["title", ""], ["title", "x".repeat(300)], ["objective", "\n\t"], ["objective", "a\0"], ["objective", "x".repeat(70_000)], ["priority", "urgent"]]) assert.ok(issuesOf(task({ [field]: value })).every((issue) => issue.startsWith(`/${field} `)), field);
  assertCode(() => taskContent({ ...task(), schemaVersion: 2 }), "UNSUPPORTED_VERSION");
  for (const junk of [null, 1, "x", [], undefined, () => {}]) assertCode(() => taskContent(junk), "INVALID_SCHEMA");
});

test("ST-401, RT04: no error repeats what the file says, not even a line that lost its indent", async (t) => {
  const directory = temporaryDirectory(t);
  const path = join(directory, "task.yaml");
  const good = taskFileOf(taskContent(task()));
  assert.match(good, new RegExp(MARK));
  const texts = [
    `${good}${MARK} is the password: x\n`, `${good}${MARK} a: 1\n${MARK} a: 2\n`, `${MARK}: [`, `? {${MARK}: 1}\n: 2`, good.replace("npm", `*${MARK}`), good.replace("npm", `!${MARK} x`), good.replaceAll("command", MARK),
    good.replace("src/", `../${MARK}`), good.replace("src/", `.git/${MARK}`), good.replace("tests", `${MARK} X`), good.replace("60", `"${MARK}"`), JSON.stringify({ [MARK]: { [`${MARK} b`]: 1 }, "a/b ~x": 2 }), `"${MARK}`, MARK,
  ];
  for (const text of texts) {
    writeFileSync(path, text);
    const error = await assertCodeAsync(readTaskFile(path), "INVALID_SCHEMA");
    // A key that looks like a field's name is shown, so that a typing error can be found.
    assert.doesNotMatch(JSON.stringify(error).replaceAll(`/${MARK}`, ""), new RegExp(`${MARK}|password|studio-storage`), text);
    assert.equal(error.details.documentType, "Task");
  }
  writeFileSync(path, `${good}criterias: []\n`);
  assert.deepEqual((await assertCodeAsync(readTaskFile(path), "INVALID_SCHEMA")).details.issues, [{ pointer: "/criterias", rule: "schema.unknownField" }]);
  symlinkSync(path, join(directory, "link.yaml"));
  await assertCodeAsync(readTaskFile(join(directory, "link.yaml")), "PERMISSION_DENIED");
  for (const name of ["none.yaml", "none/task.yaml", ""]) {
    const error = await readTaskFile(join(directory, name)).then(() => assert.fail(name), (reason) => reason);
    assert.ok(error instanceof StudioError && !JSON.stringify(error).includes(directory), name);
  }
});

test("ST-401: the file that show prints reads back as the same task, whatever its text holds", () => {
  const { below, pick } = seededRandom();
  const pieces = ["no", "~", "012", "1:30", "2026-01-01", ": ", " #", "- ", "\n", "\n\n", " ", "\t", "'", "\"", "\\", "\\u202e", "\u202e", "\u200d", "👩‍🚀", "挖", "é", "|", ">", "{", "%", "&a", "*a", "!!x", "\r", "\u2028", "\ufeff", "\u0085", "null", "e\u0301", "---", "...", "\u001b[31m"];
  const text = () => `x${Array.from({ length: below(7) }, () => pick(pieces)).join("")}`.slice(0, 200);
  const any = () => (below(3) === 0 ? pick(pieces.filter((piece) => piece.trim() !== "")) : text());
  let yaml = 0;
  for (let round = 0; round < 1500; round += 1) {
    const content = taskContent(task({ title: any(), objective: `${any()}${pick(["", "\n", "\n\n", " "])}`, criteria: [criterion({ description: any(), run: [any(), text(), "", pick(pieces)] })], ...(below(2) ? { limits: undefined } : {}) }));
    const file = taskFileOf(content);
    if (!file.startsWith("{")) yaml += 1;
    assert.deepEqual(taskContent(parseYamlDocument("Task", file)), content, `round ${round}, seed ${SEED}`);
    // Without the last line's end, as the command line prints it.
    assert.deepEqual(taskContent(decodeYaml(file.trimEnd())), content);
  }
  assert.ok(yaml > 100 && yaml < 1500);
});
