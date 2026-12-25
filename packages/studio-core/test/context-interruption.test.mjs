// ST-302: deleting and restoring against every failure and a kill at every step.
import assert from "node:assert/strict";
import { cpSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { backupContext, deleteSession, listSessions, restoreContext } from "../src/context/index.ts";
import { copiesSetting } from "./support/contexts.mjs";
import { assertSurvivesInterruption } from "./support/logs.mjs";

/** The records there are, or the code of the error. `prepare` gives a copy of the Studio each time. */
function copying({ studioRoot, at, place }) {
  let count = 0;
  return {
    async prepare() {
      const root = join(place, `copy-${count += 1}`);
      cpSync(studioRoot, root, { recursive: true });
      return root;
    },
    read: (root) => listSessions({ ...at, studioRoot: root, projectId: null }).then((all) => all.map(({ sessionId }) => sessionId).sort().join(), ({ code }) => code),
  };
}

test("ST-302: deleting survives every failure and a kill at every step, and is never undone", { timeout: 120_000 }, async (t) => {
  const setting = await copiesSetting(t, ["a"]);
  const { sessionId } = await setting.assign(setting.session("s"), "a");
  const steps = await assertSurvivesInterruption(t, {
    ...copying(setting),
    work: (root) => deleteSession({ studioRoot: root, sessionId, apply: true }),
    job: (root) => ["command", { args: ["session", "delete", sessionId, "--studio", root, "--apply"] }],
    old: sessionId, next: "",
  });
  assert.ok(steps.some((step) => step.startsWith("link")));
});

for (const [name, damage, isSound] of [["a sound", () => {}, true], ["a damaged", (path) => writeFileSync(path, "garbage ".repeat(2000)), false]]) {
  test(`ST-302: restoring over ${name} database survives every failure and a kill at every step`, { timeout: 120_000 }, async (t) => {
    const setting = await copiesSetting(t, ["a"]);
    const { studioRoot, database, session, assign, erase } = setting;
    const kept = (await assign(session("kept"), "a")).sessionId;
    const gone = (await assign(session("gone"), "a")).sessionId;
    await backupContext({ studioRoot, to: join(studioRoot, "saved.sqlite") });
    await erase(gone);
    const late = (await assign(session("late"), "a")).sessionId;
    damage(database);
    const old = isSound ? [kept, late].sort().join() : "INTEGRITY_FAILED";
    const paths = (root) => ({ backup: join(root, "saved.sqlite"), replaced: join(root, existsSync(join(root, "aside.sqlite")) ? "aside-2.sqlite" : "aside.sqlite") });
    const steps = await assertSurvivesInterruption(t, {
      ...copying(setting),
      work: (root) => restoreContext({ studioRoot: root, ...paths(root), apply: true }),
      job: (root) => ["command", { args: ["session", "restore", paths(root).backup, "--replaced", paths(root).replaced, "--studio", root, "--apply"] }],
      old, next: kept, codes: ["EIO"],
      // What comes before the replacing is the same for both.
      ...(isSound ? {} : { only: /context\.sqlite|aside\.sqlite( |$)|<root>/ }),
    });
    assert.ok(steps.some((step) => step.startsWith(isSound ? "link .aside" : "copy aside")), steps.join("\n"));
  });
}
