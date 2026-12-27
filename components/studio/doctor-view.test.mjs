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
const { DoctorOutcome, StudioDoctor } = await jiti.import("./StudioDoctor.tsx");
const { StudioBackup } = await jiti.import("./StudioBackup.tsx");
const { WORDS, shownFinding } = await jiti.import("./doctor-view.ts");
const { enMessages } = await jiti.import("@/lib/i18n/messages/en.ts");
const say = (key, params = {}) => (enMessages[key] ?? assert.fail(key)).replace(/\{(\w+)\}/g, (_, name) => params[name]);
const plain = (text) => text.replace(/[\u2068\u2069]/g, "");
const found = (rule, more) => ({ rule, severity: FINDINGS[rule], name: null, commands: [], ...more });
const html = (job) => renderToStaticMarkup(React.createElement(I18nProvider, null, React.createElement(DoctorOutcome, { job: { id: "j", state: "done", part: 1, ...job }, onAsk() {} })));

test("ST-602: every kind of finding has its words, on the page as on the command line, and in both what is to be done", () => {
  const rules = Object.keys(FINDINGS);
  assert.deepEqual(Object.keys(FOUND).sort(), [...rules].sort());
  // What harms nothing, unless there is nothing at all, and the solver that is not built, which the settings say already, never come to the page.
  assert.deepEqual(Object.keys(WORDS).sort(), rules.filter((rule) => (FINDINGS[rule] !== "note" || rule === "studio.empty") && rule !== "solver.missing").sort());
  for (const rule of rules) for (const commands of [[], [["studio", "x"]], [["studio", "x"], ["studio", "y"]]]) {
    const one = found(rule, { name: "NAME", what: "tasks", count: 3, sizeBytes: 5, names: ["NAME"], commands });
    assert.doesNotMatch(FOUND[rule](one), /undefined|\[object/);
    if (!WORDS[rule]) continue;
    const { text } = shownFinding({ ...one, commands: commands.map((words) => words.join(" ")) }, say);
    assert.ok(text.length > 10 && !/undefined|\{/.test(text), `${rule}: ${text}`);
  }
});

test("ST-602: a finding names what it is about, and gives one command, or the button that stands there", () => {
  const { text, isBroken, commands } = shownFinding(found("release.content", { name: "hero 1.0.0", commands: ["studio restore /b --lost"] }), say);
  assert.deepEqual([plain(text), isBroken, commands], ["Files of hero 1.0.0 are missing or damaged. The same files put it right. If nobody has them, revoke this version.", true, ["studio restore /b --lost"]]);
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

test("ST-602: lost records are said with their names, a mistake with its place, and one way out for several only once", () => {
  const back = ["studio restore /b --lost --studio /s --apply"];
  const text = (rule, more) => plain(shownFinding(found(rule, more), say).text);
  assert.equal(text("release.lost", { names: ["a 1.0.0", "b 1.0.0"], count: 5, commands: back }), "Every record of these is gone: a 1.0.0, b 1.0.0…. The last backup still has them.");
  assert.match(text("release.lost", { names: ["a 1.0.0"], count: 1, commands: ["studio resource publish x"] }), /Publish them again/);
  assert.match(text("project.damaged", { name: "Game", at: { line: 3, column: 7 }, commands: ["cp a b", "git checkout"] }), /mistake at 3:7/);
  assert.match(text("project.lock", { name: "Game", isAfter: true }), /First what stands above/);
  const nothing = shownFinding(found("studio.empty"), say);
  assert.deepEqual([nothing.isBroken, nothing.isQuiet], [false, true]);
});

test("ST-602, D: the check is always offered, in one place only: beside the backups, or with the warning", () => {
  const show = (doctor) => renderToStaticMarkup(React.createElement(I18nProvider, null, React.createElement(StudioDoctor, { isBroken: false, doctor: { view: { job: null, isDoubtful: false, isEmpty: false }, error: null, ask() {}, isGoing: false, isDamaged: false, ...doctor } })));
  const row = (onCheck) => renderToStaticMarkup(React.createElement(I18nProvider, null, React.createElement(StudioBackup, { studioRoot: "/s", enabled: true, hasStudio: true, onUse() {}, onCheck })));
  assert.equal(show({}), "");
  assert.match(row(() => {}), /Restore…<\/button><button[^>]*>Check…</);
  assert.doesNotMatch(row(undefined), /Check…/);
  assert.match(show({ isDamaged: true }), /is damaged.*Check…/);
  const refused = show({ error: { cause: { code: "SOURCE_UNAVAILABLE", message: "", details: { reason: "storageFull" } }, isAsked: true } });
  assert.match(refused, /role="alert".*The disk is full/);
  assert.doesNotMatch(refused, /is damaged|<button/);
  assert.match(show({ view: { job: null, isDoubtful: false, isEmpty: true } }), /^<p class="settings-general-description settings-studio-empty">There is nothing/);
});

test("ST-602: the browser gets no code of the engine", async () => {
  for (const name of ["StudioDoctor.tsx", "doctor-view.ts"]) {
    const imports = [...(await readFile(new URL(name, import.meta.url), "utf8")).matchAll(/^import (type )?.* from "([^"]+)"/gm)];
    assert.ok(imports.every(([, isType, from]) => isType || !/studio-core|lib\/studio-/.test(from)));
  }
});
