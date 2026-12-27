// The whole Studio backed up, put back and used, from the settings (M6-ADR-0077):
// by keyboard with a reload in the middle, and on a phone with Studio switched
// off, as somebody does who has lost it. A part of studio.mjs.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fitsPhone, pickFolder } from "./studio-fixtures.mjs";

export async function backupPath({ page, base, place, studioRoot, tabTo, browser }) {
  const [stick, rescued, shelf] = ["stick", "rescued", "shelf"].map((name) => join(place, name));
  for (const folder of [stick, rescued, shelf]) mkdirSync(folder);
  writeFileSync(join(shelf, "mine.txt"), "mine");
  const settings = (body) => fetch(`${base}/api/studio/settings`, { method: "PUT", headers: { "Content-Type": "application/json", origin: base }, body: JSON.stringify(body) }).then((response) => response.json());
  const dialog = page.getByRole("dialog", { name: "Settings", exact: true });
  const own = dialog.locator(".settings-studio-backup");
  const button = (name) => own.getByRole("button", { name, exact: true });
  const press = async (locator) => { await locator.waitFor(); await tabTo(locator); await page.keyboard.press("Enter"); };
  const openSettings = async () => { await page.getByRole("button", { name: "Settings", exact: true }).first().click(); await own.waitFor(); };
  const picker = page.locator(".directory-picker-panel");
  /** In the picker by keyboard: the field has the focus, and what is typed there is taken. */
  const pick = async (folder) => {
    await page.waitForFunction(() => document.activeElement?.matches("input.directory-picker-path"));
    const select = picker.getByRole("button", { name: "Select this folder", exact: true, disabled: false });
    await select.waitFor();
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.type(folder);
    await press(select);
    await picker.waitFor({ state: "detached" });
  };

  await page.goto(`${base}/?session=game`);
  await openSettings();
  await own.getByText("Not backed up yet", { exact: true }).waitFor();
  // Escape closes the picker and nothing else.
  await press(button("Back up…"));
  await picker.waitFor();
  await page.keyboard.press("Escape");
  await picker.waitFor({ state: "detached" });
  // Into the Studio itself it does not go, and that is said.
  await press(button("Back up…"));
  await pick(studioRoot);
  await own.getByText("Choose a folder outside of Studio and of its backups.").waitFor();
  await press(button("Close"));
  await press(button("Back up…"));
  await pick(stick);
  // Whatever becomes of the page, it goes on, and the next one sees how it ended.
  await page.reload();
  await openSettings();
  await own.getByText(/^Last backup:/).waitFor();
  assert.equal(await own.getByRole("progressbar").count(), 0);
  const [made, ...more] = readdirSync(stick);
  assert.deepEqual(more, []);
  assert.deepEqual(readdirSync(join(stick, made)).sort(), ["backup-2.jsonl", "backup.jsonl", "content-0001.bin"]);
  assert.equal(await own.locator(".settings-studio-place").innerText(), join(stick, made));

  // Looked at first, then into an empty folder, and used by one more press.
  await press(button("Restore…"));
  await pick(stick);
  await own.getByText("What you deleted or revoked since then stays so.").waitFor();
  assert.match(await own.locator(".settings-studio-which").innerText(), /^Synthetic/);
  await page.waitForFunction(() => document.activeElement?.textContent === "Restore to…");
  assert.deepEqual(readdirSync(rescued), []);
  await page.keyboard.press("Enter");
  await pick(rescued);
  await own.getByText("Use only one of the two from now on").waitFor();
  assert.ok(existsSync(join(rescued, "studio.yaml")));
  await page.waitForFunction(() => document.activeElement?.textContent === "Use this Studio");
  await page.keyboard.press("Enter");
  await dialog.locator(".settings-workspace-path", { hasText: rescued }).waitFor();
  await button("Restore…").waitFor();
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "detached" });
  const panel = page.locator(".studio-panel");
  if (!await panel.isVisible()) await page.locator("[data-studio-button]").filter({ visible: true }).first().click();
  await panel.locator(".studio-segments button").nth(1).click();
  await panel.getByText("Hero pack", { exact: true }).filter({ visible: true }).first().waitFor();

  // The computer is new, and Studio was never switched on: by touch, in the pixel skin and in Chinese.
  await settings({ enabled: false });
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
  const there = small.locator(".settings-studio-backup");
  await there.getByRole("button", { name: "恢复…", exact: true }).tap();
  assert.equal(await there.getByRole("button", { name: "备份…", exact: true }).count(), 0, "nothing is there to back up");
  await pickFolder(phone, stick);
  await there.getByRole("button", { name: "恢复到…", exact: true }).waitFor();
  await fitsPhone(there);
  await there.getByRole("button", { name: "恢复到…", exact: true }).tap();
  // There is something in this one already, so it gets a folder of its own there.
  await pickFolder(phone, shelf);
  await there.getByText("已恢复到").waitFor();
  assert.equal(await there.locator(".settings-studio-place").innerText(), join(shelf, "Synthetic"));
  assert.equal(readFileSync(join(shelf, "mine.txt"), "utf8"), "mine");
  await fitsPhone(there);
  await there.getByRole("button", { name: "使用这个 Studio", exact: true }).tap();
  await small.locator('[role="switch"][aria-label="使用 Studio"][aria-checked="true"]').waitFor();
  await there.getByText(/^上次备份：/).waitFor();
  assert.deepEqual(errors, []);
  await context.close();
  await settings({ enabled: true, studioRoot });
}
