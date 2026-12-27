// All projects of the Studio (M5-ADR-0075): something that waits in one while the
// person is in another, with the folders and the model on 127.0.0.1 of
// studio-tasks.mjs. A part of studio.mjs, after studio-links.mjs.
import assert from "node:assert/strict";
import { mkdirSync, renameSync } from "node:fs";
import { join } from "node:path";
import { createProject } from "../packages/studio-core/src/registry/index.ts";
import { fitsPhone, openStudioOnPhone } from "./studio-fixtures.mjs";

const NEWS = "Studio. Something waits in another project";

/** Writes a task into a project over the route, and has Pi begin it. Returns the workflow. */
export async function beginTask(base, cwd, title) {
  const ask = async (body) => {
    const response = await fetch(`${base}/api/studio/tasks`, { method: "POST", headers: { "Content-Type": "application/json", origin: base }, body: JSON.stringify({ cwd, ...body }) });
    const answer = await response.json();
    assert.ok(response.ok, JSON.stringify(answer));
    return answer;
  };
  const task = `task_${crypto.randomUUID()}`;
  const start = { tasks: [{ task, revision: 1 }], model: "stub/one" };
  await ask({ action: "write", request: crypto.randomUUID(), task, revision: null, content: { title, objective: title, allowedChanges: ["./"], limits: { attempts: 2, minutes: 60, tokens: 1_000_000 }, criteria: [{ criterionId: "look", kind: "manual", description: "灯亮着" }] } });
  const { digest, why } = await ask({ action: "plan", ...start });
  assert.ok(digest, `it can begin: ${why}`);
  const { view } = await ask({ action: "start", request: crypto.randomUUID(), ...start, digest });
  return { task, stop: () => ask({ action: "cancel", request: crypto.randomUUID(), workflow: view.rows.find(({ id }) => id === task).workflow.id }) };
}

