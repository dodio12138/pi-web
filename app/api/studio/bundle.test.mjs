// ST-606 over the routes: a bundle, a template, and a project that begins with one. What they come to is proved in packages/studio-core/test/project-bundle.test.mjs.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { projectSetting } from "../../../packages/studio-core/test/support/projects.mjs";
import { SOLVER_PATH, solverTest } from "../../../packages/studio-core/test/support/solver.mjs";
import { allowFolders, get, post, put, send } from "./__fixtures__/studio-routes.mjs";

const keyOf = ({ libraryId, resourceId }) => `${libraryId}/${resourceId}`;
const ID = "res_00000000-0000-4000-8000-0000000000aa";

solverTest("ST-606, U02: a bundle over the routes: shown, published once as it was shown, and told by its parts", async (t) => {
  const { add, place, studioRoot } = await projectSetting(t, ["a"]);
  const cwd = join(place, "a");
  allowFolders(cwd);
  await put({ studioRoot, enabled: true, solverPath: SOLVER_PATH });
  const called = (name) => ({ slug: name.toLowerCase(), metadata: { name, description: "", tags: [] } });
  const [one, two, mine] = [await add("shared", called("One")), await add("shared", { ...called("Two"), dependencies: [] }), await add("a", called("Mine"))];
  const selected = [one, two].map((resource) => ({ resource: keyOf(resource) }));
  const ask = { cwd, bundle: null, selected };

  const trial = await post("bundle", { ...ask, apply: false });
  assert.deepEqual([trial.bundle.parts.map(({ range }) => range), trial.bundle.last, trial.failure], [["^1.0.0", "^1.0.0"], null, null]);
  const refused = await post("bundle", { ...ask, selected: [{ resource: keyOf(mine) }], apply: false });
  assert.deepEqual([refused.digest, refused.refused[0].error.details.issues[0].rule], [null, "bundle.private"]);
  const parts = trial.bundle.parts.map(({ resource, range }) => ({ resource: keyOf(resource), range }));
  const order = { ...ask, apply: true, resource: ID, words: { name: "Kit", description: "Both.", version: "1.0.0" }, parts };
  for (const wrong of [{ ...order, parts: undefined }, { ...order, apply: false }, { ...order, digest: trial.digest }, { ...ask }, { ...ask, selected: [], apply: false }]) await post("bundle", wrong, 400);
  assert.equal((await send("bundle", { method: "POST", body: order, headers: { origin: "null" } })).status, 403, "a page of somebody else does not publish");
  assert.equal((await post("bundle", { ...order, parts: parts.slice(1) }, 409)).error.code, "PLAN_STALE");
  const done = await post("bundle", order);
  assert.deepEqual([done.status, done.version, done.resource.endsWith(ID)], ["published", "1.0.0", true]);
  assert.deepEqual(await post("bundle", order), { ...done, status: "unchanged" });

  const [library, resource] = done.resource.split("/");
  const shown = await get("release", { cwd }, 200, { library, resource, version: "1.0.0" });
  assert.deepEqual(shown.needs.map(({ name, version }) => [name, version]).sort(), [["One", "1.0.0"], ["Two", "1.0.0"]]);
  await post("bind", { cwd, resource: done.resource, apply: true });
  const { bindings } = await get("project", { cwd });
  assert.deepEqual([bindings.length, bindings[0].kind, bindings[0].parts.map(({ name }) => name).sort()], [1, "bundle", ["One", "Two"]]);
});

solverTest("ST-606: files over the route into a template, and a folder that becomes a project with it", async (t) => {
  const { place, studioRoot } = await projectSetting(t, ["a"]);
  const [cwd, fresh] = [join(place, "a"), join(place, "fresh")];
  mkdirSync(fresh);
  allowFolders(cwd, fresh);
  await put({ studioRoot, enabled: true, solverPath: SOLVER_PATH });
  assert.deepEqual(await get("project", { cwd: fresh }), { state: "none" }, "there is nothing to choose from");
  mkdirSync(join(cwd, "src"));
  writeFileSync(join(cwd, "src/main.gd"), "main\n");
  const look = await post("library", { cwd, action: "look", paths: ["src/main.gd"], also: [] });
  assert.equal(look.within, "src");
  const order = { cwd, action: "publish", paths: ["src/main.gd"], also: [], resource: ID, library: look.target.library, isNew: true, words: { ...look.words, kind: "template", entry: "template.yaml", name: "Start", description: "d", slug: "start" }, entries: look.entries, basis: look.basis, within: "src" };
  const { resource } = await post("library", order);
  await post("library", { ...order, words: { ...order.words, kind: "bundle" } }, 400);

  writeFileSync(join(fresh, "notes.md"), "mine\n");
  const { templates } = await get("project", { cwd: fresh });
  assert.deepEqual(templates, [{ key: resource, name: "Start", description: "d" }]);
  assert.equal((await post("project", { cwd: fresh, action: "create", name: "fresh", template: `${resource.slice(0, -2)}ff` }, 404)).error.code, "NOT_FOUND_OR_DENIED");
  assert.equal((await get("project", { cwd: fresh })).state, "none");
  await post("project", { cwd: fresh, action: "create", name: "fresh", template: resource });
  const { plan } = await post("preview", { cwd: fresh });
  assert.deepEqual(plan.operations.map(({ path }) => path), ["src/main.gd"]);
  await post("apply", { cwd: fresh, digest: plan.digest });
  assert.equal(readFileSync(join(fresh, "src/main.gd"), "utf8"), "main\n");
});
