// ST-301: which session belongs to which project, and that nobody else learns of it.
import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdirSync, renameSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { reply, user } from "../../studio-adapter-pi/test/support/sessions.mjs";
import { createId } from "../src/index.ts";
import { listSessions, readEntryText, removeSession } from "../src/context/index.ts";
import { grantRead } from "../src/registry/index.ts";
import { assertCodeAsync } from "./helpers.mjs";
import { studio } from "./support/cli.mjs";
import { BODY, ID, LINES, PLACE, contextSetting, entryIds, head } from "./support/contexts.mjs";
import { stateOf } from "./support/drafts.mjs";

test("ST-301: neither init nor any reading makes the database, and a preview writes nothing", async (t) => {
  const { studioRoot, projects, at, database, file, assign, record, read } = await contextSetting(t);
  const path = file();
  const before = stateOf(studioRoot);
  assert.deepEqual(await listSessions({ ...at, projectId: null }), []);
  await assertCodeAsync(read(createId("session")), "NOT_FOUND_OR_DENIED");
  await assertCodeAsync(record(createId("session")), "NOT_FOUND_OR_DENIED");
  await assertCodeAsync(removeSession({ studioRoot, sessionId: createId("session"), apply: true }), "NOT_FOUND_OR_DENIED");
  assert.deepEqual(await assign(path, "a", { apply: false }), { status: "new", isWritten: false, sessionId: null, hostSessionId: ID, closes: null, folder: `/work/${PLACE}` });
  assert.deepEqual(stateOf(studioRoot), before);

  const { sessionId } = await assign(path, "a");
  assert.ok(existsSync(database));
  const assigned = stateOf(studioRoot);
  assert.deepEqual([(await assign(path, "b", { apply: false })).closes, (await record(sessionId, { apply: false })).added], [{ sessionId, projectId: projects.a }, 7]);
  assert.equal((await removeSession({ studioRoot, sessionId })).isWritten, false);
  assert.equal((await assign(path, "a")).status, "unchanged");
  assert.equal(stateOf(studioRoot)[".studio/db/context.sqlite"].split(" ").slice(4).join(" "), assigned[".studio/db/context.sqlite"].split(" ").slice(4).join(" "));
});

test("ST-301: a session is known by the host's ID: a copy is the same one, a fork and another ID are not", async (t) => {
  const { files, at, projects, file, assign, record } = await contextSetting(t);
  const path = file();
  const { sessionId } = await assign(path, "a");
  await record(sessionId);
  const copy = join(files, "copy.jsonl");
  copyFileSync(path, copy);
  assert.deepEqual(await assign(copy, "a").then(({ status, sessionId: id }) => [status, id]), ["moved", sessionId]);
  assert.equal((await record(sessionId)).status, "unchanged");
  assert.equal((await listSessions({ ...at, projectId: projects.a }))[0].path, copy);

  const fork = await assign(file([head({ id: "fork", parentSession: path }), ...LINES.slice(1)], "fork.jsonl"), "a");
  assert.deepEqual([fork.status, fork.closes], ["new", null]);
  assert.equal((await record(fork.sessionId)).added, 7);
  assert.equal((await listSessions({ ...at, projectId: projects.a })).length, 2);

  // The same ID with other content: nobody can tell which one is meant, so nothing changes without the person's word.
  const other = file([head(), user("x1", null, "another")], "other.jsonl");
  assert.deepEqual(await assign(other, "a").then(({ status, isWritten, sessionId: id }) => [status, isWritten, id]), ["conflict", false, sessionId]);
  assert.equal((await assign(other, "b")).status, "conflict", "for another project, too");
  assert.equal((await listSessions({ ...at, projectId: projects.a }))[0].path, copy);
});