export async function projectsPath({ page, base, place, studioRoot, work, tabTo, browser }) {
  for (const [folder, name] of [["never", "Attic"], ["lost", "Lost"]]) {
    mkdirSync(join(place, folder));
    await createProject({ studioRoot, root: join(place, folder), name });
  }
  renameSync(join(place, "lost"), join(place, "lost-and-gone"));

  const panelOf = (at) => {
    const panel = at.locator(".studio-panel");
    return { panel, head: panel.locator('[data-studio-focus="projects"]'), project: (name) => panel.locator('[data-studio-focus^="project:"]').filter({ has: at.locator(".studio-name", { hasText: new RegExp(`^${name}$`) }) }), said: (text) => panel.getByText(text).filter({ visible: true }).first().waitFor() };
  };
  const { panel, head, project, said } = panelOf(page);
  const press = async (locator, key = "Enter") => { await locator.waitFor(); await tabTo(locator); await page.keyboard.press(key); };
  const hasFocus = (locator) => locator.evaluate((element) => new Promise((resolve) => { const look = () => (element === document.activeElement ? resolve() : requestAnimationFrame(look)); look(); }));
  const isSession = (id) => page.waitForURL((url) => url.searchParams.get("session") === id);
  const isNamed = (name) => page.waitForFunction((text) => document.querySelector('.studio-panel [data-studio-focus="projects"] .studio-name')?.textContent === text, name);
  const composer = page.locator(".chat-content textarea").filter({ visible: true });
  const studio = page.locator("[data-studio-button]").filter({ visible: true });
  const button = (name) => panel.getByRole("button", { name, exact: true }).filter({ visible: true });

  // The chat that was open there last is where one comes back to.
  await page.goto(`${base}/?session=talk`);
  await composer.waitFor();
  await page.goto(`${base}/?session=game`);
  await composer.waitFor();
  await isNamed("game");
  assert.equal(await studio.getAttribute("aria-label"), "Studio", "nothing waits anywhere");

  // Something is begun elsewhere, and asks. The page hears of it by itself once the person has come back to it.
  await composer.fill("Half a thought");
  await beginTask(base, work, "Light the lantern");
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await page.getByRole("button", { name: NEWS, exact: true }).waitFor();
  assert.equal(await page.locator("[data-studio-button] .studio-waiting").count(), 0, "the number is of the open project alone");

  // The list, by keyboard: what waits is first, in the words of the task itself, and has the focus.
  await press(head);
  await hasFocus(project("work"));
  assert.match(await project("work").innerText(), /Pi wants to run a command/);
  assert.equal(await panel.locator('[data-studio-focus^="project:"]').first().locator(".studio-name").innerText(), "work");
  assert.equal(await project("game").getAttribute("aria-current"), "true");
  assert.match(await project("Attic").innerText(), /Not opened in Pi Web yet/);
  // Its name went with its folder, so it is called after that.
  assert.match(await project("lost").innerText(), /Its folder is not there/);
  assert.equal(await project("lost").getAttribute("aria-disabled"), "true");
  await page.keyboard.press("Escape");
  await hasFocus(head);
  assert.equal(await page.getByRole("button", { name: NEWS, exact: true }).count(), 1, "seen, but not answered");

  // One press, and one stands before the very question, with its chat beside it. So it is after a reload.
  await press(head);
  await hasFocus(project("work"));
  await page.keyboard.press("Enter");
  await isSession("talk");
  await isNamed("work");
  const question = panel.locator(".studio-command", { hasText: "echo lit" });
  await question.waitFor();
  await hasFocus(panel.locator('[data-studio-focus="back"]').filter({ visible: true }));
  assert.equal(await page.locator("[data-studio-button] .studio-waiting").innerText(), "1");
  await page.reload();
  await question.waitFor();
  await isNamed("work");

  // Back, where nothing that was being written is lost.
  await press(head);
  await press(project("game"));
  await isSession("game");
  await isNamed("game");
  await hasFocus(head);
  assert.equal(await composer.inputValue(), "Half a thought");
  await composer.fill("");
  await page.getByRole("button", { name: NEWS, exact: true }).waitFor();

  // Answered: the result waits there, and who has seen that is not told of it again.
  await press(head);
  await press(project("work"));
  await question.waitFor();
  await press(button("Allow once").and(page.locator('[aria-disabled="false"]')));
  await said("Yours to judge: 灯亮着");
  await press(head);
  await press(project("game"));
  await isSession("game");
  await isNamed("game");
  await page.getByRole("button", { name: "Studio", exact: true }).waitFor();

  // One that Pi Web has never opened: it may not look into the folder before the person goes there, with a new chat.
  const never = join(place, "never");
  const status = () => page.evaluate((cwd) => fetch("/api/studio/tasks", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ cwd, action: "list" }) }).then((response) => response.status), never);
  assert.equal(await status(), 403);
  await press(head);
  await press(project("Attic"));
  await page.waitForURL((url) => url.searchParams.get("cwd") === never);
  await isNamed("Attic");
  await composer.waitFor();
  assert.equal(await status(), 200);

  // Also from a folder that is no project of the Studio.
  await page.goto(`${base}/?session=other`);
  await said("other is not a project yet.");
  await press(head);
  await press(project("game"));
  await isSession("game");
  await isNamed("game");

  // The same on a phone, in the pixel skin and in Chinese, by touch. This one has seen nothing yet.
  const context = await browser.newContext({ viewport: { width: 360, height: 740 }, locale: "zh-CN", hasTouch: true, isMobile: true, reducedMotion: "reduce" });
  await context.addInitScript(() => { localStorage.setItem("pi-skin", "pixel"); localStorage.setItem("pi-theme", "starward"); });
  const phone = await context.newPage();
  phone.setDefaultTimeout(60_000);
  const errors = [];
  phone.on("pageerror", (error) => errors.push(error.message));
  const small = panelOf(phone);
  await phone.goto(`${base}/?session=game`);
  await phone.locator("[data-mobile-toolbar-more] .studio-elsewhere").waitFor();
  await openStudioOnPhone(phone);
  await small.head.tap();
  await small.project("work").waitFor();
  await fitsPhone(small.panel);
  await small.project("work").tap();
  const fits = small.panel.getByRole("button", { name: "符合", exact: true });
  await fits.waitFor();
  await fitsPhone(small.panel);
  await fits.tap();
  await small.panel.getByRole("button", { name: "接受", exact: true }).and(phone.locator('[aria-disabled="false"]')).tap();
  await small.said("已接受");
  await phone.locator("[data-mobile-toolbar-more] .studio-elsewhere").waitFor({ state: "detached" });
  assert.deepEqual(errors, []);
  await context.close();
}
