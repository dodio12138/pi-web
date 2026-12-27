// A Studio with projects, and synthetic Pi sessions beside it. What must not
// leave a session file is marked, so that a test can look for it anywhere.
import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { header, reply, text, user } from "../../../studio-adapter-pi/test/support/sessions.mjs";
import { piSessions } from "../../../studio-adapter-pi/src/index.ts";
import { assignSession, backupContext, deleteSession, listSessions, readRecorded, recordSession, removeSession, restoreContext } from "../../src/context/index.ts";
import { createProject, initStudio } from "../../src/registry/index.ts";
import { temporaryDirectory } from "./databases.mjs";
import { withoutFlushes } from "./disk-steps.mjs";

export const BODY = "MARKEDBODY";
export const PLACE = "MARKEDPLACE";
export const ID = "22222222-2222-4222-8222-222222222222";

export const head = (extra = {}) => header({ id: ID, cwd: `/work/${PLACE}`, ...extra });
/** u1 - a1 - u2 - a2, and u3 - a3 after a1. */
export const LINES = [
  head(), user("u1", null, `${BODY} 问一`), reply("a1", "u1", `${BODY} 答一 🦀`), user("u2", "a1", `${BODY} 甲`), reply("a2", "u2", `${BODY} 甲答`), user("u3", "a1", `${BODY} 乙`), reply("a3", "u3", `${BODY} 乙答`),
];

/** `studioRoot` and `rootOf`: other places for the Studio and the projects, such as a disk of their own. */
export async function contextSetting(t, names = ["a", "b"], { studioRoot: given, rootOf } = {}) {
  withoutFlushes(t);
  const place = temporaryDirectory(t);
  const studioRoot = given ?? join(place, "studio");
  const folderOf = rootOf ?? ((name) => join(place, name));
  const files = join(place, PLACE);
  mkdirSync(files);
  await initStudio({ path: studioRoot, name: "Test" });
  const projects = {};
  for (const name of names) {
    mkdirSync(folderOf(name));
    projects[name] = (await createProject({ studioRoot, root: folderOf(name), name })).project.projectId;
  }
  const at = { studioRoot, host: piSessions };
  return {
    studioRoot, files, projects, at, place,
    database: join(studioRoot, ".studio/db/context.sqlite"),
    /** Writes a session file and returns its path. */
    file(lines = LINES, name = "s.jsonl", options) {
      writeFileSync(join(files, name), typeof lines === "string" ? lines : text(lines, options));
      return join(files, name);
    },
    assign: (path, project, options) => assignSession({ ...at, path, projectId: projects[project], apply: true, ...options }),
    record: (sessionId, options) => recordSession({ ...at, sessionId, apply: true, ...options }),
    read: (sessionId, project = null, branchId = undefined) => readRecorded({ studioRoot, projectId: project && projects[project], sessionId, branchId }),
  };
}

/** The same, with what a test of deleting and restoring does. */
export async function copiesSetting(t, names) {
  const setting = await contextSetting(t, names);
  const { studioRoot, at, projects, file } = setting;
  const place = dirname(studioRoot);
  let count = 0;
  const fresh = () => join(place, `file-${count += 1}.sqlite`);
  return {
    ...setting, place, fresh,
    session: (id) => file([head({ id }), ...LINES.slice(1)], `${id}.jsonl`),
    remove: (sessionId) => removeSession({ studioRoot, sessionId, apply: true }),
    erase: (sessionId) => deleteSession({ studioRoot, sessionId, apply: true }),
    async backup() {
      const to = fresh();
      await backupContext({ studioRoot, to });
      return to;
    },
    restore: (backup, options) => restoreContext({ studioRoot, backup, replaced: fresh(), apply: true, ...options }),
    listed: async (project) => (await listSessions({ ...at, projectId: project ? projects[project] : null })).map(({ sessionId }) => sessionId).sort(),
  };
}
export const entryIds = ({ events }) => events.filter(({ seq }) => seq > 0).map(({ hostEventId }) => hostEventId);

/** Everything the database's files hold, as they are on the disk. */
export const rawDatabase = (path) => Buffer.concat(["", "-wal", "-journal"].map((suffix) => `${path}${suffix}`).filter(existsSync).map((file) => readFileSync(file)));

/** No body anywhere in the database, and no path but in `sessions.path`. */
export function assertNothingLeaked(t, path) {
  assert.ok(!rawDatabase(path).includes(BODY), "what was said is in the database");
  const copy = join(temporaryDirectory(t), "copy.sqlite");
  copyFileSync(path, copy);
  const db = new DatabaseSync(copy);
  db.exec("UPDATE sessions SET ended_at = assigned_at, path = NULL; VACUUM");
  db.close();
  const rest = rawDatabase(copy);
  assert.ok(rest.includes(ID), "the copy holds the records");
  for (const part of [PLACE, "studio-storage", ".jsonl"]) assert.ok(!rest.includes(part), `${part} outside sessions.path`);
}

