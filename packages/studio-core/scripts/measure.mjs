// How long a person waits, and how much memory that takes, in a Studio as large
// as the specification names (section 29): 500 resources with 2,000 releases, a
// chat of 10,000 entries, and as many nodes of them, all in one. These are
// measurements of one machine, not a baseline: nothing fails when they change.
//
//   npm run measure
//
// Makes all of it in a new folder, which is gone afterwards. Needs the solver,
// some minutes, and about 1 GB. Each thing is done in a process of its own, the
// first time with nothing known, and then again in the same one.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statfsSync, writeFileSync } from "node:fs";
import { cpus, tmpdir, totalmem } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { header, reply, text, user } from "../../studio-adapter-pi/test/support/sessions.mjs";
import { piSessions } from "../../studio-adapter-pi/src/index.ts";
import { backupStudio, findBackups, restoreStudio } from "../src/backup/index.ts";
import { assignSession, planContext, readGraph, readNotes, readOutline, readRecorded, recordSession, searchSessions } from "../src/context/index.ts";
import { examineStudio } from "../src/doctor/index.ts";
import { createTask, listAttempts, listTasks } from "../src/execution/index.ts";
import { createId } from "../src/index.ts";
import { applyPlan, bindResource, previewApply } from "../src/project/index.ts";
import { storeDraft } from "../src/registry/content-store.ts";
import { addForeignRelease } from "../src/registry/import-release.ts";
import { approveSource, changeLifecycle, createProject, initStudio, openDiskStore, searchRegistry, validateDraft } from "../src/registry/index.ts";
import { processSolver } from "../src/resolver/index.ts";
import { withoutFlushes } from "../test/support/disk-steps.mjs";
import { seededRandom } from "../test/support/random.mjs";
import { solverPath } from "./solver-path.mjs";

const SIZE = { resources: 500, versions: ["1.0.0", "1.4.0", "2.0.0", "2.3.0"], bound: 12, entries: 10_000, tasks: 500, projects: 3 };
const TIMES = 5;

/** What is waited for: `times` when it cannot be done as often as the others. Each gets the Studio, and which time it is. */
const WORK = {
  "Open the library, right after something was published": { times: 3, before: ({ studioRoot, source, releases }, index) => changeLifecycle({ studioRoot, sourceId: source.sourceId, release: releases.at(-1 - index), state: "deprecated" }), work: ({ studioRoot, store, projects }) => searchRegistry({ studioRoot, store, projectId: projects[0] }) },
  "Open the library": { work: ({ studioRoot, store, projects }) => searchRegistry({ studioRoot, store, projectId: projects[0] }) },
  "Search the library for a word": { work: ({ studioRoot, store, projects }) => searchRegistry({ studioRoot, store, projectId: projects[0], text: "素材 7" }) },
  "Preview the changes of a project": { work: ({ options }) => previewApply(options(0)) },
  "Apply them": { times: SIZE.projects, async before({ options, plans }, index) { plans[index] = (await previewApply(options(index))).plan.digest; }, work: ({ options, plans }, index) => applyPlan({ ...options(index), planDigest: plans[index] }) },
  "Open the chat: its lines, a plan of the next request, and the notes": { async work({ chat }) {
    await recordSession({ ...chat, apply: true });
    const { branchId } = await readOutline(chat);
    await planContext({ ...chat, branchId, directives: [], budget: { window: 200_000 } });
    await readNotes({ ...chat, branchId });
  } },
  "A plan alone": { work: async ({ chat }) => planContext({ ...chat, branchId: await branchOf(chat), directives: [], budget: { window: 200_000 } }) },
  "The graph of the chat": { work: async ({ chat }) => readGraph({ ...chat, branchId: await branchOf(chat) }) },
  "Search the chat": { work: ({ chat: { studioRoot, projectId, host } }) => searchSessions({ studioRoot, projectId, host, query: "灯塔 77" }) },
  "The list of tasks": { work: ({ studioRoot, projects }) => Promise.all([listTasks({ studioRoot, projectId: projects[0] }), listAttempts({ studioRoot, projectId: projects[0] })]) },
  "Back up all of it": { times: 3, before: ({ place }, index) => { mkdirSync(join(place, `stick-${index}`)); }, work: ({ studioRoot, place }, index) => backupStudio({ studioRoot, to: join(place, `stick-${index}`) }) },
  "Put it back": { times: 3, work: async ({ place }, index) => restoreStudio({ backup: (await findBackups(join(place, `stick-${index}`)))[0].folder, to: join(place, `back-${index}`) }) },
  "Check it": { times: 3, work: ({ studioRoot, solver }) => examineStudio({ studioRoot, solver: { port: solver, build: [] } }) },
  "Check it, and read every file": { times: 3, work: ({ studioRoot, solver }) => examineStudio({ studioRoot, solver: { port: solver, build: [] }, verify: true }) },
};
const branchOf = async ({ studioRoot, projectId, sessionId }) => (await readRecorded({ studioRoot, projectId, sessionId })).branches[0].branchId;

