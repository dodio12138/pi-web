// Pictures of the Studio tab for looking at it, not for comparing: on CI, or
// with STUDIO_SHOTS=1. They are made with what is there, all of it synthetic,
// and whatever goes wrong here is said and fails nothing.
import { execFileSync } from "node:child_process";
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { beginTask } from "./studio-projects.mjs";
import { createProject } from "../packages/studio-core/src/registry/index.ts";
import { oldStudios } from "./studio-old.mjs";
import { asker, tasksIn } from "./studio-workflows.mjs";
import { createChoice, passageChat, selectPassage, writeSession } from "./studio-fixtures.mjs";

const isWanted = Boolean(process.env.CI || process.env.STUDIO_SHOTS);
const PIXEL = { "pi-skin": "pixel", "pi-theme": "starward" };
const VARIANTS = {
  light: { width: 1280, height: 860, storage: { "pi-theme": "light" } }, dark: { width: 1280, height: 860, storage: { "pi-theme": "dark" } },
  pixel: { width: 1280, height: 860, storage: PIXEL }, phone: { width: 360, height: 740, storage: PIXEL },
};
const SKILL = "---\nname: ship-painter\ndescription: 画船和船灯：先定轮廓，再上两层颜色，最后点灯。\n---\n\n# 画船\n\n1. 先画轮廓\n2. 再上色\n3. 灯放在最上面一层\n";
// Put together here, so that no file of the repository holds one.
const TOKEN = ["gh", "p_a1B2c3D4e5F6g7H8i9J0k1L2"].join("");
const PASSAGE = "把码头的墙刷成红色，雾里也看得见。";
const FILES = {
  "技能/画船/SKILL.md": SKILL, "技能/画船/参考/调色.md": "# 调色\n\n海是深蓝，灯是暖黄。\n", "技能/画船/参考/雾.md": "# 雾\n\n雾里的船只留轮廓。\n", "技能/画船/build/cache.bin": "x", ".gitignore": "build/\n.studio/\n",
  "技能/发布助手/SKILL.md": "---\nname: 发布助手\ndescription: 把小游戏打包上传。\n---\n", "技能/发布助手/上传.sh": `echo 开始\nTOKEN=${TOKEN}\npassword="mima12345678"\n`, "技能/发布助手/.env": "KEY=1\n",
  "素材/蓝船.png": "png", "素材/红船.png": "png", "素材/音效/钟声.wav": "wav",
};
const put = (root, files) => { for (const [path, text] of Object.entries(files)) { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), text); } };

/** Projects with something going on, for the list of all of them. */
const BUSY = { 灯油: "给灯油换一个新的牌子", 潮水: "潮水每六个小时涨一次" };
const gitIn = (folder, ...args) => execFileSync("git", ["-c", "user.name=e2e", "-c", "user.email=e2e@localhost", "-c", "commit.gpgsign=false", ...args], { cwd: folder });

/** One project for each look, which Pi Web knows from the start. */
export function shotFolders(place, agentDir) {
  if (!isWanted) return null;
  for (const name of Object.keys(BUSY)) {
    mkdirSync(join(place, "shots", name), { recursive: true });
    writeSession(agentDir, `busy-${name}`, join(place, "shots", name));
  }
  return Object.fromEntries(Object.keys(VARIANTS).map((name) => {
    const folder = join(place, "shots", name, "灯塔");
    put(folder, FILES);
    gitIn(folder, "init", "--quiet");
    gitIn(folder, "add", ".");
    gitIn(folder, "commit", "--quiet", "-m", "灯塔");
    writeSession(agentDir, `shot-${name}`, folder);
    const choosing = join(place, "shots", name, "港口");
    mkdirSync(choosing);
    writeSession(agentDir, `choice-${name}`, choosing, passageChat([PASSAGE, "再在码头上挂三盏灯。"]));
    return [name, folder];
  }));
}

