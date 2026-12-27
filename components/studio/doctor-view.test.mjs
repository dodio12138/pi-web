// What the settings say of the look at the whole Studio (M6-ADR-0080): each finding has its words, its names and one thing to do, and one in order says so in a line.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { createJiti } from "jiti";
import { FINDINGS } from "../../packages/studio-core/src/doctor/index.ts";
import { FOUND } from "../../packages/studio-core/scripts/studio-cli.mjs";

const jiti = createJiti(import.meta.url, { jsx: { runtime: "automatic" }, tsconfigPaths: true });
const React = await jiti.import("react");
const { renderToStaticMarkup } = await jiti.import("react-dom/server");
const { I18nProvider } = await jiti.import("@/hooks/useI18n");
const { DoctorOutcome } = await jiti.import("./StudioDoctor.tsx");
const { WORDS, shownFinding } = await jiti.import("./doctor-view.ts");
const { enMessages } = await jiti.import("@/lib/i18n/messages/en.ts");
const say = (key, params = {}) => (enMessages[key] ?? assert.fail(key)).replace(/\{(\w+)\}/g, (_, name) => params[name]);
const plain = (text) => text.replace(/[\u2068\u2069]/g, "");
const found = (rule, more) => ({ rule, severity: FINDINGS[rule], name: null, commands: [], ...more });
const html = (job) => renderToStaticMarkup(React.createElement(I18nProvider, null, React.createElement(DoctorOutcome, { job: { id: "j", state: "done", part: 1, ...job }, onAsk() {} })));

test("ST-602: every kind of finding has its words, on the page as on the command line, and in both what is to be done", () => {
  const rules = Object.keys(FINDINGS);
  assert.deepEqual(Object.keys(FOUND).sort(), [...rules].sort());
  // What harms nothing, and the solver that is not built, which the settings say already, never come to the page.
  assert.deepEqual(Object.keys(WORDS).sort(), rules.filter((rule) => FINDINGS[rule] !== "note" && rule !== "solver.missing").sort());
  for (const rule of rules) for (const commands of [[], [["studio", "x"]], [["studio", "x"], ["studio", "y"]]]) {
    const one = found(rule, { name: "NAME", what: "tasks", count: 3, sizeBytes: 5, commands });
    assert.doesNotMatch(FOUND[rule](one), /undefined|\[object/);
    if (!WORDS[rule]) continue;
    const { text } = shownFinding({ ...one, commands: commands.map((words) => words.join(" ")) }, say);
    assert.ok(text.length > 10 && !/undefined|\{/.test(text), `${rule}: ${text}`);
  }
});

test("ST-602: a finding names what it is about, and gives one command, or the button that stands there", () => {
  const { text, isBroken, commands } = shownFinding(found("release.content", { name: "hero 1.0.0", commands: ["studio restore /b --content"] }), say);
  assert.deepEqual([plain(text), isBroken, commands], ["Files of hero 1.0.0 are missing or damaged. The same files put it right. If nobody has them, revoke this version.", true, ["studio restore /b --content"]]);
  assert.ok(text.includes("\u2068hero 1.0.0\u2069"), "a name has a direction of its own");
  const lost = shownFinding(found("records.damaged", { what: "projects", commands: ["mkdir a", "studio backup --to a", "studio restore a --to b --partly --apply"] }), say);
  assert.deepEqual([lost.text, lost.commands], ["Damaged and cannot be repaired: The list of projects. Back up below, then restore the rest from that backup into a new folder.", []]);
  assert.equal(shownFinding(found("project.files", { name: "Game", count: 2 }), say).isBroken, false);
});

test("ST-602: the outcome: a line when nothing is damaged, or a list with commands to take along", () => {
  const sound = html({ answer: { findings: [], count: 0 } });
  assert.match(sound, /Nothing is damaged\./);
  assert.equal(sound.match(/<button/g).length, 1);
  const list = html({ answer: { findings: [found("index.damaged", { commands: ["npm --prefix /p run --silent studio -- registry rebuild"] })], count: 53 } });
  assert.match(list, /role="img" aria-label="Needs a look"/);
  assert.match(list, /<code dir="ltr">npm --prefix \/p run/);
  assert.match(list, /and 52 more/);
  assert.match(html({ state: "failed", error: { code: "SOURCE_UNAVAILABLE", message: "", details: { reason: "storageFull" } } }), /role="alert".*The disk is full/);
});

test("ST-602: the browser gets no code of the engine", async () => {
  for (const name of ["StudioDoctor.tsx", "doctor-view.ts"]) {
    const imports = [...(await readFile(new URL(name, import.meta.url), "utf8")).matchAll(/^import (type )?.* from "([^"]+)"/gm)];
    assert.ok(imports.every(([, isType, from]) => isType || !/studio-core|lib\/studio-/.test(from)));
  }
});
