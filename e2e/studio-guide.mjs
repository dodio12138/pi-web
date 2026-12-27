// The first hour of docs/studio.md, done as it is written there: from Studio
// switched off to two projects of which one has an update and the other has not.
// In Chinese, and every button by the name that the guide gives it, in the
// guide's own order: by keyboard with a reload in the middle, and on a phone in
// the pixel skin by touch. A part of studio.mjs.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fitsPhone, pickFolder, studioOf, writeSession } from "./studio-fixtures.mjs";

const SKILL = "---\nname: lamp-lighter\ndescription: 点灯，先看灯芯。\n---\n\n# 点灯\n";
/** Another text in the same files is 1.0.1. Another file would make it 1.1.0. */
const CHANGED = `${SKILL}\n雾里点两次。\n`;
const guide = readFileSync(new URL("../docs/studio.md", import.meta.url), "utf8");
/** Each name once more than before, further down in the guide: lib/studio-guide.test.mjs asks the same without a browser. */
function reader() {
  let at = guide.indexOf("\n## 打开它\n");
  const end = guide.indexOf("\n## 对话\n");
  return (name) => {
    at = guide.indexOf(`「${name}」`, at + 1);
    assert.ok(at > 0 && at < end, `the guide names it next: ${name}`);
    return name;
  };
}

/** `press` and `tick`: as this person does it. */
async function firstHour({ page, base, library, first, second, press, tick, isTouch }) {
  const named = reader();
  const { panel, button, said, view, next, isNamed } = studioOf(page);
  const [one, other] = [first, second].map((folder) => folder.split("/").at(-1));
  const open = async (id) => {
    await page.goto(`${base}/?session=${id}`);
    await page.locator("#file-panel.right-panel-open").waitFor();
  };
  const isQuiet = () => page.waitForFunction(() => !document.querySelector('.studio-panel [aria-busy="true"]'));
  const fits = async () => { if (isTouch) await fitsPhone(panel); };
  const lockOf = (folder) => readFileSync(join(folder, "project.lock.yaml"), "utf8");
  const hasNew = (folder) => readdirSync(join(folder, ".studio/resources"), { recursive: true }).some((name) => /(^|\/)lamp-lighter-[^/]+\/SKILL\.md$/.test(name) && readFileSync(join(folder, ".studio/resources", name), "utf8") === CHANGED);

  // Switched on, with a new library in an empty folder.
  await page.goto(`${base}/?session=${one}`);
  await page.locator(".chat-content textarea").filter({ visible: true }).waitFor();
  if (isTouch) await page.getByRole("button", { name: "显示侧边栏" }).filter({ visible: true }).first().tap();
  const settings = page.getByRole("button", { name: named("设置"), exact: true }).filter({ visible: true }).first();
  await (isTouch ? settings.tap() : settings.click());
  const dialog = page.getByRole("dialog", { name: "设置", exact: true });
  await press(dialog.getByRole("button", { name: named("常规"), exact: true }).filter({ visible: true }).first());
  await press(dialog.getByRole("switch", { name: named("使用 Studio"), exact: true }));
  await pickFolder(page, library);
  await press(dialog.getByRole("button", { name: named("在这里新建"), exact: true }));
  await press(dialog.getByRole("button", { name: named("打开 Studio"), exact: true }));
  await dialog.waitFor({ state: "detached" });

  // The first thing is kept, and nothing of the project is touched by that.
  await press(await next(named("设为项目")));
  await press(await next(named("打开资源库")));
  await press(await next(named("放进资源库…")));
  await tick("lamp-lighter");
  await said("选了 1 项");
  await fits();
  await page.reload();
  await page.locator("#file-panel.right-panel-open").waitFor();
  await said("选了 1 项");
  await press(await next(named("下一步")));
  named("做什么用");
  await press(await next(named("放进资源库")));
  await button("加入项目").waitFor();
  await fits();
  assert.equal(readFileSync(join(first, "lamp-lighter/SKILL.md"), "utf8"), SKILL);
  await press(button(named("加入项目")));
  await press(button(named("预览改动")));
  await press(await next(named("应用")));
  await button(named("都已就位")).waitFor();

  // Another project gets it.
  await open(other);
  await press(await next(named("设为项目")));
  await press(await next(named("打开资源库")));
  await press(button(`${named("加入项目")}: lamp-lighter`));
  await press(await next(named("预览改动")));
  await press(await next(named("应用")));
  await button("都已就位").waitFor();
  const before = lockOf(second);

  // A new version for the one. The other stays as it is, and can be told to stay so.
  writeFileSync(join(first, "lamp-lighter/SKILL.md"), CHANGED);
  await open(one);
  assert.equal(await view("library").textContent(), named("资源库"));
  await press(view("library"));
  await press(panel.locator('.studio-list [data-studio-focus^="row:"]').filter({ visible: true }));
  await press(button(named("新版本")));
  await page.waitForFunction(() => document.querySelector('[data-studio-focus="put-publish"]'));
  await isQuiet();
  await press(await next(named("放进资源库")));
  await panel.locator(".studio-release .studio-meta", { hasText: "1.0.1" }).filter({ visible: true }).first().waitFor();
  assert.match(await view("project").textContent(), new RegExp(`^${named("项目")}`));
  await press(view("project"));
  await press(button(`${named("更新到 1.0.1")}: lamp-lighter`));
  await press(await next(named("应用")));
  await button("都已就位").waitFor();
  assert.deepEqual([hasNew(first), hasNew(second), lockOf(second)], [true, false, before]);
  await open(other);
  await press(view("project"));
  await button(`${named("更新到 1.0.1")}: lamp-lighter`).waitFor();
  await fits();
  await press(button(`${named("更多操作")}: lamp-lighter`));
  await press(page.getByRole("menuitem", { name: named("固定这个版本"), exact: true }));
  await panel.locator('.studio-tag[title="固定在这个版本"]').filter({ visible: true }).waitFor();
  assert.equal(lockOf(second), before);

  // From one to the other in the tab itself.
  const head = panel.locator('[data-studio-focus="projects"]');
  assert.equal(await head.getAttribute("aria-label"), `${named("所有项目")}: ${other}`);
  await press(head);
  await press(panel.locator('[data-studio-focus^="project:"]').filter({ has: page.locator(".studio-name", { hasText: new RegExp(`^${one}$`) }) }));
  await isNamed(one);
}

