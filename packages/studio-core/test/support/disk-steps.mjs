// Every step in which code changes the disk, in order and with a readable name,
// so that a test can record them, fail one of them, or stop a process at one.
import { patchFs } from "./fs-faults.mjs";

/** Paths without what differs between runs: `blobs/sha256/<object>`, `incoming/<file>`. */
function named(root, path) {
  const relative = String(path).replace(root, "").replace(/^\//, "");
  return relative.replace(/^\.studio\/(store|catalog|local)\//, "")
    .replace(/(sha256)\/[0-9a-f]{2}\/[0-9a-f]{64}$/, "$1/<object>").replace(/(sha256)\/[0-9a-f]{2}$/, "$1/<fan-out>")
    .replace(/(incoming|quarantine)\/.+$/, "$1/<file>").replace(/lib_[^/]+/, "<library>").replace(/res_[^/]+/, "<resource>").replace(/op_[^/]+/, "<operation>").replace(/(-v\d+)-[0-9a-f-]{36}\.sqlite/, "$1-<id>.sqlite").replace(/\.(json|yaml|gitignore|sqlite)\.tmp-.*$/, ".$1.tmp") || "<root>";
}

/** For one test: no flush is carried out. */
export function withoutFlushes(t) {
  t.after(patchFs({
    open: async (real, ...args) => {
      const handle = await real(...args);
      handle.sync = async () => {};
      return handle;
    },
  }));
}

/**
 * Calls `before(name)` ahead of each step; what it throws is that step's
 * failure. Writing a file's text counts as two steps, so one can stop halfway.
 * Returns what restores the real functions.
 *
 * Flushes are named but not carried out: only a power failure could tell, and
 * real ones would take most of the tests' time.
 */
export function onDiskSteps(root, before) {
  const step = (name, ...paths) => before([name, ...paths.map((path) => named(root, path))].join(" "));
  return patchFs({
    open: async (real, path, ...rest) => {
      if (rest[0] === "wx") await step("create", path);
      const handle = await real(path, ...rest);
      const { writeFile, write, chmod } = Object.fromEntries(["writeFile", "write", "chmod"].map((name) => [name, handle[name].bind(handle)]));
      handle.write = async (...args) => { await step("write", path); return write(...args); };
      handle.writeFile = async (data) => {
        const bytes = Buffer.from(data);
        const half = Math.floor(bytes.length / 2);
        await step("write", path);
        await writeFile(bytes.subarray(0, half));
        await step("write the rest", path);
        await writeFile(bytes.subarray(half));
      };
      handle.chmod = async (mode) => { await step("chmod", path); await chmod(mode); };
      handle.sync = async () => { await step("sync", path); };
      return handle;
    },
    mkdir: async (real, path, ...rest) => { await step("mkdir", path); return real(path, ...rest); },
    link: async (real, from, to) => { await step("link", from, to); return real(from, to); },
    symlink: async (real, to, path) => { await step("symlink", path); return real(to, path); },
    copyFile: async (real, from, to, ...rest) => { await step("copy", to); return real(from, to, ...rest); },
    rename: async (real, from, to) => { await step("rename", from, to); return real(from, to); },
    rm: async (real, path, ...rest) => { await step("rm", path); return real(path, ...rest); },
    unlink: async (real, path) => { await step("unlink", path); return real(path); },
    rmdir: async (real, path) => { await step("rmdir", path); return real(path); },
  });
}