/** All of it, faster than a person could: nothing is flushed, and the releases come in as those of another Studio do. */
async function build(place) {
  const atEnd = [];
  withoutFlushes({ after: (work) => atEnd.push(work) });
  const random = seededRandom(20261227);
  const studioRoot = join(place, "studio");
  await initStudio({ path: studioRoot, name: "Large" });
  const store = openDiskStore(studioRoot);
  const { source } = await approveSource({ studioRoot, sourceId: createId("source"), libraryId: createId("library"), allow: ["publish", "lifecycle"] });
  const { libraryId, sourceId } = source;
  const ids = Array.from({ length: SIZE.resources }, () => createId("resource"));
  const draft = join(place, "draft");
  const releases = [];
  const words = (count) => Array.from({ length: count }, () => random.pick(["灯塔", "码头", "scene", "light", "the", "规则", "node", "一格", "sound", "map"])).join(" ");
  for (const [index, resourceId] of ids.entries()) {
    for (const version of SIZE.versions) {
      const dependencies = Array.from({ length: random.below(4) }, () => index + 1 + random.below(40)).filter((other, at, all) => other < ids.length && all.indexOf(other) === at)
        .map((other) => ({ type: "required", target: { libraryId, resourceId: ids[other] }, range: random.pick(["*", "*", "^1.0.0", "^2.0.0", ">=1.4.0"]) }));
      rmSync(draft, { recursive: true, force: true });
      mkdirSync(join(draft, "references"), { recursive: true });
      writeFileSync(join(draft, "SKILL.md"), `---\nname: part-${index}\ndescription: x\n---\n# ${words(400)}\n`);
      for (const file of ["one", "two", "three"]) writeFileSync(join(draft, `references/${file}.md`), words(300 + random.below(1500)));
      writeFileSync(join(draft, "resource.yaml"), JSON.stringify({
        schemaVersion: 1, identity: { libraryId, resourceId, slug: `part-${index}` }, kind: "skill", version, metadata: { name: `素材 ${index}`, description: words(12), tags: [] }, entrypoints: { skill: "SKILL.md" }, dependencies, permissionsRequested: [], license: { status: "declared", expression: "MIT" },
      }));
      const report = await validateDraft(draft);
      assert.ok(report.ok, JSON.stringify(report.problems));
      const { manifest, revisionDigest } = report.draft;
      await storeDraft(store, draft, report.draft);
      const record = { schemaVersion: 1, releaseId: createId("release"), libraryId, resourceId, version, revisionDigest, sourceId, publishedAt: new Date().toISOString() };
      await addForeignRelease(studioRoot, { record, manifest, lifecycle: "published" });
      releases.push({ libraryId, resourceId, version });
    }
  }
  const projects = [];
  for (let number = 0; number < SIZE.projects; number += 1) {
    const root = join(place, `project-${number}`);
    mkdirSync(root);
    const { project: { projectId } } = await createProject({ studioRoot, root, name: `Project ${number}` });
    projects.push(projectId);
    for (let bound = 0; bound < SIZE.bound; bound += 1) await bindResource({ studioRoot, store, projectId, target: { libraryId, resourceId: ids[bound * 3] }, range: "*", apply: true });
  }
  const file = join(place, "chat.jsonl");
  writeFileSync(file, text([header({ cwd: join(place, "project-0") }), ...Array.from({ length: SIZE.entries }, (_, index) => (index % 2 ? reply : user)(`e${index}`, index ? `e${index - 1}` : null, `${words(20 + random.below(60))} ${index}`))]));
  const at = { studioRoot, host: piSessions, projectId: projects[0] };
  const { sessionId } = await assignSession({ ...at, path: file, apply: true });
  await recordSession({ studioRoot, host: piSessions, sessionId, apply: true });
  for (let index = 0; index < SIZE.tasks; index += 1) await createTask({ studioRoot, projectId: projects[0], by: "human", apply: true, task: { schemaVersion: 1, title: `Task ${index}`, objective: words(80), allowedChanges: ["src/"], criteria: [{ criterionId: "looks", kind: "manual", description: "x" }], limits: { attempts: 1, minutes: 10, tokens: 1000 } } });
  for (const work of atEnd) work();
  return { place, studioRoot, source, releases: releases.slice(-10), projects, sessionId };
}

