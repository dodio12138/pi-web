// Times the resolver on generated catalogs. These are measurements of one
// machine, not a baseline: nothing fails when they change.
// Usage: node --experimental-strip-types scripts/resolver-measure.mjs
import { performance } from "node:perf_hooks";
import { prepare, processSolver } from "../src/resolver/index.ts";
import { project, request, snapshot } from "../test/support/catalogs.mjs";
import { seededRandom } from "../test/support/random.mjs";
import { SOLVER_PATH } from "../test/support/solver.mjs";

const RUNS = 5;
const solver = processSolver({ command: SOLVER_PATH, timeoutMs: 60_000 });
const median = (values) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];

async function measure(name, value, runs = RUNS) {
  const times = { prepare: [], solve: [], conclude: [] };
  let result;
  let bytes = 0;
  for (let run = 0; run < runs; run++) {
    const start = performance.now();
    const prepared = prepare(value);
    const ready = performance.now();
    times.prepare.push(ready - start);
    if ("done" in prepared) { result = prepared.done; continue; }
    bytes = JSON.stringify(prepared.solverRequest).length;
    const reply = await solver.solve(prepared.solverRequest);
    const answered = performance.now();
    result = prepared.conclude(reply);
    times.solve.push(answered - ready);
    times.conclude.push(performance.now() - answered);
  }
  const milliseconds = (list) => (list.length ? Math.round(median(list)) : "-");
  console.log(["", name, result.lock?.instances.length ?? result.error.code, result.solver?.steps ?? "-", result.solver?.solves ?? "-", milliseconds(times.prepare), milliseconds(times.solve), milliseconds(times.conclude), Math.round(bytes / 1024), ""].join(" | ").trim());
  return result;
}

/** `resources` resources with four versions each; each release needs up to four later resources, mostly by caret range. */
function layered(resources, { breakLast = false } = {}) {
  const random = seededRandom(20261223);
  const releases = {};
  const versions = ["1.0.0", "1.4.0", "2.0.0", "2.3.0"];
  for (let index = 0; index < resources; index++) {
    for (const version of versions) {
      const requires = {};
      for (let count = random.below(5); count > 0 && index + 1 < resources; count--) {
        const target = index + 1 + random.below(Math.min(40, resources - index - 1));
        requires[`r${target}`] = random.pick(["*", "*", "^1.0.0", "^2.0.0", ">=1.4.0", "<2.3.0"]);
      }
      releases[`r${index}@${version}`] = { requires, ...(random.below(20) === 0 ? { conflicts: { [`r${random.below(resources)}`]: "2.3.0" } } : {}) };
    }
  }
  if (breakLast) for (const version of versions) releases[`r${resources - 2}@${version}`].requires = { [`r${resources - 1}`]: "^9.0.0" };
  return releases;
}

/** `n + 1` resources that must all differ in version, with `n` versions each: unsolvable, and hard for any resolution-based solver. */
function pigeons(holes) {
  const releases = {};
  for (let pigeon = 0; pigeon <= holes; pigeon++) {
    for (let hole = 1; hole <= holes; hole++) {
      releases[`p${pigeon}@${hole}.0.0`] = { conflicts: Object.fromEntries(Array.from({ length: pigeon }, (_, other) => [`p${other}`, `${hole}.0.0`])) };
    }
  }
  return [releases, Object.fromEntries(Array.from({ length: holes + 1 }, (_, pigeon) => [`p${pigeon}`, "*"]))];
}

/** Many free choices before one contradiction that has nothing to do with them: 4^n for a solver that only steps back. */
function bystanders(count) {
  const releases = { "x@1.0.0": { requires: { shared: "^1.0.0" } }, "y@1.0.0": { requires: { shared: "^2.0.0" } }, "shared@1.0.0": {}, "shared@2.0.0": {} };
  for (let index = 0; index < count; index++) for (const version of ["1.0.0", "2.0.0", "3.0.0", "4.0.0"]) releases[`free${index}@${version}`] = {};
  return [releases, { ...Object.fromEntries(Array.from({ length: count }, (_, index) => [`free${index}`, "*"])), x: "*", y: "*" }];
}

/** A line of dependencies; at its end, `end` decides whether it can be met. */
function chain(length, end = "*") {
  const releases = {};
  for (let index = 0; index < length; index++) releases[`c${index}@1.0.0`] = index + 1 < length ? { requires: { [`c${index + 1}`]: index + 2 === length ? end : "*" } } : {};
  return [releases, { c0: "*" }];
}

console.log(`Node ${process.version}, ${process.platform} ${process.arch}; median of ${RUNS} runs, in milliseconds`);
console.log("| case | instances or error | steps | solves | prepare | solve | conclude | request KiB |\n|---|---|---|---|---|---|---|---|");

const releases = layered(500);
const catalog = snapshot(releases);
const roots = Object.fromEntries(Array.from({ length: 12 }, (_, index) => [`r${index * 3}`, "*"]));
const first = await measure("500 resources, 2,000 releases, install", request(catalog, project(roots)));
const { lock } = first;
if (!lock) throw new Error(JSON.stringify(first));
await measure("the same again with its lock", request(catalog, project(roots), { lock }));
await measure("update one root", request(catalog, project(roots), { lock, mode: "update", bindings: ["r3"] }));
await measure("updateAll", request(catalog, project(roots), { lock, mode: "updateAll" }));
await measure("frozen", request(catalog, project(roots), { lock, mode: "frozen" }));
await measure("one more root, unsatisfiable", request(snapshot(layered(500, { breakLast: true })), project({ ...roots, r498: "*" })));
const [few, fewRoots] = bystanders(300);
await measure("300 bystanders of a conflict", request(snapshot(few), project(fewRoots)));
for (const length of [200, 1000, 2000]) {
  const [line, start] = chain(length);
  await measure(`chain of ${length}`, request(snapshot(line), project(start)), 3);
  const [broken] = chain(length, "^2.0.0");
  await measure(`chain of ${length}, broken at its end`, request(snapshot(broken), project(start)), 3);
}
for (const holes of [4, 6, 7, 8]) {
  const [birds, all] = pigeons(holes);
  await measure(`${holes + 1} pigeons, ${holes} holes`, request(snapshot(birds), project(all)), 1);
}
