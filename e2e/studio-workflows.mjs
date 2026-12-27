// Several tasks at once, and the same as a workflow, in the Studio tab
// (M6-ADR-0079): begun with one press by keyboard, gone through to the last,
// kept in the library, and made into drafts of another project on a phone in
// the pixel skin. With the real driver, runner and Pi, and the model on
// 127.0.0.1 of studio-tasks.mjs. A part of studio.mjs.
import assert from "node:assert/strict";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fitsPhone, openStudioOnPhone, shell, writeSession } from "./studio-fixtures.mjs";

export const workflowFolders = (place, agentDir) => ["pier", "quay"].map((name) => {
  const folder = join(place, `flow-${name}`);
  mkdirSync(folder);
  return { folder, session: writeSession(agentDir, `flow-${name}`, folder) };
});

/** Asks the routes as the page does, in the folder of a project. */
export const asker = (base, cwd) => async (path, body) => {
  const response = await fetch(`${base}/api/studio/${path}`, { method: "POST", headers: { "Content-Type": "application/json", origin: base }, body: JSON.stringify({ cwd, ...body }) });
  const answer = await response.json();
  assert.ok(response.ok, JSON.stringify(answer));
  return answer;
};
/** Makes the folder a project in Git, and writes down these tasks: `[title, more, titles of those that come first]`. */
export async function tasksIn(base, cwd, name, tasks) {
  const ask = asker(base, cwd);
  await ask("project", { action: "create", name });
  shell("git init --quiet && git add . && git commit --quiet -m Studio", cwd);
  const ids = new Map();
  for (const [title, more = {}, first = []] of tasks) {
    const task = `task_${crypto.randomUUID()}`;
    await ask("tasks", {
      action: "write", request: crypto.randomUUID(), task, revision: null,
      content: { title, objective: title, allowedChanges: ["./"], limits: { attempts: 2, minutes: 60, tokens: 1_000_000 }, criteria: [{ criterionId: "look", kind: "manual", description: "It looks right" }], dependencies: first.map((one) => ({ taskId: ids.get(one), type: "requires" })), ...more },
    });
    ids.set(title, task);
  }
  return ids;
}

const [PIER, NETS, BUOY, HALF] = ["Paint the pier", "Hang the nets", "Ring the buoy", "Something unfinished"];

