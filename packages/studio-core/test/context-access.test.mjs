// ST-302, RT04, C08: who gets what of a session. One table of everything that is
// asked for somebody; whatever is not in it has to say that only the owner uses it.
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import test from "node:test";
import { StudioError, createId, createSourceSpan, textBlockBytes } from "../src/index.ts";
import * as context from "../src/context/index.ts";
import { grantRead } from "../src/registry/index.ts";
import { studio } from "./support/cli.mjs";
import { BODY, LINES, contextSetting, head } from "./support/contexts.mjs";

/** Of the session `of`, for the project `projectId`. */
const READERS = {
  readRecorded: ({ of, at, projectId }) => context.readRecorded({ ...at, projectId, sessionId: of.sessionId }),
  "readRecorded, one branch": ({ of, at, projectId }) => context.readRecorded({ ...at, projectId, sessionId: of.sessionId, branchId: of.branchId }),
  readEntryText: ({ of, at, projectId }) => context.readEntryText({ ...at, projectId, sessionId: of.sessionId, entryId: "u1" }),
  "readEntryText, an entry that is not there": ({ of, at, projectId }) => context.readEntryText({ ...at, projectId, sessionId: of.sessionId, entryId: "none" }),
  readSpanText: ({ of, at, projectId }) => context.readSpanText({ ...at, projectId, span: of.span }),
};
const COMMANDS = {
  show: ({ of }) => ["show", of.sessionId],
  "show, one branch": ({ of }) => ["show", of.sessionId, "--branch", of.branchId],
  text: ({ of }) => ["text", of.sessionId, "u1"],
};
/** Take no reader: the person at the machine runs them. */
const OWNERS = ["assignSession", "backupContext", "beginNewLog", "deleteSession", "recordSession", "removeSession", "restoreContext", "upgradeContext"];
const OWNER_COMMANDS = ["assign", "backup", "delete", "new-log", "record", "remove", "restore", "upgrade"];

const named = (table) => new Set(Object.keys(table).map((name) => name.split(",")[0]));

test("ST-302: no function and no command is missing from the table", async () => {
  const functions = Object.entries(context).filter(([, value]) => typeof value === "function").map(([name]) => name);
  assert.deepEqual(functions.sort(), [...named(READERS), ...OWNERS, "listSessions"].sort());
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
    return { sessionId, branchId: (await read(sessionId)).branches[0].branchId, span: createSourceSpan(block, { target: { kind: "sessionText", sessionId, entryId: "u1", blockIndex: 0 }, startByte: 0, endByte: 10 }) };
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
  const unknown = { ...mine, sessionId: createId("session"), span: { ...mine.span, target: { ...mine.span.target, sessionId: createId("session") } } };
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

  for (const [name, ask] of Object.entries(READERS).filter(([name]) => !name.includes("not there"))) for (const projectId of [projects.a, null]) assert.ok(await ask({ of: mine, at, projectId }), name);
  const listed = async (projectId) => (await context.listSessions({ ...at, projectId })).map(({ sessionId }) => sessionId);
  for (const project of ["other", "former", "granted"]) assert.deepEqual(await listed(projects[project]), [], project);
  assert.deepEqual(await listed(projects.a), [mine.sessionId, fileless.sessionId]);
  assert.deepEqual((await listed(null)).sort(), [former, mine, fileless].map(({ sessionId }) => sessionId).sort());
  await assert.rejects(listed(createId("project")), { code: "NOT_FOUND_OR_DENIED", message: "Not found, or access is not allowed." });
  // Left out, wrong or empty, it is an error and not the owner.
  for (const projectId of [undefined, "", 0, false, "null", projects.a.toUpperCase()]) {
    for (const ask of [...Object.values(READERS), () => context.listSessions({ ...at, projectId })]) await assert.rejects(ask({ of: mine, at, projectId }), { code: "INVALID_SCHEMA" });
  }
});
