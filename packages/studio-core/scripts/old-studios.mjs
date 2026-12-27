// The Studios of earlier stages (M6, ST-603), with the code of then, which is
// taken out of Git. Installs nothing: today's node_modules are linked. It needs
// the history of this repository, the solver, and some minutes; the tests need neither.
//
//   node scripts/old-studios.mjs [<stage>...]
//     makes test/fixtures/old anew: lets the code of each stage make a Studio and say what it holds
//   node scripts/old-studios.mjs back [<stage>...]
//     today's program works in each of them, and then the one of then again, as docs/architecture/m6/going-back.md says
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, hostname, tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { bytesOf } from "../test/support/attempts.mjs";
import { STAGES, done, oldStudio, pack, placeBelow, seals } from "../test/support/old-studios.mjs";
import { solverPath } from "./solver-path.mjs";

const root = realpathSync(fileURLToPath(new URL("../../../", import.meta.url)));
const node = (script, args, options) => spawnSync(process.execPath, ["--no-warnings", "--experimental-strip-types", script, ...args], { encoding: "utf8", maxBuffer: 2 ** 28, ...options });

function codeOf(stage, work) {
  const code = join(work, "code");
  mkdirSync(code);
  execFileSync("tar", ["-x", "-C", code], { input: execFileSync("git", ["archive", STAGES[stage].commit, "package.json", "packages/studio-core", "packages/studio-adapter-pi"], { cwd: root, maxBuffer: 2 ** 28 }) });
  symlinkSync(join(root, "node_modules"), join(code, "node_modules"));
  return join(code, "packages/studio-core");
}

