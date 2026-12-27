// Several resources at once over the routes (M5-ADR-0073). What they come to is proved in packages/studio-core/test/project-selection.test.mjs.
import assert from "node:assert/strict";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { projectSetting } from "../../../packages/studio-core/test/support/projects.mjs";
import { SOLVER_PATH, solverTest } from "../../../packages/studio-core/test/support/solver.mjs";
import { ROUTES, allowFolders, base, get, post, put } from "./__fixtures__/studio-routes.mjs";

const keyOf = ({ libraryId, resourceId }) => `${libraryId}/${resourceId}`;
const needs = ({ libraryId, resourceId }, range = "^1.0.0") => [{ target: { libraryId, resourceId }, range, type: "required" }];

solverTest("U02: what comes along is seen before anything is written, all are added at once, and the preview goes on from there", async (t) => {
  const { add, place, studioRoot } = await projectSetting(t, ["a"]);
  const cwd = join(place, "a");
  allowFolders(cwd);
  await put({ studioRoot, enabled: true, solverPath: SOLVER_PATH });
  const file = join(cwd, "project.yaml");
  const base1 = await add("shared", { slug: "base", metadata: { name: "Base", description: "", tags: [] }, license: { status: "unknown" }, permissionsRequested: ["project.read"] });
  const [one, two, tree] = [await add("shared", { slug: "one", dependencies: needs(base1) }), await add("shared", { slug: "two", dependencies: needs(base1) }), await add("shared", { slug: "tree", kind: "asset", files: { "tree.png": "tree" }, entrypoints: { main: "tree.png" } })];
  const selected = [{ resource: keyOf(one) }, { resource: keyOf(two) }, { resource: keyOf(tree), mountPath: "art/tree" }];
  const before = [readdirSync(cwd, { recursive: true }).sort(), readFileSync(file, "utf8")];
  const now = () => [readdirSync(cwd, { recursive: true }).sort(), readFileSync(file, "utf8")];

  const trial = await post("select", { cwd, selected, apply: false });
  assert.deepEqual(now(), before);
  assert.deepEqual(trial.along.map(({ resource, version, by }) => [trial.names[keyOf(resource)], version, by.map((owner) => keyOf(owner.resource)).sort()]), [["Base", "1.0.0", [one, two].map(keyOf).sort()]]);
  const along = trial.releases.find((release) => keyOf(release) === keyOf(base1));
  assert.deepEqual([along.license.status, along.permissionsRequested, trial.failure, trial.lock], ["unknown", ["project.read"], null, undefined]);

  for (const wrong of [{ selected }, { selected, apply: true }, { selected, apply: false, digest: trial.digest }, { selected: [], apply: false }, { selected: [{ resource: keyOf(one), range: "*" }], apply: false }]) await post("select", { cwd, ...wrong }, 400);
  assert.equal((await post("select", { cwd, selected, apply: true, digest: `sha256:${"0".repeat(64)}` }, 409)).error.code, "PLAN_STALE");
  assert.deepEqual(now(), before);
  assert.deepEqual(await post("select", { cwd, selected, apply: true, digest: trial.digest }), { status: "changed" });
  assert.deepEqual(await post("select", { cwd, selected, apply: true, digest: trial.digest }), { status: "unchanged" }, "whoever missed the answer asks again");
  assert.equal((await get("project", { cwd })).bindings.length, 3);
  const { plan, releases } = await post("preview", { cwd });
  assert.deepEqual([plan.operations.map(({ path }) => path), releases.length], [["art/tree/tree.png"], 4]);

  // What does not go together is 422 with the reason, and so is a trial without a solver, with another one.
  const newer = await add("shared", { slug: "base", resourceId: base1.resourceId, version: "2.0.0" });
  const strict = await add("shared", { slug: "strict", dependencies: needs(newer, "^2.0.0") });
  const failed = await post("select", { cwd, selected: [{ resource: keyOf(strict) }], apply: false }, 422);
  assert.deepEqual([failed.error.code, failed.failure.explanation.minimal, failed.digest], ["UNSATISFIABLE", true, null]);
  const extra = [{ resource: keyOf(await add("shared", { slug: "extra" })) }];
  await put({ solverPath: join(base, "no-solver") });
  assert.equal((await post("select", { cwd, selected: extra, apply: false }, 422)).failure.solverFailure, "missing");
  await put({ solverPath: SOLVER_PATH });
  const { digest } = await post("select", { cwd, selected: extra, apply: false });
  writeFileSync(file, readFileSync(file, "utf8").replace("features: []", "features: [] # none"));
  assert.equal((await post("select", { cwd, selected: extra, apply: true, digest }, 409)).error.code, "PLAN_STALE");
  const byHand = await post("select", { cwd, selected: extra, apply: true, digest: (await post("select", { cwd, selected: extra, apply: false })).digest }, 409);
  assert.deepEqual([byHand.error.code, byHand.change.yaml.includes(extra[0].resource.split("/")[1])], ["DIRTY_CONFLICT", true]);
});

solverTest("a trial ends with its request, and adding does not", async (t) => {
  const { add, place, studioRoot } = await projectSetting(t, ["a"]);
  const cwd = join(place, "a");
  allowFolders(cwd);
  await put({ studioRoot, enabled: true, solverPath: SOLVER_PATH });
  const selected = [{ resource: keyOf(await add("shared", { slug: "one" })) }];
  const { digest } = await post("select", { cwd, selected, apply: false });
  const gone = async (body) => {
    const request = new Request("http://localhost/api/studio/select", { method: "POST", headers: { host: "localhost", "content-type": "application/json", origin: "http://localhost" }, body: JSON.stringify({ cwd, selected, ...body }), signal: AbortSignal.abort() });
    return (await ROUTES.select.POST(request)).json();
  };
  assert.equal((await gone({ apply: false })).error.code, "CANCELLED");
  assert.deepEqual(await gone({ apply: true, digest }), { status: "changed" });
});