const [mode, given, name] = process.argv.slice(2);
if (mode === "one") {
  const made = JSON.parse(readFileSync(given, "utf8"));
  const { studioRoot, projects, sessionId } = made;
  const store = openDiskStore(studioRoot);
  const solver = processSolver({ command: solverPath() });
  const about = { ...made, store, solver, plans: [], options: (index) => ({ studioRoot, store, projectId: projects[index], mode: { type: "install" }, solver }), chat: { studioRoot, projectId: projects[0], sessionId, host: piSessions, entryId: `e${SIZE.entries - 1}` } };
  const { work, before = () => {}, times = TIMES } = WORK[name];
  const found = [];
  let answer;
  for (let index = 0; index < times; index += 1) {
    await before(about, index);
    const start = performance.now();
    answer = await work(about, index);
    found.push(performance.now() - start);
  }
  console.log(JSON.stringify({ found, megabytes: process.resourceUsage().maxRSS / 1024, nodes: answer?.nodes?.length }));
  process.exit(0);
}

const place = realpathSync(mkdtempSync(join(tmpdir(), "studio-measure-")));
try {
  const begun = performance.now();
  const list = join(place, "made.json");
  writeFileSync(list, JSON.stringify(await build(place)));
  const { type } = statfsSync(place);
  console.log(`Node ${process.version}, ${process.platform} ${process.arch}, ${cpus().length} × ${cpus()[0].model.trim()}, ${Math.round(totalmem() / 2 ** 30)} GB; file system 0x${type.toString(16)}. ${SIZE.resources} resources, ${SIZE.resources * SIZE.versions.length} releases, a chat of ${SIZE.entries} entries, ${SIZE.tasks} tasks, ${SIZE.projects} projects; made in ${Math.round((performance.now() - begun) / 1000)} s.\n`);
  console.log("| | first, ms | again: p50, ms | p95, ms | times | peak memory, MB |\n|---|---|---|---|---|---|");
  for (const name of Object.keys(WORK)) {
    const { status, stdout, stderr } = spawnSync(process.execPath, ["--no-warnings", "--experimental-strip-types", fileURLToPath(import.meta.url), "one", list, name], { encoding: "utf8" });
    assert.equal(status, 0, `${name}: ${stderr}`);
    const { found: [first, ...again], megabytes, nodes } = JSON.parse(stdout);
    const sorted = again.sort((a, b) => a - b);
    // With so few the 95th is the slowest.
    const at = (part) => Math.round(sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * part) - 1)]);
    console.log(`| ${name}${nodes ? ` (${nodes} nodes)` : ""} | ${Math.round(first)} | ${at(0.5)} | ${at(0.95)} | ${again.length + 1} | ${Math.round(megabytes)} |`);
  }
} finally {
  spawnSync("chmod", ["-R", "u+w", place]);
  rmSync(place, { recursive: true, force: true, maxRetries: 5 });
}
