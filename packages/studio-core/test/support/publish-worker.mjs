// One publishing process; see startWorker() in databases.mjs. `stopAt` names the
// step at which it reports and stands still, to be killed there.
import { writeSync } from "node:fs";
import { once } from "node:events";
import { StudioError } from "../../src/index.ts";
import { publishDraft } from "../../src/registry/index.ts";
import { patchFs } from "./fs-faults.mjs";
import { memoryStore } from "./memory-store.mjs";

const [command, json] = process.argv.slice(2);
const { stopAt, ...options } = JSON.parse(json);
const report = (value) => writeSync(1, `${JSON.stringify(value)}\n`);
/** Not a promise that never settles: the process must stop as a whole, as if frozen in this step. */
function step(name) {
  if (name !== stopAt) return;
  report(name);
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
}

const isTemporary = (path) => String(path).includes(".json.tmp-");
let recordDirectory = null;
patchFs({
  mkdir: async (real, path, ...rest) => {
    const made = await real(path, ...rest);
    step(`made ${String(path).split("/").at(-1).replace(/_.*/, "")}`);
    return made;
  },
  open: async (real, path, ...rest) => {
    const handle = await real(path, ...rest);
    if (isTemporary(path) && rest[0] === "wx") {
      step("temporary file created");
      const write = handle.writeFile.bind(handle);
      handle.writeFile = async (text) => {
        if (stopAt === "record half written") await handle.write(text.slice(0, text.length / 2));
        step("record half written");
        await write(text);
        step("record written");
      };
    }
    if (recordDirectory && path === recordDirectory) step("before the directory is flushed");
    return handle;
  },
  link: async (real, from, to) => {
    step("before the link");
    await real(from, to);
    recordDirectory = to.slice(0, to.lastIndexOf("/"));
    step("after the link");
  },
  rm: async (real, path, ...rest) => {
    await real(path, ...rest);
    if (isTemporary(path)) step("temporary file removed");
  },
});

const memory = memoryStore();
const store = {
  has: (ref) => memory.has(ref),
  async put(ref, chunks) {
    step(`before ${ref.kind}`);
    await memory.put(ref, (async function* () { for await (const chunk of chunks) { yield chunk; step(`inside ${ref.kind}`); } })());
    step(`after ${ref.kind}`);
  },
  read(ref) {
    step(`checking ${ref.kind}`);
    return memory.read(ref);
  },
};

const commands = {
  async publish() {
    report("ready");
    await once(process.stdin, "data");
    process.stdin.pause();
    const outcomes = [];
    for (const draft of options.drafts) {
      try {
        const { status, record } = await publishDraft({ ...options, draft, store });
        outcomes.push({ status, record });
      } catch (error) {
        outcomes.push({ status: error instanceof StudioError ? error.code : String(error?.stack) });
      }
    }
    report(outcomes);
  },
};
await commands[command]();