test("ST-301: a moved file is missing until it is assigned from its new place", async (t) => {
  const { at, projects, files, file, assign, record } = await contextSetting(t);
  const path = file();
  const { sessionId } = await assign(path, "a");
  await record(sessionId);
  mkdirSync(join(files, "new"));
  renameSync(path, join(files, "new/s.jsonl"));
  const [missing] = await listSessions({ ...at, projectId: projects.a });
  assert.deepEqual([missing.state, missing.error.code, missing.events], ["unavailable", "SOURCE_UNAVAILABLE", 7]);
  for (const attempt of [record(sessionId), readEntryText({ ...at, projectId: projects.a, sessionId, entryId: "u1" })]) {
    const error = await assertCodeAsync(attempt, "SOURCE_UNAVAILABLE");
    assert.equal(error.details.reason, "missingContent");
    assert.ok(!JSON.stringify(error).includes(PLACE));
  }
  symlinkSync(join(files, "new"), join(files, "link"));
  assert.equal((await assign(join(files, "link/s.jsonl"), "a")).status, "moved");
  const [found] = await listSessions({ ...at, projectId: projects.a });
  assert.deepEqual([found.sessionId, found.state, found.path], [sessionId, "current", join(files, "new/s.jsonl")]);
});

test("ST-301: only a session file that is one is assigned, and only to a registered project", async (t) => {
  const { studioRoot, files, file, assign, projects } = await contextSetting(t);
  const path = file();
  symlinkSync(path, join(files, "link.jsonl"));
  mkdirSync(join(files, "directory.jsonl"));
  const before = stateOf(studioRoot);
  await assertCodeAsync(assign(join(files, "link.jsonl"), "a"), "PERMISSION_DENIED");
  await assertCodeAsync(assign(join(files, "directory.jsonl"), "a"), "SOURCE_UNAVAILABLE");
  await assertCodeAsync(assign(join(files, "none.jsonl"), "a"), "SOURCE_UNAVAILABLE");
  await assertCodeAsync(assign(file("hello\n", "text.jsonl"), "a"), "INVALID_SCHEMA");
  await assertCodeAsync(assign(file([head({ version: 9 })], "newer.jsonl"), "a"), "UNSUPPORTED_VERSION");
  await assertCodeAsync(assign(path, "a", { projectId: createId("project") }), "NOT_FOUND_OR_DENIED");
  await assertCodeAsync(assign(path, "a", { projectId: undefined }), "INVALID_SCHEMA");
  assert.deepEqual(stateOf(studioRoot), before);
  assert.ok(projects.a);
});

test("ST-301, C08: two projects with alike sessions: neither reads, nor learns of, the other's", async (t) => {
  const { studioRoot, at, projects, file, assign, record, read } = await contextSetting(t);
  const mine = await assign(file(), "a");
  const theirs = await assign(file([head({ id: "other" }), ...LINES.slice(1)], "b.jsonl"), "b");
  for (const { sessionId } of [mine, theirs]) await record(sessionId);
  // A grant opens libraries (M1-ADR-0027), never a session.
  await grantRead({ studioRoot, readerId: projects.b, ownerId: projects.a });
  const branchId = (await read(mine.sessionId)).branches[0].branchId;
  const text = (sessionId, projectId, entryId = "u1") => readEntryText({ ...at, projectId, sessionId, entryId });
  const unknown = JSON.stringify(await assertCodeAsync(read(createId("session"), "b"), "NOT_FOUND_OR_DENIED"));
  for (const attempt of [
    () => read(mine.sessionId, "b"), () => read(mine.sessionId, "b", branchId), () => text(mine.sessionId, projects.b), () => text(mine.sessionId, projects.b, "none"),
    () => read(theirs.sessionId, "b", branchId), () => read("ses_1", "b"), () => text(theirs.sessionId, projects.b, "none"),
  ]) assert.equal(JSON.stringify(await assertCodeAsync(attempt(), "NOT_FOUND_OR_DENIED")), unknown);
  // Leaving the project out is not the owner.
  await assertCodeAsync(readEntryText({ ...at, sessionId: mine.sessionId, entryId: "u1" }), "INVALID_SCHEMA");
  await assertCodeAsync(listSessions(at), "INVALID_SCHEMA");
  assert.deepEqual((await listSessions({ ...at, projectId: projects.b })).map(({ sessionId }) => sessionId), [theirs.sessionId]);
  assert.equal((await text(mine.sessionId, projects.a)).blocks[0].text, `${BODY} 问一`);
  assert.equal((await text(mine.sessionId, null)).blocks[0].text, `${BODY} 问一`);
});

