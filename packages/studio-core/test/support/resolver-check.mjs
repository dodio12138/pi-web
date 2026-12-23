// One random project, resolved, changed and resolved again in every mode, with
// each answer compared to the exhaustive one. Used by the tests and, for many
// more cases, by scripts/resolver-random.mjs.
import assert from "node:assert/strict";
import { canonicalize } from "../../src/index.ts";
import { resolveProject, verifyLock, withoutBindings } from "../../src/resolver/index.ts";
import { laterScenario, randomScenario, reorder, requestOf } from "./catalogs.mjs";
import { seededRandom } from "./random.mjs";
import { explanationProblems, oracle } from "./resolver-oracle.mjs";

const ERROR_OF = [["policy", "PERMISSION_DENIED"], ["capability", "UNSUPPORTED_CAPABILITY"], ["environment", "UNSATISFIABLE"], ["cycle", "UNSUPPORTED_CAPABILITY"]];
const chosen = (lock) => Object.fromEntries(lock.instances.map(({ libraryId, resourceId, version }) => [`${libraryId}/${resourceId}`, version]).sort(([a], [b]) => (a < b ? -1 : 1)));

async function compare(solver, request, random, tally) {
  const result = await resolveProject(request, { solver });
  const expected = oracle(request);
  tally.compared++;
  if (expected.versions) {
    assert.equal(result.status, "resolved", JSON.stringify(result));
    assert.deepEqual(chosen(result.lock), expected.versions);
    assert.deepEqual(verifyLock({ snapshot: request.snapshot, manifest: expected.request.manifest, lock: result.lock, previousLock: request.lock }), []);
    tally.solved++;
    if (expected.count > 1) tally.choices++;
  } else {
    assert.equal(result.status, "failed", "the oracle finds no solution");
    assert.deepEqual(result.explanation?.blockedBy, expected.blockedBy, JSON.stringify(result.error));
    assert.equal(result.error.code, ERROR_OF.find(([rule]) => expected.blockedBy.includes(rule))?.[1] ?? "UNSATISFIABLE");
    assert.deepEqual(explanationProblems(expected.request, result.explanation), []);
    const name = expected.blockedBy.join("+") || "ranges";
    tally[name] = (tally[name] ?? 0) + 1;
  }
  // Order means nothing: neither to the answer nor to its bytes.
  const again = await resolveProject(reorder(random, request), { solver });
  assert.equal(canonicalize(again), canonicalize(result));
  return result;
}

/**
 * One library read only in part. The answer must be the one for the whole
 * catalog, or SOURCE_INCOMPLETE; and no explanation may speak of that library.
 */
async function compareUnread(solver, request, random, tally) {
  const { libraryId } = random.pick(request.snapshot.sources);
  const isUnread = (entry) => entry.manifest.identity.libraryId === libraryId;
  const partial = {
    ...request.snapshot,
    sources: request.snapshot.sources.map((source) => (source.libraryId === libraryId ? { ...source, complete: false } : source)),
    releases: request.snapshot.releases.filter((entry) => !isUnread(entry) || random.below(2) === 0),
  };
  const result = await resolveProject({ ...request, snapshot: partial }, { solver });
  if (result.error?.code === "SOURCE_INCOMPLETE") {
    assert.deepEqual(result.incompleteLibraries, [libraryId]);
    tally.incomplete++;
    return;
  }
  tally.unreadDidNotMatter++;
  const whole = await resolveProject(request, { solver });
  assert.equal(canonicalize(result.lock ?? null), canonicalize(whole.lock ?? null));
  if (result.status === "failed") {
    const { roots, facts } = result.explanation;
    assert.ok([...roots, ...facts].every((entry) => ![entry.target, entry.owner].some((resource) => resource?.libraryId === libraryId)));
  }
}

export async function checkScenario(solver, seed, tally) {
  const random = seededRandom(seed);
  const scenario = randomScenario(random);
  const first = await compare(solver, requestOf(scenario), random, tally);
  await compareUnread(solver, requestOf(scenario), random, tally);
  if (first.status !== "resolved") return;
  const { lock } = first;

  // Installing again changes nothing, and frozen accepts what install made.
  for (const mode of ["install", "frozen"]) {
    const same = await resolveProject(requestOf(scenario, { lock, mode }), { solver });
    assert.equal(canonicalize(same.lock ?? same), canonicalize(lock));
    assert.deepEqual(same.changes, []);
  }

  const later = laterScenario(random, scenario);
  const pinned = Object.keys(later.bindings).filter((name) => later.bindings[name].updateMode !== "pinned");
  const names = Object.keys(later.bindings);
  await compare(solver, requestOf(later, { lock }), random, tally);
  await compare(solver, requestOf(later, { lock, mode: "updateAll" }), random, tally);
  if (pinned.length > 0) await compare(solver, requestOf(later, { lock, mode: "update", bindings: [random.pick(pinned)] }), random, tally);
  const removed = random.pick(names);
  const remove = requestOf(later, { lock, mode: "remove", bindings: [removed] });
  const without = await compare(solver, remove, random, tally);
  // Removing is installing what is left.
  const rest = await resolveProject({ ...remove, mode: { type: "install" }, manifest: withoutBindings(remove.manifest, remove.mode.bindings) }, { solver });
  assert.equal(canonicalize(rest), canonicalize(without));
}

export const newTally = () => ({ compared: 0, solved: 0, choices: 0, ranges: 0, incomplete: 0, unreadDidNotMatter: 0 });
