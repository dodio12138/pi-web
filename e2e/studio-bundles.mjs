// Several resources as one, and files as the beginning of a project, in the
// Studio tab (M6-ADR-0078): a bundle and a new version of it by keyboard, a
// template that a new folder begins with, and both on a phone in the pixel
// skin. A part of studio.mjs.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createChoice, fitsPhone, openStudioOnPhone, writeSession } from "./studio-fixtures.mjs";

const FILES = {
  first: { "project.godot": "[application]\n", "scenes/main.gd": "extends Node\n", "README.md": "# Harbour\n" },
  // An ordinary folder: something is in it already, and one of these has the name of a file of the template.
  second: { "README.md": "mine\n", "notes.txt": "mine\n" },
  third: {},
};

export const bundleFolders = (place, agentDir) => Object.entries(FILES).map(([name, files]) => {
  const folder = join(place, `kit-${name}`);
  mkdirSync(folder);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(folder, path)), { recursive: true });
    writeFileSync(join(folder, path), text);
  }
  return { folder, session: writeSession(agentDir, `kit-${name}`, folder) };
});

export async function bundlesPath({ page, base, place, studioRoot, folders, tabTo, browser }) {
  const [first, second, third] = folders.map(({ folder }) => folder);
  const settings = async (body) => assert.equal((await fetch(`${base}/api/studio/settings`, { method: "PUT", headers: { "Content-Type": "application/json", origin: base }, body: JSON.stringify(body) })).status, 200);
  await createChoice(join(place, "kit"), "en");
  await settings({ studioRoot: join(place, "kit") });
  const panel = page.locator(".studio-panel");
  const button = (name) => panel.getByRole("button", { name, exact: typeof name === "string" }).filter({ visible: true });
  const box = (name) => panel.getByRole("checkbox", { name, exact: true }).filter({ visible: true });
  const press = async (locator, key = "Enter") => { await locator.waitFor(); await tabTo(locator); await page.keyboard.press(key); };
  const fill = async (label, text) => { const field = panel.getByLabel(label, { exact: true }).filter({ visible: true }); await field.waitFor(); await tabTo(field); await page.keyboard.type(text); };
  const view = (index) => panel.locator(".studio-segments button").nth(index);
  const publish = () => panel.locator('[data-studio-focus="put-publish"][aria-disabled="false"]').filter({ visible: true });
  const row = (name) => panel.locator('.studio-row [data-studio-focus^="row:"]').filter({ visible: true, hasText: name });
  const apply = async () => { await press(panel.locator('.studio-apply[aria-disabled="false"]').filter({ visible: true })); await button("Everything is in place").waitFor(); };

  // There is no template yet, so nothing asks for one.
  await page.goto(`${base}/?session=kit-first`);
  await button("Make it a project").waitFor();
  assert.equal(await panel.getByRole("combobox").count(), 0);
  await press(button("Make it a project"));
  await press(button("Open the library"));
  for (const name of ["Ship painter", "Wave maker", "Harbour"]) await press(box(name), "Space");
  await press(button("Next"));
  await press(button("Keep as a bundle…"));
  await fill("Name", "Harbour kit");
  // The page goes away in the middle of it, and what was typed is there again.
  await page.reload();
  await panel.getByRole("heading", { name: "Harbour kit", exact: true }).waitFor();
  assert.equal(await panel.getByLabel("Name", { exact: true }).filter({ visible: true }).inputValue(), "Harbour kit");
  await publish().waitFor();
  // What is missing is asked for by the button, and the focus goes there.
  await press(publish());
  await page.waitForFunction(() => document.activeElement?.getAttribute("data-put") === "description");
  await page.keyboard.type("Ships, waves and where they live.");
  await press(publish());
  await press(button("Add to project"));
  await button("In the project").waitFor();
  assert.deepEqual((await panel.locator(".studio-release .studio-part-row .studio-name").filter({ visible: true }).allInnerTexts()).sort(), ["Harbour", "Ship painter", "Wave maker"], "not the colours, which come along by themselves");
  // A part is a press away, and leads back.
  await press(panel.locator(".studio-release .studio-part-row").filter({ visible: true, hasText: "Harbour" }));
  await panel.getByRole("heading", { name: "Harbour", exact: true }).filter({ visible: true }).waitFor();
  await page.keyboard.press("Escape");
  await panel.getByRole("heading", { name: "Harbour kit", exact: true }).filter({ visible: true }).waitFor();
  await press(button("Preview changes"));
  await apply();
  assert.ok(existsSync(join(first, "assets/harbour/hero.png")), "an asset of a bundle is where a game can use it");
  assert.equal(readFileSync(join(first, "project.yaml"), "utf8").match(/bindingId/g).length, 1);
  await panel.locator(".studio-inside", { hasText: "Parts: 3" }).filter({ visible: true }).waitFor();

  // Without the harbour: the next version, and the project gets it as any other.
  await press(row("Harbour kit").first());
  await press(button("Change"));
  await box("Harbour").waitFor();
  assert.deepEqual([await box("Harbour").isChecked(), await box("Ship painter").isChecked(), await box("Lamps").isChecked()], [true, true, false]);
  await press(box("Harbour"), "Space");
  await press(button("Next"));
  await panel.locator(".is-removed", { hasText: "Harbour" }).filter({ visible: true }).waitFor();
  assert.equal(await panel.getByLabel(/^Version/).filter({ visible: true }).inputValue(), "1.1.0");
  await press(publish());
  await panel.locator(".studio-release .studio-meta", { hasText: "1.1.0" }).filter({ visible: true }).first().waitFor();
  await press(view(0));
  await press(button("Back"));
  await press(button("Update to 1.1.0: Harbour kit"));
  await apply();
  assert.ok(!existsSync(join(first, "assets/harbour")));
  await panel.locator(".studio-inside", { hasText: "Parts: 2" }).filter({ visible: true }).waitFor();

  // Files of this project as a template. What says how this project is put together stays here, and that is said.
  await press(view(1));
  await panel.locator(".studio-release").filter({ visible: true }).waitFor();
  await press(button("Back"));
  await press(button("Put in the library…"));
  for (const name of ["scenes", "project.godot", "project.yaml", "README.md"]) await press(box(name), "Space");
  await press(button("Next"));
  await press(button("Template"));
  await panel.getByText("Only this project's").filter({ visible: true }).waitFor();
  await panel.getByLabel("Name", { exact: true }).filter({ visible: true }).fill("Harbour start");
  await fill("What it is for", "One scene by the sea.");
  await press(publish());
  await button("Add to project").waitFor();
  assert.equal(await panel.locator(".studio-release .studio-path", { hasText: "template.yaml" }).count(), 0, "the paths are those of a project");

  // Another folder begins with it, and what was there already is the person's to decide about.
  await page.goto(`${base}/?session=kit-second`);
  const choice = panel.getByRole("combobox", { name: "Template", exact: true });
  await choice.waitFor();
  await tabTo(choice);
  await choice.selectOption({ label: "Harbour start" });
  await panel.getByText("Copied in once. The files are yours from then on.").waitFor();
  await press(button("Make it a project"));
  const conflict = panel.getByRole("group", { name: "README.md", exact: true });
  await conflict.waitFor();
  assert.ok(!existsSync(join(second, "scenes")), "nothing is there before it was seen");
  await press(conflict.getByRole("button", { name: /^Keep mine/ }));
  await apply();
  assert.deepEqual(["README.md", "notes.txt", "scenes/main.gd"].map((path) => readFileSync(join(second, path), "utf8")), ["mine\n", "mine\n", "extends Node\n"]);
  await row("Harbour start").filter({ hasText: "Files are yours" }).waitFor();
  writeFileSync(join(second, "scenes/main.gd"), "extends Node2D\n");
  await page.reload();
  await button("Everything is in place").waitFor();

  // On a phone, in the pixel skin and in Chinese, by touch.
  const context = await browser.newContext({ viewport: { width: 360, height: 740 }, locale: "zh-CN", hasTouch: true, isMobile: true, reducedMotion: "reduce" });
  await context.addInitScript(() => { localStorage.setItem("pi-skin", "pixel"); localStorage.setItem("pi-theme", "starward"); });
  const phone = await context.newPage();
  phone.setDefaultTimeout(60_000);
  const errors = [];
  phone.on("pageerror", (error) => errors.push(error.message));
  const small = phone.locator(".studio-panel");
  const named = (name) => small.getByRole("button", { name, exact: true }).filter({ visible: true });
  const tick = (name) => small.locator("label.studio-tick", { has: phone.getByRole("checkbox", { name, exact: true }) }).filter({ visible: true });
  await phone.goto(`${base}/?session=kit-third`);
  await openStudioOnPhone(phone);
  await small.getByRole("combobox", { name: "模板", exact: true }).selectOption({ label: "Harbour start" });
  await small.getByText("只放一次，放进去以后文件就是你的。").waitFor();
  await fitsPhone(small);
  await named("设为项目").tap();
  await small.locator('.studio-apply[aria-disabled="false"]').tap();
  await named("都已就位").waitFor();
  assert.equal(readFileSync(join(third, "project.godot"), "utf8"), "[application]\n");
  await small.locator(".studio-segments button").nth(1).tap();
  for (const name of ["Lamps", "Old frames"]) await tick(name).tap();
  await named("下一步").tap();
  await named("存成组合包…").tap();
  await small.getByRole("heading", { name: "里面有", exact: true }).waitFor();
  await fitsPhone(small);
  await small.getByLabel("名称", { exact: true }).fill("灯和动画");
  await small.getByLabel("做什么用", { exact: true }).fill("夜里的港口");
  await small.locator('[data-studio-focus="put-publish"][aria-disabled="false"]').tap();
  await named("加入项目").tap();
  await named("已在项目中").waitFor();
  await fitsPhone(small);
  await small.locator(".studio-segments button").nth(0).tap();
  await small.locator(".studio-inside", { hasText: "里面有 2 项" }).waitFor();
  await fitsPhone(small);
  assert.deepEqual(errors, []);
  await context.close();
  await settings({ studioRoot });
  // What comes after this looks for its chats in the sidebar.
  for (const { session } of folders) rmSync(session);
}