/** What tells one start of this computer from another. It stands with every process that Studio let in. */
const bootOf = () => (process.platform === "darwin" ? execFileSync("sysctl", ["-n", "kern.bootsessionuuid"], { encoding: "utf8" }) : execFileSync("cat", ["/proc/sys/kernel/random/boot_id"], { encoding: "utf8" })).trim();
function make(stage, work) {
  const core = codeOf(stage, work);
  const place = placeBelow(work);
  // Nothing of this person or machine, as commands and their surroundings are written down.
  const [home, temporary] = ["home", "tmp"].map((name) => join(place, name));
  for (const folder of [home, temporary]) mkdirSync(folder);
  const env = { PATH: "/usr/bin:/bin", HOME: home, TMPDIR: temporary, LC_ALL: "C", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", STUDIO_SOLVER_PATH: solverPath() };
  const { status, output, stderr } = node(fileURLToPath(new URL("../test/support/old-maker.mjs", import.meta.url)), [core, place, stage.startsWith("m") ? "all" : "brief"], { env, cwd: work, stdio: ["ignore", "inherit", "pipe", "pipe"] });
  assert.equal(status, 0, stderr);
  // The tests make these anew for the place that they use, so here is where they are compared with those of then.
  for (const { was, is } of seals(join(place, "studio"))) assert.equal(is, was, "today's digest of a record is another one");
  const boot = bootOf();
  const { all, packed } = pack(stage, place, JSON.parse(output[3]), { [boot]: "0".repeat(boot.length) });
  for (const own of [work, root, homedir(), hostname(), userInfo().username, "/Users/", "/Volumes/", "/home/"]) assert.equal(all.indexOf(own), -1, `${own} is in it: ${all.subarray(all.indexOf(own) - 200, all.indexOf(own) + 200).toString("latin1")}`);
  return `${packed} bytes, ${all.length} unpacked`;
}

/** Whether all that was said then is among what is said now. */
const isThere = (was, is) => (Array.isArray(was) ? Array.isArray(is) && was.every((one) => is.some((other) => isThere(one, other))) : typeof was !== "object" || was === null ? was === is : typeof is === "object" && is !== null && Object.keys(was).every((key) => isThere(was[key], is[key])));

/** Works in it as today's program does, also with what only this one has. */
async function workIn({ place, studioRoot, projects, releases, chats }, databases) {
  const today = (...args) => done(studioRoot, ...args);
  for (const [name, area] of [["context", "session"], ["execution", "task"]]) if (databases[name]) await today(area, "upgrade", "--to", place, "--apply");
  const parts = ["hero 1.0.0", "light 1.1.0"].map((name) => releases[name].split("@")[0]);
  const bundle = ["resource", "bundle", ...parts, "--project", projects.farm, "--name", "Of today", "--description", "Several"];
  const { record: { libraryId, resourceId } } = await today(...bundle, "--digest", (await today(...bundle)).digest, "--apply");
  if (databases.context) await today("session", "note", chats.noted, "--entry", "a1", "--quote", "Two", "--text", "of today", "--apply");
  const file = join(place, "today.json");
  writeFileSync(file, JSON.stringify({ schemaVersion: 1, title: "Task of today", objective: "x" }));
  await today("task", "create", "--from", file, "--project", projects.bone, "--apply");
  mkdirSync(join(place, "stick"));
  await today("backup", "--to", join(place, "stick"));
  return `${libraryId}/${resourceId}`;
}
async function back(stage, work) {
  const core = codeOf(stage, work);
  const t = { after: () => {} };
  process.env.TMPDIR = work;
  const old = oldStudio(t, stage);
  const { place, studioRoot, said } = old;
  const { databases } = STAGES[stage];
  const then = (...args) => {
    const { status, stdout, stderr } = node(join(core, "scripts/studio.mjs"), [...args, "--studio", studioRoot, "--json"], { cwd: work });
    assert.ok(stdout.startsWith("{"), stderr);
    return { code: status, answer: JSON.parse(stdout) };
  };
  /** The clock goes on, and the computer was started anew. */
  const plain = (value) => JSON.parse(JSON.stringify(value, (key, one) => (["isOverdue", "standing", "fate"].includes(key) ? undefined : one)));
  /** A plan of the next request counts the new note in. */
  const missing = () => said.filter(({ args }) => args[1] !== "plan").filter(({ args, code, answer }) => { const now = then(...args); return now.code !== code || !isThere(plain(answer), plain(now.answer)); }).map(({ args }) => args.slice(0, 2).join(" "));
  const bundle = await workIn(old, databases);
  assert.equal(then("registry", "show", `${bundle}@1.0.0`).code, 0, "what today's program has published is read");
  const refused = [];
  for (const [name, area] of [["context", "session"], ["execution", "task"]]) {
    const copy = readdirSync(place).find((file) => new RegExp(`^${name}-v\\d+-.*\\.sqlite$`).test(file));
    if (!copy) continue;
    const before = bytesOf(place);
    const { code, answer } = then(area, "list");
    assert.deepEqual([code, answer.error?.code], [3, "UNSUPPORTED_VERSION"]);
    assert.equal(then(area, "restore", join(place, copy), "--replaced", join(place, `${name}-now.sqlite`), "--apply").code, 3, "a newer one is not replaced");
    assert.deepEqual(bytesOf(place), before, "refusing changes nothing");
    // Exactly what the page says.
    const aside = join(place, `${name}-aside`);
    mkdirSync(aside);
    for (const suffix of ["", "-wal", "-shm"]) if (existsSync(join(studioRoot, `.studio/db/${name}.sqlite${suffix}`))) execFileSync("mv", [join(studioRoot, `.studio/db/${name}.sqlite${suffix}`), aside]);
    const { code: restored, answer: how } = then(area, "restore", join(place, copy), "--replaced", join(place, `${name}-now.sqlite`), "--apply");
    assert.equal(restored, 0, JSON.stringify(how));
    refused.push(name);
  }
  assert.deepEqual(missing(), [], "all that it said then, it says again");
  if (databases.execution) assert.equal(then("task", "list").answer.tasks.some(({ title }) => title === "Task of today"), !refused.includes("execution"));
  return refused.length > 0 ? `refuses ${refused.join(", ")}, and reads all again once the copy from before the upgrade is back` : "reads all of then, and what was made since";
}

const [first, ...rest] = process.argv.slice(2);
const work = first === "back" ? back : make;
const chosen = first === "back" ? rest : process.argv.slice(2);
for (const stage of chosen.length > 0 ? chosen : Object.keys(STAGES)) {
  const place = realpathSync(mkdtempSync(join(tmpdir(), "studio-old-")));
  const temporary = process.env.TMPDIR;
  try {
    console.log(`${stage} ${STAGES[stage].commit}: ${await work(stage, place)}`);
  } finally {
    if (temporary === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = temporary;
    spawnSync("chmod", ["-R", "u+w", place]);
    rmSync(place, { recursive: true, force: true, maxRetries: 5 });
  }
}
