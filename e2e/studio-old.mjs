// A Studio that an earlier version made (packages/studio-core/test/fixtures/old):
// its tasks are of an older version, and the tab upgrades them by one press and
// says where they are as they were. By keyboard with a reload in the middle,
// and on a phone in the pixel skin and in Chinese. The last part of
// studio.mjs, as its chats would push others out of the sidebar.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { oldStudio } from "../packages/studio-core/test/support/old-studios.mjs";
import { fitsPhone, openStudioOnPhone, studioOf, writeSession } from "./studio-fixtures.mjs";

/** The last stage before the databases became what they are now. */
const STAGE = "st-406";
/** One Studio for each name, with a chat in its project. Pi Web keeps what it knows of the chats for a moment: until then it allows none of these folders. */
export async function oldStudios({ base, agentDir, names, after }) {
  const made = Object.fromEntries(names.map((name) => [name, oldStudio({ after }, STAGE)]));
  const folders = Object.entries(made).map(([name, { place }]) => { const folder = join(place, "bone"); writeSession(agentDir, name, folder); return folder; });
  for (const deadline = Date.now() + 60_000; ;) {
    const found = await Promise.all(folders.map((cwd) => fetch(`${base}/api/studio/project?${new URLSearchParams({ cwd })}`).then(({ status }) => status)));
    if (!found.includes(403)) return made;
    assert.ok(Date.now() < deadline, `not allowed: ${found}`);
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}

export async function oldPath({ page, base, agentDir, studioRoot, after, tabTo, browser }) {
  const choose = async (root) => {
    const response = await fetch(`${base}/api/studio/settings`, { method: "PUT", headers: { "Content-Type": "application/json", origin: base }, body: JSON.stringify({ studioRoot: root }) });
    assert.equal(response.status, 200, await response.text());
  };
  /** What the page says and what is on the disk. */
  const upgraded = async (root, panel) => {
    const copy = await panel.locator("code").filter({ hasText: /^backups\/execution-v6-[-0-9a-f]+\.sqlite$/ }).filter({ visible: true }).innerText();
    assert.ok(existsSync(join(root, copy)));
  };
  const { "old-desk": first, "old-phone": second } = await oldStudios({ base, agentDir, names: ["old-desk", "old-phone"], after });

  await choose(first.studioRoot);
  await page.goto(`${base}/?session=old-desk`);
  const { panel, said, view, next, button } = studioOf(page);
  // The tab was open where the part before this ended, and comes back by itself a moment after the page.
  await panel.waitFor();
  await view("tasks").click();
  await said("An older Studio wrote these tasks.");
  const upgrade = await next("Upgrade, with a backup in backups/");
  await tabTo(upgrade);
  await page.keyboard.press("Enter");
  await said("Upgraded. The backup:");
  await upgraded(first.studioRoot, panel);
  const task = (title) => panel.locator(".studio-task", { has: page.getByText(title, { exact: true }) }).filter({ visible: true }).first();
  await task("Task worked").waitFor();
  await page.reload();
  await panel.waitFor();
  await view("tasks").click();
  await task("Task worked").waitFor();
  assert.equal(await button("Upgrade, with a backup in backups/").count(), 0);
  // What was made then is looked at as anything of today.
  await tabTo(task("Task worked"));
  await page.keyboard.press("Enter");
  await said("src/worked.txt");
  await view("project").click();
  await said("light");

  await choose(second.studioRoot);
  const context = await browser.newContext({ viewport: { width: 360, height: 740 }, locale: "zh-CN", hasTouch: true, isMobile: true, reducedMotion: "reduce" });
  await context.addInitScript(() => { localStorage.setItem("pi-skin", "pixel"); localStorage.setItem("pi-theme", "starward"); });
  const phone = await context.newPage();
  phone.setDefaultTimeout(60_000);
  const errors = [];
  phone.on("pageerror", (error) => errors.push(error.message));
  await phone.goto(`${base}/?session=old-phone`);
  await phone.locator(".chat-content textarea").filter({ visible: true }).waitFor();
  await openStudioOnPhone(phone);
  const small = studioOf(phone);
  await small.panel.waitFor();
  await small.view("tasks").tap();
  await small.said("这些任务是旧版 Studio 写的。");
  await fitsPhone(small.panel);
  await (await small.next("升级，先备份到 backups/")).tap();
  await small.said("已升级。备份：");
  await upgraded(second.studioRoot, small.panel);
  await fitsPhone(small.panel);
  assert.deepEqual(errors, []);
  await context.close();
  await choose(studioRoot);
}