test("ST-301: moved to another project, a session begins there with nothing, and comes back to its own record", async (t) => {
  const { studioRoot, at, projects, file, assign, record, read } = await contextSetting(t);
  const path = file();
  const first = await assign(path, "a");
  await record(first.sessionId);
  const second = await assign(path, "b");
  assert.deepEqual([second.status, second.closes], ["new", { sessionId: first.sessionId, projectId: projects.a }]);
  assert.notEqual(second.sessionId, first.sessionId);
  await assertCodeAsync(read(first.sessionId, "a"), "NOT_FOUND_OR_DENIED");
  await assertCodeAsync(read(first.sessionId, "b"), "NOT_FOUND_OR_DENIED");
  assert.equal((await read(second.sessionId, "b")).events.length, 0);
  await record(second.sessionId);
  const [old, now] = [await read(first.sessionId), await read(second.sessionId, "b")];
  assert.deepEqual(entryIds(old), entryIds(now));
  assert.ok(now.events.every(({ projectId }) => projectId === projects.b) && old.events.every(({ projectId }) => projectId === projects.a));
  assert.equal(new Set([...old.events, ...now.events].map(({ eventId }) => eventId)).size, 14);
  assert.deepEqual((await listSessions({ ...at, projectId: projects.a })), []);

  file([...LINES, reply("a4", "a3")]);
  const back = await assign(path, "a");
  assert.deepEqual([back.status, back.sessionId], ["resumed", first.sessionId]);
  assert.equal((await record(first.sessionId)).added, 1);
  assert.deepEqual((await read(first.sessionId, "a")).events.slice(0, 7), old.events);

  for (const [status, isWritten] of [["changed", true], ["unchanged", false]]) assert.deepEqual(await removeSession({ studioRoot, sessionId: first.sessionId, apply: true }), { status, isWritten, projectId: projects.a });
  await assertCodeAsync(read(first.sessionId, "a"), "NOT_FOUND_OR_DENIED");
  await assertCodeAsync(readEntryText({ ...at, projectId: projects.a, sessionId: first.sessionId, entryId: "u1" }), "NOT_FOUND_OR_DENIED");
  await assertCodeAsync(record(first.sessionId), "SOURCE_UNAVAILABLE");
  assert.deepEqual((await listSessions({ ...at, projectId: null })).map(({ state, path: where, events }) => [state, where, events]), [["removed", null, 7], ["removed", null, 8]]);
});

test("ST-301: a closed record is gone on with only by its own project, and only by a file that goes on from it", async (t) => {
  const { studioRoot, file, assign, record, read } = await contextSetting(t);
  const path = file();
  const first = await assign(path, "a");
  await record(first.sessionId);
  await removeSession({ studioRoot, sessionId: first.sessionId, apply: true });
  const other = await assign(path, "b");
  assert.deepEqual([other.status, (await read(other.sessionId, "b")).events.length], ["new", 0]);
  await removeSession({ studioRoot, sessionId: other.sessionId, apply: true });
  file([head(), user("u1", null, "rewritten")]);
  const next = await assign(path, "a");
  assert.equal(next.status, "new");
  assert.notEqual(next.sessionId, first.sessionId);
});

test("ST-301: a session taken out while its text is read is not given out", async (t) => {
  const { studioRoot, at, projects, file, assign, record } = await contextSetting(t);
  const { sessionId } = await assign(file(), "a");
  await record(sessionId);
  const host = { ...at.host, open: async (path) => {
    const opened = await at.host.open(path);
    await removeSession({ studioRoot, sessionId, apply: true });
    return opened;
  } };
  await assertCodeAsync(readEntryText({ studioRoot, host, projectId: projects.a, sessionId, entryId: "u1" }), "NOT_FOUND_OR_DENIED");
});

