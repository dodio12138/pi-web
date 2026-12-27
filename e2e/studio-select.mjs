// Several resources at once in the Studio tab (M5-ADR-0073): choosing by
// keyboard, what comes along, a choice that cannot be, adding and applying it,
// and the same on a phone in the pixel skin. A part of studio.mjs.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createChoice, writeSession } from "./studio-fixtures.mjs";

export const selectFolders = (place, agentDir) => ["choose", "choose-small"].map((name) => {
  const folder = join(place, name);
  mkdirSync(folder);
  writeSession(agentDir, name, folder);
  return folder;
});

export async function selectPath({ page, base, place, studioRoot, folders: [first, second], tabTo, browser }) {
  const send = async (path, method, body) => assert.equal((await fetch(`${base}/api/studio/${path}`, { method, headers: { "Content-Type": "application/json", origin: base }, body: JSON.stringify(body) })).status, 200, path);
  const { frames } = await createChoice(join(place, "choice"), "en");
  await send("settings", "PUT", { studioRoot: join(place, "choice") });
  const panel = page.locator(".studio-panel");
  const button = (name) => panel.getByRole("button", { name, exact: typeof name === "string" }).filter({ visible: true });
  const box = (name) => panel.getByRole("checkbox", { name, exact: true }).filter({ visible: true });
  const press = async (locator, key = "Enter") => { await locator.waitFor(); await tabTo(locator); await page.keyboard.press(key); };
  const status = (text) => panel.locator(".studio-verdict", { hasText: text }).filter({ visible: true }).waitFor();
  const along = (name) => panel.locator(".studio-select-along li", { hasText: name });
  const add = panel.locator('[data-studio-focus="select-add"]');
  const addable = () => panel.locator('[data-studio-focus="select-add"][aria-disabled="false"]').waitFor();
  const focused = (name) => page.waitForFunction((wanted) => document.activeElement?.getAttribute("aria-label") === wanted, name);
  const yaml = () => readFileSync(join(first, "project.yaml"), "utf8");

  await page.goto(`${base}/?session=choose`);
  await press(button("Make it a project"));
  await press(button("Open the library"));
  const before = yaml();
  // Three of which two need a fourth. What is chosen stays while one searches.
  await press(box("Ship painter"), "Space");
  await press(box("Wave maker"), "Space");
  await status("Comes along: 1");
  await panel.locator(".studio-select-list .studio-row", { hasText: /for .*Ship painter.*Wave maker/ }).getByRole("checkbox", { name: "Colours" }).waitFor();
  await panel.getByRole("searchbox").focus();
  await page.keyboard.type("harbour");
  await page.waitForFunction(() => document.querySelectorAll(".studio-select-list .studio-row").length === 1);
  await press(box("Harbour"), "Space");
  await status("Chosen: 3");
  await panel.getByRole("searchbox").focus();
  await page.keyboard.press("Escape");
  await press(button("Next"));
  await along("Colours").waitFor();
  await panel.getByText("project.read").waitFor();
  await page.keyboard.press("Escape");
  await page.waitForFunction(() => document.activeElement?.getAttribute("data-studio-focus") === "select-next");
  await page.keyboard.press("Enter");
  await along("Colours").waitFor();
  // The page goes away in the middle of it, and comes back as it was.
  await page.reload();
  await panel.getByRole("heading", { name: "Chosen: 3" }).waitFor();
  await along("Colours").waitFor();
  // It stays for as long as one of them needs it, and the focus goes on to the next.
  await press(button("Take out: Ship painter"));
  await focused("Take out: Wave maker");
  await along("Colours").filter({ hasNotText: "Ship painter" }).waitFor();
  await page.keyboard.press("Enter");
  await focused("Take out: Harbour");
  await along("Colours").waitFor({ state: "detached" });
  assert.equal(yaml(), before, "trying writes nothing");

  // Two that never go together: said, marked, and not to be added.
  await page.keyboard.press("Escape");
  for (const name of ["Ship painter", "Wave maker", "Flag waver", "Flag folder"]) await press(box(name), "Space");
  await status(/This does not go together: .*Flag waver, Flag folder/);
  await press(button("Next"));
  await panel.getByRole("heading", { name: "This does not go together" }).waitFor();
  assert.equal(await panel.getByText("does not go with it").count(), 2);
  await press(add);
  assert.equal(await add.getAttribute("aria-disabled"), "true");
  await press(button("Take out: Flag folder"));
  await addable();
  assert.equal(await panel.getByText("does not go with it").count(), 0);
  // What could come along does so on request, and an asset goes where the person says.
  await press(button("Take along: Lamps"));
  await along("Lamps").waitFor();
  await panel.getByText("License unknown").waitFor();
  await press(button("Folder in the project: assets/harbour (Harbour)"));
  await page.keyboard.type(".git/harbour");
  await page.keyboard.press("Enter");
  // Said before anything is written, and at its own row.
  await panel.getByRole("alert").filter({ hasText: "Write a folder inside the project" }).waitFor();
  assert.equal(await add.getAttribute("aria-disabled"), "true");
  await press(button("Folder in the project: .git/harbour (Harbour)"));
  await page.keyboard.type("art/harbour/");
  await page.keyboard.press("Enter");
  await button("Folder in the project: art/harbour (Harbour)").waitFor();
  await addable();

  // The project gets something else meanwhile: then nobody adds what they have not seen.
  await send("bind", "POST", { cwd: first, resource: frames.key, range: "^1.0.0", apply: true });
  const between = yaml();
  await press(add);
  await panel.getByText("Something changed since the preview.").waitFor();
  assert.equal(yaml(), between);
  // The page asks again, and once more when it has heard of the change: until then the button does nothing.
  for (let tries = 0; tries < 80 && !await button("Apply").isVisible(); tries += 1) {
    await add.press("Enter", { timeout: 500 }).catch(() => {});
    await page.waitForTimeout(250);
  }
  await button("Apply").waitFor();
  assert.equal(yaml().match(/bindingId/g).length, 5, "four, and the one from before");
  await page.waitForFunction(() => document.activeElement?.getAttribute("data-studio-focus") === "back");
  await panel.locator('.studio-apply[aria-disabled="false"]').waitFor();
  assert.ok(!existsSync(join(first, "art")));
  await press(button("Apply"));
  await button("Everything is in place").waitFor();
  assert.ok(existsSync(join(first, "art/harbour/hero.png")));
  await press(panel.locator(".studio-segments button").nth(1));
  await button("In the project: Harbour").waitFor();
  assert.equal(await panel.locator(".studio-verdict").count(), 0, "nothing is chosen any more");

  // On a phone, in the pixel skin and in Chinese, by touch.
  await send("project", "POST", { cwd: second, action: "create", name: "small" });
  const context = await browser.newContext({ viewport: { width: 360, height: 740 }, locale: "zh-CN", hasTouch: true, isMobile: true, reducedMotion: "reduce" });
  await context.addInitScript(() => { localStorage.setItem("pi-skin", "pixel"); localStorage.setItem("pi-theme", "starward"); });
  const phone = await context.newPage();
  phone.setDefaultTimeout(60_000);
  const errors = [];
  phone.on("pageerror", (error) => errors.push(error.message));
  const small = phone.locator(".studio-panel");
  const named = (name) => small.getByRole("button", { name, exact: true }).filter({ visible: true });
  const tick = (name) => small.locator("label.studio-tick", { has: phone.getByRole("checkbox", { name, exact: true }) }).filter({ visible: true });
  const fits = async (what) => {
    const wide = await small.evaluate((element) => [...element.querySelectorAll("*")].filter((one) => one.getClientRects().length > 0 && !one.closest(".sr-only") && one.getBoundingClientRect().right > window.innerWidth + 1).map((one) => one.className));
    assert.deepEqual(wide, [], `${what}: nothing reaches out of the screen`);
    const low = await small.locator("button:visible, label.studio-tick:visible").evaluateAll((all) => all.filter((one) => one.getBoundingClientRect().height < 41).map((one) => one.textContent || one.ariaLabel));
    assert.deepEqual(low, [], `${what}: everything is for a finger`);
  };
  await phone.goto(`${base}/?session=choose-small`);
  await phone.locator("[data-mobile-toolbar-more]").tap();
  await phone.locator("[data-studio-button]").tap();
  await small.locator(".studio-segments button").nth(1).tap();
  for (const name of ["Ship painter", "Wave maker", "Harbour", "Flag waver", "Flag folder"]) await tick(name).tap();
  await small.getByText(/^这样放不到一起/).filter({ visible: true }).waitFor();
  await fits("choosing");
  await named("下一步").tap();
  await small.getByText("合不到一起").first().waitFor();
  await fits("not together");
  await named("去掉: Flag folder").tap();
  await small.getByRole("heading", { name: "一起带上" }).waitFor();
  await small.locator('[data-studio-focus="select-add"][aria-disabled="false"]').waitFor();
  await fits("what comes along");
  await small.locator('[data-studio-focus="select-add"]').tap();
  await named("应用").waitFor();
  await fits("the preview");
  assert.equal(readFileSync(join(second, "project.yaml"), "utf8").match(/bindingId/g).length, 4);
  assert.deepEqual(errors, []);
  await context.close();
  await send("settings", "PUT", { studioRoot });
}
