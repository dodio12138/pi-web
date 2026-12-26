// ST-302, RT04, C08: who gets what of a session. One table of everything that is
// asked for somebody; whatever is not in it has to say that only the owner uses it.
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import test from "node:test";
import { StudioError, createId, createSourceSpan, textBlockBytes } from "../src/index.ts";
import * as context from "../src/context/index.ts";
import { grantRead } from "../src/registry/index.ts";
import { studio } from "./support/cli.mjs";
import { BODY, ID, LINES, contextSetting, head } from "./support/contexts.mjs";

/** Of the session `of`, for the project `projectId`. */
const READERS = {
  readRecorded: ({ of, at, projectId }) => context.readRecorded({ ...at, projectId, sessionId: of.sessionId }),
  "readRecorded, one branch": ({ of, at, projectId }) => context.readRecorded({ ...at, projectId, sessionId: of.sessionId, branchId: of.branchId }),
  readEntryText: ({ of, at, projectId }) => context.readEntryText({ ...at, projectId, sessionId: of.sessionId, entryId: "u1" }),
  "readEntryText, an entry that is not there": ({ of, at, projectId }) => context.readEntryText({ ...at, projectId, sessionId: of.sessionId, entryId: "none" }),
  readSpanText: ({ of, at, projectId }) => context.readSpanText({ ...at, projectId, span: of.span }),
  readGraph: ({ of, at, projectId }) => context.readGraph({ ...at, projectId, sessionId: of.sessionId, branchId: of.branchId }),
  "readGraph, a branch that is not there": ({ of, at, projectId }) => context.readGraph({ ...at, projectId, sessionId: of.sessionId, branchId: createId("branch") }),
  readOutline: ({ of, at, projectId }) => context.readOutline({ ...at, projectId, sessionId: of.sessionId, entryId: "u1" }),
  "readOutline, an entry that is not there": ({ of, at, projectId }) => context.readOutline({ ...at, projectId, sessionId: of.sessionId, entryId: "none" }),
  readEntryNodes: ({ of, at, projectId }) => context.readEntryNodes({ ...at, projectId, sessionId: of.sessionId, entryId: "u1" }),
  "readEntryNodes, an entry that is not there": ({ of, at, projectId }) => context.readEntryNodes({ ...at, projectId, sessionId: of.sessionId, entryId: "none" }),
  planContext: ({ of, at, projectId }) => context.planContext({ ...at, projectId, sessionId: of.sessionId, branchId: of.branchId, directives: [], budget: { window: 1e6 } }),
  "planContext, a branch that is not there": ({ of, at, projectId }) => context.planContext({ ...at, projectId, sessionId: of.sessionId, branchId: createId("branch"), directives: [], budget: { window: 1e6 } }),
  readNotes: ({ of, at, projectId }) => context.readNotes({ ...at, projectId, sessionId: of.sessionId }),
  "readNotes, one branch": ({ of, at, projectId }) => context.readNotes({ ...at, projectId, sessionId: of.sessionId, branchId: of.branchId }),
  "addNote, on a node": ({ of, at, projectId }) => context.addNote({ ...at, projectId, sessionId: of.sessionId, by: "human", on: { nodeId: of.nodeId }, change: {} }),
  "addNote, on a quote": ({ of, at, projectId }) => context.addNote({ ...at, projectId, sessionId: of.sessionId, by: "human", on: { span: of.span }, change: {} }),
  // Written, not only shown: after a refusal nothing may be there.
  "addNote, applied": ({ of, at, projectId }) => context.addNote({ ...at, projectId, sessionId: of.sessionId, by: "human", on: { span: of.span }, change: {}, apply: true }),
  reviseNote: ({ of, at, projectId }) => context.reviseNote({ ...at, projectId, noteId: of.noteId, by: "human", change: { state: "confirmed" }, apply: true }),
  "searchSessions, one session": ({ of, at, projectId }) => context.searchSessions({ ...at, projectId, sessionId: of.sessionId, query: "问一" }),
  "searchSessions, one branch": ({ of, at, projectId }) => context.searchSessions({ ...at, projectId, sessionId: of.sessionId, branchId: of.branchId, query: "问一" }),
};
const COMMANDS = {
  show: ({ of }) => ["show", of.sessionId],
  "show, one branch": ({ of }) => ["show", of.sessionId, "--branch", of.branchId],
  text: ({ of }) => ["text", of.sessionId, "u1"],
  graph: ({ of }) => ["graph", of.sessionId, "--branch", of.branchId],
  plan: ({ of }) => ["plan", of.sessionId, "--branch", of.branchId, "--budget", "1000000", "--lock", of.nodeId],
  "note, on a node": ({ of }) => ["note", of.sessionId, "--node", of.nodeId],
  "note, on a quote": ({ of }) => ["note", of.sessionId, "--entry", "u1", "--quote", "问一", "--apply"],
  "note, a revision": ({ of }) => ["note", of.noteId, "--text", "x", "--apply"],
  notes: ({ of }) => ["notes", of.sessionId],
  search: ({ of }) => ["search", "问一", "--session", of.sessionId],
};
/** Take no reader: the person at the machine runs them. */
const OWNERS = ["assignSession", "backupContext", "beginNewLog", "deleteNote", "deleteSession", "recordSession", "removeSession", "restoreContext", "upgradeContext"];
const OWNER_COMMANDS = ["assign", "backup", "delete", "delete-note", "new-log", "record", "remove", "restore", "upgrade"];

