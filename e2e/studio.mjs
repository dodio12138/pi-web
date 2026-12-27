// The Studio tab in a browser (fork only). A script of its own, with a server
// of its own: run.mjs checks a page on which Studio is off, and the switch is
// one for the whole agent directory. Needs the solver
// (packages/studio-solver, or STUDIO_SOLVER_PATH).
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { backupPath } from "./studio-backup.mjs";
import { bundleFolders, bundlesPath } from "./studio-bundles.mjs";
import { doctorPath } from "./studio-doctor.mjs";
import { createStudio, longChat, passageChat, publisher, writeModels, writeSession } from "./studio-fixtures.mjs";
import { guidePath } from "./studio-guide.mjs";
import { libraryFolders, libraryPath } from "./studio-library.mjs";
import { PASSAGES, linksPath } from "./studio-links.mjs";
import { oldPath } from "./studio-old.mjs";
import { projectsPath } from "./studio-projects.mjs";
import { selectFolders, selectPath } from "./studio-select.mjs";
import { shotFolders, studioShots } from "./studio-shots.mjs";
import { emptyFolder, tasksModel, tasksPath } from "./studio-tasks.mjs";
import { workflowFolders, workflowsPath } from "./studio-workflows.mjs";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const mode = process.env.E2E_SERVER_MODE || "dev";
assert.ok(mode === "dev" || mode === "start", "E2E_SERVER_MODE must be dev or start");
assert.ok(mode !== "dev" || !existsSync(join(root, ".next/dev/lock")), "Use a checkout without an active dev server");
assert.ok(existsSync(process.env.STUDIO_SOLVER_PATH ?? join(root, "packages/studio-solver/target/release/studio-solver")), "Build packages/studio-solver first");
const artifacts = join(root, "test-results/e2e");
mkdirSync(artifacts, { recursive: true });
const place = realpathSync(mkdtempSync(join(tmpdir(), "pi-web-studio-e2e-")));
const [agentDir, studioRoot, game, other] = ["agent", "studio", "game", "other"].map((name) => join(place, name));

