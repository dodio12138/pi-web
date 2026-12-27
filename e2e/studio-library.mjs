// From a project into the library in the Studio tab (M5-ADR-0072): an empty
// Studio, a Skill folder by keyboard, a second project that uses it, a second
// version, and the same on a phone in the pixel skin. A part of studio.mjs.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { writeSession } from "./studio-fixtures.mjs";

const SKILL = "---\nname: ship-painter\ndescription: Paints ships, the hull first.\n---\n\n# Ships\n\nTwo layers.\n";
// Put together here, so that no file of the repository holds one.
const TOKEN = ["gh", "p_a1B2c3D4e5F6g7H8i9J0k1L2"].join("");

export function libraryFolders(place, agentDir) {
  const [first, second] = ["ships", "harbour"].map((name) => {
    const folder = join(place, name);
    mkdirSync(folder);
    writeSession(agentDir, name, folder);
    return folder;
  });
  const files = { "skills/ships/SKILL.md": SKILL, "skills/ships/colours.md": "Blue.\n", "skills/ships/upload.sh": `echo one\nTOKEN=${TOKEN}\n`, "skills/ships/build/out.bin": "x", ".gitignore": "build/\n.studio/\n", "素材/船.png": "png", "素材/灯.png": "png" };
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(first, path)), { recursive: true });
    writeFileSync(join(first, path), text);
  }
  execFileSync("git", ["init", "--quiet"], { cwd: first });
  return [first, second];
}

