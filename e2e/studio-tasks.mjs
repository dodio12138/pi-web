// From an empty folder to an accepted result in the Studio tab (M4-ADR-0067),
// with the real driver, runner and Pi, and a model on 127.0.0.1 that does what
// the title of the task says. A part of studio.mjs.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { modelServer } from "../packages/studio-adapter-pi/test/support/model-server.mjs";
import { openStudioOnPhone } from "./studio-fixtures.mjs";

const write = (path, content) => ({ calls: [["write", { path, content }]] });
const run = (command) => ({ calls: [["bash", { command }]] });
const DONE = { text: "done" };
/** What the model does for each task, one step after the other. The second attempt is known by the person's words. */
const PLANS = [
  [/harbour wall/, [write("wall.txt", "red\n"), DONE]],
  [/friendlier/, [write("hello.txt", "Good morning!\n"), DONE]],
  [/greeting/, [run("curl http://127.0.0.1:9/words"), write("hello.txt", "Hey.\n"), DONE]],
  [/lantern/, [run("echo lit"), write("lantern.txt", "lit\n"), DONE]],
  // Several at once (studio-workflows.mjs).
  [/Paint the pier/, [write("pier.txt", "red\n"), DONE]],
  [/Hang the nets/, [write("nets.txt", "up\n"), DONE]],
  [/Ring the buoy/, [write("buoy.txt", "ding\n"), DONE]],
  // For the pictures: one that asks, and one that goes on and on.
  [/灯油/, [run("npm publish 灯油"), DONE]],
  [/潮水/, [{ hang: true }]],
  [/钟/, [run("echo 叮"), write("bell.txt", "叮\n"), DONE]],
];

/** Starts the model, and tells Pi about it beside what `models.json` has. */
export async function tasksModel(place, agentDir, after) {
  const file = join(agentDir, "models.json");
  const { providers } = JSON.parse(readFileSync(file, "utf8"));
  const { requests } = await modelServer({ after }, place, ({ messages }) => {
    const said = JSON.stringify(messages.filter(({ role }) => role !== "tool"));
    const [, steps] = PLANS.find(([words]) => words.test(said));
    return steps[messages.filter(({ role }) => role === "tool").length];
  });
  const made = JSON.parse(readFileSync(file, "utf8"));
  writeFileSync(file, JSON.stringify({ providers: { ...providers, stub: made.providers.stub } }));
  return requests;
}

