// M0-H01, ST-006 item 1: reading a session never changes it, whatever state it is in.
import assert from "node:assert/strict";
import { chmodSync, linkSync, lstatSync, mkdirSync, readFileSync, readdirSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { Worker } from "node:worker_threads";
import { createId } from "../../studio-core/src/index.ts";
import { assertCodeAsync } from "../../studio-core/test/helpers.mjs";
import { createLedger, importSession, locateQuote, quoteText, readReference, readSessionBytes, recordEvents, revisionOf, textBlocksOf } from "../src/index.ts";
import { shadowContext } from "../src/host.ts";
import { readUnchanged } from "../src/session/read.ts";
import { BRANCHY, T, bytes, header, ids, reply, temporaryDirectory, text, user } from "./support/sessions.mjs";

const V1 = [{ type: "session", id: "old", timestamp: T, cwd: "/tmp/project" }, { type: "message", timestamp: T, message: { role: "user", content: "旧", timestamp: 1 } }];
const FILES = {
  "healthy.jsonl": text(BRANCHY),
  "no-newline.jsonl": text(BRANCHY, { end: "" }),
  "incomplete.jsonl": text(BRANCHY).slice(0, -40),
  "damaged.jsonl": text(BRANCHY).replace('"id":"a1"', '"id":"a1'),
  "foreign-bytes.jsonl": Buffer.concat([Buffer.from(text(BRANCHY)), Buffer.of(0xff, 0x00, 0x0a)]),
  "crlf.jsonl": text(BRANCHY, { newline: "\r\n" }),
  "mark.jsonl": `\ufeff${text(BRANCHY)}`,
  "v1.jsonl": text(V1),
  "v2.jsonl": text([header({ version: 2 }), ...BRANCHY.slice(1)]),
  "future.jsonl": text([header({ version: 9 }), ...BRANCHY.slice(1)]),
  "header-only.jsonl": text([header()]),
  "empty.jsonl": "",
  "not-a-session.jsonl": "hello\n",
};

/** Everything about a directory that a write would change. */
const stateOf = (directory) => [
  lstatSync(directory, { bigint: true }).mtimeNs,
  ...readdirSync(directory).sort().map((name) => {
    const { ino, size, mode, mtimeNs, ctimeNs } = lstatSync(join(directory, name), { bigint: true });
    return [name, ino, size, mode, mtimeNs, ctimeNs, readFileSync(join(directory, name)).toString("hex")];
  }),
];

/** Every operation this package offers on a session. */
async function runEverything(directory, name) {
  const snapshot = importSession(await readSessionBytes(directory, name));
  const sessionId = createId("session");
  recordEvents(snapshot, createLedger(snapshot, sessionId), { recordedAt: T });
  for (const { id } of snapshot.entries) {
    const cut = snapshot.cut(id);
    shadowContext(cut);
    for (const item of cut.entries) {
      for (const block of textBlocksOf(item)) {
        const reference = quoteText(cut, sessionId, { entryId: item.id, blockIndex: block.blockIndex, start: 0, end: block.text.length });
        assert.equal(readReference(cut, reference), block.text);
        locateQuote(cut, reference.span);
      }
    }
  }
  return snapshot;
}

for (const writable of [true, false]) {
  test(`M0-H01: no operation changes a session file or its directory (${writable ? "writable" : "read-only"})`, async (t) => {
    const directory = join(temporaryDirectory(t), "sessions");
    mkdirSync(directory);
    for (const [name, content] of Object.entries(FILES)) writeFileSync(join(directory, name), content);
    if (!writable) {
      for (const name of Object.keys(FILES)) chmodSync(join(directory, name), 0o444);
      chmodSync(directory, 0o555);
    }
    const before = stateOf(directory);
    const outcomes = {};
    for (const name of Object.keys(FILES)) {
      outcomes[name] = await runEverything(directory, name).then(({ entries }) => entries.length, ({ code }) => code);
      assert.deepEqual(stateOf(directory), before, name);
    }
    assert.deepEqual(outcomes, {
      "healthy.jsonl": 8, "no-newline.jsonl": 8, "incomplete.jsonl": 7, "damaged.jsonl": 1, "foreign-bytes.jsonl": 8, "crlf.jsonl": 8, "mark.jsonl": 8,
      "v1.jsonl": "UNSUPPORTED_VERSION", "v2.jsonl": "UNSUPPORTED_VERSION", "future.jsonl": "UNSUPPORTED_VERSION",
      "header-only.jsonl": 0, "empty.jsonl": "INVALID_SCHEMA", "not-a-session.jsonl": "INVALID_SCHEMA",
    });
    await assertCodeAsync(readSessionBytes(directory, "missing.jsonl"), "NOT_FOUND_OR_DENIED");
    assert.deepEqual(stateOf(directory), before, "a missing file is not created");
  });
}

test("ST-006: only a regular file inside the chosen directory is read, up to the limit", async (t) => {
  const root = temporaryDirectory(t);
  mkdirSync(join(root, "sessions/sub.jsonl"), { recursive: true });
  writeFileSync(join(root, "outside.jsonl"), text(BRANCHY));
  symlinkSync(join(root, "outside.jsonl"), join(root, "sessions/link.jsonl"));
  linkSync(join(root, "outside.jsonl"), join(root, "sessions/same.jsonl"));
  const read = (name, limit) => readSessionBytes(join(root, "sessions"), name, limit);
  await assertCodeAsync(read("link.jsonl"), "PERMISSION_DENIED");
  await assertCodeAsync(read("../outside.jsonl"), "INVALID_SCHEMA");
  await assertCodeAsync(read("sub.jsonl"), "NOT_FOUND_OR_DENIED");
  const { length } = bytes(BRANCHY);
  assert.equal((await read("same.jsonl", length)).length, length);
  await assertCodeAsync(read("same.jsonl", length - 1), "INVALID_SCHEMA", "input.tooLarge");
});

/**
 * Runs `check(nextRound)` while `body` writes in a thread. In there, `allowed(seen)`
 * waits for the next round and says how many have begun. The thread ends by
 * itself: `terminate()` can miss one that is just about to wait (seen on Node 22).
 */
async function whileWriting(path, body, check) {
  const rounds = new Int32Array(new SharedArrayBuffer(4));
  const worker = new Worker(
    `const { parentPort, workerData } = require("node:worker_threads"); const fs = require("node:fs"); const { path, rounds } = workerData;
     const allowed = (seen) => { Atomics.wait(rounds, 0, seen); const now = Atomics.load(rounds, 0); if (now < 0) process.exit(); return now; };
     parentPort.postMessage("ready"); ${body}`,
    { eval: true, workerData: { path, rounds } },
  );
  const ended = new Promise((resolve, reject) => worker.once("exit", resolve).once("error", reject));
  ended.catch(() => {});
  const set = (change) => { change(); Atomics.notify(rounds, 0); };
  try {
    await Promise.race([new Promise((resolve) => worker.once("message", resolve)), ended]);
    await check(() => set(() => Atomics.add(rounds, 0, 1)));
  } finally {
    set(() => Atomics.store(rounds, 0, -1));
    await ended;
  }
}

test("ST-006: reading while another thread appends gives a prefix of the final file", { timeout: 30_000 }, async (t) => {
  const directory = temporaryDirectory(t);
  const path = join(directory, "s.jsonl");
  writeFileSync(path, text(BRANCHY.slice(0, 2)));
  // Each line in two halves, so that a reader also meets unfinished ones.
  await whileWriting(path, `
    const fd = fs.openSync(path, "a");
    for (let n = 0, round = 0; ;) {
      for (round = allowed(round); n < round * 40; n++) {
        const line = JSON.stringify({ type: "custom", id: "n" + n, parentId: n === 0 ? "u1" : "n" + (n - 1), timestamp: "${T}", customType: "x", data: "字".repeat(n % 50) }) + "\\n";
        fs.writeSync(fd, line.slice(0, 30)); fs.writeSync(fd, line.slice(30));
      }
    }`, async (nextRound) => {
    const revisions = [];
    let last;
    while (revisions.length < 40 || last.length === revisions[0].byteLength) {
      nextRound();
      last = await readSessionBytes(directory, "s.jsonl");
      const snapshot = importSession(last);
      assert.equal(snapshot.damaged, false);
      assert.deepEqual(ids(snapshot.entries.slice(1)), Array.from({ length: snapshot.entries.length - 1 }, (_, index) => `n${index}`));
      revisions.push(snapshot.revision);
    }
    for (const revision of revisions) assert.deepEqual(revisionOf(last.subarray(0, revision.byteLength)), revision);
  });
});

test("ST-006: reading while the file is rewritten gives one of its versions or says it is busy", async (t) => {
  const directory = temporaryDirectory(t);
  const path = join(directory, "s.jsonl");
  const versions = ["甲", "乙"].map((mark) => text([header(), ...Array.from({ length: 3000 }, (_, index) => reply(`e${index}`, index === 0 ? null : `e${index - 1}`, mark))]));
  writeFileSync(path, versions[0]);
  writeFileSync(join(directory, "0"), versions[0]);
  writeFileSync(join(directory, "1"), versions[1]);
  // As Pi's own rewrite does it: truncate, then write.
  await whileWriting(path, `
    const all = [0, 1].map((n) => fs.readFileSync(path.replace("s.jsonl", String(n))));
    for (let n = 0, round = 0; ;) for (round = allowed(round); n < round * 4; n++) fs.writeFileSync(path, all[n % 2]);`, async (nextRound) => {
    for (let round = 0; round < 40; round++) {
      nextRound();
      let read;
      try {
        read = Buffer.from(await readSessionBytes(directory, "s.jsonl")).toString();
      } catch (error) {
        assert.deepEqual([error.code, error.retryable], ["SOURCE_UNAVAILABLE", true]);
        continue;
      }
      // Halfway through a rewrite the file is itself a shorter one; it is never a mixture.
      assert.ok(versions.some((version) => version.startsWith(read)), `a mixture of ${read.length} characters`);
    }
  });
});

test("ST-301: reading while the file is replaced by rename gives one of its versions or an error worth a retry", { timeout: 30_000 }, async (t) => {
  const directory = temporaryDirectory(t);
  const path = join(directory, "s.jsonl");
  const versions = ["甲", "乙"].map((mark) => text([header(), user("u1", null, mark.repeat(50))]));
  writeFileSync(path, versions[0]);
  let replaced = 0;
  await whileWriting(path, `
    const all = ${JSON.stringify(versions)};
    for (let n = 0, round = 0; ;) for (round = allowed(round); n < round * 20; n++) { fs.writeFileSync(path + ".new", all[n % 2]); fs.renameSync(path + ".new", path); }`, async (nextRound) => {
    for (let round = 0; round < 400 || (replaced === 0 && round < 4000); round++) {
      nextRound();
      const read = await readSessionBytes(directory, "s.jsonl").then((found) => Buffer.from(found).toString(), (error) => {
        assert.deepEqual([error.code, error.retryable], ["SOURCE_UNAVAILABLE", true], error.stack);
        replaced += 1;
        return versions[0];
      });
      assert.ok(versions.includes(read));
    }
  });
  t.diagnostic(`replaced ${replaced} times`);
  assert.ok(replaced > 0, "the race was never met");
});

test("ST-006: what is read is a state the file was in, never one put together from two", { timeout: 60_000 }, async (t) => {
  const directory = temporaryDirectory(t);
  const path = join(directory, "s.jsonl");
  const size = 8 * 1024 * 1024;
  writeFileSync(path, Buffer.alloc(size));
  // Pass n overwrites everything with n, front to back. So at any moment the file
  // is n up to some point and n - 1 after it. A read overtaken by the writer has
  // the older bytes in front, which the file never had.
  await whileWriting(path, `
    const fd = fs.openSync(path, "r+");
    for (let n = 0, round = 0; ;) for (round = allowed(round); n < round * 4; ) {
      const all = Buffer.alloc(65536, ++n % 256);
      for (let at = 0; at < ${size}; at += all.length) fs.writeSync(fd, all, 0, all.length, at);
    }`, async (nextRound) => {
    for (let round = 0; round < 30; round++) {
      nextRound();
      const read = await readSessionBytes(directory, "s.jsonl").catch((error) => {
        assert.equal(error.code, "SOURCE_UNAVAILABLE");
        return null;
      });
      if (read === null) continue;
      const newer = read[0];
      const older = read.at(-1);
      const boundary = newer === older ? size : read.indexOf(older);
      assert.ok(newer === older || newer === (older + 1) % 256, `round ${round}: ${newer} in front of ${older}`);
      assert.ok(read.equals(Buffer.concat([Buffer.alloc(boundary, newer), Buffer.alloc(size - boundary, older)])), `round ${round}`);
    }
  });
});

test("ST-006: bytes that change while they are read are read again, and refused if they never settle", async () => {
  /** A file whose content is `states[n]` at the n-th read; the last one stays. Reads return at most three bytes. */
  const file = (...states) => {
    let reads = 0;
    const now = () => Buffer.from(states[Math.min(reads, states.length - 1)]);
    return {
      stat: async () => ({ size: BigInt(now().length) }),
      read: async (buffer, offset, length, position) => {
        const bytesRead = now().subarray(position, position + Math.min(length, 3)).copy(buffer, offset);
        reads++;
        return { bytesRead, buffer };
      },
    };
  };
  const read = async (...states) => Buffer.from(await readUnchanged(file(...states), 100)).toString();
  assert.equal(await read("aaaaaa"), "aaaaaa");
  assert.equal(await read("aaaaaa", "bbbbbb"), "bbbbbb", "not aaabbb");
  assert.equal(await read("aaaaaa", "aaaaaa", "aaaaaa+"), "aaaaaa", "an append is no change");
  assert.equal(await read("aaaaaa", "b"), "b", "cut short");
  await assertCodeAsync(read(..."abcdefghijklmnopqrstuvwxyz".split("").map((mark) => mark.repeat(6))), "SOURCE_UNAVAILABLE");
});

test("ST-006: a file cut short after it was read is stale", (t) => {
  const path = join(temporaryDirectory(t), "s.jsonl");
  writeFileSync(path, text(BRANCHY));
  const { revision } = importSession(readFileSync(path));
  truncateSync(path, revision.byteLength - 1);
  assert.equal(importSession(readFileSync(path)).changeSince(revision), "stale");
  writeFileSync(path, text([...BRANCHY, user("next", "u3b")]));
  assert.equal(importSession(readFileSync(path)).changeSince(revision), "appended");
});
