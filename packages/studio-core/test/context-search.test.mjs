// ST-303, C02, C08: searching the session files and the notes, by the rules of M0-ADR-0012 and for whoever may read.
import assert from "node:assert/strict";
import { appendFileSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { entry, reply, text as fileText, user } from "../../studio-adapter-pi/test/support/sessions.mjs";
import { createId, readSourceSpan, textBlockBytes } from "../src/index.ts";
import { MAX_HITS, addNote, readEntryText, readGraph, readRecorded, readSpanText, removeSession, reviseNote, searchSessions } from "../src/context/index.ts";
import { containsSymbols, indexText, textFinder } from "../src/storage/index.ts";
import { assertCode, assertCodeAsync, fixtureJson } from "./helpers.mjs";
import { studio } from "./support/cli.mjs";
import { contextSetting, head } from "./support/contexts.mjs";
import { randomSession } from "./support/nodes.mjs";
import { SEED, seededRandom } from "./support/random.mjs";

/** What the finder's places say in the text. */
const found = (query, text) => textFinder(query)?.(text)?.map((places) => places.map(({ start, end }) => text.slice(start, end))) ?? null;

test("ST-303, M0-DB02: the finder agrees with the expected results of the search corpus, without a false hit for symbols", () => {
  const corpus = fixtureJson("sqlite/search-corpus.json");
  const symbols = fixtureJson("sqlite/search-symbols.json");
  const search = ({ documents }, query) => documents.filter(({ title, body }) => textFinder(query)?.(`${title}\n${body}`)).map(({ docId }) => docId);
  const wrong = [];
  // Those with FTS signs around a word are for an index, which ignores them. Here a symbol is meant as typed.
  for (const { group, query, expected } of corpus.queries) if (group !== "syntax" && search(corpus, query).join() !== [...expected].sort().join()) wrong.push(query);
  assert.deepEqual(wrong, ["user", "game"], "the gap that M0-ADR-0012 names: a word within an identifier");
  for (const { query, expected } of symbols.queries) assert.deepEqual(search(symbols, query), expected, query);
});

test("ST-303: places are those of the original text, whatever case and width do to its length", () => {
  const cases = [
    ["ai 行为", "全角 ＡＩ，行为树", [["ＡＩ"], ["行为"]]], ["Vulkan渲染", "用 VULKAN — 渲染 vulkan渲染 vulkans渲染", [["VULKAN — 渲染", "vulkan渲染"]]], ["が", "ｶﾞ か\u3099 が", [["か\u3099", "が"]]], ["ガ", "x ｶﾞ", [["ｶﾞ"]]],
    ["café", "cafe\u0301 Café cafe", [["cafe\u0301", "Café"]]], ["kg", "5㎏ 5 ㎏", [["㎏"]]], ["c++", "C++ 与 c+ + 与 Ｃ＋＋ 与 objc++", [["C++", "Ｃ＋＋"]]], ["οδος", "ΟΔΟΣ", [["ΟΔΟΣ"]]], ["scan", "scanner Scan scan2", [["Scan"]]],
    // Letters that become one only without width: no place within the line can be told, so it is the whole line.
    ["가 하", "甲\nx ㄱㅏ y 하\n乙", [["x ㄱㅏ y 하"], ["x ㄱㅏ y 하"]]],
    ["𠮷", "吉 𠮷野家", [["𠮷"]]], ["i̇stanbul", "İstanbul", [["İstanbul"]]], ["한국", "한국", [["한국"]]], ["a a", "a", [["a"]]], ["->", "x->y -> z", [["->", "->"]]], ["甲乙", "甲\n乙", null], ["甲 乙", "甲\n乙", [["甲"], ["乙"]]],
  ];
  for (const [query, text, expected] of cases) assert.deepEqual(found(query, text), expected, query);
  for (const nothing of ["", "  ", "\n\u3000"]) assert.equal(textFinder(nothing), null);
  assertCode(() => textFinder("长".repeat(513)), "INVALID_SCHEMA", "search.queryTooLong");
});

test("ST-303: on random texts the finder finds what an index and a check of the symbols would, and nothing else", (t) => {
  t.diagnostic(`seed ${SEED}`);
  const { below, pick } = seededRandom();
  const parts = [..."天地人𠮷々かー한", "a", "B", "ab", "1", "Ａ", "é", "e\u0301", "ﬁ", "+", "-", ".", " ", " ", "，", "🦀", "ß", "\u0301"];
  const make = (length) => Array.from({ length }, () => pick(parts)).join("");
  const plain = (value) => value.normalize("NFKC").toLowerCase();
  const isLatin = (char) => char !== undefined && /[\p{L}\p{N}]/u.test(char) && !/[\p{scx=Han}\p{scx=Hiragana}\p{scx=Katakana}\p{scx=Hangul}]/u.test(char);
  /** As typed, and not in the middle of a longer word. */
  const stands = (word, text) => {
    const [chars, wanted] = [[...plain(text)], [...plain(word)]];
    return chars.some((_, at) => wanted.every((char, index) => chars[at + index] === char) && !(isLatin(wanted[0]) && isLatin(chars[at - 1])) && !(isLatin(wanted.at(-1)) && isLatin(chars[at + wanted.length])));
  };
  let hits = 0;
  for (let round = 0; round < 5000; round += 1) {
    const text = make(below(16));
    const at = below(text.length + 1);
    const query = below(2) ? make(1 + below(4)) : text.slice(at, at + 1 + below(5)).toWellFormed();
    const words = query.normalize("NFKC").split(/\s+/u).filter(Boolean);
    const expected = words.length > 0 && words.every((word) => (/[^\p{L}\p{N}]/u.test(word) ? containsSymbols(word, [text]) && stands(word, text) : ` ${indexText(text)} `.includes(` ${indexText(word)} `)));
    const places = found(query, text);
    assert.equal(places !== null, expected, JSON.stringify([text, query]));
    if (!places) continue;
    hits += 1;
    for (const all of places) for (const place of all) assert.ok([...new Set(words)].some((word) => plain(place).replace(/[^\p{L}\p{N}]/gu, "").includes(plain(word).replace(/[^\p{L}\p{N}]/gu, ""))), JSON.stringify([text, query, place]));
  }
  assert.ok(hits > 1000);
});

test("ST-303, C02: every text that has all the words is found once in its smallest node, page by page", { timeout: 60_000 }, async (t) => {
  const random = seededRandom();
  const { studioRoot, at, projects, file, assign, record } = await contextSetting(t, ["a"]);
  const mine = { ...at, projectId: projects.a };
  const texts = [];
  const sessions = [];
  for (let index = 0; index < 4; index += 1) {
    const { lines } = randomSession(random, 20);
    const { sessionId } = await assign(file(lines, `r${index}.jsonl`), "a");
    await record(sessionId);
    const { branches, events } = await readRecorded({ ...mine, sessionId });
    const graphs = new Map(await Promise.all(branches.map(async ({ branchId }) => [branchId, await readGraph({ ...mine, sessionId, branchId })])));
    const seen = new Map(await Promise.all(branches.map(async ({ branchId }) => [branchId, new Set((await readRecorded({ ...mine, sessionId, branchId })).events.map(({ hostEventId }) => hostEventId))])));
    sessions.push({ sessionId, graphs, seen });
    for (const { hostEventId: entryId, branchId, seq } of events) if (seq > 0) for (const { text } of (await readEntryText({ ...mine, sessionId, entryId })).blocks) texts.push({ sessionId, branchId, entryId, text });
  }
  const pages = async (options, limit) => {
    const hits = [];
    let cursor;
    do {
      const result = await searchSessions({ ...mine, ...options, limit, cursor });
      assert.ok(result.hits.length <= limit);
      hits.push(...result.hits);
      cursor = result.next ?? undefined;
    } while (cursor);
    return hits;
  };
  for (const query of ["Rust", "引擎 c++", "ECS vulkan é", "a|b", "输出", "没有"]) {
    const all = await pages({ query }, MAX_HITS);
    const matching = texts.filter(({ text }) => textFinder(query)(text));
    const keyOf = ({ sessionId, entryId }) => `${sessionId} ${entryId}`;
    assert.deepEqual([...new Set(all.map(keyOf))], matching.map(keyOf), query);
    assert.deepEqual(await pages({ query }, 5 + random.below(20)), all, "the same in small pages");
    for (const hit of all) {
      const { text, branchId } = matching.find((one) => keyOf(one) === keyOf(hit));
      assert.equal(hit.branchId, branchId);
      const { nodes, edges } = sessions.find(({ sessionId }) => sessionId === hit.sessionId).graphs.get(branchId);
      const node = nodes.find(({ nodeId }) => nodeId === hit.nodeId);
      const quoteOf = ({ span }) => readSourceSpan(span, textBlockBytes(text));
      assert.ok(textFinder(query)(quoteOf(node)), "all words are in it");
      const inner = edges.filter(({ type, from }) => type === "contains" && from === hit.nodeId).map(({ to }) => nodes.find(({ nodeId }) => nodeId === to)).filter(({ span }) => span !== null);
      for (const one of inner) assert.equal(textFinder(query)(quoteOf(one)), null, "and in nothing smaller");
      assert.ok(textFinder(query.split(" ")[0])(quoteOf(hit)), "the first word");
      assert.ok(hit.span.startByte >= node.span.startByte && hit.span.endByte <= node.span.endByte);
      if (random.below(8) === 0) assert.equal(await readSpanText({ ...mine, span: hit.span }), quoteOf(hit));
      assert.ok(hit.excerpt.length < 130 && !hit.excerpt.includes("\n"));
    }
    const { sessionId, seen } = random.pick(sessions);
    assert.deepEqual(await pages({ query, sessionId }, 25), all.filter((hit) => hit.sessionId === sessionId));
    for (const [branchId, entries] of seen) assert.deepEqual(await pages({ query, sessionId, branchId }, 25), all.filter((hit) => hit.sessionId === sessionId && entries.has(hit.entryId)));
  }
  // No index: what was said is in no file of the Studio.
  const root = join(studioRoot, ".studio");
  for (const name of readdirSync(root, { recursive: true })) if (statSync(join(root, name)).isFile()) assert.ok(!readFileSync(join(root, name)).includes("引擎"), name);
});

test("ST-303, C08: a cursor or a session that is taken away in between shows nothing that is not there to see", async (t) => {
  const { studioRoot, files, at, projects, file, assign, record } = await contextSetting(t);
  const ids = {};
  for (const [name, project] of [["one", "a"], ["two", "b"], ["three", "a"]]) {
    ids[name] = (await assign(file([head({ id: name }), user("u1", null, `相似 事实 ${name}`), reply("a1", "u1", "相似")], `${name}.jsonl`), project)).sessionId;
    await record(ids[name]);
    await addNote({ ...at, projectId: null, sessionId: ids[name], by: "human", on: { nodeId: `node1:${ids[name]}:a1:-:-:message` }, change: { text: `相似的批注 ${name}` }, apply: true });
  }
  const search = (options, project = "a") => searchSessions({ ...at, projectId: project && projects[project], query: "相似", ...options });
  const all = await search();
  assert.deepEqual(all.hits.map(({ sessionId, entryId, note }) => [sessionId, entryId, note !== null]), [ids.one, ids.three].flatMap((id) => [[id, "u1", false], [id, "a1", false], [id, "a1", true]]));
  assert.deepEqual((await search({}, null)).hits.length, 9);
  const { next } = await search({ limit: 2 });
  assert.deepEqual((await search({ cursor: next })).hits, all.hits.slice(2));
  // It belongs to one search of one caller.
  for (const [options, project] of [[{ query: "事实" }], [{}, "b"], [{}, null], [{ sessionId: ids.one }]]) await assertCodeAsync(search({ cursor: next, ...options }, project), "INVALID_SCHEMA", "search.cursor");
  const [digest, assignedAt, , , place] = JSON.parse(Buffer.from(next, "base64url").toString());
  const forge = (...parts) => Buffer.from(JSON.stringify(parts)).toString("base64url");
  for (const cursor of ["", "x", forge(), forge(digest, "x", ids.one, 0, ""), forge(digest, assignedAt, "two", 0, ""), forge(digest, assignedAt, ids.one, -1, ""), `${next}${next}`]) await assertCodeAsync(search({ cursor }), "INVALID_SCHEMA", "search.cursor");
  // One that names another project's session is only a place in time: that session or none is the same.
  for (const id of [ids.two, createId("session")]) assert.deepEqual((await search({ cursor: forge(digest, "2000-01-01T00:00:00.000Z", id, 0, place) })).hits, all.hits);
  for (const limit of [0, -1, 1.5, MAX_HITS + 1, "5", null]) await assertCodeAsync(search({ limit }), "INVALID_SCHEMA", "search.limit");
  await assertCodeAsync(search({ branchId: createId("branch") }), "INVALID_SCHEMA", "search.branchWithoutSession");
  await assertCodeAsync(search({ sessionId: ids.one, branchId: createId("branch") }), "NOT_FOUND_OR_DENIED");
  assert.deepEqual(await search({ query: " " }), { hits: [], next: null, unsearched: [] });

  // While its file is read, a session leaves the project. That there is more to record is not said either.
  appendFileSync(join(files, "three.jsonl"), fileText([user("u2", "a1", "更多")]));
  assert.deepEqual((await search()).unsearched, [{ sessionId: ids.three, reason: "notRecorded" }]);
  let taken = false;
  const leaving = { ...at.host, open: async (path) => {
    const opened = await at.host.open(path);
    if (path.endsWith("three.jsonl") && !taken) { taken = true; await removeSession({ studioRoot, sessionId: ids.three, apply: true }); }
    return opened;
  } };
  const left = await search({ host: leaving });
  assert.ok(taken);
  assert.deepEqual([left.hits, left.unsearched], [all.hits.slice(0, 3), []]);
  // The owner still sees its note, and that its file is not known any more.
  const owner = await search({ sessionId: ids.three }, null);
  assert.deepEqual([owner.hits.map(({ note }) => note?.state), owner.unsearched], [["proposed"], [{ sessionId: ids.three, reason: "removed" }]]);

  const stop = new AbortController();
  stop.abort(new Error("private"));
  assert.deepEqual((await assertCodeAsync(search({ signal: stop.signal }), "CANCELLED")).details, { reason: "requested" });
  const later = new AbortController();
  await assertCodeAsync(search({ signal: later.signal, host: { ...at.host, open: async (path) => { later.abort(); return at.host.open(path); } } }), "CANCELLED");
});

test("ST-303: a search goes on in turns, so that a long one can be stopped from outside", async (t) => {
  const { at, projects, file, assign, record } = await contextSetting(t, ["a"]);
  const lines = [head()];
  for (let index = 0; index < 12_000; index += 1) lines.push(user(`e${index}`, index === 0 ? null : `e${index - 1}`, "一些文字 ".repeat(200)));
  await record((await assign(file(lines), "a")).sessionId);
  // Whatever the machine's speed: it is stopped from the first turn that it gives, and without one it ends as if nobody had asked.
  const stop = new AbortController();
  let timer;
  t.after(() => clearInterval(timer));
  const opened = { ...at.host, open: async (path) => { const session = await at.host.open(path); timer = setInterval(() => stop.abort(), 1); return session; } };
  await assertCodeAsync(searchSessions({ ...at, host: opened, projectId: projects.a, query: "没有 文字", signal: stop.signal }), "CANCELLED");
});

test("ST-303: what could not be searched is said, notes are found all the same, and only as they are now", async (t) => {
  const { at, projects, file, assign, record } = await contextSetting(t, ["a"]);
  const mine = { ...at, projectId: projects.a };
  const lines = (id) => [head({ id }), user("u1", null, "找得到"), reply("a1", "u1", "- 甲\n- 乙")];
  const names = ["fine", "gone", "changed", "grown", "damaged", "unquotable", "never"];
  const ids = {};
  for (const name of names) {
    const path = file([...lines(name), ...(name === "unquotable" ? [user("u2", "a1", "找得到 \ud800")] : [])], `${name}.jsonl`);
    ids[name] = (await assign(path, "a")).sessionId;
    if (name === "never") continue;
    await record(ids[name]);
    await addNote({ ...mine, sessionId: ids[name], by: "human", on: { nodeId: `node1:${ids[name]}:u1:-:-:message` }, change: { text: "MARKEDNOTE 旧的说法" }, apply: true });
    if (name === "gone") rmSync(path);
    if (name === "changed") file([...lines(name).slice(0, 2), reply("a1", "u1", "找得到")], `${name}.jsonl`);
    if (name === "grown") appendFileSync(path, fileText([user("u3", "a1", "找得到，但还没有记录")]));
    if (name === "damaged") { appendFileSync(path, fileText([user("a1", "u1")])); await record(ids[name]); }
  }
  const { hits, unsearched } = await searchSessions({ ...mine, query: "找得到" });
  const nameOf = (id) => names.find((name) => ids[name] === id);
  assert.deepEqual(hits.map(({ sessionId, entryId }) => [nameOf(sessionId), entryId]), [["fine", "u1"], ["grown", "u1"], ["damaged", "u1"], ["unquotable", "u1"]]);
  assert.deepEqual(unsearched.map(({ sessionId, reason }) => [nameOf(sessionId), reason]), [["gone", "unavailable"], ["changed", "changed"], ["grown", "notRecorded"], ["damaged", "damaged"], ["unquotable", "unquotable"], ["never", "notRecorded"]]);
  const old = await searchSessions({ ...mine, query: "旧的说法" });
  assert.deepEqual(old.hits.map(({ sessionId, note, author }) => [nameOf(sessionId), note.state, author]), ["fine", "gone", "changed", "grown", "damaged", "unquotable"].map((name) => [name, "proposed", "human"]));
  const [{ note: { noteId }, excerpt, span }] = old.hits;
  assert.deepEqual([excerpt, await readSpanText({ ...mine, span })], ["MARKEDNOTE 旧的说法", "找得到"]);
  await reviseNote({ ...mine, noteId, by: "human", change: { text: "新的" }, apply: true });
  assert.equal((await searchSessions({ ...mine, query: "旧的说法", sessionId: ids.fine })).hits.length, 0);
});

test("ST-303: thinking, arguments and images are not searched, and the command line goes from page to page", async (t) => {
  const { studioRoot, projects, file, assign, record } = await contextSetting(t);
  const { sessionId } = await assign(file([
    head(), user("u1", null, "第一 显卡"), reply("a1", "u1", "", { content: [{ type: "thinking", thinking: "显卡" }, { type: "toolCall", id: "c", name: "显卡", arguments: { q: "显卡" } }] }),
    entry("message", "r1", "a1", { message: { role: "toolResult", toolCallId: "c", toolName: "x", content: [{ type: "text", text: "# 显卡\n- 显卡" }], isError: false } }), reply("a2", "r1", "- 显卡 甲\n- 显卡 乙"),
  ]), "a");
  await record(sessionId);
  const run = (code, ...args) => studio(["session", "search", ...args, "--studio", studioRoot, "--project", projects.a], code);
  const first = await run(0, "显卡", "--limit", "2");
  assert.match(first, /^第一 显卡\n {2}ses_\S+ {2}branch_\S+ {2}u1\n {2}node1:\S+:paragraph\n# 显卡 - 显卡\n[^]*r1:0:-:text\nThere may be more\. Add: --cursor \S+\n$/, "a tool's output is one node");
  const second = await run(0, "显卡", "--cursor", /--cursor (\S+)/.exec(first)[1]);
  assert.match(second, /^- 显卡 甲[^]*:item\n[^]*- 显卡 乙[^]*:item\n$/);
  assert.equal(await run(0, "没有"), "Nothing was found.\n");
  rmSync(join(studioRoot, "../MARKEDPLACE/s.jsonl"));
  assert.match(await run(0, "显卡", "--session", sessionId), /^Nothing was found\.\nNot searched, or not all of it:\n {2}ses_\S+ {2}its file cannot be read\n$/);
  assert.match(await run(3, "显卡", "--cursor", "x"), /^INVALID_SCHEMA: [^]*search\.cursor/);
  for (const args of [[], ["a", "b"], ["a", "--limit", "0"], ["a", "--limit", "101"], ["a", "--branch", createId("branch")], ["a", "--session", "s"]]) assert.match(await run(2, ...args), /^Usage:/);
});
