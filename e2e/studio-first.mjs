// The first steps where they do not go as they should (M5-ADR-0076), and the
// chat beside the tab: a folder of another Studio, a work tree, no model, the
// panel at its narrowest, drawn out and over the chat; and the same way on a
// phone. A part of studio-walk.mjs, with the projects that it has made.
import assert from "node:assert/strict";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { createProject, initStudio } from "../packages/studio-core/src/registry/index.ts";
import { fitsPhone, openStudioOnPhone, pickFolder, shell, studioOf, writeSession } from "./studio-fixtures.mjs";

export async function firstPath({ page, base, place, agentDir, lamp, chat, tabTo, browser }) {
  const [dock, side, pier, another] = ["dock", "side", "pier", "another"].map((name) => join(place, name));
  // What was there before the person came here: a project of another Studio, a work tree, and an empty folder, each with a chat.
  await initStudio({ path: another, name: "Another" });
  for (const folder of [dock, pier]) mkdirSync(folder);
  await createProject({ studioRoot: another, root: dock, name: "dock" });
  shell(`git worktree add --quiet -b side "${side}"`, lamp);
  for (const [id, cwd] of Object.entries({ dock, side, pier })) writeSession(agentDir, id, cwd);
  // Written from outside, and Pi Web keeps what it knows of the chats for a moment: until then it allows none of these folders.
  for (const deadline = Date.now() + 60_000; ;) {
    const found = await Promise.all([dock, side, pier].map((cwd) => fetch(`${base}/api/studio/project?${new URLSearchParams({ cwd })}`).then(({ status }) => status)));
    if (!found.includes(403)) break;
    assert.ok(Date.now() < deadline, `not allowed: ${found}`);
    await page.waitForTimeout(500);
  }

  const { panel, button, said, view, isNamed, next } = studioOf(page);
  const press = async (locator, key = "Enter") => { await locator.waitFor(); await tabTo(locator); await page.keyboard.press(key); };
  const settings = page.getByRole("dialog", { name: "Settings", exact: true });
  const chooseStudio = async (path) => {
    await settings.getByRole("switch", { name: "Use Studio" }).waitFor();
    await settings.locator(".settings-studio-row").getByRole("button", { name: "Choose…", exact: true }).click();
    await pickFolder(page, path);
    await page.locator(".directory-picker-panel").waitFor({ state: "detached" });
    await settings.locator(".settings-studio-row code", { hasText: path }).waitFor();
    await page.keyboard.press("Escape");
    await settings.waitFor({ state: "detached" });
  };

  // A folder of another Studio: the settings are one press away, and the tab follows them by itself.
  await page.goto(`${base}/?session=dock`);
  await said("dock belongs to another Studio.");
  await press(button("Settings"));
  await chooseStudio(another);
  await view("project").click();
  await next("Open the library");
  await page.getByRole("button", { name: "Settings", exact: true }).first().click();
  await chooseStudio(join(place, "collection"));
  await said("dock belongs to another Studio.");

  // A work tree of a project has no tasks. They are where it is registered, one press away.
  await page.goto(`${base}/?session=side`);
  await view("tasks").click();
  await said("These tasks belong to the folder where the project is registered.");
  assert.equal(await button("Try again").count(), 0);
  await press(await next("Open it"));
  await page.waitForURL((url) => url.searchParams.get("cwd") === lamp || url.searchParams.get("session") === chat);
  await isNamed("lamp");

  // No model: said where one is chosen, with the way there; and once there is one, the page has it by itself.
  await page.goto(`${base}/?session=${chat}`);
  await view("tasks").click();
  await press(button("New task"));
  await page.waitForFunction(() => document.activeElement?.matches('[data-field="objective"]'));
  await page.keyboard.type("Polish the brass");
  await press(button("Something you judge"));
  await page.keyboard.type("It shines");
  await press(button("Save"));
  await next("Begin…");
  const models = (url) => url.pathname === "/api/models";
  await page.route(models, (route) => route.fulfill({ json: { models: {}, modelList: [], defaultModel: null } }));
  await press(button("Begin…"));
  await said("No available models");
  assert.equal(await button("Begin").getAttribute("aria-disabled"), "true");
  await press(button("Choose a model provider"));
  await settings.waitFor();
  await page.unrouteAll({ behavior: "wait" });
  await page.keyboard.press("Escape");
  await settings.waitFor({ state: "detached" });
  await button("Choose a model provider").waitFor({ state: "detached" });
  await next("Begin");
  await button("Back").click();

  // As narrow as the panel can be drawn, by keyboard: nothing of any view is cut off, and the chat stays wide enough to read.
  const separator = page.locator('[data-resize-handle="right-panel"]');
  await separator.focus();
  await page.keyboard.press("Home");
  await page.waitForFunction(() => Math.round(document.querySelector("#file-panel").getBoundingClientRect().width) === 300);
  for (const name of ["project", "library", "context", "tasks"]) {
    await view(name).click();
    await page.waitForFunction(() => !document.querySelector('.studio-panel [aria-busy="true"]'));
    const wide = await panel.evaluate((element) => {
      const edge = element.getBoundingClientRect().right + 1;
      return [...element.querySelectorAll("button, input, h3, h4, p")].filter((one) => one.getClientRects().length > 0 && one.getBoundingClientRect().right > edge).map((one) => one.textContent || one.ariaLabel);
    });
    assert.deepEqual(wide, [], `${name}: nothing is cut off at 300 px`);
  }
  await separator.dblclick();
  await page.waitForFunction(() => document.querySelector("#file-panel").getBoundingClientRect().width > 500);
  assert.ok(await page.locator(".chat-transcript").first().evaluate((element) => element.getBoundingClientRect().width) >= 380);

  // Drawn out, or in a narrow window, the panel lies over the chat. What is to be seen there makes room for itself.
  await view("context").click();
  await press(button("Put this chat into the project"));
  const row = panel.locator("[data-row]", { hasText: "What is missing?" }).first();
  const asked = page.locator(".chat-transcript").getByText("What is missing?", { exact: true }).first();
  await row.click();
  await panel.locator(".studio-detail").waitFor();
  assert.equal(await button("Show in the chat").count(), 0, "beside the chat one press on the row does it");
  await page.getByRole("button", { name: "Expand file panel", exact: true }).click();
  await button("Show in the chat").click();
  await page.getByRole("button", { name: "Expand file panel", exact: true }).waitFor();
  await asked.waitFor();
  await page.setViewportSize({ width: 800, height: 900 });
  await button("Show in the chat").click();
  await page.locator("#file-panel.right-panel-closed").waitFor({ state: "attached" });
  await asked.waitFor();
  await page.setViewportSize({ width: 1440, height: 900 });

  // From an empty folder to the first thing in place on a phone, in the pixel skin and in Chinese, by touch.
  const context = await browser.newContext({ viewport: { width: 360, height: 740 }, locale: "zh-CN", hasTouch: true, isMobile: true, reducedMotion: "reduce" });
  await context.addInitScript(() => { localStorage.setItem("pi-skin", "pixel"); localStorage.setItem("pi-theme", "starward"); });
  const phone = await context.newPage();
  phone.setDefaultTimeout(60_000);
  const errors = [];
  phone.on("pageerror", (error) => errors.push(error.message));
  const small = studioOf(phone);
  await phone.goto(`${base}/?session=pier`);
  await openStudioOnPhone(phone);
  await small.said("pier 还不是项目");
  await fitsPhone(small.panel);
  await (await small.next("设为项目")).tap();
  const library = await small.next("打开资源库");
  await fitsPhone(small.panel);
  await library.tap();
  await small.button("加入项目: fog-lamp").tap();
  // The way on stands at the foot of the library, after a reload, too.
  await small.next("预览改动");
  await fitsPhone(small.panel);
  await phone.reload();
  await phone.locator("#file-panel.right-panel-open").waitFor();
  await small.view("library").tap();
  await (await small.next("预览改动")).tap();
  const apply = await small.next("应用");
  await fitsPhone(small.panel);
  await apply.tap();
  await small.button("都已就位").waitFor();
  assert.ok(existsSync(join(pier, ".studio/resources")));
  await small.view("tasks").tap();
  await small.next("新任务");
  await fitsPhone(small.panel);
  assert.deepEqual(errors, []);
  await context.close();
}
