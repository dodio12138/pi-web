import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { forgetRun, resumeApply, runOf, startApply } = await jiti.import("./studio-runs.ts");
const { StudioCallError } = await jiti.import("./studio-client.ts");

const KEY = "pi-web:studio-apply";
const stored = new Map();
globalThis.window = { sessionStorage: { getItem: (name) => stored.get(name) ?? null, setItem: (name, value) => stored.set(name, value) } };
const requestFor = (cwd) => ({ cwd, mode: "install", digest: "sha256:1" });
const done = { status: "applied", replaced: null };
const network = () => new StudioCallError(0, { code: "NETWORK", message: "" });
const busy = () => new StudioCallError(409, { code: "SOURCE_UNAVAILABLE", message: "", details: { reason: "busy" } });
/** Answers in turn; one that is an error is thrown. */
function answers(...list) {
  const asked = [];
  return { asked, wait: async () => {}, apply: async (request) => { asked.push(request); const next = list.shift(); if (next instanceof Error) throw next; return next; } };
}

test("an apply is sent once however often it is asked for, and another project's goes beside it", async () => {
  let finish;
  const sent = [];
  const apply = (request) => { sent.push(request.cwd); return new Promise((resolve) => { finish = resolve; }); };
  const first = startApply(requestFor("/a"), { apply });
  await startApply(requestFor("/a"), { apply });
  assert.deepEqual([sent, runOf("/a").state, runOf("/b")], [["/a"], "running", null]);
  forgetRun("/a");
  assert.equal(runOf("/a").state, "running", "one that runs is not forgotten");
  assert.deepEqual(JSON.parse(stored.get(KEY)), { "/a": requestFor("/a") }, "for a page that is reloaded meanwhile");
  finish(done);
  await first;
  assert.deepEqual([runOf("/a").state, runOf("/a").answer], ["done", done]);
  assert.deepEqual(JSON.parse(stored.get(KEY)), {});
  forgetRun("/a");
  assert.equal(runOf("/a"), null);
});

test("without an answer the same is sent again, and what that finds busy is most likely itself", async () => {
  const given = answers(network(), busy(), done);
  await startApply(requestFor("/c"), given);
  assert.equal(runOf("/c").state, "done");
  assert.equal(new Set(given.asked).size, 1, "the same request each time");

  const other = answers(busy(), done);
  await startApply(requestFor("/d"), other);
  assert.deepEqual([runOf("/d").state, runOf("/d").error.code, other.asked.length], ["failed", "SOURCE_UNAVAILABLE", 1], "somebody else is at work");

  const away = answers(...Array.from({ length: 9 }, network));
  await startApply(requestFor("/e"), away);
  assert.deepEqual([runOf("/e").error.code, away.asked.length], ["NETWORK", 5]);
  await startApply(requestFor("/e"), answers(done));
  assert.equal(runOf("/e").state, "done", "and may be tried again");
});

test("a reloaded page asks for the answer it did not wait for, and only for its own folder", async () => {
  stored.set(KEY, JSON.stringify({ "/f": requestFor("/f") }));
  const { fetch } = globalThis;
  const asked = [];
  globalThis.fetch = async (url, { body }) => { asked.push([url, JSON.parse(body)]); return Response.json({ status: "unchanged", replaced: null }); };
  try {
    resumeApply("/g");
    assert.equal(asked.length, 0);
    resumeApply("/f");
    assert.equal(runOf("/f").state, "running");
    while (runOf("/f").state === "running") await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual([asked, runOf("/f").answer.status], [[["/api/studio/apply", requestFor("/f")]], "unchanged"]);
    resumeApply("/f");
    assert.equal(asked.length, 1);
    stored.set(KEY, "{");
    resumeApply("/h");
    assert.equal(runOf("/h"), null, "what cannot be read is nothing");
  } finally {
    globalThis.fetch = fetch;
  }
});