const named = (table) => new Set(Object.keys(table).map((name) => name.split(",")[0]));

test("ST-302: no function and no command is missing from the table", async () => {
  const functions = Object.entries(context).filter(([, value]) => typeof value === "function").map(([name]) => name);
  assert.deepEqual(functions.sort(), [...named(READERS), ...OWNERS, "findSession", "listSessions"].sort());
  const commands = new Set([...(await studio([], 2)).matchAll(/^ {2}studio session (\S+)/gm)].map(([, name]) => name));
  assert.deepEqual([...commands].sort(), [...named(COMMANDS), ...OWNER_COMMANDS, "list"].sort());
  for (const command of OWNER_COMMANDS.filter((name) => name !== "assign")) assert.match(await studio(["session", command, "--project", createId("project"), "--studio", "/none"], 2), /^Usage:/);
});

test("ST-302, RT04, C08: whoever may not see a session gets one answer, whatever there is", async (t) => {
  const { studioRoot, at, projects, file, assign, record, read } = await contextSetting(t, ["a", "other", "former", "granted"]);
  const prepare = async (path, project) => {
    const { sessionId } = await assign(path, project);
    await record(sessionId);
    const block = textBlockBytes(`${BODY} 问一`);
    const branchId = (await read(sessionId)).branches[0].branchId;
    const { nodes } = await context.readGraph({ ...at, projectId: null, sessionId, branchId });
    const { noteId } = await context.addNote({ ...at, projectId: null, sessionId, by: "human", on: { nodeId: nodes[0].nodeId }, change: { text: "MARKEDNOTE" }, apply: true });
    return { sessionId, branchId, nodeId: nodes[0].nodeId, noteId, span: createSourceSpan(block, { target: { kind: "sessionText", sessionId, entryId: "u1", blockIndex: 0 }, startByte: 0, endByte: 10 }) };
  };
  const path = file();
  const former = await prepare(path, "former");
  const mine = await prepare(path, "a");
  const gone = await prepare(file([head({ id: "gone" }), ...LINES.slice(1)], "gone.jsonl"), "former");
  await context.deleteSession({ studioRoot, sessionId: gone.sessionId, apply: true });
  // Damaged for whoever may see it, and as unknown as the others for whoever may not.
  const lost = file([head({ id: "lost" }), ...LINES.slice(1)], "lost.jsonl");
  const fileless = await prepare(lost, "a");
  rmSync(lost);
  await grantRead({ studioRoot, readerId: projects.granted, ownerId: projects.a });
  const strange = createId("session");
  const unknown = { ...mine, sessionId: strange, noteId: createId("note"), nodeId: mine.nodeId.replace(mine.sessionId, strange), span: { ...mine.span, target: { ...mine.span.target, sessionId: strange } } };
  const refusedTo = {
    "another project": [projects.other, { mine, former, fileless, gone, unknown }],
    "a project it was taken out of": [projects.former, { mine, former, fileless, gone, unknown }],
    "a project with a grant": [projects.granted, { mine, former, fileless, gone, unknown }],
    "an unknown project": [createId("project"), { mine, former, fileless, gone, unknown }],
    "its own project": [projects.a, { former, gone, unknown }],
    "the owner": [null, { gone, unknown }],
  };
  const answers = new Set();
  for (const [who, [projectId, sessions]] of Object.entries(refusedTo)) {
    for (const [name, ask] of Object.entries(READERS)) {
      for (const [which, of] of Object.entries(sessions)) {
        const error = await ask({ of, at, projectId }).then(() => assert.fail(`${name} of ${which} for ${who}`), (reason) => reason);
        assert.ok(error instanceof StudioError, `${name} of ${which} for ${who}: ${error.stack}`);
        answers.add(JSON.stringify(error));
      }
    }
    for (const command of Object.values(COMMANDS)) {
      for (const of of Object.values(sessions)) {
        const written = await studio(["session", ...command({ of }), ...(projectId ? ["--project", projectId] : []), "--studio", studioRoot, "--json"], 3);
        answers.add(JSON.stringify(written.error));
      }
    }
  }
  assert.deepEqual([...answers], [JSON.stringify({ code: "NOT_FOUND_OR_DENIED", message: "Not found, or access is not allowed.", details: {} })]);

  // Nothing that was refused has left a trace.
  for (const { sessionId } of [mine, former]) assert.deepEqual((await context.readNotes({ ...at, projectId: null, sessionId })).map(({ revisions }) => revisions.length), [1]);
  // A project with nothing to see learns nothing from searching everything.
  for (const projectId of [projects.other, projects.former, projects.granted]) assert.deepEqual(await context.searchSessions({ ...at, projectId, query: "问一" }), { hits: [], next: null, unsearched: [] });

  for (const [name, ask] of Object.entries(READERS).filter(([name]) => !name.includes("not there"))) for (const projectId of [projects.a, null]) assert.ok(await ask({ of: mine, at, projectId }), name);
  const listed = async (projectId) => (await context.listSessions({ ...at, projectId })).map(({ sessionId }) => sessionId);
  for (const project of ["other", "former", "granted"]) assert.deepEqual(await listed(projects[project]), [], project);
  assert.deepEqual(await listed(projects.a), [mine.sessionId, fileless.sessionId]);
  // It names the project's own record and says nothing about any other.
  const find = (projectId, hostSessionId) => context.findSession({ ...at, projectId, hostSessionId });
  assert.equal(await find(projects.a, ID), mine.sessionId);
  for (const project of ["other", "former", "granted"]) assert.deepEqual([await find(projects[project], ID), await find(projects[project], "none")], [null, null], project);
  assert.equal(await find(projects.former, "gone"), null);
  await assert.rejects(find(createId("project"), ID), { code: "NOT_FOUND_OR_DENIED" });
  assert.deepEqual((await listed(null)).sort(), [former, mine, fileless].map(({ sessionId }) => sessionId).sort());
  await assert.rejects(listed(createId("project")), { code: "NOT_FOUND_OR_DENIED", message: "Not found, or access is not allowed." });
  // Left out, wrong or empty, it is an error and not the owner.
  for (const projectId of [undefined, "", 0, false, "null", projects.a.toUpperCase()]) {
    for (const ask of [...Object.values(READERS), () => context.listSessions({ ...at, projectId }), () => context.searchSessions({ ...at, projectId, query: "x" })]) await assert.rejects(ask({ of: mine, at, projectId }), { code: "INVALID_SCHEMA" });
  }
});

