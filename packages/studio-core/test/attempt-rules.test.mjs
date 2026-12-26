// ST-402, T02, W01: what follows from what is known about an attempt, without a database or a real process.
import assert from "node:assert/strict";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { NOTHING, fateOf, roomOf, shareOf, standingOf } from "../src/execution/attempt-rules.ts";
import { ATTEMPT_VARIABLE, isGit, onLinux, readFolders, readPs, sightingOf } from "../src/execution/processes.ts";
import { temporaryDirectory } from "./support/databases.mjs";
import { SEED, seededRandom } from "./support/random.mjs";

test("ST-402, T02: however attempts end, no more is given out than the limits allow, and one that is not known does not starve the rest", () => {
  const { below, pick } = seededRandom();
  for (let round = 0; round < 500; round += 1) {
    const limits = { attempts: 1 + below(6), minutes: 1 + below(100), tokens: 1 + below(10_000) };
    let spent = NOTHING;
    let begun = 0;
    for (;;) {
      const share = shareOf(roomOf(limits, spent));
      if (!share) break;
      for (const [name, amount] of Object.entries(share)) assert.ok(amount >= 1 && spent[name] + amount <= limits[name], `round ${round}, seed ${SEED}`);
      begun += 1;
      const used = pick(["unknown", "all", "less"]);
      spent = { attempts: spent.attempts + 1, minutes: spent.minutes + (used === "less" ? below(share.minutes + 1) : share.minutes), tokens: spent.tokens + (used === "less" ? below(share.tokens + 1) : share.tokens) };
    }
    if (limits.minutes >= limits.attempts && limits.tokens >= limits.attempts) assert.equal(begun, limits.attempts, `round ${round}, seed ${SEED}`);
  }
  assert.deepEqual(shareOf({ attempts: 3, minutes: 10, tokens: 2 }), { attempts: 1, minutes: 3, tokens: 1 });
  // More may be used than was set aside. Then there is no room, and nothing below zero is shared.
  for (const room of [{ attempts: 0, minutes: 5, tokens: 5 }, { attempts: 2, minutes: -3, tokens: 5 }, { attempts: 2, minutes: 5, tokens: 0 }]) assert.equal(shareOf(room), null);
});

test("ST-402, W01: only what proves it counts as gone, and time proves nothing", () => {
  const [here, before] = [{ boot: "now" }, { boot: "before" }];
  const seen = (running = 0, traces = 0) => ({ boot: "now", running, traces });
  const cases = [
    [{ known: [], hasPlace: true, seen: null }, "neverBegan"], [{ known: [], hasPlace: true, seen: seen(0, 2) }, "neverBegan"],
    // Without the place there is no mark, and an older database does not know.
    [{ known: [], hasPlace: false, seen: seen() }, "unseen"], [{ known: [], hasPlace: false, seen: seen(0, 1) }, "traces"], [{ known: [], hasPlace: false, seen: null }, "cannotLook"],
    [{ known: "damaged", hasPlace: true, seen: seen() }, "unseen"], [{ known: "damaged", hasPlace: true, seen: null }, "cannotLook"],
    [{ known: [before], hasPlace: true, seen: seen() }, "gone"], [{ known: [before], hasPlace: false, seen: seen(0, 3) }, "gone"], [{ known: [before], hasPlace: true, seen: null }, "cannotLook"],
    [{ known: [before, here], hasPlace: true, seen: seen() }, "unseen"], [{ known: [here], hasPlace: true, seen: seen(1, 1) }, "running"], [{ known: [here], hasPlace: true, seen: seen(0, 1) }, "traces"], [{ known: [here], hasPlace: true, seen: seen() }, "unseen"],
  ];
  for (const [evidence, fate] of cases) assert.equal(fateOf(evidence), fate, JSON.stringify(evidence));

  const live = { hasLease: true, isLive: true, gaveWord: false, isTreeMade: true, isOverdue: false };
  const ended = { ...live, isLive: false, gaveWord: true };
  const stranger = { ...live, isLive: false };
  const expected = {
    neverBegan: ["waiting", "over", "over"], gone: ["over", "over", "over"], running: ["running", "running", "running"], traces: ["quarantined", "quarantined", "quarantined"],
    unseen: ["quarantined", "over", "quarantined"], cannotLook: ["running", "quarantined", "quarantined"],
  };
  for (const [fate, standings] of Object.entries(expected)) {
    assert.deepEqual([live, ended, stranger].map((situation) => standingOf(situation, fate)), standings, fate);
    assert.equal(standingOf({ ...live, hasLease: false }, fate), "closed");
    // A lease that has run out changes the answer only where nothing else can be known, and never to "over".
    if (fate !== "cannotLook") assert.equal(standingOf({ ...live, isOverdue: true }, fate), standings[0], fate);
  }
  assert.equal(standingOf({ ...live, isOverdue: true }, "cannotLook"), "quarantined");
  assert.equal(standingOf({ ...live, isTreeMade: false }, "neverBegan"), "preparing");
});

