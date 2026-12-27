// Something of the library is damaged (M6-ADR-0080): the settings only
// offer to look until the tab has met it, then the person has everything looked at, does what
// stands there, and it is over. By keyboard with a reload in the middle, and on
// a phone in the pixel skin and in Chinese. A part of studio.mjs, right after
// the backups, of which the last one brings back what is missing.
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fitsPhone, shell } from "./studio-fixtures.mjs";

export async function doctorPath({ page, base, studioRoot, game, hero, tabTo, browser }) {
  const store = join(studioRoot, ".studio/store/manifests");
  /** What says what a release is, and the index, which would go on saying it. */
  const damage = () => {
    const [path, ...more] = readdirSync(store, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name))
      .filter((file) => { const { identity, version } = JSON.parse(readFileSync(file, "utf8")); return identity.resourceId === hero.resourceId && version === hero.version; });
    assert.ok(path && more.length === 0);
    rmSync(path, { force: true });
    for (const suffix of ["", "-wal", "-shm"]) rmSync(join(studioRoot, `.studio/db/registry-index.sqlite${suffix}`), { force: true });
    return path;
  };
  const dialog = page.getByRole("dialog", { name: "Settings", exact: true });
  const own = dialog.locator(".settings-studio-doctor");
  const button = (name) => own.getByRole("button", { name, exact: true });
  const press = async (locator) => { await locator.waitFor(); await tabTo(locator); await page.keyboard.press("Enter"); };
  const openSettings = async () => { await page.getByRole("button", { name: "Settings", exact: true }).first().click(); await dialog.locator(".settings-studio-backup").waitFor(); };
  const panel = page.locator(".studio-panel");

  await page.goto(`${base}/?session=game`);
  // The tab was open where the backups ended, and comes back by itself a moment after the page.
  await panel.waitFor();
  await openSettings();
  await dialog.getByText(/^Last backup:/).waitFor();
  // All is well as far as anybody knows: a button with the backups, and no word more.
  const quiet = dialog.locator(".settings-studio-backup").getByRole("button", { name: "Check…", exact: true });
  await quiet.waitFor();
  assert.equal(await own.count(), 0);
  await press(quiet);
  // An earlier part of studio.mjs has taken this project's folder away, and that is all there is to say.
  const all = own.locator(".settings-studio-findings > li");
  const gone = all.filter({ hasText: /^The project is not in .*\/lost\u2069 any more\. .*nothing is wrong\./ });
  await gone.waitFor();
  assert.equal(await all.count(), 1);
  assert.equal(await quiet.count(), 0);
  await press(button("Close"));
  await own.waitFor({ state: "detached" });
  await quiet.waitFor();
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "detached" });

  // The tab meets it, and from then on the settings know.
  const lost = damage();
  await page.reload();
  await panel.waitFor();
  await panel.locator(".studio-segments button").nth(1).click();
  await panel.locator(".studio-notice").filter({ visible: true }).first().waitFor();
  await openSettings();
  await own.getByText("Something in Studio is damaged", { exact: true }).waitFor();
  assert.equal(await quiet.count(), 0, "in one place only");
  await press(button("Check…"));
  // Whatever becomes of the page, it goes on, and the next one sees how it ended.
  await page.reload();
  await openSettings();
  const item = own.locator(".settings-studio-findings > li", { hasText: `${hero.slug} ${hero.version}` });
  await item.getByText(/are missing or damaged/).waitFor();
  await item.getByRole("img", { name: "Broken", exact: true }).waitFor();
  const command = await item.locator("code").innerText();
  assert.ok(!existsSync(lost), "it mends nothing by itself");
  assert.match(shell(command, "/"), /put back/);
  assert.ok(existsSync(lost));
  await press(button("Check again"));
  await item.waitFor({ state: "detached" });
  await gone.waitFor();
  assert.equal(await all.count(), 1);
  await press(button("Close"));
  await own.waitFor({ state: "detached" });
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "detached" });

  // On a phone, by touch. Whoever asks for the library meets it, wherever that is.
  damage();
  const asked = await fetch(`${base}/api/studio/resources?${new URLSearchParams({ cwd: game })}`).then((response) => response.json());
  assert.equal(asked.problems.length, 1);
  const context = await browser.newContext({ viewport: { width: 360, height: 740 }, locale: "zh-CN", hasTouch: true, isMobile: true, reducedMotion: "reduce" });
  await context.addInitScript(() => { localStorage.setItem("pi-skin", "pixel"); localStorage.setItem("pi-theme", "starward"); });
  const phone = await context.newPage();
  phone.setDefaultTimeout(60_000);
  const errors = [];
  phone.on("pageerror", (error) => errors.push(error.message));
  await phone.goto(`${base}/?session=game`);
  await phone.locator(".chat-content textarea").filter({ visible: true }).waitFor();
  await phone.getByRole("button", { name: "显示侧边栏" }).filter({ visible: true }).first().tap();
  await phone.getByRole("button", { name: "设置", exact: true }).filter({ visible: true }).first().tap();
  const small = phone.getByRole("dialog", { name: "设置", exact: true });
  await small.getByRole("button", { name: "常规" }).first().tap();
  const there = small.locator(".settings-studio-doctor");
  await there.getByText("Studio 里有东西损坏了", { exact: true }).waitFor();
  await fitsPhone(there);
  await there.getByRole("button", { name: "检查…", exact: true }).tap();
  const row = there.locator(".settings-studio-findings > li", { hasText: `${hero.slug} ${hero.version}` });
  await row.waitFor();
  await fitsPhone(there);
  shell(await row.locator("code").innerText(), "/");
  await there.getByRole("button", { name: "再检查一次", exact: true }).tap();
  await row.waitFor({ state: "detached" });
  await there.locator(".settings-studio-findings > li", { hasText: /\/lost\u2069 了，请说明它现在在哪里。已经不要了的，不用管。/ }).waitFor();
  assert.equal(await there.locator(".settings-studio-findings > li").count(), 1);
  await there.getByRole("button", { name: "关闭", exact: true }).tap();
  await there.waitFor({ state: "detached" });
  await small.locator(".settings-studio-backup").getByRole("button", { name: "检查…", exact: true }).waitFor();
  await fitsPhone(small.locator(".settings-studio-backup"));
  assert.deepEqual(errors, []);
  await context.close();
}
