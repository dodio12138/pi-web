// Everything about the solver with nothing skipped: checks and builds the Rust
// program, then runs every test file that uses it. Needs cargo (rustup.rs);
// CARGO names it if it is not on PATH.
import { spawnSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const crate = fileURLToPath(new URL("../../studio-solver/", import.meta.url));
const core = fileURLToPath(new URL("../", import.meta.url));
const root = fileURLToPath(new URL("../../../", import.meta.url));
const cargo = process.env.CARGO ?? "cargo";

function step(command, args, options) {
  console.log(`\n> ${[command, ...args].join(" ")}`);
  const result = spawnSync(command, args, { stdio: "inherit", ...options });
  if (result.error) console.error(`Cannot run ${command}: ${result.error.message}`);
  if (result.status !== 0) process.exit(result.status || 1);
  return result;
}

step(cargo, ["fmt", "--check"], { cwd: crate });
step(cargo, ["clippy", "--locked", "--release", "--all-targets", "--", "-D", "warnings"], { cwd: crate });
step(cargo, ["test", "--locked", "--release"], { cwd: crate });
step(cargo, ["build", "--locked", "--release"], { cwd: crate });

const env = { ...process.env, STUDIO_REQUIRE_SOLVER: "1" };
delete env.STUDIO_SOLVER_PATH; // The one just built.
// By what they use, not by name: elsewhere these tests are skipped, so a file missed here runs nowhere.
const usersOf = (directory) => readdirSync(join(root, directory), { recursive: true }).filter((name) => name.endsWith(".test.mjs") && readFileSync(join(root, directory, name), "utf8").includes("/support/solver.mjs")).map((name) => join(root, directory, name));
function run(cwd, files, atLeast) {
  const { stdout } = step(process.execPath, ["--experimental-strip-types", "--test", "--test-reporter=tap", ...files], { cwd, env, stdio: ["ignore", "pipe", "inherit"], encoding: "utf8", maxBuffer: 2 ** 26 });
  const total = (name) => Number(new RegExp(`^# ${name} (\\d+)$`, "m").exec(stdout)?.[1]);
  console.log(`${total("pass")} passed, ${total("fail")} failed, ${total("skipped")} skipped`);
  if (total("skipped") !== 0 || total("fail") !== 0 || !(total("pass") >= atLeast)) process.exit(1);
}
run(core, usersOf("packages/studio-core/test"), 31);
// Pi Web's routes for it. Its tests run from the root, as `npm test` runs them.
run(root, usersOf("app/api/studio"), 3);
