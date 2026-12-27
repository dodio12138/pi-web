// The whole way through Studio (M5-ADR-0076, the gate of M5): from Studio
// switched off, with nothing there, to a second project that uses what was
// learnt in the first. By the screen alone; outside of it a person only has
// their own files and their own shell. At each step the page itself has to
// offer the next one. A script of its own, with a server and an agent directory
// of its own. Needs the solver (packages/studio-solver, or STUDIO_SOLVER_PATH).
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { modelServer } from "../packages/studio-adapter-pi/test/support/model-server.mjs";
import { showSidebarFiles } from "./sidebar.mjs";
import { firstPath } from "./studio-first.mjs";
import { pickFolder, selectPassage, shell, startServer, studioOf, writeSession } from "./studio-fixtures.mjs";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const mode = process.env.E2E_SERVER_MODE || "dev";
assert.ok(mode === "dev" || mode === "start", "E2E_SERVER_MODE must be dev or start");
assert.ok(mode !== "dev" || !existsSync(join(root, ".next/dev/lock")), "Use a checkout without an active dev server");
assert.ok(existsSync(process.env.STUDIO_SOLVER_PATH ?? join(root, "packages/studio-solver/target/release/studio-solver")), "Build packages/studio-solver first");
const artifacts = join(root, "test-results/e2e");
mkdirSync(artifacts, { recursive: true });
const place = realpathSync(mkdtempSync(join(tmpdir(), "pi-web-studio-walk-")));
const [agentDir, home, lamp, boat, old] = ["agent", "home", "lamp", "boat", "old"].map((name) => join(place, name));

const skill = (name, description) => `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n\n${description}\n`;
/** The person's own files. */
const FILES = { "skills/lamp-lighter/SKILL.md": skill("lamp-lighter", "Lights a lamp, the wick first."), "art/lamp.png": "png", "art/post.png": "png", "notes.txt": "mine\n" };
const PASSAGE = "Write down how to light the lamp in fog.";
/** What the model on 127.0.0.1 says: in the chat a passage, and for the task a command and a Skill. */
function reply({ messages }) {
  const said = JSON.stringify(messages.filter(({ role }) => role === "user"));
  if (said.includes("What is missing?")) return { text: `The lamp is there.\n\n${PASSAGE}` };
  if (!said.includes(PASSAGE)) return { text: "done" };
  return [
    { calls: [["bash", { command: "echo fog" }]] },
    { calls: [["write", { path: "skills/fog-lamp/SKILL.md", content: skill("fog-lamp", "Lights a lamp in fog, twice.") }]] },
    { text: "done" },
  ][messages.filter(({ role }) => role === "tool").length];
}

