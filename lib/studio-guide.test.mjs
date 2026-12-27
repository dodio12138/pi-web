// ST-604: the guide for the person (docs/studio.md), and the page about going back, stay true: each name of a button or sentence is on the page, and each command is one.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createJiti } from "jiti";
import { partsOf } from "../packages/studio-core/scripts/command-line.mjs";
import { createId } from "../packages/studio-core/src/index.ts";
import { COMMANDS, read as readCommand } from "../packages/studio-core/scripts/studio-cli.mjs";

const { zhCNLocale } = await createJiti(import.meta.url, { tsconfigPaths: true }).import("@/lib/i18n/messages/zh-CN.ts");
const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const DIGEST = `sha256:${"0".repeat(64)}`;
const [GUIDE, BACK] = ["docs/studio.md", "docs/architecture/m6/going-back.md"];
const ENGINE = "packages/studio-core/README.md";

/** The texts of Studio, and the few of Pi Web's own that lead there or that a chat has. */
const KEYS = /^(studio\.|settings\.(studio|backup|doctor))/;
const OTHERS = ["common.settings", "settings.general", "settings.quoteSelection", "chat.quoteSelection", "i18n.reloadSession", "sidebar.moreActions"];
const texts = Object.entries(zhCNLocale.messages).filter(([key]) => KEYS.test(key) || OTHERS.includes(key)).map(([, text]) => text);
/** With something in the place of each `{name}`, but only where enough is left to be known by. */
const patterns = texts.filter((text) => text.includes("{") && /[\u4e00-\u9fff]{2}/.test(text.replace(/\{\w+\}/g, ""))).map((text) => new RegExp(`^${text.split(/\{\w+\}/).map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(".+")}$`));
const isOnPage = (name) => texts.includes(name) || patterns.some((pattern) => pattern.test(name));
const STANDS = { ...Object.fromEntries(Object.entries({ 项目: "project", 库: "library", 资源: "resource", 任务: "task", 尝试: "attempt", 操作: "operation", 来源: "source", 工作流: "workflow", 会话: "session" }).map(([name, kind]) => [name, createId(kind)])), 看到的版本: "2", 摘要: DIGEST, 计划的摘要: DIGEST };
const namesIn = (text) => [...text.matchAll(/「([^」]*)」/g)].map(([, name]) => name);

for (const [path, least] of [[GUIDE, 80], [BACK, 5], [ENGINE, null]]) {
  if (least !== null) test(`ST-604: ${path} names buttons and sentences as they stand on the page`, () => {
    const names = namesIn(read(path)).filter((name) => name !== "");
    assert.ok(names.length >= least, `${names.length} names`);
    assert.deepEqual([...new Set(names)].filter((name) => !isOnPage(name)), []);
  });

  test(`ST-604: ${path} shows commands as they are written`, () => {
    const text = read(path);
    const lines = [...text.matchAll(/^ *npm run --silent studio -- (.+?)(?: +#.*)?$/gm)].map(([, line]) => line);
    assert.ok(lines.length >= 3);
    for (const line of lines) {
      // A name in <> stands for one word, or for an ID when it is called one. "…": the one before may come again.
      const { problem } = readCommand(line.replaceAll("…", "").replace(/<[^>]+>/g, (name) => STANDS[name.slice(1, -1).split(" ")[0]] ?? "x").split(/ +/));
      assert.equal(problem, undefined, line);
    }
    // And those that are only named, in the middle of a sentence.
    const groups = new Set(Object.keys(COMMANDS).map((name) => name.split(" ")[0]));
    for (const [, named] of text.matchAll(/`([a-z]+ [a-z-]+)`/g)) if (groups.has(named.split(" ")[0])) assert.ok(Object.hasOwn(COMMANDS, named), named);
    for (const [, option] of text.matchAll(/`--([a-z-]+)`/g)) assert.ok(option === "help" || Object.values(COMMANDS).some((command) => partsOf(command).some((part) => part.option === option)), option);
  });
}

test("ST-604: the guide is one page, in the order in which somebody needs it", () => {
  const text = read(GUIDE);
  assert.ok(text.split("\n").length <= 150);
  assert.deepEqual([...text.matchAll(/^## (.+)$/gm)].map(([, title]) => title), ["打开它", "第一个小时", "对话", "任务", "成套地用", "备份和恢复", "出了问题", "它不会做的"]);
});

test("ST-604: the browser test goes through the first hour by the names of the guide, in its order", () => {
  const text = read(GUIDE);
  const names = [...read("e2e/studio-guide.mjs").matchAll(/named\("([^"]+)"\)/g)].map(([, name]) => name);
  assert.ok(names.length >= 25);
  const end = text.indexOf("\n## 对话\n");
  let at = text.indexOf("\n## 打开它\n");
  for (const name of names) {
    at = text.indexOf(`「${name}」`, at + 1);
    assert.ok(at > 0 && at < end, `named next: ${name}`);
  }
  // Each step of the first hour is done there, but for what the guide only mentions.
  const steps = text.slice(text.indexOf("\n## 打开它\n"), end).split("\n").filter((line) => /^\d\. /.test(line)).flatMap(namesIn);
  assert.deepEqual([...new Set(steps)].filter((name) => !names.includes(name)), ["Studio", "对话", "任务", "重新加载会话"]);
});
