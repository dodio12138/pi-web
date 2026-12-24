// What every ContentStore must do (M1-ADR-0022). A store's own test file calls
// this with a way to open an empty one:
//
//   contentStoreContract("the disk store", (t) => ({ store, damage }));
//
// `damage(ref)` changes stored bytes behind the store's back.
import assert from "node:assert/strict";
import test from "node:test";
import { blobDigest } from "../../src/index.ts";
import { assertCodeAsync } from "../helpers.mjs";

const refOf = (bytes, kind = "blob") => ({ kind, digest: blobDigest(bytes), sizeBytes: bytes.length });
async function* chunked(bytes, size = 7) {
  for (let start = 0; start < bytes.length; start += size) yield bytes.subarray(start, start + size);
}
async function readAll(store, ref) {
  const chunks = [];
  for await (const chunk of store.read(ref)) chunks.push(chunk);
  return Buffer.concat(chunks);
}

export function contentStoreContract(name, open) {
  const contract = (title, run) => test(`ContentStore contract, ${name}: ${title}`, async (t) => run(await open(t)));
  const bytes = Buffer.from("内容 content 🎮".repeat(50));
  const ref = refOf(bytes);

  contract("what was put is there and reads back, however it was cut", async ({ store }) => {
    const large = Buffer.alloc(3 * 2 ** 20, "abc");
    for (const [content, size] of [[bytes, 1], [Buffer.alloc(0), 7], [Buffer.from([0, 255, 10]), 7], [large, 2 ** 16]]) {
      const one = refOf(content);
      assert.equal(await store.has(one), false);
      await store.put(one, chunked(content, size));
      assert.equal(await store.has(one), true);
      assert.ok((await readAll(store, one)).equals(content));
    }
  });

  contract("missing content is said to be missing", async ({ store }) => {
    assert.equal(await store.has(ref), false);
    const error = await assertCodeAsync(readAll(store, ref), "SOURCE_UNAVAILABLE");
    assert.equal(error.details.reason, "missingBlob");
  });

  contract("bytes or a length other than announced are refused and leave nothing", async ({ store }) => {
    const other = Buffer.from(bytes);
    other[0] ^= 1;
    const wrong = [[ref, other], [ref, bytes.subarray(1)], [ref, Buffer.concat([bytes, bytes])], [ref, Buffer.alloc(0)], [{ ...ref, sizeBytes: ref.sizeBytes + 1 }, bytes]];
    for (const [announced, content] of wrong) {
      await assertCodeAsync(store.put(announced, chunked(content)), "INTEGRITY_FAILED");
      assert.equal(await store.has(ref), false);
      await assertCodeAsync(readAll(store, ref), "SOURCE_UNAVAILABLE");
    }
  });

  contract("a source that fails is passed on and leaves nothing", async ({ store }) => {
    const failure = new Error("the source broke");
    const cases = [
      async function* () { yield bytes.subarray(0, 10); throw failure; },
      // All the right bytes, and still not a success.
      async function* () { yield bytes; throw failure; },
    ];
    for (const source of cases) {
      await assert.rejects(store.put(ref, source()), (error) => error === failure || error.cause === failure);
      assert.equal(await store.has(ref), false);
    }
    await store.put(ref, chunked(bytes));
    assert.ok((await readAll(store, ref)).equals(bytes));
  });

  contract("putting again, also at the same time, changes nothing", async ({ store }) => {
    await Promise.all(Array.from({ length: 5 }, (_, index) => store.put(ref, chunked(bytes, index + 1))));
    await store.put(ref, chunked(bytes));
    assert.ok((await readAll(store, ref)).equals(bytes));
  });

  contract("a blob does not answer for a tree or a manifest of the same digest", async ({ store }) => {
    await store.put(ref, chunked(bytes));
    for (const kind of ["tree", "manifest"]) {
      assert.equal(await store.has({ ...ref, kind }), false);
      await assertCodeAsync(readAll(store, { ...ref, kind }), "SOURCE_UNAVAILABLE");
      await store.put({ ...ref, kind }, chunked(bytes));
      assert.ok((await readAll(store, { ...ref, kind })).equals(bytes));
    }
  });

  contract("content whose size is not known reads by its digest, up to a limit", async ({ store, damage }) => {
    const lookup = (maxBytes, digest = ref.digest, kind = ref.kind) => ({ kind, digest, maxBytes });
    await assertCodeAsync(readAll(store, lookup(1000)), "SOURCE_UNAVAILABLE");
    await store.put(ref, chunked(bytes));
    for (const maxBytes of [bytes.length, 2 ** 30]) assert.ok((await readAll(store, lookup(maxBytes))).equals(bytes));
    const error = await assertCodeAsync(readAll(store, lookup(bytes.length - 1)), "BUDGET_EXCEEDED");
    assert.deepEqual(error.details, { dimension: "content.bytes" });
    await assertCodeAsync(readAll(store, lookup(1000, ref.digest, "tree")), "SOURCE_UNAVAILABLE");
    await damage(ref);
    const outcome = await readAll(store, lookup(2 ** 30)).catch((failure) => failure);
    if (outcome instanceof Error) assert.equal(outcome.code, "INTEGRITY_FAILED");
    else assert.notEqual(blobDigest(outcome), ref.digest);
  });

  contract("damage never passes for the content", async ({ store, damage }) => {
    await store.put(ref, chunked(bytes));
    await damage(ref);
    const outcome = await readAll(store, ref).catch((error) => error);
    if (outcome instanceof Error) assert.equal(outcome.code, "INTEGRITY_FAILED");
    else assert.notEqual(blobDigest(outcome), ref.digest, "a store that does not check must at least not hide it");
  });
}
