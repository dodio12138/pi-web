// The lock of a project is lost when this process opens and closes its file
// (M2-ADR-0030), so whatever reads files for a page leaves that one alone.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { createJiti } from "jiti";
import { fauxSessions } from "../app/api/studio/__fixtures__/faux-sessions.mjs";
import { withProjectLock } from "../packages/studio-core/src/project/index.ts";

const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-web-studio-lock-")));
const [previousAgentDir, previousRoots] = [process.env.PI_CODING_AGENT_DIR, globalThis.__piAllowedRootsCache];
process.env.PI_CODING_AGENT_DIR = join(root, "agent");
globalThis.__piAllowedRootsCache = { roots: new Set([root]), expiresAt: Date.now() + 600_000 };
test.after(() => {
  if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  globalThis.__piAllowedRootsCache = previousRoots;
  rmSync(root, { recursive: true, force: true });
});

const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() }, interopDefault: true });
const { isStudioLockFile } = await jiti.import("./studio-lock-file.ts");
const { getGitFileDiff } = await jiti.import("./git-changes.ts");
const { grantHtmlPreview, resolveHtmlPreviewFile, lookupHtmlPreview } = await jiti.import("./html-preview.ts");
const { GET, POST } = await jiti.import("../app/api/files/[...path]/route.ts");
const { encodeFilePathForApi } = await jiti.import("./file-paths.ts");
const { NextRequest } = await jiti.import("next/server");

/** Whether another process gets the lock now. */
function othersGetIt(directory = root) {
  const script = `import { withProjectLock } from ${JSON.stringify(new URL("../packages/studio-core/src/project/index.ts", import.meta.url).href)};
    try { await withProjectLock(process.argv[1], async () => console.log("got it"), { waitMs: 0 }); } catch (error) { console.log(error.details.reason); }`;
  const { stdout, stderr } = spawnSync(process.execPath, ["--no-warnings", "--experimental-strip-types", "--input-type=module", "-e", script, directory], { encoding: "utf8" });
  assert.ok(["got it", "busy"].includes(stdout.trim()), stderr);
  return stdout.trim() === "got it";
}

async function request(path, query, body) {
  const encoded = encodeFilePathForApi(path);
  const url = `http://localhost/api/files/${encoded}?${query}`;
  const headers = { host: "localhost", "content-type": "application/json" };
  const init = body ? { method: "POST", headers, body: JSON.stringify(body) } : { headers };
  const response = await (body ? POST : GET)(new NextRequest(url, init), { params: Promise.resolve({ path: encoded.split("/").map(decodeURIComponent) }) });
  const done = response.status;
  await response.body?.cancel();
  return done;
}

test("nothing that shows files opens a project's lock, by any of its names", async () => {
  const lock = join(root, ".studio/write-lock.sqlite");
  const link = join(root, "link.txt");
  symlinkSync(lock, link);
  await withProjectLock(root, async () => {
    assert.equal(othersGetIt(), false);
    const names = [lock, link];
    if (existsSync(join(root, ".STUDIO"))) names.push(join(root, ".STUDIO/WRITE-LOCK.SQLITE"), join(root, ".ſtudio/write-locK.sqlite"));
    for (const name of names) {
      for (const type of ["read", "download", "meta", "watch", "preview", "html-preview"]) assert.equal(await request(name, `type=${type}`), 403, `${type} ${name}`);
    }
    const base = createHash("sha256").update("").digest("hex");
    for (const name of [names[0], ...names.slice(2)]) assert.equal(await request(name, "type=write", { text: "x", base }), 403);
    // A page in the same folder could ask for it.
    const grant = lookupHtmlPreview(grantHtmlPreview(root, join(root, ".studio")));
    assert.equal(resolveHtmlPreviewFile(grant, [".studio", "write-lock.sqlite"]), null);
    assert.ok(resolveHtmlPreviewFile(grant, [".studio", ".gitignore"]) === null && !isStudioLockFile(join(root, ".studio/.gitignore")));
    // Git shows it to whoever removed the .gitignore.
    spawnSync("git", ["init", "-q", root]);
    rmSync(join(root, ".studio/.gitignore"));
    await getGitFileDiff(root, lock);
    assert.equal(othersGetIt(), false, "the lock still holds");

    // And this is what would happen.
    closeSync(openSync(lock));
    assert.equal(othersGetIt(), true);
  });
});

