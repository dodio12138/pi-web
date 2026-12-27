// ST-504, M5-ADR-0074: the passage that a task was written from. It stands beside the first revision, in the database as it was before.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createTask, taskFileOf } from "../src/execution/index.ts";
import { executionDatabase } from "../src/execution/database.ts";
import { MARK, task, taskSetting } from "./support/tasks.mjs";

const ORIGIN = { sessionId: `chat-${MARK}`, entryId: "e1" };

test("ST-504, T01: where a task is from stays with it through every revision and backup, and goes with it", async (t) => {
  const s = await taskSetting(t, ["a"]);
  const make = (origin, more) => createTask({ studioRoot: s.studioRoot, projectId: s.projects.a, by: "human", task: task(more), apply: true, ...(origin === undefined ? {} : { origin }) });
  const { taskId } = await make(ORIGIN);
  const plain = await make(undefined, { title: "plain" });
  assert.deepEqual([(await s.read(taskId)).origin, (await s.read(plain.taskId)).origin, (await s.read(taskId)).sessions], [ORIGIN, null, []]);
  // It is no word of the task: not in what is agreed to, not in the file, and no reason for another revision.
  const { content, revisions } = await s.read(taskId);
  assert.ok(![content, ...revisions.map((one) => one.content)].some((one) => "origin" in one) && !taskFileOf(content).includes("origin"));
  assert.equal((await s.revise(taskId, 1)).status, "unchanged");
  assert.equal((await s.revise(taskId, 1, { title: "other" })).revision, 2);
  assert.deepEqual((await s.read(taskId)).origin, ORIGIN);
  const before = await s.backup();
  for (const [origin, name] of [[{ sessionId: "", entryId: null }, "sessionId"], [{ sessionId: "a b", entryId: null }, "sessionId"], [{ sessionId: "a", entryId: "x".repeat(129) }, "entryId"], [{ sessionId: 1, entryId: null }, "sessionId"]]) {
    await assert.rejects(make(origin), ({ code, details }) => code === "INVALID_SCHEMA" && details.issues[0].pointer === `/origin/${name}`);
  }
  assert.deepEqual((await s.read((await make({ sessionId: "a", entryId: null, more: "x" })).taskId)).origin, { sessionId: "a", entryId: null }, "nothing else is kept");
  await s.erase(plain.taskId);
  await s.erase(taskId, 2);
  assert.ok(!readFileSync(s.database).includes(ORIGIN.sessionId));
  await s.restore(before);
  await assert.rejects(s.read(taskId), { code: "NOT_FOUND_OR_DENIED" });
});

test("ST-504: the database has the version that it had, so nobody has to upgrade", async (t) => {
  const s = await taskSetting(t, ["a"]);
  await s.create();
  const db = new DatabaseSync(s.database, { readOnly: true });
  t.after(() => db.close());
  assert.deepEqual([db.prepare("PRAGMA user_version").get().user_version, executionDatabase.migrations.length], [7, 7]);
  assert.ok(!db.prepare("SELECT content FROM task_revisions").get().content.includes("origin"), "one without it is written as before");
});