export async function libraryPath({ page, base, place, studioRoot, folders: [first, second], tabTo, browser }) {
  const settings = async (body) => assert.equal((await fetch(`${base}/api/studio/settings`, { method: "PUT", headers: { "Content-Type": "application/json", origin: base }, body: JSON.stringify(body) })).status, 200);
  await settings({ studioRoot: join(place, "empty"), create: { name: "Empty" } });
  const panel = page.locator(".studio-panel");
  const button = (name) => panel.getByRole("button", { name, exact: typeof name === "string" }).filter({ visible: true });
  const box = (name) => panel.getByRole("checkbox", { name, exact: true }).filter({ visible: true });
  const press = async (locator, key = "Enter") => { await locator.waitFor(); await tabTo(locator); await page.keyboard.press(key); };
  const views = panel.locator(".studio-segments button");
  const publish = () => panel.locator('[data-studio-focus="put-publish"]');
  const ready = () => page.waitForFunction(() => document.querySelector('[data-studio-focus="put-publish"]') && !document.querySelector('.studio-panel [aria-busy="true"]'));
  const listing = () => readdirSync(first, { recursive: true }).filter((name) => !/^\.(git|studio)(\/|$)/.test(name)).sort();

  await page.goto(`${base}/?session=ships`);
  await press(button("Make it a project"));
  await button("Open the library").waitFor();
  const before = listing();
  await press(views.nth(1));
  await panel.getByText("The library has nothing for this project yet.").waitFor();
  await press(button("Put in the library…"));
  await press(button(/^skills/));
  await press(box("ships"), "Space");
  await panel.getByText("Chosen: 1").waitFor();
  // What was picked is there again after a reload.
  await page.reload();
  await panel.getByText("Chosen: 1").waitFor();
  await press(button("Next"));

  // Taken from SKILL.md, and one file in the way, with its line and without its secret.
  await panel.getByText("In the way").waitFor();
  assert.equal(await panel.getByLabel("Name", { exact: true }).inputValue(), "ship-painter");
  assert.match(await panel.locator(".studio-put-stop").innerText(), /upload\.sh:2\s+Holds an access key/);
  assert.ok(!(await page.content()).includes(TOKEN));
  assert.equal(await publish().getAttribute("aria-disabled"), "true");
  await press(button(/^Leave out: upload\.sh/));
  await panel.getByText("Ignored by Git: 1").waitFor();
  await ready();
  // The page goes away while it is on its way. The one that comes back brings it to its end.
  let arrived;
  const done = new Promise((resolve) => { arrived = resolve; });
  await page.route("**/api/studio/library", async (route) => {
    if (!route.request().postData().includes('"publish"')) return route.fallback();
    // The first one arrives, and only its answer does not. The page asks again, and gets none either.
    const first = arrived;
    arrived = null;
    const status = first && (await route.fetch()).status();
    await route.abort();
    first?.(status);
  });
  await press(publish());
  assert.equal(await done, 200);
  await page.reload();
  // Not over a handler that is at work: its answer would be a second one.
  await page.unrouteAll({ behavior: "wait" });
  await press(button("Add to project"));
  await button("In the project").waitFor();
  assert.deepEqual(listing(), before, "nothing was written into the project but its binding");
  assert.ok(!existsSync(join(first, "skills/ships/resource.yaml")));

  // The other project has it, too, and stays with its version when there is another.
  await page.goto(`${base}/?session=harbour`);
  await press(button("Make it a project"));
  await press(button("Open the library"));
  await press(button("Add to project: ship-painter"));
  await button("In the project: ship-painter").waitFor();
  writeFileSync(join(first, "skills/ships/colours.md"), "Blue, and red below the water.\n");
  await page.goto(`${base}/?session=ships`);
  await press(views.nth(1));
  await press(panel.locator('.studio-list [data-studio-focus^="row:"]').filter({ visible: true }));
  await press(button("New version"));
  await ready();
  // Left out once is not left out for good: the file with the key is looked at each time.
  await press(button(/^Leave out: upload\.sh/));
  await ready();
  assert.equal(await panel.getByLabel(/^Version/).inputValue(), "1.0.1");
  await press(button(/^Changed colours\.md/));
  await panel.locator(".studio-patch", { hasText: "red below the water" }).waitFor();
  // Something changes between looking and publishing, and nobody publishes what they have not seen.
  writeFileSync(join(first, "skills/ships/colours.md"), "Green.\n");
  await press(publish());
  await panel.getByText("Something changed since the preview.").waitFor();
  await panel.locator(".studio-patch", { hasText: "Green." }).waitFor();
  await ready();
  await press(publish());
  await panel.locator(".studio-release .studio-meta", { hasText: "1.0.1" }).waitFor();
  await press(button("New version"));
  await ready();
  await press(button(/^Leave out: upload\.sh/));
  await panel.getByText("The same as 1.0.1").waitFor();
  assert.equal(await publish().getAttribute("aria-disabled"), "true");

  // On a phone, in the pixel skin and in Chinese, by touch: all that is missing is asked for at once.
  const context = await browser.newContext({ viewport: { width: 360, height: 740 }, locale: "zh-CN", hasTouch: true, isMobile: true, reducedMotion: "reduce" });
  await context.addInitScript(() => { localStorage.setItem("pi-skin", "pixel"); localStorage.setItem("pi-theme", "starward"); });
  const phone = await context.newPage();
  phone.setDefaultTimeout(60_000);
  const errors = [];
  phone.on("pageerror", (error) => errors.push(error.message));
  const small = phone.locator(".studio-panel");
  const named = (name) => small.getByRole("button", { name, exact: true }).filter({ visible: true });
  const fits = async (what) => {
    const wide = await small.evaluate((element) => [...element.querySelectorAll("*")].filter((one) => one.getClientRects().length > 0 && !one.closest("pre, .studio-patch") && one.getBoundingClientRect().right > window.innerWidth + 1).map((one) => one.className));
    assert.deepEqual(wide, [], `${what}: nothing reaches out of the screen`);
    const low = await small.locator("button:visible, label.studio-tick:visible, select:visible").evaluateAll((all) => all.filter((one) => one.getBoundingClientRect().height < 41).map((one) => one.textContent || one.ariaLabel));
    assert.deepEqual(low, [], `${what}: everything is for a finger`);
  };
  await phone.goto(`${base}/?session=ships`);
  await phone.locator("[data-mobile-toolbar-more]").tap();
  await phone.locator("[data-studio-button]").tap();
  await small.locator(".studio-segments button").nth(1).tap();
  await named("放进资源库…").tap();
  await small.locator("label.studio-tick", { has: phone.getByRole("checkbox", { name: "素材", exact: true }) }).tap();
  await fits("picking");
  await named("下一步").tap();
  await named("素材").tap();
  await named("放进资源库").tap();
  await small.getByText("写一句做什么用").waitFor();
  assert.equal(await small.getByRole("alert").count(), 1, "what it is for, which nobody else can say");
  assert.match(await small.getByLabel("简称").inputValue(), /^asset-[0-9a-f]{4}$/);
  await phone.waitForFunction(() => document.activeElement?.getAttribute("data-put") === "description");
  await fits("asking");
  await small.getByLabel("做什么用").fill("船和灯");
  await small.getByLabel("简称").fill("ships-and-lamps");
  await named("放进资源库").tap();
  await named("加入项目").waitFor();
  await fits("published");
  assert.deepEqual(errors, []);
  await context.close();

  await settings({ studioRoot });
  assert.equal(readFileSync(join(first, "skills/ships/SKILL.md"), "utf8"), SKILL);
  assert.deepEqual(readdirSync(second).sort(), [".studio", "project.yaml"].filter((name) => existsSync(join(second, name))));
}
