// ST-602, O02: the processes that Pi Web starts for Studio, while the disk with the Studio, the temporary files and the server's own log is full. They begin, say what is wrong, and nobody has to start anything again once there is room.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, openSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { taskSetting } from "../packages/studio-core/test/support/tasks.mjs";
import { smallDisk } from "../packages/studio-core/test/support/disks.mjs";

test("ST-602, O02: Studio's processes begin on a full disk, say so, and work again when there is room", { timeout: 120_000 }, async (t) => {
  const disk = smallDisk(t, "server");
  if (!disk) return t.skip("no disk of its own here");
  const { studioRoot, projects, create } = await taskSetting(t, ["a"], { studioRoot: join(disk.path, "studio"), rootOf: (name) => join(disk.path, name) });
  await create({ title: "kept" });
  const log = join(disk.path, "server.log");
  const file = openSync(log, "a");
  const server = spawn(process.execPath, ["--no-warnings", fileURLToPath(new URL("./__fixtures__/studio-server.mjs", import.meta.url))], { env: { ...process.env, TMPDIR: disk.folder("tmp"), NODE_ENV: "test" }, stdio: ["ignore", file, file, "ipc"] });
  const exited = once(server, "exit");
  t.after(async () => { if (server.connected) server.send({ way: "end" }); await exited; });
  await once(server, "message");
  const ask = async (way, request) => {
    server.send({ way, request });
    const answer = await Promise.race([once(server, "message").then(([message]) => message), exited.then(([code]) => assert.fail(`the server has ended with ${code}: ${readFileSync(log, "utf8").slice(-500)}`))]);
    return answer;
  };
  const list = { action: "list", studioRoot, projectId: projects.a, root: join(disk.path, "a") };
  const damaged = join(disk.path, "damaged");
  mkdirSync(join(damaged, ".studio/local/projects"), { recursive: true });
  for (const [name, text] of [["studio.yaml", readFileSync(join(studioRoot, "studio.yaml"))], [".studio/local/projects/00000001.json", "{"]]) writeFileSync(join(damaged, name), text);

  const stick = disk.folder("stick");
  // Nothing of it has begun yet.
  disk.fill();
  for (let time = 0; time < 2; time += 1) {
    const { error } = await ask("tasks", list);
    assert.deepEqual([error?.code, error?.details], ["SOURCE_UNAVAILABLE", { reason: "storageFull" }], JSON.stringify(error));
  }
  // What goes into the server's log has no room there, and that is nobody's end.
  for (let time = 0; time < 3; time += 1) assert.equal((await ask("tasks", { ...list, studioRoot: damaged })).error.code, "INTEGRITY_FAILED");
  const { error } = await ask("context", { action: "view", studioRoot, projectId: projects.a, hostSessionId: "none", path: null, leaf: null, window: null, lock: [], exclude: [] });
  assert.notEqual(error?.code, "NOT_STUDIOS", error?.message);
  const { answer: { findings } } = await ask("job", { job: "doctor", studioRoot, solverPath: "/none", verify: true, home: "/h" });
  assert.deepEqual(findings.map(({ rule }) => rule), ["disk.full"], "and looking whether all is well needs no room");
  const backup = await ask("job", { job: "backup", studioRoot, to: stick });
  assert.deepEqual(backup.error.details, { reason: "storageFull" });
  assert.deepEqual(readdirSync(stick), []);

  disk.empty();
  assert.match(JSON.stringify((await ask("tasks", list)).answer), /"title":"kept"/);
  assert.deepEqual((await ask("job", { job: "doctor", studioRoot, solverPath: "/none", verify: true, home: "/h" })).answer.findings, []);
  assert.equal((await ask("job", { job: "backup", studioRoot, to: stick })).answer.kind, "backup");
  await ask("tasks", { ...list, studioRoot: damaged });
  assert.match(readFileSync(log, "utf8"), /INTEGRITY_FAILED/, "and the log goes on");
});
