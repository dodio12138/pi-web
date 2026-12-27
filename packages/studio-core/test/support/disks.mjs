// A small disk in memory that can really be full, read-only or gone. On a Mac it
// is an image that belongs to whoever runs the test; on Linux a tmpfs, for which
// one has to be allowed to mount: as root, or on CI, where sudo asks nothing.
// Each test detaches the one that it has made, by its device, and no other.
import { execFileSync } from "node:child_process";
import { chmodSync, closeSync, ftruncateSync, mkdirSync, mkdtempSync, openSync, realpathSync, rmSync, rmdirSync, statfsSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const run = (program, ...args) => execFileSync(program, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

function onMac(name, megabytes) {
  const device = run("hdiutil", "attach", "-nomount", `ram://${megabytes * 2048}`).trim();
  if (!/^\/dev\/disk\d+$/.test(device)) throw new Error(`no device: ${device}`);
  const detach = () => run("hdiutil", "detach", "-force", device);
  try {
    run("diskutil", "erasevolume", "HFS+", name, device);
  } catch (error) {
    detach();
    throw error;
  }
  return {
    path: `/Volumes/${name}`, detach,
    leave: () => run("diskutil", "unmount", "force", device),
    // It is not there, or there for reading only.
    back: () => { try { run("diskutil", "unmount", "force", device); } catch { /* It was not mounted. */ } run("diskutil", "mount", device); },
    readOnly: () => { run("diskutil", "unmount", "force", device); run("diskutil", "mount", "readOnly", device); },
  };
}

function onLinux(name, megabytes) {
  const asRoot = (program, ...args) => (process.getuid() === 0 ? run(program, ...args) : run("sudo", "-n", program, ...args));
  if (process.getuid() !== 0 && !process.env.CI) throw new Error("mounting a disk needs root here");
  // What is in a tmpfs is gone with it, so for a while it only gets another place.
  const [path, aside] = [name, `${name}-aside`].map((one) => mkdtempSync(join(tmpdir(), `${one}-`)));
  // As a real one it belongs to somebody else: without the disk nothing can be written in its place.
  for (const one of [path, aside]) chmodSync(one, 0o555);
  asRoot("mount", "-t", "tmpfs", "-o", `size=${megabytes}m,mode=0777,uid=${process.getuid()},gid=${process.getgid()}`, "tmpfs", path);
  asRoot("mount", "--make-private", path);
  // Private, or Linux makes each mount of the one place at the other as well, and taking one away leaves another below it.
  const at = (place, ...how) => { asRoot("mount", ...how, place); asRoot("mount", "--make-private", place); };
  at(aside, "--bind", path);
  let isAway = false;
  const back = () => { if (isAway) at(path, "--bind", aside); isAway = false; asRoot("mount", "-o", "remount,rw", path); };
  return {
    path: realpathSync(path), back,
    leave: () => { asRoot("umount", "-l", path); isAway = true; },
    readOnly: () => asRoot("mount", "-o", "remount,ro", path),
    detach: () => { for (const one of [path, aside]) { try { for (;;) asRoot("umount", "-l", one); } catch { /* Nothing is mounted there any more. */ } rmdirSync(one); } },
  };
}

/** Null when this system does not let the test have one; `t` then says so. */
export function smallDisk(t, name, megabytes = 24) {
  let disk;
  try {
    const own = `studio-${name}-${process.pid}`;
    disk = process.platform === "darwin" ? onMac(own, megabytes) : process.platform === "linux" ? onLinux(own, megabytes) : null;
  } catch (error) {
    t.diagnostic(`no disk of its own: ${error.stderr || error.message}`);
  }
  if (!disk) return null;
  t.after(() => disk.detach());
  const filler = join(disk.path, ".filler");
  return {
    ...disk,
    /** Nothing but this many bytes is free. */
    fill(leftBytes = 0) {
      const file = openSync(filler, "w");
      const zeros = Buffer.alloc(1024 * 1024);
      let size = 0;
      for (let step = zeros.length; step >= 512;) {
        try {
          const written = writeSync(file, zeros, 0, step, size);
          size += written;
        } catch (error) {
          if (error.code !== "ENOSPC") throw error;
          step /= 2;
        }
      }
      if (leftBytes > 0) ftruncateSync(file, Math.max(0, size - leftBytes));
      closeSync(file);
    },
    empty: () => rmSync(filler, { force: true }),
    freeBytes: () => { const { bavail, bsize } = statfsSync(disk.path); return bavail * bsize; },
    folder: (path) => { mkdirSync(join(disk.path, path), { recursive: true }); return join(disk.path, path); },
  };
}