const atEnd = [];
let server;
let browser;
let page;
let base;
let forShots;
try {
  writeModels(agentDir);
  for (const [id, cwd] of [["game", game], ["other", other]]) {
    mkdirSync(cwd);
    writeSession(agentDir, id, cwd);
  }
  const requests = await tasksModel(place, agentDir, (work) => atEnd.push(work));
  const work = emptyFolder(place);
  writeSession(agentDir, "work", work);
  writeSession(agentDir, "talk", work, passageChat(PASSAGES));
  const folders = libraryFolders(place, agentDir);
  const choosing = selectFolders(place, agentDir);
  const kits = bundleFolders(place, agentDir);
  const flows = workflowFolders(place, agentDir);
  forShots = shotFolders(place, agentDir);
  const chatFile = writeSession(agentDir, "long", game, longChat());
  const chatBytes = readFileSync(chatFile);
  const { at, hero } = await createStudio(studioRoot);

  const probe = createServer().listen(0, "127.0.0.1");
  await once(probe, "listening");
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  base = `http://127.0.0.1:${port}`;
  server = spawn(process.execPath, [join(root, "node_modules/next/dist/bin/next"), mode, "-H", "127.0.0.1", "-p", String(port)], {
    cwd: root, env: { ...process.env, PI_CODING_AGENT_DIR: agentDir, PI_WEB_PASSWORD: "", NEXT_TELEMETRY_DISABLED: "1" }, stdio: ["ignore", "inherit", "inherit"],
  });
  for (const deadline = Date.now() + 90_000; !(await fetch(`${base}/api/studio/settings`).then(({ ok }) => ok, () => false));) {
    assert.ok(Date.now() < deadline && server.exitCode === null, "the server starts");
    await new Promise((resolve) => setTimeout(resolve, 250));
  }

  browser = await chromium.launch(process.env.E2E_CHROMIUM ? { executablePath: process.env.E2E_CHROMIUM } : {});
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: "en-US", reducedMotion: "reduce" });
  page = await context.newPage();
  page.setDefaultTimeout(60_000);
  const errors = [];
  const asked = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("request", (request) => { if (new URL(request.url()).pathname.startsWith("/api/studio/")) asked.push(`${request.method()} ${new URL(request.url()).pathname.slice("/api/studio/".length)}`); });

  const panel = page.locator(".studio-panel");
  const button = (name) => panel.getByRole("button", { name });
  const studio = page.getByRole("button", { name: "Studio", exact: true });
  const quiet = () => page.waitForFunction(() => !document.querySelector('.studio-panel [aria-busy="true"]'));
  /** Tab until this is reached, as a person without a mouse does. */
  const tabTo = async (locator) => {
    // Once around the page, with every chat in the sidebar.
    for (let presses = 0; presses < 240; presses += 1) {
      if (await locator.evaluate((element) => element === document.activeElement)) return;
      await page.keyboard.press("Tab");
    }
    assert.fail(`not reached by Tab: ${locator}`);
  };

  // Off: one question, and neither the button nor the panel's code.
  await page.goto(`${base}/?session=game`);
  await page.getByText("Ready.", { exact: true }).waitFor();
  await page.waitForLoadState("networkidle").catch(() => {});
  assert.deepEqual([...new Set(asked)], ["GET settings"]);
  assert.equal(await studio.count(), 0);
  const hasStyle = () => page.evaluate(() => [...document.styleSheets].some((sheet) => [...sheet.cssRules].some(({ cssText }) => cssText.includes(".studio-panel"))));
  assert.equal(await hasStyle(), false);

  // On, through the settings: the switch asks for the folder.
  await page.getByRole("button", { name: "Settings", exact: true }).first().click();
  await page.getByRole("switch", { name: "Use Studio" }).click();
  const path = page.locator("input.directory-picker-path").first();
  await path.fill(studioRoot);
  await page.locator(".directory-picker-panel").getByRole("button", { name: "Select" }).last().click();
  await page.locator('[role="switch"][aria-label="Use Studio"][aria-checked="true"]').waitFor();
  await page.keyboard.press("Escape");
  await studio.waitFor();

  // From here to the applied resource by keyboard alone.
  await studio.focus();
  await page.keyboard.press("Enter");
  await button("Make it a project").waitFor();
  assert.equal(await hasStyle(), true);
  await tabTo(button("Make it a project"));
  await page.keyboard.press("Enter");
  await button("Open the library").waitFor();
  await tabTo(button("Open the library"));
  await page.keyboard.press("Enter");
  const search = panel.getByRole("searchbox");
  await page.waitForFunction(() => document.activeElement?.getAttribute("role") === "searchbox");
  await page.keyboard.type("hero");
  await button("Add to project: Hero pack").waitFor();
  await page.waitForFunction(() => document.querySelectorAll(".studio-list .studio-row").length === 1);
  await tabTo(button("Add to project: Hero pack"));
  await page.keyboard.press("Enter");
  assert.equal(await page.evaluate(() => document.activeElement.value), "assets/hero-pack", "the folder is suggested");
  // One save that does not get through: what was typed stays.
  await page.route("**/api/studio/bind", (route) => route.abort(), { times: 1 });
  await page.keyboard.type("art/hero/");
  await page.keyboard.press("Enter");
  await panel.getByText("Pi Web does not answer.").waitFor();
  assert.equal(await page.evaluate(() => document.activeElement.value), "art/hero/");
  await page.keyboard.press("Enter");
  await button("In the project: Hero pack").waitFor();
  assert.equal(await search.inputValue(), "hero");
  const toggle = (name) => panel.locator(".studio-segments button").nth(name === "project" ? 0 : 1);
  const boxes = () => Promise.all(["project", "library"].map((name) => toggle(name).boundingBox()));
  const before = await boxes();
  await button("Project, waiting to be applied: 1").focus();
  await page.keyboard.press("Enter");
  assert.deepEqual(await boxes(), before, "the view's switch stays where it is");
  await quiet();
  await tabTo(button("Preview changes, waiting: 1"));
  await page.keyboard.press("Enter");
  await panel.getByText("art/hero/sounds").waitFor();
  await quiet();
  assert.ok(!existsSync(join(game, "art")), "a preview writes nothing");
  await page.keyboard.press("Escape");
  await page.waitForFunction(() => document.activeElement?.getAttribute("data-studio-focus") === "main");
  await page.keyboard.press("Enter");
  await quiet();
  await tabTo(button("Apply"));
  await page.keyboard.press("Enter");
  await page.keyboard.press("Enter");
  await button("Everything is in place").waitFor();
  assert.equal(readFileSync(join(game, "art/hero/hero.png"), "utf8"), "one");
  assert.equal(asked.filter((request) => request === "POST apply").length, 1, "sent once");

  // An update, two files that are the person's, and one more that changes behind the preview.
  await publisher(at)("hero-pack", { ...hero, kind: "asset", version: "1.1.0", files: { "hero.png": "two", "hero.json": "{}\n", "sounds/step.wav": "two", "sounds/jump.wav": "two" } });
  for (const name of ["hero.png", "sounds/step.wav"]) writeFileSync(join(game, "art/hero", name), "mine");
  await page.reload();
  await quiet();
  await button("Update to 1.1.0: Hero pack").click();
  await panel.getByText("Files left to decide: 2").waitFor();
  await panel.getByRole("group", { name: "art/hero/hero.png" }).getByRole("button", { name: /^Replace/ }).click();
  await panel.getByRole("group", { name: "art/hero/sounds/step.wav" }).getByRole("button", { name: /^Keep mine/ }).click();
  await panel.locator('.studio-apply[aria-disabled="false"]').waitFor();
  writeFileSync(join(game, "art/hero/hero.json"), "mine, too");
  await button("Apply").click();
  await panel.getByText("Something changed since the preview.").waitFor();
  const [json, png] = ["hero.json", "hero.png"].map((name) => panel.getByRole("group", { name: `art/hero/${name}` }));
  assert.equal(await png.getByRole("button", { pressed: true }).count(), 1, "the choices that still fit are kept");
  assert.equal(await json.getByRole("button", { pressed: true }).count(), 0);
  await json.getByRole("button", { name: /^Save beside/ }).click();
  await panel.locator('.studio-apply[aria-disabled="false"]').waitFor();
  // The page goes away in the middle of it. The answer finds the one that comes back.
  await page.route("**/api/studio/apply", async (route) => { await route.fetch(); await route.abort(); }, { times: 1 });
  await button("Apply").click();
  await page.waitForFunction(() => window.sessionStorage.getItem("pi-web:studio-apply")?.includes("digest"));
  await page.reload();
  await button("Everything is in place").waitFor();
  const files = readdirSync(join(game, "art/hero"), { recursive: true }).sort();
  assert.deepEqual(files, ["hero.json", "hero.png", "hero.studio-new.json", "sounds", "sounds/jump.wav", "sounds/step.wav"]);
  assert.deepEqual(["hero.json", "hero.png", "sounds/step.wav"].map((name) => readFileSync(join(game, "art/hero", name), "utf8")), ["mine, too", "two", "mine"]);
  const kept = await panel.locator(".studio-notice code").innerText();
  assert.equal(readFileSync(join(game, kept, "art/hero/hero.png"), "utf8"), "mine");

  // A Skill: the open chat has it once it is reloaded, and that is said once.
  await panel.getByRole("button", { name: "Close" }).click();
  await toggle("library").click();
  await search.fill("sprite painter");
  await button("Add to project: Sprite painter").click();
  await button("In the project: Sprite painter").waitFor();
  await toggle("project").click();
  await quiet();
  await button("Preview changes, waiting: 1").click();
  await quiet();
  await button("Apply").click();
  await panel.getByText("New chats have the changed Skills.").waitFor();
  const skillsOf = async (id) => (await (await fetch(`${base}/api/agent/${id}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ type: "get_commands" }) })).json()).data.commands.map(({ name }) => name).filter((name) => name.startsWith("skill:"));
  await button("Reload session").click();
  await panel.getByText("New chats have the changed Skills.").waitFor({ state: "detached" });
  assert.deepEqual(await skillsOf("game"), ["skill:sprite-painter"]);
  assert.deepEqual(await skillsOf("other"), []);

  // What a chat is made of, by keyboard alone: into the project, look, try something, and back.
  await page.goto(`${base}/?session=long`);
  await page.getByText("Done. The ships keep their distance").first().waitFor();
  await toggle("project").waitFor();
  const views = await panel.locator(".studio-segments button").evaluateAll((buttons) => buttons.map((one) => one.textContent));
  assert.deepEqual(views.map((name) => name.replace(/\d+$/, "")), ["Project", "Library", "Chat", "Tasks"]);
  await panel.locator(".studio-segments button").nth(2).focus();
  await page.keyboard.press("Enter");
  await button("Put this chat into the project").waitFor();
  assert.ok(!existsSync(join(studioRoot, ".studio/db/context.sqlite")), "looking puts nothing anywhere");
  await tabTo(button("Put this chat into the project"));
  await page.keyboard.press("Enter");
  const line = (id) => panel.locator(`[data-row="${id}"]`);
  const hasFocus = (id) => page.waitForFunction((row) => document.activeElement?.getAttribute("data-row") === row, id);
  const lastEntry = `e${longChat().length - 1}`;
  await line(lastEntry).waitFor();
  await quiet();
  await tabTo(line(lastEntry));
  await page.keyboard.press("Home");
  await hasFocus("e0");
  await page.keyboard.press("ArrowDown");
  await hasFocus("e1");
  // One press leads to the words, and to what they are made of.
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => {
    const { top, bottom } = document.querySelector('[data-entry-id="e1"]')?.getBoundingClientRect() ?? { top: -1, bottom: -1 };
    return bottom > 0 && top < 400;
  });
  const keeper = panel.locator(".studio-parts li", { hasText: "The keeper has to save oil" });
  await keeper.waitFor();
  await hasFocus("e1");
  await tabTo(keeper.getByRole("button", { name: /^Leave out/ }));
  await page.keyboard.press("Enter");
  await keeper.getByText("Stays out").waitFor();
  await line("e1").getByText("Goes in partly").waitFor();
  await button("Only Pi sends 1").waitFor();
  await page.keyboard.press("Escape");
  await hasFocus("e1");
  assert.equal(await panel.locator(".studio-parts").count(), 0);
  // A tool's result is shown where it was called.
  await page.keyboard.press("End");
  await hasFocus(lastEntry);
  await page.keyboard.press("Home");
  for (const id of ["e1", "e2", "e3", "e4"]) {
    await page.keyboard.press("ArrowDown");
    await hasFocus(id);
  }
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => {
    const { top, bottom } = document.querySelector('[data-entry-id="e3"]')?.getBoundingClientRect() ?? { top: -1, bottom: -1 };
    return bottom > 0 && top < 600;
  });
  // Less room, typed. What was tried is undone in one step.
  await button(/^Room in tokens/).focus();
  await page.keyboard.press("Enter");
  await page.keyboard.type("a lot");
  await page.keyboard.press("Enter");
  await panel.getByText("Write a number").waitFor();
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.type("2k");
  await page.keyboard.press("Enter");
  await button("Room in tokens: 2k").waitFor();
  await line("e4").getByText("Stays out").waitFor();
  await button("Undo what you tried").focus();
  await page.keyboard.press("Enter");
  await line("e4").getByText("Goes in", { exact: true }).waitFor();
  assert.equal(await button("Undo what you tried").count(), 0);
  // An answer that does not come is said where it can be seen, however far the list is scrolled: what it shows is the last answer.
  await page.route("**/api/studio/session", (route) => route.abort());
  await line("e4").focus();
  await page.keyboard.press("End");
  await hasFocus(lastEntry);
  await panel.locator("li", { has: page.locator(`[data-row="${lastEntry}"]`) }).getByRole("button", { name: /^Keep in/ }).click();
  const retry = button("Try again");
  await retry.waitFor();
  assert.ok(await retry.evaluate((element) => { const { x, y } = element.getBoundingClientRect(); return element.contains(document.elementFromPoint(x + 5, y + 5)); }), "in sight");
  await page.unroute("**/api/studio/session");
  await retry.click();
  await retry.waitFor({ state: "detached" });
  // The last row stands at the bottom, and what it opens still comes into view.
  await line(lastEntry).click();
  await page.waitForFunction((id) => {
    const item = document.querySelector(`[data-row="${id}"]`).closest("li");
    return item.querySelector(".studio-detail")?.getBoundingClientRect().bottom <= item.closest(".studio-scroll").getBoundingClientRect().bottom + 1;
  }, lastEntry);
  await line(lastEntry).click();
  await button("Undo what you tried").click();
  assert.deepEqual(readFileSync(chatFile).subarray(0, chatBytes.length), chatBytes, "Pi's file is as it was");

  // What the person says of it, by keyboard: one press decides.
  const written = (id) => panel.locator("li", { has: page.locator(`> div > [data-row="${id}"]`) });
  const onEntry = (id, name) => written(id).locator(".studio-context-row").getByRole("button", { name });
  const press = async (locator, key = "Enter") => {
    await tabTo(locator);
    await page.keyboard.press(key);
  };
  await line(lastEntry).focus();
  await page.keyboard.press("Home");
  await hasFocus("e0");
  await press(onEntry("e0", /^This is decided/));
  await onEntry("e0", /^Confirmed/).waitFor();
  assert.equal(await panel.locator(".studio-note-form").count(), 0, "and nothing is asked");
  // The next press is for the words. Enter saves them, unless it belongs to the input method.
  await page.keyboard.press("Enter");
  const words = panel.locator(".studio-note-form textarea");
  await page.waitForFunction(() => document.activeElement?.tagName === "TEXTAREA");
  await page.keyboard.type("One light");
  await words.evaluate((field) => field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", isComposing: true, bubbles: true, cancelable: true })));
  assert.equal(await words.inputValue(), "One light");
  await page.route("**/api/studio/session", (route) => route.abort(), { times: 1 });
  await page.keyboard.press("Enter");
  await panel.getByText("The note was not saved.").waitFor();
  // Whatever becomes of the page, the words are still there.
  await page.reload();
  await panel.locator(".studio-segments button").nth(2).click();
  await line(lastEntry).waitFor();
  await quiet();
  await line(lastEntry).focus();
  await page.keyboard.press("Home");
  await hasFocus("e0");
  // It had been sent, so the page asks once more by itself.
  await onEntry("e0", /^Confirmed/).waitFor();
  await page.keyboard.press("Enter");
  await panel.locator(".studio-note-text", { hasText: "One light" }).waitFor();
  await page.keyboard.press("Enter");
  // Another mind: the new one takes the old one's place, and is to be looked at again.
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("ArrowDown");
  await hasFocus("e2");
  await press(onEntry("e2", /^This is decided/));
  await onEntry("e2", /^Confirmed/).waitFor();
  await page.keyboard.press("Enter");
  await words.waitFor();
  await page.keyboard.type("Two lights");
  await press(button("Come back to this"));
  await press(button("More"));
  await press(button("Takes its place: One light"));
  await words.focus();
  await page.keyboard.press("Enter");
  await onEntry("e0", /^Superseded/).waitFor();
  await page.waitForFunction(() => document.activeElement?.getAttribute("aria-label")?.startsWith("Confirmed"));
  await button("Come back to this: 1").focus();
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => document.querySelectorAll(".studio-context-list > li").length === 1);
  await page.keyboard.press("Enter");
  // Deleting takes a second step, which Enter does not take.
  await press(onEntry("e2", /^Confirmed/));
  await words.waitFor();
  await press(button("Delete for good"));
  await panel.getByText("No backup brings it back. Versions: 2.").waitFor();
  assert.equal(await page.evaluate(() => document.activeElement.textContent), "Cancel");
  await page.keyboard.press("Tab");
  await page.keyboard.press("Enter");
  assert.equal(await panel.locator(".studio-note-farewell .config-button-danger").getAttribute("aria-disabled"), "false");
  await page.keyboard.press("Space");
  await onEntry("e2", /^This is decided/).waitFor();
  await onEntry("e0", /^Confirmed/).waitFor();
  assert.deepEqual(readFileSync(chatFile).subarray(0, chatBytes.length), chatBytes, "and Pi's file is as it was");

  await tasksPath({ page, base, folder: work, requests, tabTo, browser });
  await linksPath({ page, base, tabTo, browser });
  await projectsPath({ page, base, place, studioRoot, work, tabTo, browser });
  await libraryPath({ page, base, place, studioRoot, folders, tabTo, browser });
  await selectPath({ page, base, place, studioRoot, folders: choosing, tabTo, browser });
  await bundlesPath({ page, base, place, studioRoot, folders: kits, tabTo, browser });
  await workflowsPath({ page, base, folders: flows, tabTo, browser });
  await backupPath({ page, base, place, studioRoot, tabTo, browser });
  await doctorPath({ page, base, studioRoot, game, hero, tabTo, browser });
  await guidePath({ base, place, agentDir, studioRoot, browser });
  await page.goto(`${base}/?session=long`);
  await toggle("project").click();

  // Another chat, another project: nothing of the first is left on the screen.
  await page.getByText("other", { exact: true }).first().click();
  await page.getByText("Chat in other").first().click();
  await panel.getByText("other is not a project yet.").waitFor();
  assert.equal(await panel.getByText("Hero pack").count(), 0);

  await oldPath({ page, base, agentDir, studioRoot, after: (work) => atEnd.push(work), tabTo, browser });

  // Off again: the tab goes with it.
  await page.getByRole("button", { name: "Settings", exact: true }).first().click();
  await page.getByRole("switch", { name: "Use Studio" }).click();
  await panel.waitFor({ state: "detached" });
  await page.keyboard.press("Escape");
  assert.equal(await studio.count(), 0);
  assert.deepEqual(errors, []);
  console.log("Studio tab: ok");
} catch (error) {
  console.error(error);
  process.exitCode = 1;
  await page?.screenshot({ path: join(artifacts, "studio-failure.png") }).catch(() => {});
} finally {
  // Also after a failure, which may be seen there.
  if (forShots && browser) await studioShots({ browser, base, place, agentDir, studioRoot, folders: forShots, to: join(root, "test-results/studio-shots"), after: (work) => atEnd.push(work) }).catch((error) => { console.warn(`Pictures: ${error.message}`); });
  await browser?.close().catch(() => {});
  if (server && server.exitCode === null) {
    server.kill("SIGTERM");
    const forceKill = setTimeout(() => server.kill("SIGKILL"), 10_000);
    await once(server, "exit");
    clearTimeout(forceKill);
  }
  for (const work of atEnd) work();
  rmSync(place, { recursive: true, force: true, maxRetries: 5 });
}
