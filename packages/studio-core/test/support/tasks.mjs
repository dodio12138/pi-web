// A Studio with projects and synthetic tasks. Their text is marked, so that a
// test can look for it anywhere.
import { DatabaseSync } from "node:sqlite";
import { dirname, join } from "node:path";
import { backupTasks, cancelTask, createTask, deleteTask, listTasks, orderTasks, readTask, releaseTask, restoreTasks, reviseTask } from "../../src/execution/index.ts";
import { contextSetting } from "./contexts.mjs";

export const MARK = "MARKEDTASK";

const plain = (value) => JSON.parse(JSON.stringify(value));
export const requires = (...ids) => ids.map((taskId) => ({ taskId, type: "requires" }));
export const criterion = (more = {}) => ({ criterionId: "tests", kind: "command", description: `${MARK} passes`, run: ["npm", "test", MARK], timeoutSeconds: 60, ...more });
/** A task that has all it needs to be released. What `more` gives as undefined is left out. */
export const task = (more = {}) => plain({
  schemaVersion: 1, title: `${MARK} title`, objective: `${MARK} objective`, allowedChanges: ["src/"], criteria: [criterion()], limits: { attempts: 2, minutes: 30, tokens: 100_000 }, ...more,
});

export async function taskSetting(t, names = ["a", "b"]) {
  const { studioRoot, projects } = await contextSetting(t, names);
  const database = join(studioRoot, ".studio/db/execution.sqlite");
  const place = dirname(studioRoot);
  const at = (taskId, revision, project = null) => ({ studioRoot, projectId: project && projects[project], taskId, revision, by: "human", apply: true });
  let count = 0;
  const fresh = () => join(place, `file-${count += 1}.sqlite`);
  return {
    studioRoot, projects, database, place, at, fresh,
    create: async (more, project = "a") => (await createTask({ studioRoot, projectId: projects[project], by: "human", task: task(more), apply: true })).taskId,
    revise: (taskId, revision, more, options) => reviseTask({ ...at(taskId, revision), task: task(more), ...options }),
    release: (taskId, revision = 1, options) => releaseTask({ ...at(taskId, revision), ...options }),
    cancel: (taskId, revision = 1, options) => cancelTask({ ...at(taskId, revision), ...options }),
    erase: (taskId, revision = 1, options) => deleteTask({ ...at(taskId, revision), ...options }),
    read: (taskId, project = null) => readTask({ studioRoot, projectId: project && projects[project], taskId }),
    list: (project = "a") => listTasks({ studioRoot, projectId: project && projects[project] }),
    order: (project = "a") => orderTasks({ studioRoot, projectId: projects[project] }),
    /** What only later versions can do. */
    force: (taskId, state) => {
      const db = new DatabaseSync(database);
      db.prepare("UPDATE tasks SET state = ?, state_version = state_version + 1 WHERE task_id = ?").run(state, taskId);
      db.close();
    },
    async backup() {
      const to = fresh();
      await backupTasks({ studioRoot, to });
      return to;
    },
    restore: (backup, options) => restoreTasks({ studioRoot, backup, replaced: fresh(), apply: true, ...options }),
  };
}
