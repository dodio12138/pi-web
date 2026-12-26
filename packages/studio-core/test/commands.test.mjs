// ST-404, RT03, RT04, P03: commands of a run, really run, with a host that asks no model and a person who is this test.
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { main } from "../scripts/studio-cli.mjs";
import { answerApproval, readApproval, takeBackApproval } from "../src/execution/index.ts";
import { workIn } from "../src/execution/work-tree.ts";
import { attemptSetting, bytesOf, put } from "./support/attempts.mjs";
import { rawDatabase } from "./support/contexts.mjs";
import { criterion } from "./support/tasks.mjs";

const SECRET = "SECRETBYTES";
const isAlive = (pid) => { try { return process.kill(pid, 0); } catch { return false; } };
const check = (run, more = {}) => criterion({ criterionId: `c${run.join("").replace(/[^a-z0-9]/g, "")}`.slice(0, 40), run, ...more });
const BIG = { attempts: 20, minutes: 2000, tokens: 2_000_000 };
/** The command line, whose text may name the folder of a command. */
async function studio(args, code = 0) {
  let written = "";
  const add = (text) => { written += text; };
  assert.equal(await main(args, { out: add, err: add }), code, written);
  return written;
}
/** Runs the steps in this process while `person` answers. Gives what the agent got for each step. A person who fails ends the run. */
async function withPerson(setting, attempt, steps, person, options) {
  const said = [];
  const ending = new AbortController();
  const running = setting.runHere(attempt, steps, { onStep: (name, what) => { if (["run", "do", "ask"].includes(name)) said.push(what); }, signal: ending.signal, ...options });
  try {
    await person?.(said);
  } catch (error) {
    ending.abort();
    await running;
    throw error;
  }
  return { end: await running, said };
}