export async function workflowsPath({ page, base, folders, tabTo, browser }) {
  const [first, second] = folders.map(({ folder }) => folder);
  const look = { criterionId: "look", kind: "manual", description: "It looks right" };
  await tasksIn(base, first, "Pier", [
    [PIER, { priority: "high", criteria: [look, { criterionId: "there", kind: "command", description: "d", run: ["test", "-f", "pier.txt"], timeoutSeconds: 60 }] }], [NETS, {}, [PIER]], [BUOY], [HALF, { criteria: [] }],
  ]);
  const panel = page.locator(".studio-panel");
  const visible = (locator) => locator.filter({ visible: true });
  const button = (name) => visible(panel.getByRole("button", { name, exact: typeof name === "string" }));
  const box = (name) => visible(panel.getByRole("checkbox", { name, exact: true }));
  // By its own title: another one's is in the row of what waits for it.
  const rowIn = (at, title, moment) => visible(at.locator(`.studio-task${moment ? `[data-moment="${moment}"]` : ""}`).filter({ has: at.page().locator(".studio-name").getByText(title, { exact: true }) }));
  const row = (title, moment) => rowIn(panel, title, moment);
  const said = (text) => visible(panel.getByText(text)).first().waitFor();
  const press = async (locator, key = "Enter") => { await locator.waitFor(); await tabTo(locator); await page.keyboard.press(key); };
  const on = (locator) => locator.and(page.locator('[aria-disabled="false"]'));

  // One brings along what it waits for, and one that is not ready cannot be ticked, for the reason that stands there.
  await page.goto(`${base}/?session=flow-pier`);
  await press(panel.locator(".studio-segments button").nth(3));
  await box(NETS).waitFor();
  assert.equal(await box(HALF).getAttribute("aria-disabled"), "true");
  await press(box(HALF), "Space");
  assert.equal(await box(HALF).isChecked(), false);
  await press(box(NETS), "Space");
  // Each name in a sentence has a direction of its own, by marks that nobody sees.
  await said(new RegExp(`for .?${NETS}`));
  await said("Comes along: 1");
  assert.equal(await box(PIER).evaluate((element) => element.indeterminate), true);
  await press(box(BUOY), "Space");
  await press(button("Next"));

  // All of it on one page, also after that was loaded again; and the answer to the one press is lost.
  const steps = visible(panel.locator(".studio-steps > li"));
  const isTogether = async () => {
    await visible(panel.getByRole("heading", { name: "Begin together: 3", exact: true })).waitFor();
    await on(button("Begin")).waitFor();
    const order = (await steps.locator(".studio-step-title").allInnerTexts()).map((text) => text.trim());
    assert.ok(order.indexOf(PIER) === 0 && order.indexOf(NETS) > 0 && order.length === 3, order.join());
  };
  await isTogether();
  await said(new RegExp(`after .?${PIER}`));
  await visible(panel.locator(".studio-command", { hasText: "test -f pier.txt" })).waitFor();
  await said("3× · 90 min · 1.5M tokens");
  await page.reload();
  await isTogether();
  let lost = 0;
  await page.route("**/api/studio/tasks", async (route) => {
    if (lost > 0 || !route.request().postData().includes('"start"')) return route.fallback();
    lost += 1;
    await route.fetch();
    await route.abort();
  });
  await press(on(button("Begin")));
  await said("Begun together, left: 3");
  await page.unrouteAll({ behavior: "wait" });
  assert.equal(lost, 1);

  // One after the other, and each says how it stands. The one that waits for another begins with nobody's help but that of the acceptance.
  await row(PIER, "result").waitFor();
  await row(BUOY, "result").waitFor();
  await row(NETS, "waitsFor").waitFor();
  const accept = async (title) => {
    await press(row(title));
    await press(button("It does"));
    await press(on(button("Accept")));
    await said(/^Fits into main$/);
    const command = await visible(panel.locator(".studio-copy code")).first().innerText();
    await press(button("Back"));
    return command;
  };
  const command = await accept(PIER);
  await row(NETS, "merge").waitFor();
  shell(command.replace("git merge", "git merge --quiet"), first);
  await press(row(NETS));
  await press(button("Go on"));
  await press(button("It does"));
  await press(on(button("Accept")));
  await said(/^Fits into main$/);
  await press(button("Back"));
  await accept(BUOY);
  await visible(panel.locator(".studio-flow")).waitFor({ state: "detached" });

  // What is over becomes a workflow, whose name outlives a reload.
  await press(button(/^Finished: 3/));
  for (const title of [PIER, NETS, BUOY]) await press(box(title), "Space");
  await press(button("Keep as a workflow…"));
  const field = (label) => visible(panel.getByLabel(label, { exact: true }));
  await field("Name").waitFor();
  await tabTo(field("Name"));
  await page.keyboard.type("Pier day");
  await page.reload();
  await field("Name").waitFor();
  assert.equal(await field("Name").inputValue(), "Pier day");
  assert.equal(await steps.count(), 3);
  const publish = visible(panel.locator('[data-studio-focus="put-publish"][aria-disabled="false"]'));
  await press(publish);
  await page.waitForFunction(() => document.activeElement?.getAttribute("data-put") === "description");
  await page.keyboard.type("What a pier needs before the season.");
  await press(publish);
  await button("Make drafts here").waitFor();
  assert.equal(await visible(panel.locator(".studio-files")).count(), 0, "it is told by its tasks, and not by files");

  // In another project, on a phone, in the pixel skin and in Chinese, by touch.
  await asker(base, second)("project", { action: "create", name: "Quay" });
  shell("git init --quiet && git add . && git commit --quiet -m Studio", second);
  const context = await browser.newContext({ viewport: { width: 360, height: 740 }, locale: "zh-CN", hasTouch: true, isMobile: true, reducedMotion: "reduce" });
  await context.addInitScript(() => { localStorage.setItem("pi-skin", "pixel"); localStorage.setItem("pi-theme", "starward"); });
  const phone = await context.newPage();
  phone.setDefaultTimeout(60_000);
  const errors = [];
  phone.on("pageerror", (error) => errors.push(error.message));
  const small = phone.locator(".studio-panel");
  const named = (name) => visible(small.getByRole("button", { name, exact: true }));
  const tick = (name) => visible(small.locator("label.studio-tick", { has: phone.getByRole("checkbox", { name, exact: true }) }));
  await phone.goto(`${base}/?session=flow-quay`);
  await openStudioOnPhone(phone);
  await small.locator(".studio-segments button").nth(1).tap();
  await small.getByRole("searchbox").fill("Pier day");
  await visible(small.locator('.studio-row [data-studio-focus^="row:"]', { hasText: "Pier day" })).tap();
  await named("在这里生成草稿").waitFor();
  await visible(small.locator(".studio-command", { hasText: "test -f pier.txt" })).waitFor();
  await fitsPhone(small);
  await visible(small.locator(".studio-steps .studio-fold-head", { hasText: PIER })).tap();
  await visible(small.locator(".studio-steps", { hasText: "It looks right" })).waitFor();
  await named("在这里生成草稿").tap();
  await rowIn(small, NETS, "waitsFor").waitFor();
  for (const title of [PIER, NETS, BUOY]) assert.equal(await visible(small.getByRole("checkbox", { name: title, exact: true })).isChecked(), true, title);
  await fitsPhone(small);
  await tick(NETS).tap();
  await named("下一步").tap();
  await visible(small.getByRole("heading", { name: "一起开始 2 件", exact: true })).waitFor();
  await visible(small.getByRole("button", { name: /^模型/ })).tap();
  await phone.getByRole("option").filter({ hasText: /^one/ }).first().tap();
  await named("开始").and(phone.locator('[aria-disabled="false"]')).waitFor();
  await fitsPhone(small);
  await named("存成工作流…").tap();
  await visible(small.getByLabel("名称", { exact: true })).waitFor();
  // Drafts that were changed go back into the workflow that they are from.
  assert.match(await visible(small.getByRole("combobox")).locator("option:checked").innerText(), /Pier day/);
  await fitsPhone(small);
  await named("返回").tap();
  await visible(small.getByRole("heading", { name: "一起开始 2 件", exact: true })).waitFor();
  await named("返回").tap();
  await rowIn(small, PIER).tap();
  await visible(small.locator(".studio-words .studio-link", { hasText: "Pier day" })).waitFor();
  await fitsPhone(small);
  assert.deepEqual((await asker(base, second)("tasks", { action: "list" })).rows.map(({ attempts }) => attempts.length), [0, 0, 0], "nothing has begun");
  assert.deepEqual(errors, []);
  await context.close();
  // What comes after this looks for its chats in the sidebar.
  for (const { session } of folders) rmSync(session);
}
