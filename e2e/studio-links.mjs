// Chats and tasks that know each other (M5-ADR-0074), in the folder where
// studio-tasks.mjs has had two tasks done, with the same model on 127.0.0.1. A
// part of studio.mjs.
import assert from "node:assert/strict";
import { openStudioOnPhone, selectPassage } from "./studio-fixtures.mjs";

export const PASSAGES = ["Paint the harbour wall red.", "Then hang three lamps on it."];
const [WALL, LAMPS] = PASSAGES;

export async function linksPath({ page, base, tabTo, browser }) {
  const panelOf = (at) => {
    const panel = at.locator(".studio-panel");
    return { panel, button: (name) => panel.getByRole("button", { name, exact: typeof name === "string" }), said: (text) => panel.getByText(text).filter({ visible: true }).first().waitFor(), task: (title) => panel.locator(".studio-list button", { hasText: title }).filter({ visible: true }) };
  };
  const { panel, button, said, task } = panelOf(page);
  const press = async (locator, key = "Enter") => { await locator.waitFor(); await tabTo(locator); await page.keyboard.press(key); };
  const objective = panel.locator('[data-field="objective"]');
  const isSession = (id) => page.waitForURL((url) => url.searchParams.get("session") === id);
  const bar = page.locator("[data-studio-run-task]");
  const composer = page.locator(".chat-content textarea").filter({ visible: true });

  // A passage becomes a draft, and another passage another one: neither takes the other's place, nor does a reload.
  await page.context().addInitScript(() => localStorage.setItem("pi-quote-selection-enabled", "true"));
  await page.goto(`${base}/?session=talk`);
  const offered = page.getByRole("toolbar", { name: "Selected text actions" }).getByRole("button", { name: "New task" });
  await selectPassage(page, WALL);
  await offered.click();
  await page.waitForFunction(() => document.activeElement?.matches('[data-field="objective"]'));
  assert.equal(await objective.inputValue(), WALL);
  await page.keyboard.press("ControlOrMeta+End");
  await page.keyboard.type(" Twice.");
  await selectPassage(page, LAMPS);
  await offered.click();
  await page.waitForFunction((text) => document.querySelector('.studio-panel [data-field="objective"]')?.value === text, LAMPS);
  await page.reload();
  await page.waitForFunction((text) => document.querySelector('.studio-panel [data-field="objective"]')?.value === text, LAMPS);
  await press(button("Back"));
  await task(LAMPS).waitFor();
  await press(task(`${WALL} Twice.`));
  assert.equal(await objective.inputValue(), `${WALL} Twice.`);

  // What comes first is chosen from the tasks that there are. One that is accepted holds nothing up.
  const first = button("A task that comes first");
  const choose = async (title) => { await press(first); const item = page.getByRole("menuitem").filter({ hasText: title }); await item.waitFor(); await tabToItem(item); await page.keyboard.press("Enter"); await item.waitFor({ state: "detached" }); };
  const tabToItem = async (item) => { for (let presses = 0; presses < 20 && !await item.evaluate((element) => element === document.activeElement); presses += 1) await page.keyboard.press("ArrowDown"); };
  await press(button("Something you judge"));
  await page.keyboard.type("It is red");
  await choose("Add a greeting");
  await button("Begin…").waitFor();
  await press(button("Save"));
  await said("Ready to begin");
  await press(button("Back"));
  await press(task(LAMPS));
  await press(button("Something you judge"));
  await page.keyboard.type("They hang straight");
  await button("Begin…").waitFor();
  await choose(WALL);
  await button("Begin…").waitFor({ state: "detached" });
  await press(button("Save"));
  await said("Waits for these");
  assert.equal(await button("Begin…").count(), 0, "it does not look as if it could begin");
  // There, and in a circle back: refused, with nothing lost.
  await press(panel.locator(".studio-first").getByRole("button", { name: WALL }));
  await said("Ready to begin");
  await press(button("More actions"));
  await page.getByRole("menuitem", { name: "Edit" }).waitFor();
  await page.keyboard.press("Enter");
  await objective.waitFor();
  await choose(LAMPS);
  await press(button("Save"));
  await said(`“${LAMPS}” waits for this one already.`);
  await press(button(`Remove: ${LAMPS}`));
  await press(button("Save"));
  // The form has the same button; this one is the page's.
  await said("Ready to begin");

  // Done by Pi, whose chat opens beside the task, to be read and nothing else.
  await press(button("Begin…"));
  await press(button("Begin").and(page.locator('[aria-disabled="false"]')));
  await said("Yours to judge: It is red");
  const chat = panel.locator(".studio-chats").getByRole("link", { name: "Pi's chat" });
  await press(chat);
  await bar.waitFor();
  const run = new URL(page.url()).searchParams.get("session");
  assert.notEqual(run, "talk");
  await page.locator(".chat-transcript").getByText("done", { exact: true }).first().waitFor();
  assert.equal(await composer.count(), 0);
  assert.match(await bar.innerText(), /harbour wall/);
  const status = (path, method, body) => page.evaluate(([to, how, what]) => fetch(to, { method: how, headers: { "Content-Type": "application/json" }, ...(what ? { body: JSON.stringify(what) } : {}) }).then((response) => response.status), [path, method, body]);
  assert.equal(await status(`/api/agent/${run}`, "POST", { type: "prompt", message: "go on" }), 409);
  await said("Yours to judge: It is red");
  // Also when somebody comes to it by its address, and Studio is not open: one press leads to the task.
  await page.reload();
  await bar.waitFor();
  const studio = page.locator("[data-studio-button]").filter({ visible: true });
  // The tab was open, so it comes back; the button closes it.
  await panel.waitFor();
  await studio.click();
  await panel.waitFor({ state: "detached" });
  await press(bar);
  await said("Yours to judge: It is red");
  assert.equal(new URL(page.url()).searchParams.get("session"), run, "the chat stays");

  // Where it is from is another thing, at another place, and an ordinary chat.
  await press(button("What was agreed"));
  await press(panel.getByRole("link", { name: "A passage of a chat" }));
  await isSession("talk");
  await composer.waitFor();
  assert.equal(await bar.count(), 0);
  await page.waitForFunction((text) => [...document.querySelectorAll(".chat-transcript p")].some((one) => { const { top, bottom } = one.getBoundingClientRect(); return one.textContent === text && top >= 0 && bottom <= window.innerHeight; }), WALL);

  // Accepted: what waited for it can begin, without anybody saying so.
  await press(panel.getByRole("button", { name: "It does", exact: true }));
  await press(button("Accept").and(page.locator('[aria-disabled="false"]')));
  await said("Fits into main");
  await press(button("Back"));
  await panel.locator(".studio-task", { hasText: LAMPS }).getByText("Ready to begin").waitFor();

  // The same on a phone, in the pixel skin and in Chinese, by touch.
  const context = await browser.newContext({ viewport: { width: 360, height: 740 }, locale: "zh-CN", hasTouch: true, isMobile: true, reducedMotion: "reduce" });
  await context.addInitScript(() => { localStorage.setItem("pi-skin", "pixel"); localStorage.setItem("pi-theme", "starward"); localStorage.setItem("pi-quote-selection-enabled", "true"); });
  const phone = await context.newPage();
  phone.setDefaultTimeout(60_000);
  const errors = [];
  phone.on("pageerror", (error) => errors.push(error.message));
  const small = panelOf(phone);
  const fits = async (root) => {
    const wide = await root.evaluate((element) => [...element.querySelectorAll("*")].filter((one) => one.getClientRects().length > 0 && one.getBoundingClientRect().right > window.innerWidth + 1).map((one) => String(one.className)));
    assert.deepEqual(wide, [], "nothing reaches out of the screen");
    const low = await root.locator("button:visible, a:visible").evaluateAll((all) => all.filter((one) => one.getBoundingClientRect().height < 41).map((one) => one.textContent || one.ariaLabel));
    assert.deepEqual(low, [], "everything to press is for a finger");
  };
  await phone.goto(`${base}/?session=talk`);
  await openStudioOnPhone(phone);
  await small.panel.locator(".studio-segments button").nth(3).tap();
  await small.task(LAMPS).tap();
  await small.said("可以开始");
  await fits(small.panel);
  await small.panel.locator(".studio-first").getByRole("button", { name: WALL }).tap();
  await small.panel.locator(".studio-chats").getByRole("link", { name: "Pi 的对话" }).tap();
  const phoneBar = phone.locator("[data-studio-run-task]");
  await phoneBar.waitFor();
  await phone.locator("#file-panel.right-panel-closed").waitFor({ state: "attached" });
  await fits(phone.locator(".studio-run-bar"));
  await phoneBar.tap();
  await small.said("已接受");
  await phone.goto(`${base}/?session=talk`);
  await phone.locator("#file-panel.right-panel-open").waitFor();
  await phone.getByRole("button", { name: "隐藏文件面板" }).filter({ visible: true }).last().tap();
  await phone.locator(".chat-transcript p").filter({ hasText: LAMPS }).first().waitFor();
  await selectPassage(phone, LAMPS, { isTouch: true });
  await phone.getByRole("toolbar").getByRole("button", { name: "新任务" }).tap();
  await small.panel.locator('[data-field="objective"]').waitFor();
  assert.equal(await small.panel.locator('[data-field="objective"]').inputValue(), LAMPS);
  await fits(small.panel);
  assert.deepEqual(errors, []);
  await context.close();

  // A chat that is deleted is spoken of as that, and leads nowhere.
  assert.equal(await status(`/api/sessions/${run}`, "DELETE"), 200);
  await page.reload();
  const ended = button(/^Finished/);
  await ended.waitFor();
  if (await ended.getAttribute("aria-expanded") === "false") await ended.click();
  await panel.locator(".studio-task", { hasText: "harbour wall" }).filter({ visible: true }).click();
  await said("Pi's chat: not there any more");
  assert.equal(await panel.locator(".studio-chats a").count(), 0);
}
