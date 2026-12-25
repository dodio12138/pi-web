// ST-202: `studio resolve --preview`, from project.yaml, its lock and the catalog on a real disk (M2-ADR-0029). What is the best solution is proved in resolver.test.mjs.
import assert from "node:assert/strict";
import { chmodSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { dump } from "js-yaml";
import { canonicalize, createId, lockDigest, parseYamlDocument } from "../src/index.ts";
import { bindResource, previewResolution } from "../src/project/index.ts";
import { grantRead, readReleaseLog, revokeGrant } from "../src/registry/index.ts";
import { lockOf } from "./support/catalogs.mjs";
import { studio } from "./support/cli.mjs";
import { objectPath } from "./support/disk-stores.mjs";
import { stateOf } from "./support/drafts.mjs";
import { projectSetting } from "./support/projects.mjs";
import { solverTest } from "./support/solver.mjs";

const LAST = "Preview only: nothing was written.\n";
/** A preview without what it says about files, which is in project-apply.test.mjs. */
const aboutLock = (text) => text.replace(/^(Changes to files of the project:|No file of the project changes\.|The project is as its lock says\.)\n[^]*(?=Preview only)/m, "");
const keyOf = ({ libraryId, resourceId }) => `${libraryId}/${resourceId}`;
const requires = ({ libraryId, resourceId }, type = "required") => [{ target: { libraryId, resourceId }, range: "^1.0.0", type }];

/** projectSetting() with its projects on the command line. No preview may change a file, whatever it says. */
async function setting(t, names) {
  const made = await projectSetting(t, names);
  const { place, studioRoot, store, projects } = made;
  const bind = (project, { libraryId, resourceId }, more) => bindResource({ studioRoot, store, projectId: projects[project], target: { libraryId, resourceId }, apply: true, ...more });
  const resolve = async (project, args = [], code = 0) => {
    const before = stateOf(place);
    const answer = await studio(["resolve", projects[project], "--preview", "--studio", studioRoot, ...args], code);
    assert.deepEqual(stateOf(place), before);
    return answer;
  };
  /** Puts a lock where `apply` does, but without the files. */
  const writeLock = (project, lock) => writeFileSync(join(place, project, "project.lock.yaml"), dump(lock));
  return {
    ...made, bind, resolve, writeLock,
    manifestOf: (project) => parseYamlDocument("ProjectManifest", readFileSync(join(place, project, "project.yaml"))),
    /** Resolves, and locks what came out. */
    async lock(project, args = []) {
      const { result } = await resolve(project, [...args, "--json"]);
      writeLock(project, result.lock);
      return result.lock;
    },
    /** As after a release's manifest was lost. */
    async damage(release) {
      const { entries } = await readReleaseLog(studioRoot, release);
      const { record } = entries.find((entry) => entry.record.version === release.version);
      rmSync(objectPath(studioRoot, { kind: "manifest", digest: record.revisionDigest }));
    },
  };
}
/** Lines whose order follows from random IDs. */
const sorted = (text) => text.split("\n").sort();
const { STUDIO_SOLVER_PATH: GIVEN } = process.env;
const solveWith = (t, path) => {
  process.env.STUDIO_SOLVER_PATH = path;
  t.after(() => { if (GIVEN === undefined) delete process.env.STUDIO_SOLVER_PATH; else process.env.STUDIO_SOLVER_PATH = GIVEN; });
};

solverTest("ST-202: a dependency comes along, and everything unusual about a release is said", async (t) => {
  const { projects, studioRoot, store, add, set, bind, resolve, lock, writeLock, manifestOf } = await setting(t, ["a"]);
  const notes = await add("a", { slug: "boss-notes" });
  const guide = await add("shared", { slug: "boss-guide", dependencies: requires(notes), permissionsRequested: ["project.read", "git.push"], license: { status: "unknown" } });
  assert.equal(aboutLock(await resolve("a")), `No release changes. The lock would only be brought up to date with project.yaml.\nThe project uses: none\n${LAST}`);
  assert.equal((await bind("a", guide)).binding.range, "^1.0.0");
  assert.deepEqual(sorted(aboutLock(await resolve("a"))), sorted([
    "Changes to the lock:", "  added       boss-guide 1.0.0  (direct)", "  added       boss-notes 1.0.0  (as a dependency)",
    "The project uses:", "  boss-guide 1.0.0  unknown license; asks for git.push, project.read", "  boss-notes 1.0.0", LAST,
  ].join("\n")));

  const json = await resolve("a", ["--json"]);
  const { result, slugs, problems, ok } = json;
  assert.deepEqual([ok, slugs, problems, result.status, result.inputs.baseLock], [true, { [keyOf(notes)]: "boss-notes", [keyOf(guide)]: "boss-guide" }, [], "resolved", null]);
  assert.deepEqual(await resolve("a", ["--json"]), json, "the same files, the same answer");
  writeLock("a", result.lock);
  await set("a", notes, "deprecated");
  const again = await resolve("a", ["--json"]);
  assert.deepEqual([again.result.lock, again.result.inputs.baseLock, again.result.changes], [result.lock, lockDigest(result.lock), []]);
  assert.match(await resolve("a"), /^The lock stays as it is\.\nThe project uses:\n[^]* {2}boss-notes 1\.0\.0 \(deprecated\)\n/);
  assert.match(await resolve("a", ["--mode", "frozen"]), /^The lock stays as it is\.\n[^]* \(deprecated\)\n/);

  // Another range that means the same release changes the lock, though no release.
  await bind("a", guide, { range: "1.x" });
  assert.match(await resolve("a"), /^No release changes\. The lock would only be brought up to date with project\.yaml\.\n/);
  assert.equal((await resolve("a", ["--mode", "frozen", "--json"], 1)).result.error.code, "PLAN_STALE");
  await lock("a");

  // What is worth a note, in words. Two resources of one name are told apart by their IDs.
  const plain = await add("shared", { slug: "same", dependencies: requires(notes, "optional") });
  await add("shared", { resourceId: plain.resourceId, version: "2.0.0", slug: "same" });
  const twin = await add("shared", { slug: "same" });
  await bind("a", plain, { range: "^1.0.0", features: ["speed"], isPinned: true });
  await bind("a", twin);
  await lock("a");
  const [first, second] = [plain, twin].map((release) => `same (${keyOf(release)})`);
  const noted = await resolve("a");
  for (const line of [`${first} 1.0.0 has no feature speed, which the project switches on.`, `${first} 1.0.0 has an optional dependency that no feature switches on, so it is never installed.`]) assert.ok(noted.includes(`\n  ${line}\n`), noted);
  await bind("a", plain, { range: "^2.0.0" });
  await set("a", notes, "revoked");
  await add("a", { resourceId: notes.resourceId, version: "1.1.0", slug: "boss-notes" });
  const { bindingId } = manifestOf("a").bindings.find(({ target }) => target.resourceId === plain.resourceId);
  const changed = await resolve("a");
  for (const line of [
    `upgraded    ${first} 1.0.0 → 2.0.0  (direct)`, "upgraded    boss-notes 1.0.0 → 1.1.0  (as a dependency)", `${second} 1.0.0`,
    `${bindingId} was pinned to ${first} 1.0.0, but asks for something else now, so it was chosen again.`, "boss-notes 1.0.0 was locked but cannot be used any more (revoked), so another release was chosen.",
  ]) assert.ok(changed.includes(`\n  ${line}\n`), `${line}\n${changed}`);

  const stopped = await previewResolution({ studioRoot, store, projectId: projects.a, mode: { type: "install" }, solver: { solve: () => assert.fail("already stopped") }, signal: AbortSignal.abort() });
  assert.deepEqual([stopped.result.error.code, stopped.releases], ["CANCELLED", []]);
});

solverTest("S03: A and B lock different versions, and updating A shows its change and leaves B and both directories alone", async (t) => {
  const { add, bind, resolve, lock } = await setting(t, ["a", "b"]);
  const one = await add("shared", { slug: "engine", version: "1.0.0" });
  await add("shared", { slug: "engine", resourceId: one.resourceId, version: "2.0.0" });
  const other = await add("shared", { slug: "other" });
  await bind("a", one, { range: "^1.0.0" });
  await bind("a", other);
  await bind("b", one);
  const locks = { a: await lock("a"), b: await lock("b") };
  const versionIn = (from, { resourceId }) => from.instances.find((instance) => instance.resourceId === resourceId).version;
  assert.deepEqual([versionIn(locks.a, one), versionIn(locks.b, one)], ["1.0.0", "2.0.0"]);

  await add("shared", { slug: "engine", resourceId: one.resourceId, version: "1.1.0" });
  await add("shared", { slug: "other", resourceId: other.resourceId, version: "1.1.0" });
  assert.deepEqual((await resolve("a", ["--json"])).result.changes, [], "install keeps what is locked");
  const update = ["--mode", "update", "--target", keyOf(one)];
  assert.match(await resolve("a", update), /^Changes to the lock:\n {2}upgraded {4}engine 1\.0\.0 → 1\.1\.0 {2}\(direct\)\nThe project uses:\n/);
  assert.equal((await resolve("a", ["--mode", "update-all", "--json"])).result.changes.length, 2);
  assert.equal((await resolve("a", [...update, "--target", keyOf(other), "--target", keyOf(one), "--json"])).result.changes.length, 2);
  locks.a = await lock("a", update);
  assert.deepEqual([versionIn(locks.a, one), versionIn(locks.a, other)], ["1.1.0", "1.0.0"]);
  for (const mode of ["install", "update-all", "frozen"]) assert.equal(canonicalize((await resolve("b", ["--mode", mode, "--json"])).result.lock), canonicalize(locks.b), mode);

  const unbound = await resolve("b", ["--mode", "update", "--target", keyOf(other)], 1);
  assert.equal(unbound, "PLAN_INVALID: Only what project.yaml binds can be updated on its own.\n  /mode/targets/0 update.notBound\n");
});

solverTest("S04: no common version is certain, and says why; a library that cannot be read, a stop and a broken solver are open questions", async (t) => {
  const { place, add, bind, resolve, damage, manifestOf } = await setting(t, ["a"]);
  const base = await add("shared", { slug: "base", version: "1.0.0" });
  await add("shared", { slug: "base", resourceId: base.resourceId, version: "2.0.0" });
  const tool = await add("shared", { slug: "tool", dependencies: requires(base) });
  await bind("a", base, { range: "^2.0.0" });
  await bind("a", tool);
  const [forBase, forTool] = manifestOf("a").bindings.map(({ bindingId }) => bindingId);
  assert.deepEqual(sorted(await resolve("a", [], 1)), sorted([
    "UNSATISFIABLE: No solution satisfies all constraints.", `  The project needs base ^2.0.0 (${forBase}), which matches 2.0.0.`, `  The project needs tool ^1.0.0 (${forTool}), which matches 1.0.0.`,
    "  tool 1.0.0 needs base ^1.0.0, which matches 1.0.0.", LAST,
  ].join("\n")));
  assert.equal((await resolve("a", ["--json"], 1)).result.explanation.minimal, true);

  const fake = join(place, "fake.cjs");
  const answers = { CANCELLED: "process.stdout.write(JSON.stringify({ protocol: 1, solver: 'fake', steps: 1, solves: 1, status: 'stopped' }))", UNKNOWN: "process.exit(1)" };
  for (const [code, body] of Object.entries(answers)) {
    writeFileSync(fake, `#!${process.execPath}\n${body}\n`);
    chmodSync(fake, 0o755);
    solveWith(t, fake);
    assert.ok((await resolve("a", [], 3)).startsWith(`${code}: `), code);
  }
  await damage(tool);
  assert.equal(await resolve("a", [], 3), [
    "SOURCE_INCOMPLETE: The source was not read completely, so no conclusion can be drawn.", "Needed, but unknown, closed to this project or not completely readable:", `  ${tool.libraryId}`,
    "What could not be read:", `  ${keyOf(tool)}@1.0.0  SOURCE_UNAVAILABLE: The source or its content is not available.`, LAST,
  ].join("\n"));
});

solverTest("S06: after a revocation frozen fails and changes nothing, and a pinned binding is not moved", async (t) => {
  const { add, set, bind, resolve, lock, damage } = await setting(t, ["a"]);
  const release = await add("shared", { slug: "help" });
  await add("shared", { slug: "help", resourceId: release.resourceId, version: "1.1.0" });
  const beside = await add("shared", { slug: "beside" });
  await bind("a", release, { range: "1.0.0" });
  await lock("a");
  await bind("a", release, { range: "^1.0.0", isPinned: true });
  await lock("a");
  const target = ["--target", keyOf(release)];
  // Pinned: neither all at once nor this one alone.
  assert.deepEqual((await resolve("a", ["--mode", "update-all", "--json"])).result.changes, []);
  assert.match(await resolve("a", ["--mode", "update", ...target], 1), /^PLAN_INVALID: .*\n {2}\/mode\/bindings\/0 update\.pinnedBinding\n/);

  // Something else that is damaged does not stop what is locked.
  await damage(beside);
  assert.match(await resolve("a", ["--mode", "frozen"]), new RegExp(`^The lock stays as it is\\.\nThe project uses:\n  help 1\\.0\\.0\nNotes:\n  ${release.libraryId} could not be read completely\\. All that is locked is there\\.\n`));
  await add("shared", { slug: "beside", resourceId: beside.resourceId });

  await set("shared", release, "revoked");
  assert.equal(await resolve("a", ["--mode", "frozen"], 1), `PERMISSION_DENIED: Permission denied.\n  help 1.0.0 was revoked\n${LAST}`);
  for (const mode of ["install", "update-all"]) assert.equal((await resolve("a", ["--mode", mode, "--json"], 1)).result.error.code, "PERMISSION_DENIED", mode);
  await bind("a", release, { isPinned: false });
  const { result: stopped } = await resolve("a", ["--mode", "frozen", "--json"], 1);
  assert.deepEqual([stopped.lock, stopped.lockProblems], [undefined, [{ rule: "release.revoked", resource: { libraryId: release.libraryId, resourceId: release.resourceId }, version: "1.0.0" }]]);
  assert.deepEqual((await resolve("a", ["--json"])).result.changes.map(({ from, to }) => [from, to]), [["1.0.0", "1.1.0"]]);
});

solverTest("R04: what comes from a private library resolves while a grant holds, and nothing else is said about it", async (t) => {
  const { studioRoot, projects, libraries, add, bind, resolve, writeLock } = await setting(t, ["a", "b"]);
  const notes = await add("a", { slug: "boss-notes" });
  const guide = await add("shared", { slug: "boss-guide", dependencies: requires(notes) });
  const never = { libraryId: createId("library"), resourceId: createId("resource") };
  const other = await add("shared", { slug: "boss-guide", dependencies: requires(never) });
  await bind("b", guide);
  const closed = await resolve("b", [], 3);
  assert.ok(!closed.includes("boss-notes") && !closed.includes(notes.resourceId), closed);
  assert.ok(closed.includes(`\n  ${libraries.a}\n`), "the library's ID stands in the shared manifest");

  const { grant } = await grantRead({ studioRoot, readerId: projects.b, ownerId: projects.a });
  const { result, slugs } = await resolve("b", ["--json"]);
  assert.deepEqual([result.lock.instances.length, slugs[keyOf(notes)]], [2, "boss-notes"]);
  writeLock("b", result.lock);
  assert.match(await resolve("b", ["--mode", "frozen"]), /^The lock stays as it is\./);

  await revokeGrant({ studioRoot, grantId: grant.grantId });
  for (const mode of ["install", "frozen"]) {
    const after = await resolve("b", ["--mode", mode], 3);
    assert.ok(after.startsWith("SOURCE_INCOMPLETE: ") && after.includes(`\n  ${libraries.a}\n`) && !after.includes("boss-notes"), after);
  }
  assert.equal(await resolve("b", [], 3), closed);
  await studio(["project", "unbind", projects.b, keyOf(guide), "--apply", "--studio", studioRoot]);
  // Its own lock still names what it can no longer read.
  assert.deepEqual(sorted(aboutLock(await resolve("b"))), sorted(`Changes to the lock:\n  removed     ${keyOf(notes)} 1.0.0\n  removed     boss-guide 1.0.0\nThe project uses: none\n${LAST}`));

  // A library that never was gets the same answer.
  await bind("b", other);
  assert.equal(await resolve("b", [], 3), closed.replaceAll(libraries.a, never.libraryId));
});

test("ST-202: without the solver program frozen works, and the other modes say how to build it", async (t) => {
  const { add, bind, resolve, writeLock, manifestOf } = await setting(t, ["a"]);
  solveWith(t, "nowhere/studio-solver");
  const missing = await resolve("a", [], 3);
  assert.match(missing, /^UNSUPPORTED_CAPABILITY: The solver program is not installed or cannot be started\.\nBuild the solver with `cargo build --locked --release` in packages\/studio-solver, /);
  assert.equal((await resolve("a", ["--json"], 3)).result.solverFailure, "missing");
  assert.match(await resolve("a", ["--mode", "frozen"], 1), /^PLAN_INVALID: .*\n {2}\/lock frozen\.lockRequired\n/);
  writeLock("a", lockOf({ releases: [] }, manifestOf("a"), {}));
  assert.equal(aboutLock(await resolve("a", ["--mode", "frozen"])), `The lock stays as it is.\nThe project uses: none\n${LAST}`);
  await bind("a", await add("shared"));
  assert.match(await resolve("a", ["--mode", "frozen"], 1), /^PLAN_STALE: /);
});

test("ST-202: a policy nobody knows, a damaged lock and a project that is gone stop a preview before it says anything", async (t) => {
  const { place, resolve, writeLock, manifestOf } = await setting(t, ["a", "b"]);
  writeLock("a", { ...lockOf({ releases: [] }, manifestOf("a"), {}), projectId: manifestOf("b").projectId });
  assert.equal(await resolve("a", [], 1), "PLAN_INVALID: project.lock.yaml: The plan or lock is not consistent.\n  /projectId lock.otherProject\n");
  writeFileSync(join(place, "a/project.lock.yaml"), "<<<<<<< ours\n");
  assert.match(await resolve("a", ["--mode", "frozen"], 3), /^INVALID_SCHEMA: project\.lock\.yaml: /);
  rmSync(join(place, "a/project.lock.yaml"));
  const file = join(place, "a/project.yaml");
  writeFileSync(file, readFileSync(file, "utf8").replace("default-project", "strict"));
  assert.equal(await resolve("a", [], 3), "UNSUPPORTED_CAPABILITY: project.yaml names the policy strict. Only default-project exists so far.\n");
  rmSync(join(place, "b"), { recursive: true });
  assert.match(await resolve("b", [], 3), /^NOT_FOUND_OR_DENIED: project\.yaml: This project is no longer where it is registered/);
});