const atEnd = [];
let browser;
let page;
try {
  for (const folder of [home, lamp, boat, old]) mkdirSync(folder);
  for (const [path, text] of Object.entries(FILES)) {
    mkdirSync(dirname(join(lamp, path)), { recursive: true });
    writeFileSync(join(lamp, path), text);
  }
  const { requests } = await modelServer({ after: (work) => atEnd.push(work) }, place, reply);
  writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ defaultProvider: "stub", defaultModel: "one" }));
  const { base, stop } = await startServer({ root, mode, agentDir, home });
  atEnd.unshift(stop);

  browser = await chromium.launch(process.env.E2E_CHROMIUM ? { executablePath: process.env.E2E_CHROMIUM } : {});
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: "en-US", reducedMotion: "reduce" });
  page = await context.newPage();
  page.setDefaultTimeout(60_000);
  const errors = [];
  const asked = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("request", (request) => { if (new URL(request.url()).pathname.startsWith("/api/studio/")) asked.push(`${request.method()} ${new URL(request.url()).pathname.slice("/api/studio/".length)}`); });

  const { panel, button, said, view, tick, isNamed, next } = studioOf(page);
  const studio = page.locator("[data-studio-button]");
  const composer = page.locator(".chat-content textarea").filter({ visible: true });
  const openSettings = () => page.getByRole("button", { name: "Settings", exact: true }).first().click();
  const tabTo = async (locator) => {
    await locator.waitFor();
    for (let presses = 0; presses < 200; presses += 1) {
      if (await locator.evaluate((element) => element === document.activeElement)) return;
      await page.keyboard.press("Tab");
    }
    assert.fail(`not reached by Tab: ${locator}`);
  };
  const press = async (locator, key = "Enter") => { await tabTo(locator); await page.keyboard.press(key); };
  /** The Skill among what a "/" offers. */
  const hasSkill = async (name) => {
    await composer.fill(`/${name}`);
    await page.getByText(`/skill:${name}`, { exact: true }).first().waitFor();
    await composer.fill("");
  };

  // Nothing is there, and nothing of Studio is.
  await page.goto(`${base}/`);
  await page.getByRole("heading", { name: "Get Started" }).waitFor();
  await page.waitForLoadState("networkidle").catch(() => {});
  assert.deepEqual([...new Set(asked)], ["GET settings"]);
  assert.equal(await studio.count() + await panel.count(), 0);

  // Switched on in the settings, where a new Studio is made in a new folder, and which lead on to it.
  await openSettings();
  await page.getByRole("switch", { name: "Use Studio" }).click();
  const picker = page.locator(".directory-picker-panel").first();
  const path = picker.locator("input.directory-picker-path").first();
  await path.fill(place);
  await path.press("Enter");
  await picker.locator(".directory-picker-entry", { hasText: "lamp" }).first().waitFor();
  await picker.getByRole("button", { name: "New directory", exact: true }).click();
  const naming = page.getByRole("dialog", { name: "Create directory" });
  await naming.locator("input").fill("collection");
  await naming.getByRole("button", { name: "Create", exact: true }).click();
  await naming.waitFor({ state: "detached" });
  await page.waitForFunction((wanted) => document.querySelector("input.directory-picker-path")?.value === wanted, join(place, "collection"));
  await picker.getByRole("button", { name: "Select this folder", exact: true }).click();
  await page.getByText("There is no Studio in").waitFor();
  await page.keyboard.press("Enter");
  const open = page.getByRole("button", { name: "Open Studio", exact: true });
  await open.waitFor();
  await page.waitForFunction(() => document.activeElement?.textContent === "Open Studio");
  await page.keyboard.press("Enter");
  await open.waitFor({ state: "detached" });

  // The first project: a folder that the person has.
  await said("Open a chat in a project folder first.");
  await press(await next("Open folder…"));
  await pickFolder(page, lamp);
  await said("lamp is not a project yet.");
  await press(await next("Make it a project"));
  await press(await next("Open the library"));

  // A Skill of their own, by keyboard, with a reload in the middle.
  await press(await next("Put in the library…"));
  await press(button(/^skills/));
  await press(panel.getByRole("checkbox", { name: "lamp-lighter", exact: true }), "Space");
  await said("Chosen: 1");
  await page.reload();
  await said("Chosen: 1");
  await press(await next("Next"));
  await press(await next("Put in the library"));
  await next("Add to project");
  await said("Lights a lamp, the wick first.");
  await press(button("Back"));

  // And pictures of their own. The way in is still there.
  await press(button("Put in the library…"));
  await press(panel.getByRole("checkbox", { name: "art", exact: true }), "Space");
  await press(await next("Next"));
  await press(button("Asset"));
  await panel.getByLabel("Name", { exact: true }).fill("Lamp pictures");
  await panel.getByLabel("What it is for").fill("A lamp and its post");
  await press(await next("Put in the library"));
  await next("Add to project");
  await press(button("Back"));

  // Both for the project: choose, look, apply.
  for (const name of ["lamp-lighter", "Lamp pictures"]) await press(panel.getByRole("checkbox", { name, exact: true }), "Space");
  await press(await next("Next"));
  const folderIn = async () => /: (\S+) \(/.exec(await button(/^Folder in the project/).getAttribute("aria-label"))[1];
  const pictures = await folderIn();
  await press(await next("Add to project"));
  await next("Apply");
  assert.ok(!existsSync(join(lamp, pictures)), "a preview writes nothing");
  await press(button("Apply"));
  await button("Everything is in place").waitFor();
  assert.equal(readFileSync(join(lamp, pictures, "lamp.png"), "utf8"), "png");

  // The chat has the Skill, and the model hears of it.
  await hasSkill("lamp-lighter");
  await composer.fill("What is missing?");
  await composer.press("Enter");
  await page.locator(".chat-transcript p").filter({ hasText: PASSAGE }).first().waitFor();
  assert.ok(requests.some(({ messages }) => JSON.stringify(messages.filter(({ role }) => role !== "user")).includes("lamp-lighter")));
  await page.waitForURL((url) => url.searchParams.has("session"));
  const chat = new URL(page.url()).searchParams.get("session");

  // From what it said to a task. The bar over a passage is a setting of Pi Web's own.
  await openSettings();
  await page.getByRole("switch", { name: "Show actions for selected text" }).click();
  await page.keyboard.press("Escape");
  await page.getByRole("dialog", { name: "Settings", exact: true }).waitFor({ state: "detached" });
  await selectPassage(page, PASSAGE);
  await page.getByRole("toolbar", { name: "Selected text actions" }).getByRole("button", { name: "New task" }).click();
  await page.waitForFunction((text) => document.querySelector('.studio-panel [data-field="objective"]')?.value === text, PASSAGE);
  await next("Save");
  await button("Something you judge").click();
  await page.keyboard.type("It is clear");
  await (await next("Begin…")).click();

  // Pi works in a copy that Git makes. The page has the whole command for the person's own shell.
  await said("this folder has no Git yet");
  const shown = () => panel.locator(".studio-copy code").filter({ visible: true }).innerText();
  assert.match(await shown(), /^git init && git add project\.yaml project\.lock\.yaml && git commit /);
  shell(await shown(), lamp);
  await button("Try again").click();
  await said("Not committed, so Pi does not see it");
  await (await next("Begin")).click();

  // Its question, also after a reload; the result, a judgement, and the person's own merge.
  const question = panel.locator(".studio-command", { hasText: "echo fog" });
  await question.waitFor();
  await page.reload();
  await question.waitFor();
  await (await next("Allow once")).click();
  await said("Yours to judge: It is clear");
  await panel.locator(".studio-patch", { hasText: "Lights a lamp in fog, twice." }).first().waitFor();
  await button("It does").click();
  await (await next("Accept")).click();
  await said("Fits into main");
  assert.match(await shown(), /^git merge --no-ff [0-9a-f]{40}$/);
  assert.ok(!existsSync(join(lamp, "skills/fog-lamp")), "accepting merges nothing");
  shell(await shown(), lamp);
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await said("Merged into main");
  assert.ok(existsSync(join(lamp, "skills/fog-lamp/SKILL.md")));

  // What was learnt goes into the library.
  await button("Keep something of this…").click();
  await said("Chosen: 1");
  await (await next("Next")).click();
  assert.equal(await panel.getByLabel("Name", { exact: true }).inputValue(), "fog-lamp");
  await (await next("Put in the library")).click();
  await next("Add to project");

  // A second folder, opened as any in Pi Web. The tab goes with it.
  await showSidebarFiles(page);
  await page.locator("#session-sidebar-panel-files .project-picker-button.is-project").first().click();
  await page.getByRole("menuitem", { name: /^(Open another project…|Custom path…)$/ }).click();
  await pickFolder(page, boat);
  await said("boat is not a project yet.");
  await (await next("Make it a project")).click();
  // From now on there is a list of them, which leads to the one and to the other.
  await isNamed("boat");
  const project = (name) => panel.locator('[data-studio-focus^="project:"]').filter({ has: page.locator(".studio-name", { hasText: new RegExp(`^${name}$`) }) });
  for (const name of ["lamp", "boat"]) {
    await panel.locator('[data-studio-focus="projects"]').click();
    await project(name).click();
    await isNamed(name);
    // The chat that was open there.
    if (name === "lamp") await page.waitForURL((url) => url.searchParams.get("session") === chat);
  }

  // There the library has it all, and so has the project a moment later: the files, and the chat.
  await view("project").click();
  await (await next("Open the library")).click();
  for (const name of ["fog-lamp", "Lamp pictures"]) await tick(name).click();
  await (await next("Next")).click();
  const second = await folderIn();
  await (await next("Add to project")).click();
  await (await next("Apply")).click();
  await button("Everything is in place").waitFor();
  assert.equal(readFileSync(join(boat, second, "post.png"), "utf8"), "png");
  assert.ok(readdirSync(join(boat, ".studio/resources"), { recursive: true }).some((name) => /^fog-lamp-[^/]+\/SKILL\.md$/.test(name)));
  await hasSkill("fog-lamp");

  await firstPath({ page, base, place, agentDir, lamp, chat, tabTo, browser });

  // Off again. A chat of Studio's time and one that Pi wrote by itself open as ever, without a byte or a button more.
  const timestamp = "2026-08-23T00:00:00.000Z";
  const message = (id, parentId, role, content) => ({ type: "message", id, parentId, timestamp, message: { role, content } });
  writeSession(agentDir, "before", old, [
    { type: "model_change", id: "m", parentId: null, timestamp, provider: "stub", modelId: "one" }, { type: "thinking_level_change", id: "l", parentId: "m", timestamp, thinkingLevel: "off" },
    message("u", "l", "user", "From before Studio"), message("a", "u", "assistant", "Ready."),
  ]);
  await page.goto(`${base}/?session=${chat}`);
  await composer.waitFor();
  await openSettings();
  // They open where they were left.
  await page.getByRole("dialog", { name: "Settings", exact: true }).getByRole("button", { name: "General", exact: true }).click();
  await page.getByRole("switch", { name: "Use Studio" }).click();
  await panel.waitFor({ state: "detached" });
  await page.keyboard.press("Escape");
  const sessions = () => new Map(readdirSync(join(agentDir, "sessions"), { recursive: true }).filter((name) => name.endsWith(".jsonl")).sort().map((name) => [name, readFileSync(join(agentDir, "sessions", name), "utf8")]));
  const before = sessions();
  assert.ok([...before.keys()].some((name) => name.includes(chat)));
  asked.length = 0;
  for (const [id, text] of [[chat, "The lamp is there."], ["before", "Ready."]]) {
    await page.goto(`${base}/?session=${id}`);
    await page.locator(".chat-transcript").getByText(text, { exact: true }).first().waitFor();
    await composer.waitFor();
    await page.waitForLoadState("networkidle").catch(() => {});
    assert.equal(await studio.count() + await panel.count() + await page.locator("[data-studio-run-task]").count(), 0, id);
  }
  assert.deepEqual([...new Set(asked)], ["GET settings"]);
  assert.deepEqual(sessions(), before);
  assert.deepEqual(errors, []);
  console.log("Studio, the whole way: ok");
} catch (error) {
  console.error(error);
  process.exitCode = 1;
  await page?.screenshot({ path: join(artifacts, "studio-walk-failure.png") }).catch(() => {});
} finally {
  await browser?.close().catch(() => {});
  for (const work of atEnd) await work();
  rmSync(place, { recursive: true, force: true, maxRetries: 5 });
}
