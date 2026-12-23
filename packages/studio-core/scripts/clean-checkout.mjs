// Runs the Studio tests in a copy of the working tree that holds only what git
// tracks or would add, so a test that needs an ignored or local file fails here.
// Any arguments replace the test files. Installs nothing: node_modules is linked.
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readlinkSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = realpathSync(fileURLToPath(new URL("../../../", import.meta.url)));
const work = realpathSync(mkdtempSync(join(tmpdir(), "studio-clean-")));
try {
  const checkout = join(work, "checkout");
  const files = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], { cwd: root, encoding: "utf8", maxBuffer: 2 ** 26 })
    .split("\0").filter((name) => name && existsSync(join(root, name)));
  for (const name of files) {
    const target = join(checkout, name);
    mkdirSync(dirname(target), { recursive: true });
    if (lstatSync(join(root, name)).isSymbolicLink()) symlinkSync(readlinkSync(join(root, name)), target);
    else copyFileSync(join(root, name), target);
  }
  symlinkSync(join(root, "node_modules"), join(checkout, "node_modules"));
  mkdirSync(join(work, "home"));
  const tests = process.argv.length > 2 ? process.argv.slice(2) : ["packages/studio-core/test/*.test.mjs", "packages/studio-adapter-pi/test/*.test.mjs"];
  const env = { ...process.env, HOME: join(work, "home") };
  delete env.NODE_USE_SYSTEM_CA;
  delete env.NODE_TEST_CONTEXT;
  console.log(`${files.length} files copied; Node ${process.version}`);
  process.exitCode = spawnSync(process.execPath, ["--experimental-strip-types", "--test", ...tests], { cwd: checkout, env, stdio: "inherit" }).status ?? 1;
} finally {
  rmSync(work, { recursive: true, force: true, maxRetries: 5 });
}
