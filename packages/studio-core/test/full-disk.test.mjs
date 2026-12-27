// ST-602, O02: a disk that is really full, read-only or gone, before and in the middle of everything that writes. Each piece of work is tried with a little more room each time until it gets through, so it stops at every place where it asks for room, however fast the machine is. After each time the reason is said, nothing that was there is lost or half, and the Studio is sound; and with room the same request ends well.
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createId } from "../src/index.ts";
import { publishBundle, tryBundle } from "../src/project/index.ts";
import { draftDirectory } from "./support/drafts.mjs";
import { LARGE, command, more, port, setting, tryEach } from "./support/full-disks.mjs";
import { LIMITS } from "./support/workflows.mjs";

const WORK = {
  "publishing files": { on: "studio", prepare: ({ t, library: { libraryId } }) => draftDirectory(t, { files: { "SKILL.md": "# Large\n", ...LARGE }, manifest: { identity: { libraryId, resourceId: createId("resource"), slug: "large" } } }), work: ({ at, library }, draft) => command("resource", "publish", draft, "--source", library.sourceId, ...at) },
  "files of a project into the library": { on: "studio", prepare: () => ["resource", "keep", "src", "--kind", "asset", "--entry", "a.txt", "--description", "d", "--version", "1.0.0"], async work({ at, projectId }, words) {
    const { digest } = await command(...words, "--project", projectId, ...at, "--json");
    return command(...words, "--project", projectId, "--digest", digest, "--apply", ...at);
  } },
  "a workflow into the library": { on: "studio", prepare: (s) => s.create({ title: "in a workflow", objective: "long ".repeat(4000), ...more }), async work({ at, projectId }, task) {
    const words = ["workflow", "keep", task, "--project", projectId, "--new", "--name", "Flow", "--description", "d"];
    const { digest, look } = await command(...words, ...at, "--json");
    return command(...words, "--digest", digest ?? look.digest, "--apply", ...at);
  } },
  "a bundle": { on: "studio", async prepare({ library, studioRoot, store, projectId }) {
    const part = await library.publish("knowledge", { slug: "part" });
    const options = { studioRoot, store, projectId, solver: port, bundle: null, selected: [{ target: { libraryId: part.libraryId, resourceId: part.resourceId } }] };
    return { options, trial: await tryBundle(options), resourceId: createId("resource") };
  }, work: (_, { options, trial, resourceId }) => publishBundle({ ...options, resourceId, words: { name: "Bundle", description: "d", version: "1.0.0" }, parts: trial.parts.map(({ resource, range }) => ({ resource, range })) }) },
  "making the index": { on: "studio", work: ({ at }) => command("registry", "rebuild", ...at) },
  "a source": { on: "studio", work: ({ at }) => command("source", "approve", "new", "--allow", "publish", ...at) },
  "a task": { on: "studio", work: (s) => s.create({ title: "written", objective: "long ".repeat(8000), ...more }) },
  "another version of a task": { on: "studio", prepare: (s) => s.create({ title: "to change", ...more }), work: (s, task) => s.revise(task, 1, { title: "changed", objective: "long ".repeat(8000), ...more }) },
  "deleting a task": { on: "studio", prepare: (s) => s.create({ title: "to go", ...more }), work: (s, task) => s.erase(task), writes: true, mayFind: ["database.behind tasks"] },
  "claiming, with no room for the records": { on: "studio", prepare: (s) => s.ready({ title: "claimed", ...more }), async work(s, task) { s.done = await s.claim(task); return s.done; }, after: (s) => s.leave(s.done), writes: true },
  "collecting a result, with no room for the record": { on: "studio", prepare: (s) => s.madeAt("collected"), work: (s, { attemptId }) => s.collect(attemptId) },
  "a check": { on: "studio", async prepare(s) {
    const task = await s.ready({ title: "checked", limits: LIMITS, criteria: [{ criterionId: "says", kind: "command", description: "d", timeoutSeconds: 60, run: [process.execPath, "-e", "console.log('said '.repeat(9000))"] }] });
    const { attemptId } = await s.worked(task, { "src/new.txt": "new" });
    return { attemptId, digest: (await s.collect(attemptId)).result.digest };
  }, work: (s, { attemptId, digest }) => s.check(attemptId, digest), writes: true },
  "accepting": { on: "studio", async prepare(s) {
    const { attemptId } = await s.madeAt("accepted");
    const { result: { digest } } = await s.collect(attemptId);
    await s.judge(attemptId, digest, "look");
    return { attemptId, digest };
  }, work: (s, { attemptId, digest }) => s.accept(attemptId, digest) },
  "upgrading the database": { on: "studio", prepare({ database, studioDisk }) {
    const db = new DatabaseSync(database);
    db.exec("DROP TABLE requests; DELETE FROM studio_migrations WHERE version = 7; PRAGMA user_version = 6");
    db.close();
    return studioDisk.folder("before-upgrades");
  }, work: ({ at }, to) => command("task", "upgrade", "--to", to, "--apply", ...at), finds: ["database.older tasks"] },
};

test("ST-602, O02: a full disk of the Studio costs nothing but what was being done", { timeout: 240_000 }, async (t) => {
  const s = await setting(t);
  if (!s) return t.skip("no disk of its own here");
  await tryEach(t, s, WORK);
});