const ID = "attempt_00000000-0000-4000-8000-000000000001";
test("ST-402, W01: a process is known by its boot, PID and start; a PID that is used again is somebody else", () => {
  const START = "Sat Dec 26 07:06:54 2026";
  const lines = [
    `  100     1   100 S    ${START}     node runner`, "  101     1   100 S    Sat Dec 26 07:07:00 2026     sh -c x", "  102     1   102 S    Sat Dec  6 07:07:00 2026     node other", `STUDIO_ATTEMPT=${ID}`,
    `  103     1   103 Z    ${START}     (${ID})`, `  104     1   104 S    ${START}     vim`, `  ${process.pid} 105 105 S ${START} studio give-up ${ID}`, `  105 1 105 S ${START} sh -c studio give-up ${ID}`,
  ];
  const processes = readPs(lines.join("\n"), readFolders(`p104\nfcwd\nn/x/${ID}/src\np101\nfcwd\nn/`));
  assert.deepEqual(processes.map(({ pid }) => pid), [100, 101, 102, 104, process.pid, 105], "one that is over does nothing any more");
  const machine = { boot: "b", processes };
  const look = (known) => { const { running, traces } = sightingOf(machine, ID, known); return [running.map(({ pid }) => pid), traces.map(({ pid }) => pid)]; };
  const known = { boot: "b", pid: 100, startedAt: START };
  // Its group, what it was started with, and its folder; not whoever is asking.
  assert.deepEqual(look([known]), [[100], [101, 102, 104]]);
  assert.deepEqual(look([]), [[], [102, 104]]);
  assert.deepEqual(look([{ ...known, startedAt: "Sat Dec 26 07:06:53 2026" }]), [[], [102, 104]], "another has the PID, so the group is another one, too");
  assert.deepEqual(look([{ ...known, boot: "a" }]), [[], [102, 104]]);
  machine.processes = processes.filter(({ pid }) => pid !== 100);
  assert.deepEqual(look([known]), [[], [101, 102, 104]], "its group has outlived it");

  for (const text of ["git -c a=b worktree add", "/usr/bin/git status", "/Applications/X code.app/libexec/git-core/git reset x"]) assert.ok(isGit({ text }), text);
  for (const text of ["vim git ", "node git", "digit x"]) assert.ok(!isGit({ text }), text);
});

test("ST-402: on Linux the same is read from /proc, where the start does not move with the clock", async (t) => {
  const proc = temporaryDirectory(t);
  mkdirSync(join(proc, "sys/kernel/random"), { recursive: true });
  writeFileSync(join(proc, "sys/kernel/random/boot_id"), "boot-1\n");
  const add = (pid, name, state, ticks) => {
    mkdirSync(join(proc, String(pid)));
    writeFileSync(join(proc, `${pid}/stat`), `${pid} (${name}) ${state} 1 ${pid} ${pid} 0 -1 4194560 1 0 0 0 1 2 0 0 20 0 11 0 ${ticks} 1 2 3\n`);
    writeFileSync(join(proc, `${pid}/cmdline`), "node\0runner\0");
    writeFileSync(join(proc, `${pid}/environ`), `A=1\0STUDIO_ATTEMPT=${ID}\0`);
    symlinkSync("/work", join(proc, `${pid}/cwd`));
  };
  add(7, "no) S 9 (de", "S", 4242);
  add(8, "node", "Z", 4243);
  mkdirSync(join(proc, "9"));
  assert.deepEqual(await onLinux(proc), { boot: "boot-1", processes: [{ pid: 7, parent: 1, group: 7, startedAt: "4242", text: `node runner  A=1 STUDIO_ATTEMPT=${ID} `, folder: "/work" }] });
});

test("ST-402, W01: whoever asks about an attempt is no trace of it, unless the attempt started it", () => {
  const id = "attempt_x";
  const asked = (text) => sightingOf({ boot: "b", processes: [{ pid: process.pid, parent: 1, group: 7, startedAt: "s", text, folder: `/trees/${id}` }] }, id, []).traces.length;
  assert.deepEqual([asked(`studio task attempt ${id}`), asked(`node agent.js ${ATTEMPT_VARIABLE}=${id}`), asked(`node agent.js ${ATTEMPT_VARIABLE}=attempt_y`)], [0, 1, 0]);
});