test("ST-301: the command line, from a file to its text, without a path or body where none belongs", async (t) => {
  const { studioRoot, files, projects, file } = await contextSetting(t);
  const path = file([...LINES, "{", reply("late", "a3")]);
  const run = async (code, ...args) => {
    const written = await studio([...args, "--studio", studioRoot], code);
    assert.ok(!written.includes(files), args.join(" "));
    return written;
  };
  assert.equal(await run(0, "session", "list"), "No session is assigned.\n");
  assert.match(await run(0, "session", "assign", path, "--project", projects.a), /The project gets a new record[^]*Preview only/);
  assert.equal(await run(0, "session", "list"), "No session is assigned.\n");
  const id = /Assigned as (ses_[0-9a-f-]+)\./.exec(await run(0, "session", "assign", path, "--project", projects.a, "--apply"))[1];
  assert.match(await run(0, "session", "record", id), /1 line of the file cannot be used[^]*line 8 {2}line\.syntax\n8 new events, 8 in all\./);
  assert.match(await run(0, "session", "record", id, "--apply"), /Recorded\.\n$/);
  assert.match(await run(0, "session", "record", id, "--apply"), /Nothing is new\. 8 events recorded\.\n$/);
  const { session } = await studio(["session", "show", id, "--project", projects.a, "--studio", studioRoot, "--json"]);
  assert.deepEqual([session.branches.length, session.events.length], [2, 8]);
  const shown = await run(0, "session", "show", id, "--branch", session.branches[1].branchId);
  assert.ok(!shown.includes(BODY));
  assert.deepEqual([...shown.matchAll(/^ {2}\d+ {2}(\S+) /gm)].map(([, entry]) => entry), ["u1", "a1", "u3", "a3", "late"]);
  assert.equal(await run(0, "session", "text", id, "a1", "--project", projects.a), `${BODY} 答一 🦀\n`);
  assert.equal(await run(3, "session", "text", id, "a1", "--project", projects.b), "NOT_FOUND_OR_DENIED: Not found, or access is not allowed.\n");
  // The one command that prints where the file is, which the helper takes for a leak.
  await assert.rejects(studio(["session", "list", "--studio", studioRoot, "--project", projects.a]), /a stack trace or a private path/);

  file([...LINES.slice(0, -1), reply("a3", "u3", "changed")]);
  assert.match(await run(1, "session", "record", id, "--apply"), /has changed[^]*8 events[^]*--restart/);
  assert.match(await run(1, "session", "assign", path, "--project", projects.a, "--apply"), /^Pi session [^]*Conflict: [^]*--restart/);
  assert.match(await run(3, "session", "text", id, "a1"), /^INTEGRITY_FAILED: The recorded part/);
  assert.match(await run(0, "session", "assign", path, "--project", projects.a, "--restart", "--apply"), /is closed[^]*Assigned as /);
  assert.match(await run(0, "session", "remove", id, "--apply"), /in no project/);
  rmSync(path);
  assert.equal(await run(3, "session", "assign", path, "--project", projects.a), "SOURCE_UNAVAILABLE: The session file is not there, or cannot be read. If it was moved, assign it to the project again from its new place.\n");

  const branch = session.branches[0].branchId;
  for (const args of [["assign", path], ["assign", "--project", projects.a], ["assign", path, "--project", "a"], ["assign", path, "--project", projects.a, "--preview"], ["remove", "ses_1"], ["remove"], ["record", path], ["record", id, "--project", projects.a],
    ["show", id, "--branch", "x"], ["show", id, "--apply"], ["text", id], ["text", id, "a1", "--branch", branch], ["list", id], ["scan"]]) assert.match(await run(2, "session", ...args), /^Usage:/);
});