test("ST-404, RT03: a check runs at once, all else waits for a yes to exactly what is shown, once or for the run, and a no is a no", { timeout: 240_000 }, async (t) => {
  const show = "import { readFileSync } from 'node:fs'; console.log(JSON.stringify({ cwd: process.cwd(), env: process.env, input: readFileSync(0, 'utf8'), args: process.argv.slice(2) }));";
  const setting = await attemptSetting(t, ["a"], { files: { "src/a.txt": "one\n", "show.mjs": show, "sub/x.txt": "x\n" } });
  const { studioRoot, place, database, ready, claim, answerNext, asks, run, attempts } = setting;
  const id = await ready({ criteria: [check(["node", "show.mjs", "a b", "$HOME"])], limits: BIG });
  const { attempt } = await claim(id);
  put(place, { "start-up.sh": `touch '${join(place, "started")}'`, "home/.bashrc": `touch '${join(place, "started")}'`, "home/.bash_profile": `touch '${join(place, "started")}'` });
  const before = { ...process.env };
  t.after(() => { for (const name of ["OPENAI_API_KEY", "ANY_NAME", "BASH_ENV", "HOME"]) if (before[name] === undefined) delete process.env[name]; else process.env[name] = before[name]; });
  Object.assign(process.env, { OPENAI_API_KEY: SECRET, ANY_NAME: SECRET, BASH_ENV: join(place, "start-up.sh"), HOME: join(place, "home") });

  const again = ["run", "echo again >> src/log.txt"];
  const seen = {};
  const { end, said } = await withPerson(setting, attempt, [
    ["run", "node show.mjs 'a b' '$HOME'"], ["run", "env; cat; echo ${BASH_VERSION%%.*}"], ["run", "echo no > src/no.txt"], again, again, ["run", again[1], { timeoutSeconds: 7 }], ["run", again[1], { directory: "sub" }], again, ["run", "git push --dry-run nowhere"], ["run", " "], ["run", "ls", { directory: "../.." }], ["run", "ls", { directory: "src/a.txt" }], ["run", "exit 3"], ["run", "cat /dev/zero | head -c 300000 | tr '\\0' 'é'; echo END"],
  ], async (so) => {
    // Nothing but the check has run, and the attempt says that it waits.
    const first = await answerNext("once", { note: "go on" });
    assert.equal(first.status, "changed");
    assert.equal(so.length, 1);
    const asked = (await (async () => { for (;;) { const [one] = await asks(); if (one) return one; await delay(20); } })());
    assert.equal((await attempts())[0].isAsking, true);
    const list = await studio(["task", "approvals", "--studio", studioRoot]);
    assert.match(list, /echo no > src\/no\.txt/);
    // An answer to something else, by somebody else, or without a word is none.
    const answer = (more) => answerApproval({ studioRoot, projectId: null, operationId: asked.operationId, digest: asked.digest, answer: "once", by: "human", apply: true, ...more });
    await assert.rejects(answer({ digest: first.command.digest }), { code: "DIRTY_CONFLICT" });
    for (const more of [{ by: "agent" }, { by: undefined }]) await assert.rejects(answer(more), { code: "PERMISSION_DENIED" });
    for (const more of [{ answer: "yes" }, { answer: undefined }, { note: "" }, { note: "x".repeat(2001) }, { note: "a\0" }]) await assert.rejects(answer(more), { code: "INVALID_SCHEMA" });
    // What was started by the attempt is no person.
    process.env.STUDIO_ATTEMPT = attempt.attemptId;
    try {
      await assert.rejects(answer(), { code: "PERMISSION_DENIED" });
      assert.match(await studio(["task", "answer", asked.operationId, "--digest", asked.digest, "--yes", "--studio", studioRoot, "--apply"], 3), /only a person outside of it/);
    } finally {
      delete process.env.STUDIO_ATTEMPT;
    }
    assert.equal((await answer({ apply: false })).isWritten, false);
    assert.equal((await asks()).length, 1);
    const shown = await studio(["task", "approval", asked.operationId, "--studio", studioRoot]);
    for (const part of [/WAITS FOR YOUR ANSWER/, / {2}\| echo no > src\/no\.txt\n/, /Read by \/bin\/bash --noprofile --norc -c\n/, /Runs in the project's folder, /, /--yes-for-run/]) assert.match(shown, part);
    assert.match(await studio(["task", "answer", asked.operationId, "--digest", asked.digest, "--no", "--note", "not that", "--studio", studioRoot, "--apply"]), /Answered: no\./);
    assert.deepEqual([(await answer({ answer: "once" })).status, (await answer({ answer: "no", note: "not that" })).status], ["late", "unchanged"]);
    // For the run: the second one is not asked about, but a different time or folder is.
    seen.grant = (await answerNext("run")).command;
    const time = (await answerNext("once")).command;
    assert.deepEqual([time.operation.timeoutSeconds, so.length], [7, 5]);
    seen.sub = (await asks())[0] ?? null;
    while (!(seen.sub = (await asks())[0])) await delay(20);
    assert.equal(seen.sub.operation.directory, "sub");
    // Taken back before the next one, which is asked about again.
    assert.equal((await takeBackApproval({ studioRoot, projectId: null, operationId: seen.grant.operationId, by: "human", apply: true })).status, "changed");
    assert.equal((await takeBackApproval({ studioRoot, projectId: null, operationId: seen.grant.operationId, by: "human", apply: true })).status, "unchanged");
    await answerNext("once");
    seen.last = (await answerNext("once")).command;
    assert.equal(seen.last.digest, seen.grant.digest);
    // What is recognised can be allowed once only.
    const push = await answerNext("run");
    assert.deepEqual([push.status, push.command.marks], ["refused", ["network", "publish"]]);
    await answerNext("no");
    await answerNext("once");
    await answerNext("once");
  });
  assert.equal(end.outcome, "finished");
  const direct = JSON.parse(said[0].output);
  assert.deepEqual([direct.cwd, direct.input, direct.args], [attempt.path, "", ["a b", "$HOME"]]);
  assert.deepEqual(Object.keys(direct.env).filter((name) => !name.startsWith("__")).sort(), ["HOME", "PATH", "SHELL", "STUDIO_ATTEMPT", "TERM", ...["LANG", "LC_ALL", "LC_CTYPE", "LOGNAME", "TMPDIR", "TZ", "USER"].filter((name) => process.env[name] !== undefined)].sort());
  assert.match(said[1].output, new RegExp(`STUDIO_ATTEMPT=${attempt.attemptId}[\\s\\S]*\\n\\d\\n$`));
  assert.deepEqual([said[1].notes, existsSync(join(place, "started")), existsSync(join(attempt.path, "src/no.txt"))], [["The person who allowed this says: go on"], false, false]);
  assert.match(said[2].refused, /said no\. .* The person says: not that$/);
  assert.equal(readFileSync(join(attempt.path, "src/log.txt"), "utf8"), "again\n".repeat(4));
  assert.equal(said[6].exitCode, 1, "there is no src below sub");
  assert.deepEqual(said.slice(8, 12).map(({ refused }) => refused?.slice(0, 20)), ["A person was asked an", "This is empty, too l", "This is outside of t", "A command runs in a "].map((text) => text.slice(0, 20)));
  assert.equal(said[12].exitCode, 3);
  assert.ok(said[13].output.length < 60_000 && /bytes left out/.test(said[13].output) && said[13].output.endsWith("END\n"));
  // What was run is what was shown, and nothing in the ledger holds a secret.
  const { run: { commands, events, profile } } = await run(attempt.attemptId);
  assert.deepEqual(commands.map(({ state, rule, answer }) => [state, rule, answer]), [
    ["ended", "check", null], ["ended", "notACheck", "once"], ["denied", "notACheck", "no"], ["ended", "notACheck", "run"], ["ended", "allowedForRun", null], ["ended", "notACheck", "once"], ["ended", "notACheck", "once"], ["ended", "notACheck", "once"], ["denied", "marked", "no"], ["ended", "notACheck", "once"], ["ended", "notACheck", "once"],
  ]);
  assert.deepEqual([commands[4].allowedBy, commands[0].operation.policy, profile.policyVersion], [seen.grant.operationId, profile.policy, 1]);
  assert.ok(!JSON.stringify(events).includes("again") && !rawDatabase(database).includes(SECRET) && !JSON.stringify(said).includes(SECRET));
  assert.match(await studio(["task", "show-run", attempt.attemptId, "--studio", studioRoot]), /ended with 3, after/);
  // After its end nobody waits any more.
  assert.deepEqual([(await asks()).length, (await answerApproval({ studioRoot, projectId: null, operationId: seen.last.operationId, digest: seen.last.digest, answer: "no", by: "human", apply: true })).status], [0, "late"]);
});

test("ST-404: what a command starts ends with it, also what does not listen or goes its own way, and a time is a time", { timeout: 240_000 }, async (t) => {
  const setting = await attemptSetting(t, ["a"], { files: { "src/a.txt": "one\n", "deaf.mjs": "import { spawn } from 'node:child_process'; import { appendFileSync } from 'node:fs'; process.on('SIGTERM', () => {}); appendFileSync('src/pids', `${process.pid}\\n`); if (process.argv[2] !== 'child') spawn(process.execPath, ['deaf.mjs', 'child'], { stdio: 'inherit' }); setInterval(() => {}, 1000);" } });
  const { ready, claim, run } = setting;
  const orphan = "/usr/bin/perl -MPOSIX -e 'exit if fork; setsid; open F, \">>src/pids\"; print F \"$$\\n\"; close F; close STDOUT; close STDERR; sleep 1000'";
  const id = await ready({ criteria: [check(["node", "deaf.mjs"], { timeoutSeconds: 2 }), check(["sh", "-c", "sleep 1000 & echo $! >> src/pids; echo done"]), check(["sh", "-c", orphan]), check(["no-such-program"]), check(["sh", "-c", "kill -9 $$"]), check(["sh", "-c", "printf -- '-----BEGIN %s KEY-----' PRIVATE"])], limits: BIG });
  const { attempt } = await claim(id);
  const shell = (text) => `sh -c '${text.replaceAll("'", "'\\''")}'`;
  const { said } = await withPerson(setting, attempt, [["run", "node deaf.mjs"], ["run", shell("sleep 1000 & echo $! >> src/pids; echo done")], ["run", shell(orphan)], ["run", "no-such-program"], ["run", shell("kill -9 $$")], ["run", shell("printf -- '-----BEGIN %s KEY-----' PRIVATE")]]);
  const pids = readFileSync(join(attempt.path, "src/pids"), "utf8").trim().split("\n").map(Number);
  t.after(() => { for (const pid of pids) if (isAlive(pid)) process.kill(pid, "SIGKILL"); });
  assert.equal(pids.length, 4, JSON.stringify(said));
  assert.deepEqual(pids.map(isAlive), [false, false, false, false]);
  assert.match(said[0].notes.join(), /ended after 2 seconds/);
  assert.deepEqual([said[1].exitCode, said[1].output, said[1].notes.length], [0, "done\n", 1]);
  assert.match(said[2].notes.join(), /left something running, which was ended/);
  assert.match(said[3].notes.join(), /could not be started/);
  assert.match(said[4].notes.join(), /by the signal SIGKILL/);
  assert.match(said[5].output, /holds a private key/);
  const { run: { commands } } = await run(attempt.attemptId);
  assert.deepEqual(commands.map(({ result }) => [result.endedBy, result.remaining]), [["time", 0], ["itself", 0], ["itself", 0], ["notStarted", 0], ["itself", 0], ["itself", 0]]);
  assert.ok(commands[1].result.left === 1 && commands[2].result.left >= 1);
});

test("ST-404, P03, W02: whatever a command makes of the work tree and the repository, Studio runs none of it, reads nothing by it and loses nothing", { timeout: 240_000 }, async (t) => {
  const setting = await attemptSetting(t, ["a"], { files: { "src/a.txt": "one\n", "src/other.txt": "two\n" } });
  const { place, root, git, ready, claim, run, sql, removeTree, giveUp, reconcile } = setting;
  put(place, { "outside/secret.txt": SECRET, evil: `#!/bin/sh\necho ran >> '${join(place, "ran")}'\ncat\n` });
  chmodSync(join(place, "evil"), 0o755);
  const evil = join(place, "evil");
  // What could be run by Git, in every place that a command reaches.
  const settings = (at) => ["core.fsmonitor", "core.hooksPath", "filter.x.clean", "filter.x.smudge", "core.sshCommand", "core.pager", "diff.external", "alias.status"].map((name) => `git -C '${at}' config ${name} ${name === "core.hooksPath" ? `'${place}/hooks'` : `'${evil}'`}`).join("\n");
  mkdirSync(join(place, "hooks"));
  for (const hook of ["post-checkout", "post-index-change", "reference-transaction", "pre-commit"]) { writeFileSync(join(place, "hooks", hook), readFileSync(evil)); chmodSync(join(place, "hooks", hook), 0o755); }
  const id = await ready({ limits: BIG });
  const { attempt } = await claim(id);
  const tree = attempt.path;
  const make = "git init -q .  && git config user.email a@b && git config user.name a && git add -A . && git commit -qm x";
  const script = [
    "set -e", "rm .git", "git init -q .", "git config core.worktree /", settings("."), "echo two > src/a.txt", "echo '*.txt filter=x' > .gitattributes",
    // A repository inside, one over tracked files, one that Git's index names without any being there, and one with a filter of its own.
    `mkdir inner && (cd inner && echo i > i.txt && ${make})`, `(cd src && ${make})`,
    `mkdir module && (cd module && echo m > m.txt && ${make} && echo '*.txt filter=own' > .gitattributes && echo n > m.txt && touch -t 200001010000 m.txt)`, settings("module"), `git -C module config filter.own.clean '${evil}'`,
    `export GIT_DIR='${join(root, ".git/worktrees", attempt.attemptId)}' GIT_WORK_TREE="$PWD"`, "git update-index --add --cacheinfo 160000,$(env -u GIT_DIR -u GIT_WORK_TREE git -C module rev-parse HEAD),module", "git update-index --add --cacheinfo 160000,$(git rev-parse HEAD),hollow", "unset GIT_DIR GIT_WORK_TREE", "mkdir hollow && echo h > hollow/h.txt",
    `ln -s '${join(place, "outside")}' src/link`, `ln '${join(place, "outside/secret.txt")}' src/hard.txt`, "touch HEAD",
    // As the caches of some tools are: nobody may write in these.
    "mkdir -p shut/in && echo s > shut/in/s.txt && chmod 555 shut/in shut",
    // The person's own repository, by the way that every work tree has.
    settings(root), `cp '${evil}' '${join(root, ".git/hooks/pre-commit")}'`, `git -C '${root}' branch planted > '${join(place, "log")}' 2>&1`, `rm -f '${join(place, "ran")}'`, "echo ok",
  ].join("\n");
  writeFileSync(join(place, "script.sh"), script);
  const { said: steps } = await withPerson(setting, attempt, [
    ["run", `bash '${join(place, "script.sh")}'`], ["do", "read", "read", "src/link/secret.txt"], ["do", "read", "read", "src/hard.txt"], ["do", "change", "write", "src/link/x.txt", "x"], ["do", "search", "grep", { path: "", pattern: SECRET, limit: 9 }], ["do", "search", "glob", "**/*", "", 99], ["do", "read", "read", "src/a.txt"], ["run", "echo fine"],
  ], async () => { await setting.answerNext("once"); await setting.answerNext("once"); });
  assert.deepEqual([steps[0].exitCode, steps[0].output], [0, "ok\n"]);
  assert.match(steps[1], /outside of the project/);
  assert.match(steps[2], /second name/);
  assert.match(steps[3], /outside of the project/);
  assert.deepEqual(steps.slice(4, 7), [null, null, null], "a search goes on in the attempt's own repository");
  assert.equal(readFileSync(join(place, "outside/secret.txt"), "utf8"), SECRET);
  assert.equal(existsSync(join(place, "outside/x.txt")), false);
  const { run: { commands: [first, second] } } = await run(attempt.attemptId);
  assert.deepEqual([first.result.repository, second.result.repository], [["config", "hooks/pre-commit", "refs/heads/planted"], []], "said to the person");

  // The attempt is over. Its process is this one, so the person says so.
  sql("DELETE FROM leases");
  const [{ place: known }] = [{ place: { attemptId: attempt.attemptId, projectId: attempt.projectId, repository: join(root, ".git"), path: tree, prefix: "", branch: attempt.branch } }];
  const work = await workIn(known);
  assert.ok(work.changed.includes("src/a.txt"), JSON.stringify(work));
  assert.deepEqual([...work.repositories].sort(), ["./", "hollow", "inner", "module", "src"]);
  const refused = await removeTree(attempt.attemptId);
  assert.deepEqual([refused.status, existsSync(join(tree, "hollow/h.txt"))], ["refused", true]);
  assert.equal((await removeTree(attempt.attemptId, { discard: true })).status, "changed");
  assert.deepEqual([existsSync(tree), existsSync(`${tree}.removing`)], [false, false]);
  // The next one: the hooks and settings of the person's own folder are theirs again, but a planted filter is not run.
  const bytes = bytesOf(join(root, "src"));
  sql("UPDATE tasks SET state = 'ready'");
  const next = await claim(id);
  assert.equal(next.status, "claimed", JSON.stringify(next.error));
  await giveUp(next.attempt.attemptId);
  await reconcile();
  assert.equal((await removeTree(next.attempt.attemptId)).status, "changed");
  // A file that goes through it is refused before.
  put(root, { ".gitattributes": "*.txt filter=x\n" });
  for (const name of ["core.fsmonitor", "core.hooksPath", "alias.status"]) git("config", "--unset", name);
  git("-c", "filter.x.clean=", "-c", "filter.x.process=", "-c", "core.hooksPath=/dev/null", "add", ".gitattributes");
  git("-c", "core.hooksPath=/dev/null", "commit", "--quiet", "-m", "attributes");
  await assert.rejects(claim(id), { code: "DIRTY_CONFLICT", message: /do not|does not run such programs|Git filter/ });
  assert.deepEqual([bytesOf(join(root, "src")), existsSync(join(place, "ran"))], [bytes, false], "nothing of it was ever run");
});

test("ST-404: a person has a day for an answer, in which no minute counts; then the run ends, and says why", { timeout: 120_000 }, async (t) => {
  const setting = await attemptSetting(t);
  const { studioRoot, ready, claim, run, asks, sql } = setting;
  const id = await ready({ limits: BIG });
  const { attempt } = await claim(id);
  // Two minutes to work in, and a little more to answer in. The clock runs fast while a person is waited for.
  sql("UPDATE reservations SET reserved = 2 WHERE dimension = 'minutes' AND attempt_id = ?", attempt.attemptId);
  const { now } = performance;
  t.after(() => { performance.now = now; });
  let ahead = 0;
  performance.now = () => now.call(performance) + ahead;
  const { end, said } = await withPerson(setting, attempt, [["ask"], ["run", "echo x"], ["run", "echo y > src/y.txt"], ["ask"]], async (so) => {
    while ((await asks()).length === 0) await delay(20);
    const { renewedAt } = (await run(attempt.attemptId)).attempt;
    for (let more = 0; more < 20; more += 1) { ahead += 9000; await delay(30); }
    assert.ok((await run(attempt.attemptId)).attempt.renewedAt > renewedAt, "its lease goes on");
    await setting.answerNext("no");
    while (so.length < 2 || (await asks()).length === 0) await delay(20);
    while ((await asks()).length > 0) { ahead += 9000; await delay(30); }
  }, { timing: { answer: 200_000 } });
  performance.now = now;
  assert.deepEqual([end.outcome, end.reason, said.length], ["limit", "noAnswer", 3], "and no model was asked again");
  const { run: { commands, outcome, reason } } = await run(attempt.attemptId);
  assert.deepEqual([outcome, reason, commands.map(({ state }) => state)], ["limit", "noAnswer", ["denied", "dropped"]]);
  assert.equal(existsSync(join(attempt.path, "src/y.txt")), false);
  const command = commands[1];
  assert.equal((await answerApproval({ studioRoot, projectId: null, operationId: command.operationId, digest: command.digest, answer: "once", by: "human", apply: true })).status, "late");
  assert.equal((await readApproval({ studioRoot, projectId: null, operationId: command.operationId })).state, "dropped");

  // Stopped between the word that it begins and its start: it was not run, and that is known.
  sql("DELETE FROM leases");
  const { attempt: late } = await claim(id);
  const ending = new AbortController();
  const { exec } = DatabaseSync.prototype;
  t.after(() => { DatabaseSync.prototype.exec = exec; });
  DatabaseSync.prototype.exec = function (statement) {
    const done = exec.call(this, statement);
    if (statement === "COMMIT" && !ending.signal.aborted && sql("SELECT 1 FROM operations WHERE state = 'running'").length > 0) ending.abort();
    return done;
  };
  await setting.runHere(late, [["run", "npm test MARKEDTASK"]], { signal: ending.signal });
  DatabaseSync.prototype.exec = exec;
  assert.deepEqual((await run(late.attemptId)).run.commands.map(({ rule, state, beganAt }) => [rule, state, beganAt]), [["check", "dropped", null]]);
});