export async function guidePath({ base, place, agentDir, studioRoot, browser }) {
  const pairs = ["desk", "phone"].map((name) => {
    const [library, first, second] = ["library", "harbour", "island"].map((what) => join(place, `guide-${name}-${what}`));
    for (const folder of [library, first, second]) mkdirSync(folder);
    mkdirSync(join(first, "lamp-lighter"));
    writeFileSync(join(first, "lamp-lighter/SKILL.md"), SKILL);
    return { library, first, second };
  });
  const folders = pairs.flatMap(({ first, second }) => [first, second]);
  const sessions = folders.map((folder) => writeSession(agentDir, folder.split("/").at(-1), folder));
  // Written from outside, and Pi Web keeps what it knows of the chats for a moment.
  for (const deadline = Date.now() + 60_000; ;) {
    const found = await Promise.all(folders.map((cwd) => fetch(`${base}/api/studio/project?${new URLSearchParams({ cwd })}`).then(({ status }) => status)));
    if (!found.includes(403)) break;
    assert.ok(Date.now() < deadline, `not allowed: ${found}`);
    await new Promise((resolve) => setTimeout(resolve, 500));
  }

  for (const [index, pair] of pairs.entries()) {
    const isTouch = index === 1;
    // As on a computer on which nobody has ever switched it on.
    rmSync(join(agentDir, "pi-web-studio.json"));
    const context = await browser.newContext({ ...(isTouch ? { viewport: { width: 360, height: 740 }, hasTouch: true, isMobile: true } : { viewport: { width: 1440, height: 900 } }), locale: "zh-CN", reducedMotion: "reduce" });
    if (isTouch) await context.addInitScript(() => { localStorage.setItem("pi-skin", "pixel"); localStorage.setItem("pi-theme", "starward"); });
    const page = await context.newPage();
    page.setDefaultTimeout(60_000);
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    const { tick, panel } = studioOf(page);
    const reach = async (locator) => {
      await locator.waitFor();
      const has = () => locator.evaluate((element) => element === document.activeElement);
      // In a menu the arrows lead on, and Tab closes it.
      const key = await locator.getAttribute("role") === "menuitem" ? "ArrowDown" : "Tab";
      for (let presses = 0; presses < 240 && !await has(); presses += 1) await page.keyboard.press(key);
      assert.ok(await has(), `not reached by ${key}: ${locator}`);
    };
    await firstHour({
      page, base, ...pair, isTouch,
      press: isTouch ? (locator) => locator.tap() : async (locator) => { await reach(locator); await page.keyboard.press("Enter"); },
      tick: isTouch ? (name) => tick(name).tap() : async (name) => { await reach(panel.getByRole("checkbox", { name, exact: true }).filter({ visible: true })); await page.keyboard.press("Space"); },
    }).catch(async (error) => { await page.screenshot({ path: "test-results/e2e/studio-guide-failure.png" }).catch(() => {}); throw error; });
    assert.deepEqual(errors, []);
    await context.close();
  }
  const { status } = await fetch(`${base}/api/studio/settings`, { method: "PUT", headers: { "Content-Type": "application/json", origin: base }, body: JSON.stringify({ enabled: true, studioRoot }) });
  assert.equal(status, 200);
  // What comes after this looks for its chats in the sidebar.
  for (const session of sessions) rmSync(session);
}