test("ST-303, RT04: a session that is taken out while its file is read is not handed over", async (t) => {
  const { studioRoot, at, projects, file, assign, record, read } = await contextSetting(t, ["a"]);
  const path = file();
  const { sessionId } = await assign(path, "a");
  await record(sessionId);
  const { branchId } = (await read(sessionId)).branches[0];
  const of = { ...at, projectId: projects.a, sessionId };
  await context.addNote({ ...of, by: "human", on: { nodeId: `node1:${sessionId}:u1:-:-:message` }, change: {}, apply: true });
  const leaving = { ...at.host, open: async (place) => {
    const opened = await at.host.open(place);
    await context.removeSession({ studioRoot, sessionId, apply: true });
    return opened;
  } };
  const span = createSourceSpan(textBlockBytes(`${BODY} 问一`), { target: { kind: "sessionText", sessionId, entryId: "u1", blockIndex: 0 }, startByte: 0, endByte: 10 });
  const attempts = {
    readGraph: (host) => context.readGraph({ ...of, host, branchId }),
    readOutline: (host) => context.readOutline({ ...of, host, entryId: "u1" }),
    readEntryNodes: (host) => context.readEntryNodes({ ...of, host, entryId: "u1" }),
    planContext: (host) => context.planContext({ ...of, host, branchId, directives: [], budget: { window: 1e6 } }),
    readNotes: (host) => context.readNotes({ ...of, host }),
    readEntryText: (host) => context.readEntryText({ ...of, host, entryId: "u1" }),
    searchSessions: (host) => context.searchSessions({ ...of, host, query: "问一" }),
    addNote: (host) => context.addNote({ ...of, host, by: "human", on: { span }, change: {}, apply: true }),
  };
  for (const [name, ask] of Object.entries(attempts)) {
    await assert.rejects(ask(leaving), { code: "NOT_FOUND_OR_DENIED" }, name);
    await assign(path, "a");
    assert.ok(await ask(at.host), name);
  }
  assert.equal((await context.readNotes(of)).length, 2, "only what was written while it was there");
});