test("other files of that name, and other files there, are read as ever", async () => {
  const elsewhere = join(root, "data/write-lock.sqlite");
  mkdirSync(join(root, "data"));
  writeFileSync(elsewhere, "mine");
  const other = join(root, ".studio/projection.json");
  writeFileSync(other, "{}");
  for (const path of [elsewhere, other]) {
    assert.equal(isStudioLockFile(path), false);
    assert.equal(await request(path, "type=read"), 200);
  }
  assert.equal(isStudioLockFile(join(root, "none")), false);
  assert.equal(await request(join(root, ".studio"), "type=list"), 200, "the folder can be looked at");
  assert.equal(readFileSync(elsewhere, "utf8"), "mine");
});

test("a session's tools leave that file alone, and only that one", async () => {
  // A name with a curly quote, which pi's tools also find by the straight one.
  const project = join(root, "Levy’s game");
  const lock = join(project, ".studio/write-lock.sqlite");
  mkdirSync(join(project, "data"), { recursive: true });
  writeFileSync(join(project, "data/write-lock.sqlite"), "mine");
  symlinkSync(lock, join(project, "link.txt"));
  const { start } = fauxSessions(process.env.PI_CODING_AGENT_DIR);
  const { ask } = await start(project, { toolNames: ["read", "edit", "write", "grep", "find", "ls", "bash"] });
  const { loadSubagentInputFiles } = await jiti.import("./subagent-input.ts");
  await withProjectLock(project, async () => {
    const names = [lock, ".studio/write-lock.sqlite", "data/../.studio/write-lock.sqlite", "link.txt", pathToFileURL(lock).href, join(root, "Levy's game/.studio/write-lock.sqlite")];
    if (existsSync(join(project, ".STUDIO"))) names.push(".STUDIO/Write-Lock.sqlite");
    const calls = names.flatMap((path) => [["read", { path }], ["edit", { path, edits: [{ oldText: "a", newText: "b" }] }], ["write", { path, content: "x" }]]);
    const { results } = await ask("Go on", calls);
    assert.equal(results.length, calls.length);
    for (const [index, { isError, text }] of results.entries()) assert.ok(isError && text.includes("This file is Studio's lock"), `${JSON.stringify(calls[index])}: ${text}`);
    for (const name of [".studio/write-lock.sqlite", "link.txt"]) assert.throws(() => loadSubagentInputFiles(project, [name]), /Studio's lock on the project/);
    assert.equal(othersGetIt(project), false, "the lock still holds");

    // The rest is as ever, also what another program reads for a tool.
    const free = [
      ["read", { path: ".studio/.gitignore" }], ["read", { path: "data/write-lock.sqlite" }], ["edit", { path: "data/write-lock.sqlite", edits: [{ oldText: "mine", newText: "yours" }] }], ["write", { path: "data/new/.studio/note.txt", content: "x" }],
      ["ls", { path: ".studio" }], ["bash", { command: "cat .studio/write-lock.sqlite && echo read" }],
    ];
    for (const [index, { isError, text }] of (await ask("Go on", free)).results.entries()) assert.ok(!isError, `${free[index][0]}: ${text}`);
    assert.deepEqual(loadSubagentInputFiles(project, ["data/write-lock.sqlite"]).map(({ content }) => content), ["yours"]);
    assert.equal((await ask("Go on", [["read", { path: "none.txt" }]])).results[0].text.includes("Studio"), false, "a file that is not there is pi's to report");
    assert.equal(othersGetIt(project), false);
  });
});