export async function tasksPath({ page, base, folder, requests, tabTo, browser }) {
  const git = (...args) => execFileSync("git", ["-c", "user.name=e2e", "-c", "user.email=e2e@localhost", "-c", "commit.gpgsign=false", ...args], { cwd: folder, encoding: "utf8" });
  const panelOf = (at) => {
    const panel = at.locator(".studio-panel");
    return { panel, button: (name) => panel.getByRole("button", { name }), said: (text) => panel.getByText(text).filter({ visible: true }).first().waitFor() };
  };
  const { panel, button, said } = panelOf(page);
  const views = panel.locator(".studio-segments button");
  const press = async (locator, key = "Enter") => { await locator.waitFor(); await tabTo(locator); await page.keyboard.press(key); };
  const hasFocus = (selector) => page.waitForFunction((one) => document.activeElement?.matches(one), selector);

  await page.goto(`${base}/?session=work`);
  await press(button("Make it a project"));
  await views.nth(3).click();
  await press(button("New task"));

  // Written by keyboard. What is typed outlives a reload, and a save that does not get through.
  await hasFocus('[data-field="objective"]');
  await page.keyboard.type("Add a greeting\n\nIn hello.txt.");
  await press(button("A command"));
  await hasFocus("[data-check]");
  await page.keyboard.type("test -f hello.txt && true");
  await press(button("Something you judge"));
  await page.keyboard.type("It sounds friendly");
  await page.reload();
  await button("Save").waitFor();
  const objective = panel.locator('[data-field="objective"]');
  assert.equal(await objective.inputValue(), "Add a greeting\n\nIn hello.txt.");
  await press(button("Save"));
  await said("One command, without &&");
  await hasFocus('[data-check="check-1"]');
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.type("test -f hello.txt");
  let lost = 0;
  await page.route("**/api/studio/tasks", async (route) => {
    if (lost > 0 || !route.request().postData().includes('"write"')) return route.fallback();
    // It arrives, and only its answer does not.
    lost += 1;
    await route.fetch();
    await route.abort();
  });
  await press(button("Begin…"));
  // None is taken that the person did not choose.
  await said("Select model");
  await press(button("Model"));
  await page.getByRole("option").filter({ hasText: /^one/ }).first().click();
  await said("this folder has no Git yet");
  assert.equal(lost, 1);
  await page.unroute("**/api/studio/tasks");
  git("init", "--quiet", "--initial-branch", "main");
  git("add", "project.yaml");
  git("commit", "--quiet", "-m", "Studio");
  await press(button("Try again"));

  // What is agreed to, and nothing before that.
  await said("1× · 60 min · 3.0M tokens");
  await panel.locator(".studio-command", { hasText: "test -f hello.txt" }).waitFor();
  await said("Pi has no price for it.");
  assert.equal(requests.length, 0);
  await press(button("Begin").and(page.locator('[aria-disabled="false"]')));

  // A question, seen without opening anything; the page goes away in the middle of it.
  await panel.locator(".studio-command", { hasText: "curl http://127.0.0.1:9/words" }).waitFor();
  await said("Uses the network");
  assert.equal(await button("Allow in this run").count(), 0);
  await page.reload();
  await page.getByRole("button", { name: "Studio, waiting for you: 1" }).waitFor();
  await panel.locator(".studio-command", { hasText: "curl" }).waitFor();
  await page.waitForFunction(() => document.querySelector('[data-studio-focus="deny"]')?.getAttribute("aria-disabled") === "false");
  await press(button("No…"));
  await page.keyboard.type("Use your own words");
  await press(button("No"));

  // The result cannot be accepted before the person has judged it, and that stands beside the button.
  await said("Yours to judge: It sounds friendly");
  await panel.locator(".studio-patch", { hasText: "Hey." }).waitFor();
  assert.ok(JSON.stringify(requests.at(-1)).includes("Use your own words"));
  assert.equal(await button("Accept").getAttribute("aria-disabled"), "true");
  await press(button("It does not"));
  await said("Failed: It sounds friendly");
  await press(button("Send back…"));
  await page.keyboard.type("Make it friendlier");
  await said("stub/one · At most");
  await press(button("Send back, Pi tries again"));
  await panel.locator(".studio-patch", { hasText: "Good morning!" }).waitFor();
  await press(panel.getByRole("button", { name: "It does", exact: true }));
  await press(button("Accept").and(page.locator('[aria-disabled="false"]')));

  // Accepting has merged nothing. The person does, with the very command.
  await said("Fits into main");
  const command = await panel.locator(".studio-copy code").innerText();
  assert.match(command, /^git merge --no-ff [0-9a-f]{40}$/);
  git(...command.split(" ").slice(1), "--quiet");
  assert.equal(readFileSync(join(folder, "hello.txt"), "utf8"), "Good morning!\n");
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await said("Merged into main");
  assert.equal(await page.getByRole("button", { name: "Studio", exact: true }).count(), 1, "nothing waits any more");

  // Something of it for the library: as it was accepted, whatever the folder holds by now.
  writeFileSync(join(folder, "hello.txt"), "Later.\n");
  await press(button("Keep something of this…"));
  await panel.getByRole("checkbox", { name: "hello.txt", exact: true, checked: true }).waitFor();
  await press(button("Next"));
  await press(button("Knowledge"));
  await press(panel.getByLabel("What it is for"), "g");
  await page.keyboard.type("reets in the morning");
  await press(button("Put in the library").and(page.locator('[aria-busy="false"], :not([aria-busy])')));
  await button("Add to project").waitFor();
  await panel.getByRole("button", { name: /^hello\.txt/ }).click();
  await panel.locator(".studio-code", { hasText: "Good morning!" }).waitFor();
  assert.equal(readFileSync(join(folder, "hello.txt"), "utf8"), "Later.\n");
  git("checkout", "--quiet", "hello.txt");
  await button("Back").click();

  // The same on a phone, in the pixel skin and in Chinese, by touch.
  const context = await browser.newContext({ viewport: { width: 360, height: 740 }, locale: "zh-CN", hasTouch: true, isMobile: true, reducedMotion: "reduce" });
  await context.addInitScript(() => { localStorage.setItem("pi-skin", "pixel"); localStorage.setItem("pi-theme", "starward"); });
  const phone = await context.newPage();
  phone.setDefaultTimeout(60_000);
  const errors = [];
  phone.on("pageerror", (error) => errors.push(error.message));
  const small = panelOf(phone);
  await phone.goto(`${base}/?session=work`);
  await openStudioOnPhone(phone);
  await small.panel.locator(".studio-segments button").nth(3).tap();
  await small.button("新任务").tap();
  await small.panel.locator('[data-field="objective"]').fill("船靠岸时响一声钟");
  await small.button("一条由你来看").tap();
  await small.panel.locator("[data-check]").fill("钟声不刺耳");
  await small.button("开始…").tap();
  await small.button("模型").tap();
  await phone.getByRole("option").filter({ hasText: /^one/ }).first().tap();
  await small.button("开始").and(phone.locator('[aria-disabled="false"]')).tap();
  await small.panel.locator(".studio-command", { hasText: "echo 叮" }).waitFor();
  await small.button("只这一次").and(phone.locator('[aria-disabled="false"]')).tap();
  await small.panel.getByRole("button", { name: "符合", exact: true }).tap();
  const wide = await small.panel.evaluate((element) => [...element.querySelectorAll("*")].filter((one) => one.getClientRects().length > 0 && one.getBoundingClientRect().right > window.innerWidth + 1).map((one) => one.className));
  assert.deepEqual(wide, [], "nothing reaches out of the screen");
  const low = await small.panel.locator("button:visible").evaluateAll((buttons) => buttons.filter((one) => one.getBoundingClientRect().height < 41).map((one) => one.textContent || one.ariaLabel));
  assert.deepEqual(low, [], "every button is for a finger");
  await small.button("接受").and(phone.locator('[aria-disabled="false"]')).tap();
  await small.said("能合进 main");
  assert.deepEqual(errors, []);
  await context.close();
}

/** A folder that is nothing yet. */
export function emptyFolder(place) {
  const folder = join(place, "work");
  mkdirSync(folder);
  return folder;
}