export async function studioShots({ browser, base, place, agentDir, studioRoot, folders, to, after }) {
  if (!folders) return;
  mkdirSync(to, { recursive: true });
  const send = (path, method, body) => fetch(`${base}/api/studio/${path}`, { method, headers: { "Content-Type": "application/json", origin: base }, body: JSON.stringify(body) });
  // Not before the test is over: in the sidebar they would push out what it looks for.
  for (const name of Object.keys(VARIANTS)) {
    const first = join(place, "shots", name, "新文件夹");
    mkdirSync(first);
    writeSession(agentDir, `first-${name}`, first);
    const kit = join(place, "shots", name, "码头");
    put(kit, { "project.godot": "[application]\n", "场景/码头.gd": "extends Node\n", "场景/灯.gd": "extends Node\n" });
    writeSession(agentDir, `kit-${name}`, kit);
    const reef = join(place, "shots", name, "礁石");
    mkdirSync(reef);
    writeSession(agentDir, `reef-${name}`, reef);
    const start = join(place, "shots", name, "新游戏");
    mkdirSync(start);
    writeSession(agentDir, `start-${name}`, start);
  }
  // One asks, one is at work, one was never opened, and one is not there any more.
  const begun = [];
  try {
    // The test has switched it off at its end.
    await send("settings", "PUT", { enabled: true, studioRoot });
    for (const [name, title] of Object.entries(BUSY)) {
      const folder = join(place, "shots", name);
      await createProject({ studioRoot, root: folder, name });
      gitIn(folder, "init", "--quiet");
      gitIn(folder, "add", ".");
      gitIn(folder, "commit", "--quiet", "-m", name);
      begun.push(await beginTask(base, folder, title));
    }
    for (const name of ["阁楼上的旧船模", "旧船坞"]) {
      mkdirSync(join(place, "shots", name));
      await createProject({ studioRoot, root: join(place, "shots", name), name });
    }
    renameSync(join(place, "shots/旧船坞"), join(place, "shots/搬走了"));
  } catch (error) {
    console.warn(`Pictures, projects: ${error.message}`);
  }
  for (const [name, { width, height, storage }] of Object.entries(VARIANTS)) {
    const folder = folders[name];
    const context = await browser.newContext({ viewport: { width, height }, locale: "zh-CN", reducedMotion: "reduce", hasTouch: width < 500, isMobile: width < 500 });
    const page = await context.newPage();
    page.setDefaultTimeout(20_000);
    const panel = page.locator(".studio-panel");
    const button = (label) => panel.getByRole("button", { name: label, exact: typeof label === "string" }).filter({ visible: true }).first();
    const tick = (label) => panel.locator("label.studio-tick", { has: page.getByRole("checkbox", { name: label, exact: true }) }).filter({ visible: true }).first();
    const view = (index) => panel.locator(".studio-segments button").nth(index).click();
    let count = 0;
    const shot = async (what, { isMoving = false } = {}) => {
      if (!isMoving) await page.waitForFunction(() => ![...document.querySelectorAll('.studio-panel [aria-busy="true"], .studio-panel .sidebar-spin')].some((one) => one.getClientRects().length > 0));
      count += 1;
      await page.screenshot({ path: join(to, `${name}-${String(count).padStart(2, "0")}-${what}.png`) });
    };
    const open = async (session) => {
      await page.goto(`${base}/?session=${session}`);
      // A tab that was open comes back by itself, a moment after the page.
      await page.waitForLoadState("networkidle").catch(() => {});
      if (await panel.isVisible()) return;
      if (width < 500) await page.locator("[data-mobile-toolbar-more]").click();
      await page.locator("[data-studio-button]").filter({ visible: true }).first().click();
      await panel.waitFor();
    };
    /** From the library to the form with these picked. */
    const pick = async (first, inside) => {
      await button("放进资源库…").click();
      if (inside) await button(new RegExp(`^${first}`)).click();
      await tick(inside ?? first).click();
    };
    const openSettings = async () => {
      // On a phone the panel lies over the way to the sidebar.
      if (width < 500 && await page.locator("#file-panel.right-panel-open").count() > 0) await page.getByRole("button", { name: "隐藏文件面板" }).filter({ visible: true }).last().click();
      if (width < 500) await page.getByRole("button", { name: "显示侧边栏" }).filter({ visible: true }).first().click();
      await page.getByRole("button", { name: "设置", exact: true }).filter({ visible: true }).first().click();
      if (width < 500) await page.getByRole("dialog", { name: "设置", exact: true }).getByRole("button", { name: "常规" }).first().click();
    };
    /** Several as one, files as a template, and what both look like in a project. */
    const together = async (names) => {
      const publish = panel.locator('[data-studio-focus="put-publish"][aria-disabled="false"]').filter({ visible: true });
      const say = (label, text) => panel.getByLabel(label, { exact: true }).filter({ visible: true }).fill(text);
      await send("project", "POST", { cwd: join(place, "shots", name, "码头"), action: "create", name: "码头" });
      await open(`kit-${name}`);
      await view(1);
      for (const one of ["painter", "waves", "harbour"]) await tick(names[one]).click();
      await button("下一步").click();
      await button("存成组合包…").click();
      await say("名称", "港口全套");
      await say("做什么用", "船、海浪和码头，一次带齐。");
      await publish.waitFor();
      await shot("a-bundle");
      await publish.click();
      await button("加入项目").click();
      await button("已在项目中").waitFor();
      await shot("page-of-a-bundle");
      await button("更改").click();
      await tick(names.harbour).click();
      await tick(names.lamps).click();
      await shot("choosing-its-parts");
      await button("下一步").click();
      await publish.waitFor();
      await shot("its-next-version");
      await button("丢掉").click();

      await button("放进资源库…").click();
      for (const one of ["场景", "project.godot", "project.yaml"]) await tick(one).click();
      await button("下一步").click();
      await button("模板").click();
      await say("名称", "码头开局");
      await say("做什么用", "一个场景和两盏灯。");
      await publish.waitFor();
      await shot("a-template");
      await publish.click();
      await button("加入项目").waitFor();
      await open(`start-${name}`);
      await panel.getByRole("combobox", { name: "模板", exact: true }).selectOption({ label: "码头开局" });
      await shot("beginning-with-a-template");
      await button("设为项目").click();
      await panel.locator('.studio-apply[aria-disabled="false"]').click();
      await button("都已就位").waitFor();
      await view(1);
      await button("加入项目: 港口全套").click();
      await button("已在项目中: 港口全套").waitFor();
      await view(0);
      await panel.locator(".studio-inside").filter({ visible: true }).waitFor();
      await shot("both-in-a-project");
    };
    /** Several tasks at once: chosen, before they begin, as a workflow, as drafts of it, and at work. */
    const inTurn = async () => {
      const reef = join(place, "shots", name, "礁石");
      const [oil, bell, party] = ["把灯油换成新的牌子", "钟声在雾里传得更远，晚上轻一点", "船都靠岸以后放烟花"];
      const checks = (run) => ({ criteria: [{ criterionId: "look-1", kind: "manual", description: "雾里也看得见" }, { criterionId: "check-1", kind: "command", description: run.join(" "), run, timeoutSeconds: 600 }] });
      await tasksIn(base, reef, "礁石", [[oil, { priority: "high", ...checks(["npm", "test"]) }], [bell], [party, checks(["curl", "-I", "http://127.0.0.1:9/"]), [oil, bell]], ["还没想好的一件", { criteria: [] }]]);
      await open(`reef-${name}`);
      await view(3);
      await tick(party).click();
      await shot("choosing-tasks");
      await button("下一步").click();
      await button(/^模型/).click();
      await page.getByRole("option").filter({ hasText: /^one/ }).first().click();
      const begin = panel.locator('[data-studio-focus="start"][aria-disabled="false"]').filter({ visible: true });
      await begin.waitFor();
      await shot("before-several-begin");
      await button("存成工作流…").click();
      await panel.getByLabel("名称", { exact: true }).filter({ visible: true }).fill("靠岸的晚上");
      await panel.getByLabel("做什么用", { exact: true }).filter({ visible: true }).fill("灯、钟和烟花，按先后做完。");
      const publish = panel.locator('[data-studio-focus="put-publish"][aria-disabled="false"]').filter({ visible: true });
      await publish.waitFor();
      await shot("tasks-as-a-workflow");
      await publish.click();
      await button("在这里生成草稿").waitFor();
      await shot("a-workflow");
      // The page before the start is as it was left.
      await view(3);
      await begin.click();
      const ask = asker(base, reef);
      const running = async () => (await ask("tasks", { action: "list" })).rows.find(({ workflow }) => workflow)?.workflow.id;
      begun.push({ stop: async () => { const workflow = await running(); if (workflow) await ask("tasks", { action: "cancel", request: crypto.randomUUID(), workflow }); } });
      await panel.locator('.studio-task[data-moment="queued"]').filter({ visible: true }).waitFor();
      await panel.locator('.studio-task[data-moment="asking"]').filter({ visible: true }).waitFor();
      await shot("one-at-work", { isMoving: true });
    };
    /** The row of the backups in each of its states. Some last too short to be seen, so what the server would say is made up here. */
    const backups = async () => {
      const day = (count) => new Date(Date.now() - count * 86_400_000).toISOString();
      const nothing = { shown: [], count: 0 };
      const last = { folder: "/Volumes/U盘/备份/灯塔工作室 2026-11-02 21-40-05", startedAt: day(55), sizeBytes: 734_003_200 };
      const job = (kind, answer, more) => ({ id: "shot", kind, folder: "/Volumes/U盘/备份", state: "done", part: 1, answer, ...more });
      const look = { kind: "look", studioName: "灯塔工作室", startedAt: day(3), sizeBytes: 734_003_200, counts: { resources: 42, releases: 97, projects: 6, chats: 18, tasks: 31 }, knowsSince: true, losses: nothing, problems: nothing };
      const lost = { shown: [{ what: "tasks", name: null }, { what: "release", name: "forest-tiles 1.2.0" }, { what: "file", name: "library/skills/画船/参考/一个很长很长的名字用来看它在窄的地方怎样换行.md" }], count: 9 };
      let view = { job: null, last };
      await page.route("**/api/studio/backup", (route) => route.fulfill({ json: view }));
      const own = page.locator(".settings-studio-backup");
      const states = [
        ["an-old-backup", { job: null, last }, "上次备份："],
        ["backing-up", { job: job("backup", undefined, { state: "running", part: 0.43 }), last }, "正在备份"],
        ["which-backup", { job: job("look", { kind: "found", backups: [3, 20, 55].map((count) => ({ name: `灯塔工作室 ${count}`, studioName: "灯塔工作室", startedAt: day(count), sizeBytes: 734_003_200 - count * 9_000_000 })) }), last }, "灯塔工作室"],
        ["before-restoring", { job: job("look", look), last }, "仍然算数"],
        ["a-damaged-backup", { job: job("look", { ...look, knowsSince: false, losses: lost }), last }, "恢复不了"],
        ["restored", { job: job("restore", { kind: "restored", folder: "/Volumes/工作/灯塔工作室 2", studioName: "灯塔工作室", startedAt: day(3), knowsSince: true, untold: [], losses: nothing }), last }, "已恢复到"],
      ];
      for (const [what, next, words] of states) {
        view = next;
        await page.goto(`${base}/?session=choice-${name}`);
        await page.waitForLoadState("networkidle").catch(() => {});
        await openSettings();
        await own.getByText(words).first().waitFor();
        await own.scrollIntoViewIfNeeded();
        await shot(what, { isMoving: true });
      }
      await page.unrouteAll({ behavior: "wait" });
    };
    /** What the settings say once something damaged was met: made up here, too. */
    const damages = async () => {
      const npm = "npm --prefix /工作/pi-web/packages/studio-core run --silent studio --";
      const found = (rule, severity, more) => ({ rule, severity, name: null, commands: [], ...more });
      const several = [
        found("records.damaged", "broken", { what: "grants", commands: ["mkdir /工作/灯塔-saved", `${npm} backup --to /工作/灯塔-saved`, `${npm} restore /工作/灯塔-saved --partly --apply`] }),
        found("release.content", "broken", { name: "forest-tiles 1.2.0", commands: [`${npm} restore '/Volumes/U盘/备份/灯塔工作室 2026-11-02 21-40-05' --lost --studio /工作/灯塔工作室 --apply`] }),
        found("attempt.unsure", "look", { name: "给三艘船各画一面旗，白天和晚上都要看得清 (2)", commands: [`${npm} task give-up attempt_11111111-1111-4111-8111-111111111111 --processes-gone --studio /工作/灯塔工作室`] }),
        found("disk.full", "look", { name: "/工作/灯塔工作室" }),
      ];
      const job = (more) => ({ id: "shot", state: "done", part: 1, ...more });
      let view;
      await page.route("**/api/studio/doctor", (route) => route.fulfill({ json: view }));
      const own = page.locator(".settings-studio-doctor");
      const states = [
        ["something-is-damaged", { job: null, isDoubtful: true }, "有东西损坏了"],
        ["looking-at-everything", { job: job({ state: "running", part: 0.62 }), isDoubtful: true }, "正在检查全部内容"],
        ["what-is-damaged", { job: job({ answer: { findings: several, count: several.length } }), isDoubtful: true }, "forest-tiles"],
        ["nothing-is-damaged", { job: job({ answer: { findings: [], count: 0 } }), isDoubtful: false }, "没有发现损坏"],
      ];
      for (const [what, next, words] of states) {
        view = next;
        await page.goto(`${base}/?session=choice-${name}`);
        await page.waitForLoadState("networkidle").catch(() => {});
        await openSettings();
        await own.getByText(words).first().waitFor();
        await own.scrollIntoViewIfNeeded();
        await shot(what, { isMoving: true });
      }
      await page.unrouteAll({ behavior: "wait" });
    };
    /** A Studio that an earlier version made. */
    const fromThen = async (choice) => {
      const { [`old-${name}`]: old } = await oldStudios({ base, agentDir, names: [`old-${name}`], after });
      try {
        await send("settings", "PUT", { studioRoot: old.studioRoot });
        await open(`old-${name}`);
        await view(3);
        await panel.getByText("这些任务是旧版 Studio 写的。").filter({ visible: true }).first().waitFor();
        await shot("tasks-of-an-older-studio");
        await button("升级，先备份到 backups/").click();
        await panel.getByText("已升级。备份：").filter({ visible: true }).first().waitFor();
        await shot("tasks-upgraded");
        await panel.locator(".studio-task", { hasText: "Task worked" }).filter({ visible: true }).first().click();
        await panel.getByText("src/worked.txt").filter({ visible: true }).first().waitFor();
        await shot("a-result-of-then");
        await view(0);
        await shot("a-project-of-then");
      } finally {
        await send("settings", "PUT", { studioRoot: choice });
      }
    };
    /** The first steps, in a folder that is nothing yet, with the Studio that things can be chosen from. */
    const firstSteps = async () => {
      const dialog = page.getByRole("dialog", { name: "设置", exact: true });
      const toggle = dialog.getByRole("switch", { name: "使用 Studio" });
      await send("settings", "PUT", { enabled: false });
      await page.goto(`${base}/?session=first-${name}`);
      await page.getByText("Ready.", { exact: true }).first().waitFor();
      await openSettings();
      await toggle.click();
      const begin = dialog.getByRole("button", { name: "打开 Studio", exact: true });
      await begin.scrollIntoViewIfNeeded();
      await shot("switched-on");
      await begin.click();
      await button("设为项目").waitFor();
      await shot("not-a-project");
      await button("设为项目").click();
      await button("打开资源库").waitFor();
      await shot("empty-project");
      await view(1);
      await button(/^加入项目: 画船/).click();
      await button("预览改动").waitFor();
      await shot("added-in-the-library");
      await view(3);
      await button("新任务").click();
      await panel.locator('[data-field="objective"]').fill("把船灯擦亮");
      await button("一条由你来看").click();
      await panel.locator("[data-check]").fill("看得见倒影");
      const models = (url) => url.pathname === "/api/models";
      await page.route(models, (route) => route.fulfill({ json: { models: {}, modelList: [], defaultModel: null } }));
      await button("开始…").click();
      await button("选择模型服务").waitFor();
      await shot("no-model");
      await page.unrouteAll({ behavior: "wait" });
      await open(`shot-${name}`);
      await button("设置").waitFor();
      await shot("of-another-studio");
    };
    try {
      await context.addInitScript((kept) => { for (const [key, value] of Object.entries(kept)) localStorage.setItem(key, value); }, { ...storage, "pi-quote-selection-enabled": "true" });
      await send("settings", "PUT", { enabled: true, studioRoot: join(place, "shots", name, "studio"), create: { name: "灯塔工作室" } });
      await send("project", "POST", { cwd: folder, action: "create", name: "灯塔" });
      await open(`shot-${name}`);
      await view(1);
      await button("放进资源库…").waitFor();
      await shot("empty");
      await pick("技能", "画船");
      await button(/^画船/).click();
      await shot("picking");
      await button("下一步").click();
      await button("放进资源库").waitFor();
      await shot("before-publishing");
      await button("放进资源库").click();
      await button("加入项目").waitFor();
      await shot("published");

      put(folder, { "技能/画船/SKILL.md": SKILL.replace("2. 再上色", "2. 再上色，先深后浅\n   - 船身两层"), "技能/画船/参考/夜.md": "# 夜\n\n只留船灯。\n" });
      await button("新版本").click();
      await button(/SKILL\.md/).click();
      await panel.locator(".studio-patch table, .studio-patch div").first().waitFor();
      await button(/SKILL\.md/).scrollIntoViewIfNeeded();
      await shot("new-version");
      await button("放进资源库").click();
      await button("加入项目").waitFor();
      await button("新版本").click();
      await panel.getByText(/^与 .* 相同$/).waitFor();
      await shot("nothing-new");
      await button("丢掉").click();

      await pick("技能", "发布助手");
      await button("下一步").click();
      await panel.getByText("有东西挡着").waitFor();
      await shot("in-the-way");
      await button("丢掉").click();
      await pick("素材");
      await button("下一步").click();
      await button("素材").click();
      await button("放进资源库").click();
      await panel.getByRole("alert").first().waitFor();
      await shot("asked-for");
      await button("返回").click();
      await button("返回").click();
      await shot("library");

      // Several at once: three of which two need a fourth, then two that never go together.
      const choice = join(place, "shots", name, "choice");
      const { names } = await createChoice(choice, "zh");
      await send("settings", "PUT", { studioRoot: choice });
      await send("project", "POST", { cwd: join(place, "shots", name, "港口"), action: "create", name: "港口" });
      await open(`choice-${name}`);
      await view(1);
      for (const one of ["painter", "waves", "harbour"]) await tick(names[one]).click();
      await panel.getByText("带上 1 项").filter({ visible: true }).first().waitFor();
      await shot("choosing");
      await button("下一步").click();
      await panel.getByText("一起带上").waitFor();
      await shot("chosen");
      await button(`带上: ${names.lamps}`).click();
      await button(`去掉: ${names.lamps}`).waitFor();
      await button(/^放在项目的哪个文件夹/).click();
      await shot("lamps-and-folder");
      await page.keyboard.type(".git/harbour");
      await page.keyboard.press("Enter");
      await panel.getByRole("alert").filter({ visible: true }).waitFor();
      await shot("not-that-folder");
      await button(/^放在项目的哪个文件夹/).click();
      await page.keyboard.type("assets/harbour");
      await page.keyboard.press("Enter");
      await panel.locator('[data-studio-focus="select-add"][aria-disabled="false"]').waitFor();
      await button("返回").click();
      for (const one of ["waver", "folder"]) await tick(names[one]).click();
      await panel.getByText(/^这样放不到一起/).filter({ visible: true }).first().waitFor();
      await shot("not-together-in-the-list");
      await button("下一步").click();
      await panel.getByText("合不到一起").first().waitFor();
      await shot("not-together");
      await button(`去掉: ${names.folder}`).click();
      await panel.locator('[data-studio-focus="select-add"][aria-disabled="false"]').click();
      await button("应用").waitFor();
      await shot("preview-of-them");

      await inTurn().catch((error) => { console.warn(`Pictures, ${name}, workflows: ${error.message}`); });
      await together(names).catch((error) => { console.warn(`Pictures, ${name}, bundles: ${error.message}`); });

      await firstSteps().catch(async (error) => {
        console.warn(`Pictures, ${name}, first steps: ${error.message}`);
        await page.unrouteAll({ behavior: "wait" });
        await send("settings", "PUT", { enabled: true, studioRoot: choice });
      });

      await backups().catch(async (error) => {
        console.warn(`Pictures, ${name}, backups: ${error.message}`);
        await page.unrouteAll({ behavior: "wait" });
      });
      await damages().catch(async (error) => {
        console.warn(`Pictures, ${name}, damages: ${error.message}`);
        await page.unrouteAll({ behavior: "wait" });
      });

      await fromThen(choice).catch((error) => { console.warn(`Pictures, ${name}, an older Studio: ${error.message}`); });

      // Tasks and the chat that they are from: three, of which the last waits for both.
      const write = (id, title, on = []) => send("tasks", "POST", {
        cwd: join(place, "shots", name, "港口"), action: "write", request: crypto.randomUUID(), task: id, revision: null, origin: { session: `choice-${name}`, entry: "p1" },
        content: { title, objective: title, allowedChanges: ["./"], limits: { attempts: 3, minutes: 180, tokens: 9_000_000 }, criteria: [{ criterionId: "look-1", kind: "manual", description: "雾里也看得见" }], dependencies: on.map((taskId) => ({ taskId, type: "requires" })) },
      });
      const [ships, bell, party] = Array.from({ length: 3 }, () => `task_${crypto.randomUUID()}`);
      await write(ships, "给三艘船各画一面旗");
      await write(bell, "钟声在雾里传得更远，晚上轻一点");
      await write(party, "船都靠岸以后放烟花", [ships, bell]);
      await open(`choice-${name}`);
      await view(3);
      await panel.locator(".studio-task", { hasText: "放烟花" }).first().click();
      await panel.getByText("先等这些").waitFor();
      await shot("waits-for-two");
      if (width < 500) await page.getByRole("button", { name: "隐藏文件面板" }).filter({ visible: true }).last().click();
      await selectPassage(page, PASSAGE, { isTouch: true });
      const offered = page.getByRole("toolbar").getByRole("button", { name: "新任务" });
      await offered.waitFor();
      await shot("a-passage");
      await offered.click();
      await panel.locator('[data-field="objective"]').waitFor();
      await button("要先做完的任务").click();
      await page.getByRole("menuitem").first().waitFor();
      await shot("what-comes-first");
      await page.getByRole("menuitem").filter({ hasText: "画一面旗" }).click();
      await shot("a-draft-from-a-passage");
      await button("返回").click();

      // The task on the phone that the test has just accepted.
      await send("settings", "PUT", { studioRoot });
      await open("work");
      await view(3);
      const ended = button(/^已结束/);
      if (await ended.getAttribute("aria-expanded") === "false") await ended.click();
      await panel.locator(".studio-task", { hasText: "钟" }).filter({ visible: true }).first().click();
      await button("留下其中的…").click();
      await shot("from-a-task");
      await button("返回").click();
      await view(3);
      await button("返回").click();
      await panel.locator(".studio-task", { hasText: "Add a greeting" }).filter({ visible: true }).first().click();
      await panel.locator(".studio-chats a").first().waitFor();
      await shot("chats-of-a-task");
      await panel.locator(".studio-chats a").first().click();
      await page.locator("[data-studio-run-task]").waitFor();
      await shot("chat-of-a-run");

      // The other projects: the mark, the list, and where one arrives; and the way there from a folder of another Studio.
      await open("work");
      await page.locator(".studio-news").waitFor();
      await shot("something-waits-elsewhere");
      const head = panel.locator('[data-studio-focus="projects"]');
      const project = (label) => panel.locator('[data-studio-focus^="project:"]').filter({ hasText: label }).first();
      await head.click();
      await project("灯油").waitFor();
      // Something is at work there, and that turns for as long as it is.
      await shot("all-projects", { isMoving: true });
      await project("灯油").click();
      await panel.locator(".studio-command", { hasText: "npm publish" }).waitFor();
      await shot("arrived-at-the-question");
      await open(`shot-${name}`);
      await head.click();
      await project("灯油").waitFor();
      await shot("from-another-studio", { isMoving: true });
    } catch (error) {
      console.warn(`Pictures, ${name}: ${error.message}`);
      await page.screenshot({ path: join(to, `${name}-stopped-here.png`) }).catch(() => {});
    } finally {
      await context.close().catch(() => {});
    }
  }
  // They would go on after the server has gone.
  for (const { stop } of begun) await stop().catch(() => {});
}
