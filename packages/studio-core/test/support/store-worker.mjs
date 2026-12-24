// A process that uses the disk store; see startWorker() in databases.mjs.
// `stopAt` is the number of the disk step before which it reports the step's
// name and stands still, to be killed there.
import { createHash } from "node:crypto";
import { writeSync } from "node:fs";
import { once } from "node:events";
import { StudioError } from "../../src/index.ts";
import { openDiskStore, publishDraft, readReleaseLog } from "../../src/registry/index.ts";
import { onDiskSteps } from "./disk-steps.mjs";

const [command, json] = process.argv.slice(2);
const { stopAt, studioRoot, ...options } = JSON.parse(json);
const report = (value) => writeSync(1, `${JSON.stringify(value)}\n`);
const store = openDiskStore(studioRoot);

if (stopAt !== undefined) {
  let count = 0;
  onDiskSteps(studioRoot, (name) => {
    if (count++ !== stopAt) return;
    report({ step: name });
    // Not a promise that never settles: the whole process must stop, as if frozen in this step.
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
  });
}

async function* chunked(bytes) {
  for (let start = 0; start < bytes.length; start += 1000) yield bytes.subarray(start, start + 1000);
}
async function ready() {
  report("ready");
  await once(process.stdin, "data");
  process.stdin.pause();
}
const outcome = async (work) => {
  try {
    return await work();
  } catch (error) {
    return error instanceof StudioError ? error.code : String(error?.stack);
  }
};

const commands = {
  /** Puts each text `rounds` times and reads it back each time. */
  async put() {
    await ready();
    const outcomes = [];
    for (let round = 0; round < (options.rounds ?? 1); round += 1) {
      for (const [ref, text] of options.contents) {
        outcomes.push(await outcome(async () => {
          await store.put(ref, chunked(Buffer.from(text)));
          const hash = createHash("sha256");
          for await (const chunk of store.read(ref)) hash.update(chunk);
          return `sha256:${hash.digest("hex")}` === ref.digest ? "ok" : "other bytes";
        }));
      }
    }
    report(outcomes);
  },
  async publish() {
    await ready();
    report([await outcome(async () => {
      const { status, record } = await publishDraft({ ...options, studioRoot, store });
      return { status, record };
    })]);
  },
  /** What a new process finds below each root: the records, and every byte that `refs` name. */
  async inspect() {
    const found = [];
    for (const { root, refs } of options.releases) {
      const { entries } = await readReleaseLog(root, options.key);
      const contents = [];
      for (const ref of refs) {
        contents.push(await outcome(async () => {
          const chunks = [];
          for await (const chunk of openDiskStore(root).read(ref)) chunks.push(chunk);
          return { text: Buffer.concat(chunks).toString() };
        }));
      }
      found.push({ records: entries.map((entry) => entry.record), contents });
    }
    report(found);
  },
  /** Puts and reads `sizeBytes` zeros. Reports the peak memory before and after, in bytes. */
  async large() {
    const chunk = Buffer.alloc(2 ** 20);
    const count = options.sizeBytes / chunk.length;
    const hash = createHash("sha256");
    for (let index = 0; index < count; index += 1) hash.update(chunk);
    const ref = { kind: "blob", digest: `sha256:${hash.digest("hex")}`, sizeBytes: options.sizeBytes };
    const before = process.resourceUsage().maxRSS * 1024;
    await store.put(ref, (async function* () { for (let index = 0; index < count; index += 1) yield chunk; })());
    let length = 0;
    for await (const part of store.read(ref)) length += part.length;
    report({ length, before, after: process.resourceUsage().maxRSS * 1024 });
  },
};
await commands[command]();
