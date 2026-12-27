// A Studio with something of everything, for backing it up as a whole, and all
// that can be read of it through the engine, for comparing.
import { chmodSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { piSessions } from "../../../studio-adapter-pi/src/index.ts";
import { createId } from "../../src/index.ts";
import { addNote, assignSession, deleteNote, deleteSession, listSessions, readGraph, readNotes, readRecorded, recordSession, removeSession, searchSessions } from "../../src/context/index.ts";
import { listApprovals, listAttempts, listTasks, listWorkflows, readOverviews, readTask, startWorkflow } from "../../src/execution/index.ts";
import {
  approveSource, changeLifecycle, grantRead, openDiskStore, openRelease, publishDraft, readCatalogSnapshot, readGrants, readProjects, readReleaseLog, readResource, readSources, readStudio, revokeGrant, searchRegistry, withdrawSource,
} from "../../src/registry/index.ts";
import { reply, text, user } from "../../../studio-adapter-pi/test/support/sessions.mjs";
import { attemptSetting } from "./attempts.mjs";
import { head } from "./contexts.mjs";
import { taskSetting } from "./tasks.mjs";
import { KINDS, draftDirectory, writeFiles } from "./drafts.mjs";
import { fakeHost } from "./fake-host.mjs";
import { textOf } from "./projects.mjs";
import { LIMITS, manual } from "./workflows.mjs";

const POLICY = { kinds: ["asset", "knowledge", "skill", "template", "bundle", "workflow"], permissions: [], environment: {} };

/** A library with a source, shared or of a project, and a way to publish into it. */
export async function libraryIn(t, studioRoot, projectId) {
  const at = { studioRoot, sourceId: createId("source"), libraryId: createId("library") };
  await approveSource({ ...at, projectId, allow: ["publish", "lifecycle"] });
  const store = openDiskStore(studioRoot);
  return {
    ...at,
    async publish(kind = "knowledge", { resourceId = createId("resource"), version = "1.0.0", slug = kind, files = KINDS[kind].files, ...manifest } = {}) {
      const release = { libraryId: at.libraryId, resourceId, version };
      await publishDraft({ studioRoot, store, sourceId: at.sourceId, draft: draftDirectory(t, { kind, files, manifest: { identity: { libraryId: at.libraryId, resourceId, slug }, version, ...manifest } }) });
      return release;
    },
    set: (release, state, reason) => changeLifecycle({ studioRoot, sourceId: at.sourceId, release, state, reason }),
  };
}

const ids = { chat: (number) => `${String(number).repeat(8)}-2222-4222-8222-222222222222` };
/** One session in a project, recorded, with what was said in it marked by its number. */
export async function chatIn(s, number, project = "a") {
  const { studioRoot, projects, place } = s;
  const path = join(place, `chat-${number}.jsonl`);
  writeFileSync(path, text([head({ id: ids.chat(number) }), user("u1", null, `Chat ${number}`), reply("a1", "u1", `# Plan ${number}\n\n1. One\n2. Two`)]));
  const { sessionId } = await assignSession({ studioRoot, host: piSessions, path, projectId: projects[project], apply: true });
  await recordSession({ studioRoot, host: piSessions, sessionId, apply: true });
  return sessionId;
}
export async function noteIn(s, sessionId, words) {
  const at = { studioRoot: s.studioRoot, host: piSessions, projectId: null, sessionId };
  const { branches: [{ branchId }] } = await readRecorded(at);
  const { nodes } = await readGraph({ ...at, branchId });
  return (await addNote({ ...at, by: "human", on: { nodeId: nodes.find(({ shape }) => shape === "item").nodeId }, change: { text: words, state: "confirmed" }, apply: true })).noteId;
}

export async function fullStudio(t) {
  const s = await attemptSetting(t, ["a", "b"]);
  const { studioRoot, projects, sql, place } = s;

  // The library: every kind, two versions, each state, private ones, grants and a source that was withdrawn.
  const [shared, ofA, gone] = [await libraryIn(t, studioRoot), await libraryIn(t, studioRoot, projects.a), await libraryIn(t, studioRoot)];
  const releases = {};
  for (const kind of Object.keys(KINDS)) releases[kind] = await shared.publish(kind);
  releases.newer = await shared.publish("skill", { resourceId: releases.skill.resourceId, version: "1.1.0", files: { ...KINDS.skill.files, "SKILL.md": "# Newer\n" } });
  await shared.set(releases.skill, "revoked", "It deletes too much.");
  await shared.set(releases.asset, "deprecated");
  releases.private = await ofA.publish("knowledge", { slug: "private" });
  releases.withdrawn = await gone.publish("knowledge", { slug: "gone" });
  await withdrawSource({ studioRoot, sourceId: gone.sourceId });
  const { grant } = await grantRead({ studioRoot, readerId: projects.b, ownerId: projects.a });
  const { grant: other } = await grantRead({ studioRoot, readerId: projects.a, ownerId: projects.b });
  await revokeGrant({ studioRoot, grantId: other.grantId });
  writeFiles(join(studioRoot, "library"), { "skills/draft/SKILL.md": "# 草稿\n", "skills/draft/run.sh": ["echo\n", 0o755], "knowledge/a:b.md": "no name for every system\n", "assets/empty/inside": null });
  writeFiles(studioRoot, { "AGENTS.md": "Rules\n" });

  // Chats: with a note, without, taken out, deleted.
  const chats = { noted: await chatIn(s, 1), plain: await chatIn(s, 2, "b"), out: await chatIn(s, 3), deleted: await chatIn(s, 4) };
  const notes = { kept: await noteIn(s, chats.noted, "KEPTNOTE"), deleted: await noteIn(s, chats.noted, "GONENOTE") };
  await deleteNote({ studioRoot, noteId: notes.deleted, by: "human", apply: true });
  await removeSession({ studioRoot, sessionId: chats.out, apply: true });
  await deleteSession({ studioRoot, sessionId: chats.deleted, apply: true });

  // Tasks in every state, a workflow, and a run at work with a question and a yes that nobody has used yet.
  const more = { criteria: [manual()], limits: LIMITS };
  const tasks = { draft: await s.create({ title: "draft" }), ofB: await s.create({ title: "of b" }, "b"), cancelled: await s.create({ title: "cancelled" }), failed: await s.create({ title: "failed" }), deleted: await s.create({ title: "GONETASK" }) };
  await s.cancel(tasks.cancelled);
  s.force(tasks.failed, "failed");
  await s.erase(tasks.deleted);
  tasks.accepted = await s.ready({ title: "accepted", ...more });
  const first = await s.worked(tasks.accepted, { "src/made.txt": "made\n" });
  const { result } = await s.collect(first.attemptId);
  await s.judge(first.attemptId, result.digest, "look");
  await s.accept(first.attemptId, result.digest);
  tasks.review = await s.ready({ title: "review", ...more });
  const second = await s.worked(tasks.review, { "src/a.txt": "two\n" });
  await s.collect(second.attemptId);
  tasks.ready = await s.ready({ title: "ready", ...more });
  const starting = { studioRoot, store: s.store, projectId: projects.a, by: "human", host: fakeHost([]), model: "one", driver: fileURLToPath(new URL("./no-driver.mjs", import.meta.url)), tasks: [{ taskId: tasks.ready }] };
  const { workflow: { workflowId: workflow } } = await startWorkflow({ ...starting, digest: (await startWorkflow(starting)).digest, apply: true });
  sql("UPDATE workflows SET driver = ?, heard_at = ?", JSON.stringify({ boot: "b", pid: 1, startedAt: "x" }), new Date().toISOString());
  tasks.active = await s.ready({ title: "active", ...more });
  const { attempt } = await s.claim(tasks.active);
  const report = await s.begun(attempt);
  const { operationId: asked } = await s.question(report, "curl one", {});
  const { operationId: allowed } = await s.question(report, "curl two", {});
  sql("UPDATE operations SET state = 'approved', answer = 'once', answered_at = asked_at WHERE operation_id = ?", allowed);
  const to = join(place, "stick");
  mkdirSync(to);
  return { ...s, shared, ofA, gone, releases, grant, chats, notes, tasks, workflow, attempt, asked, allowed, to };
}

/** Whatever the engine says about a Studio, in one value. `settled`: without what restoring lays to rest on purpose. */
export async function everythingIn(studioRoot, { settled = false } = {}) {
  const store = openDiskStore(studioRoot);
  const projects = await readProjects(studioRoot);
  const readers = [null, ...projects.map(({ projectId }) => projectId)];
  const at = { studioRoot, host: piSessions };
  const catalog = {};
  const records = {};
  const all = (await readCatalogSnapshot({ studioRoot, store, policy: POLICY, projectId: null })).snapshot.releases.map(({ manifest: { identity: { libraryId, resourceId }, version } }) => ({ libraryId, resourceId, version }));
  for (const release of all) {
    records[release.resourceId] ??= [await readReleaseLog(studioRoot, release), await readResource(studioRoot, release)];
    for (const projectId of readers) {
      catalog[`${projectId} ${release.resourceId} ${release.version}`] = await openRelease({ studioRoot, store, projectId, release }).then(
        async (opened) => ({ ...opened, files: await Promise.all(opened.tree.entries.filter(({ type }) => type === "file").map(({ path }) => textOf(opened, path))) }), (error) => error.code);
    }
  }
  const sessions = await listSessions({ ...at, projectId: null });
  const tasks = (await Promise.all(projects.map(({ projectId }) => listTasks({ studioRoot, projectId })))).flat();
  return JSON.parse(JSON.stringify({
    studio: await readStudio(studioRoot), projects, sources: await readSources(studioRoot), grants: await readGrants(studioRoot), catalog, records,
    snapshots: await Promise.all(readers.map((projectId) => readCatalogSnapshot({ studioRoot, store, policy: POLICY, projectId }))),
    found: await Promise.all(projects.map(({ projectId }) => searchRegistry({ studioRoot, store, projectId, text: "sample" }))),
    sessions, recorded: await Promise.all(sessions.map(({ sessionId }) => readRecorded({ studioRoot, projectId: null, sessionId }))),
    notes: await Promise.all(sessions.filter(({ state }) => state !== "removed").map(({ sessionId }) => readNotes({ ...at, projectId: null, sessionId }))),
    said: await Promise.all(projects.map(({ projectId }) => searchSessions({ ...at, projectId, query: "Chat" }))),
    tasks: await Promise.all(tasks.map(({ taskId }) => readTask({ studioRoot, projectId: null, taskId }))), attempts: (await listAttempts({ studioRoot, projectId: null })).map((attempt) => ({ ...attempt, processes: null, waitedMs: null, isAsking: null })),
    ...(settled ? {} : { workflows: await listWorkflows({ studioRoot, projectId: null }), approvals: await listApprovals({ studioRoot, projectId: null }), overviews: [...await readOverviews(studioRoot)] }),
    drafts: filesIn(join(studioRoot, "library")),
  }));
}

/** Every file and folder below, with whether it can be run and its text. */
export const filesIn = (root) => Object.fromEntries(readdirSync(root, { recursive: true }).sort().map((name) => {
  const stat = statSync(join(root, name));
  return [name, stat.isDirectory() ? "/" : `${stat.mode & 0o111 ? "x " : ""}${readFileSync(join(root, name), "latin1")}`];
}));

/** Changes one byte of a file at a place, and gives what puts it back. */
export function spoil(path, at) {
  const bytes = readFileSync(path);
  const other = Buffer.from(bytes);
  other[at] ^= 1;
  chmodSync(path, 0o600);
  writeFileSync(path, other);
  return () => writeFileSync(path, bytes);
}

/** A small Studio with a bit of each: two releases, a draft, a chat with a note and a task. */
export async function smallStudio(t) {
  const s = await taskSetting(t);
  const shared = await libraryIn(t, s.studioRoot);
  const releases = [await shared.publish("skill"), await shared.publish("knowledge", { slug: "notes", files: { "index.md": "# Notes\n", "big.md": "words\n".repeat(200) } })];
  await shared.set(releases[0], "revoked");
  writeFiles(join(s.studioRoot, "library"), { "skills/draft/SKILL.md": "# Draft\n", "skills/draft/run.sh": ["echo\n", 0o755] });
  const chat = await chatIn(s, 1);
  const note = await noteIn(s, chat, "KEPTNOTE");
  const taskId = await s.create({ title: "kept" });
  const to = join(s.place, "stick");
  mkdirSync(to);
  return { ...s, shared, releases, chat, note, taskId, to };
}

/** The state of what a backup holds, in few words. */
export async function gistOf(studioRoot) {
  const { snapshot, problems } = await readCatalogSnapshot({ studioRoot, store: openDiskStore(studioRoot), policy: POLICY, projectId: null });
  const sessions = await listSessions({ studioRoot, host: piSessions, projectId: null });
  return {
    releases: snapshot.releases.map(({ manifest: { identity: { slug }, version }, lifecycle }) => `${slug} ${version} ${lifecycle}`).sort(), problems: problems.length, projects: (await readProjects(studioRoot)).length,
    chats: sessions.length, tasks: (await Promise.all((await readProjects(studioRoot)).map(({ projectId }) => listTasks({ studioRoot, projectId })))).flat().length, drafts: Object.keys(filesIn(join(studioRoot, "library"))).length,
  };
}
