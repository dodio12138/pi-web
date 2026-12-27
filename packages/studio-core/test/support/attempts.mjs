// A Studio whose project `a` is in a real Git repository, with tasks to claim.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import {
  acceptResult, answerApproval, checkResult, claimTask, collectResult, endAttempt, giveUpAttempt, judgeCriterion, listApprovals, listAttempts, previewMerge, readAttempt, readChanges, readReview, readRun, reconcileAttempts, removeAttemptTree, renewLease,
  runAttempt, sendBack, startAttempt, startRun, stopAttempt, takeUpResult,
} from "../../src/execution/index.ts";
import { COMMAND_POLICY_DIGEST, commandEnvironment, decide, operationDigest, operationOf } from "../../src/execution/command-rules.ts";
import { askForOperation } from "../../src/execution/operations.ts";
import { beginRun } from "../../src/execution/runs.ts";
import { openDiskStore } from "../../src/registry/index.ts";
import { setTimeout as delay } from "node:timers/promises";
import { createId } from "../../src/index.ts";
import { gitIn } from "./applied-projects.mjs";
import { startWorker } from "./databases.mjs";
import { fakeHost } from "./fake-host.mjs";
import { taskSetting } from "./tasks.mjs";

// Nothing of this machine's own settings, for the Git that Studio starts, too.
Object.assign(process.env, { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" });

/** Writes files, by their path. */
export function put(root, files) {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(join(root, dirname(path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
}

/** Everything below a folder with the digest of its bytes, but for what `isLeftOut` names. */
export function bytesOf(root, isLeftOut = () => false) {
  return Object.fromEntries(readdirSync(root, { recursive: true }).filter((name) => !isLeftOut(name)).sort().map((name) => {
    const path = join(root, name);
    const stat = lstatSync(path);
    return [name, stat.isDirectory() ? "/" : stat.isSymbolicLink() ? `-> ${readlinkSync(path)}` : `${stat.mode.toString(8)} ${createHash("sha256").update(readFileSync(path)).digest("hex")}`];
  }));
}
/** What Git keeps about the work trees and branches of attempts. The rest of a person's repository has to stay as it is, byte for byte. */
export const isOfAttempts = (name) => /(^|\/)\.git\/(worktrees|refs\/heads\/studio|logs\/refs\/heads\/studio)($|\/)/.test(name);

/** `names`: the projects. Only the first has a repository. */
export async function attemptSetting(t, names = ["a"], { files = { "src/a.txt": "one\n" }, isCommitted = true, ...places } = {}) {
  const setting = await taskSetting(t, names, places);
  const { studioRoot, place, projects, database } = setting;
  const store = openDiskStore(studioRoot);
  const root = places.rootOf?.("a") ?? join(place, "a");
  mkdirSync(join(place, "home"));
  const git = (...args) => gitIn(root, join(place, "home"))(...args);
  put(root, files);
  if (isCommitted) {
    git("init", "--quiet", "--initial-branch", "main");
    git("add", ".");
    git("commit", "--quiet", "-m", "synthetic");
  }
  const at = { studioRoot, store };
  /** Reads or changes the database behind Studio's back. */
  const sql = (statement, ...params) => {
    const db = new DatabaseSync(database);
    try {
      db.exec("PRAGMA busy_timeout = 10000");
      return db.prepare(statement).all(...params).map((row) => ({ ...row }));
    } finally {
      db.close();
    }
  };
  const markOf = (attemptId, top = root) => join(top, ".git/worktrees", attemptId, "studio-run.json");
  const claim = (taskId, options) => claimTask({ ...at, projectId: projects.a, by: "human", apply: true, ...(taskId ? { taskId, revision: 1 } : {}), ...options });
  const close = (attemptId) => sql("DELETE FROM leases WHERE attempt_id = ?", attemptId);
  /** As if the computer had been started anew since: the process that was let in ran before that. */
  const restarted = (attemptId, top) => {
    const other = (text) => JSON.stringify({ ...JSON.parse(text), boot: "another start" });
    if (existsSync(markOf(attemptId, top))) writeFileSync(markOf(attemptId, top), other(readFileSync(markOf(attemptId, top), "utf8")));
    for (const { process } of sql("SELECT process FROM leases WHERE attempt_id = ? AND process IS NOT NULL", attemptId)) sql("UPDATE leases SET process = ? WHERE attempt_id = ?", other(process), attemptId);
  };
  const ofAttempt = (attemptId) => ({ ...at, projectId: null, attemptId, by: "human", apply: true });
  return {
    ...setting, store, root, git, trees: `${root}-worktrees`,
    in: (directory) => gitIn(directory, join(place, "home")),
    /** A released task. */
    async ready(more, project = "a") {
      const taskId = await setting.create(more, project);
      await setting.release(taskId);
      return taskId;
    },
    claim,
    attempts: (projectId = null) => listAttempts({ studioRoot, projectId }),
    attempt: (attemptId) => readAttempt({ studioRoot, projectId: null, attemptId }),
    giveUp: (attemptId, options) => giveUpAttempt({ ...ofAttempt(attemptId), ...options }),
    removeTree: (attemptId, options) => removeAttemptTree({ ...ofAttempt(attemptId), ...options }),
    reconcile: (options) => reconcileAttempts({ ...at, apply: true, ...options }),
    start: ({ attemptId, fence }, pid) => startAttempt({ studioRoot, attemptId, fence, pid }),
    renew: ({ attemptId, fence }) => renewLease({ studioRoot, attemptId, fence }),
    end: ({ attemptId, fence }, outcome = "failed", used = { minutes: 1, tokens: 10 }) => endAttempt({ studioRoot, attemptId, fence, outcome, used }),
    /** An attempt that has ended by itself, after `work` was done in its folder: files by their path, or a function that is given it. Nobody writes there any more. */
    async worked(taskId, work = {}, { outcome = "finished", ...options } = {}) {
      const { attempt } = await claim(taskId, options);
      const at = { studioRoot, attemptId: attempt.attemptId, fence: attempt.fence };
      await startAttempt(at);
      if (typeof work === "function") await work(attempt.path);
      else put(attempt.path, work);
      await endAttempt({ ...at, outcome, used: { minutes: 1, tokens: 10 } });
      restarted(attempt.attemptId);
      close(attempt.attemptId);
      return attempt;
    },
    /** This process stands for its runner and goes on, so nobody could say that it is over. */
    close,
    collect: (attemptId, options) => collectResult({ ...ofAttempt(attemptId), ...options }),
    changes: (attemptId, path) => readChanges({ studioRoot, projectId: null, attemptId, path }),
    review: (attemptId) => readReview({ studioRoot, projectId: null, attemptId }),
    check: (attemptId, digest, options) => checkResult({ ...ofAttempt(attemptId), digest, ...options }),
    judge: (attemptId, digest, criterionId, isPassed = true, options = {}) => judgeCriterion({ ...ofAttempt(attemptId), digest, criterionId, isPassed, ...options }),
    accept: (attemptId, digest, options) => acceptResult({ ...ofAttempt(attemptId), revision: 1, digest, ...options }),
    sendBack: (attemptId, digest, options) => sendBack({ ...ofAttempt(attemptId), revision: 1, digest, note: "Once more.", goesOn: false, ...options }),
    takeUp: (attemptId, digest, options) => takeUpResult({ ...ofAttempt(attemptId), revision: 1, digest, ...options }),
    merge: (attemptId) => previewMerge({ studioRoot, projectId: null, attemptId }),
    /** What is known of a run. */
    run: (attemptId) => readRun({ studioRoot, projectId: null, attemptId }),
    /** Runs it in this process, with an agent that does what `steps` say. It never counts as over: this process goes on. */
    runHere: ({ attemptId, fence }, steps, { timing, signal, onBegun, ...options } = {}) =>
      runAttempt({ ...at, attemptId, fence, host: fakeHost(steps, options), model: "one", signal, onBegun, timing: { look: 20, ...timing } }),
    /** The same in a process of its own; `log` gives what its agent has done so far. */
    async runAlone({ attemptId }, steps, options = {}) {
      const log = join(place, `log-${attemptId}`);
      writeFileSync(log, "");
      writeFileSync(join(place, `run-${attemptId}.json`), JSON.stringify({ steps, log, ...options }));
      const started = await startRun({ ...at, projectId: null, attemptId, by: "human", host: fakeHost([]), model: "one", runner: RUN_WORKER });
      return { ...started, log: () => readFileSync(log, "utf8").trim().split("\n") };
    },
    /** What waits for a person. */
    asks: () => listApprovals({ studioRoot, projectId: null }),
    /** Waits until something is asked, and answers it as it is shown. */
    async answerNext(answer, options) {
      for (let tries = 0; ; tries += 1) {
        const [asked] = await listApprovals({ studioRoot, projectId: null });
        if (asked) return answerApproval({ studioRoot, projectId: null, operationId: asked.operationId, digest: asked.digest, answer, by: "human", apply: true, ...options });
        if (tries > 2000) throw new Error("nothing was asked");
        await delay(20);
      }
    },
    /** A run that is only written down: this process stands for its runner, and starts nothing. */
    async begun(attempt) {
      const report = { studioRoot, attemptId: attempt.attemptId, fence: attempt.fence };
      await startAttempt(report);
      await beginRun({ ...report, runId: createId("run"), profile: { policy: COMMAND_POLICY_DIGEST }, handoff: {} });
      return report;
    },
    /** A command as the runner would ask for it, and the question. */
    async question(report, text, more = {}) {
      const operation = { ...operationOf({ text }, { criteria: [], directory: "", folder: "/x", environment: commandEnvironment({ PATH: "/bin" }, {}), attemptId: report.attemptId, fence: report.fence, taskRevision: 1 }), ...more };
      const { rule, marks } = decide(operation, { criteria: [], allowed: new Set() });
      const wanted = { operation, digest: operationDigest(operation), rule, marks, callId: "c" };
      return { wanted, operationId: await askForOperation({ ...report, wanted }) };
    },
    /** Waits until the process that was let in is gone. Looking at all processes for that takes much longer. */
    async gone(attemptId) {
      const [{ process: known }] = sql("SELECT process FROM leases WHERE attempt_id = ?", attemptId);
      for (let tries = 0; known; tries += 1) {
        try { process.kill(JSON.parse(known).pid, 0); } catch { return; }
        if (tries > 2000) throw new Error("it does not end");
        await delay(20);
      }
    },
    stop: (attemptId, options) => stopAttempt({ ...ofAttempt(attemptId), ...options }),
    sql,
    markOf,
    restarted,
    /** Attempts, reservations and leases as the database has them, in few words. */
    ledger: () => ({
      attempts: sql("SELECT number, status FROM attempts ORDER BY claimed_at, number").map(({ number, status }) => `${number} ${status}`), leases: sql("SELECT count(*) AS count FROM leases")[0].count,
      pending: sql("SELECT topic FROM outbox WHERE done_at IS NULL").map(({ topic }) => topic), reserved: sql("SELECT count(*) AS count FROM reservations WHERE state = 'reserved'")[0].count,
    }),
  };
}

/** A program that stands in for whoever works on an attempt. Killed when the test ends, with all of its group. */
export async function runner(t, { cwd = "/", env = {}, script = "" } = {}) {
  const child = spawn(process.execPath, ["-e", `${script}; process.stdout.write("up\\n"); setInterval(() => {}, 1000);`], { cwd, env: { PATH: process.env.PATH, ...env }, stdio: ["ignore", "pipe", "ignore"], detached: true });
  const exited = new Promise((resolve) => { child.once("exit", resolve); });
  let text = "";
  await new Promise((resolve) => { child.stdout.on("data", (more) => { text += more; if (text.endsWith("up\n")) resolve(); }); });
  const stop = async () => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); await exited; };
  t.after(async () => {
    try { process.kill(-child.pid, "SIGKILL"); } catch { /* None is left. */ }
    await stop();
  });
  return { pid: child.pid, stop, said: text.split("\n").slice(0, -2) };
}
const RUN_WORKER = fileURLToPath(new URL("./run-worker.mjs", import.meta.url));
const WORKER = fileURLToPath(new URL("./attempt-worker.mjs", import.meta.url));
export const attemptWorker = (t, work, stopAt) => startWorker(t, "run", { work, stopAt }, WORKER);
