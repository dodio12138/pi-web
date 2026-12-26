// The gate between an agent and the files (M4-ADR-0053). A call of a tool gets
// hands here or a reason, and only hands touch a file. A path is judged by where
// it really leads, right before it is used, and again when it is open: comparing
// texts would miss links, other spellings and what changes meanwhile.
//
// What remains: Node cannot open a file relative to an open folder, so somebody
// who swaps a folder within the last check and the next system call can still win.
// The agent itself has no tool that makes links or moves folders.

import { constants, type BigIntStats } from "node:fs";
import { open, readdir, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { setImmediate as breathe } from "node:timers/promises";
import { StudioError } from "#protocol/errors.ts";
import { holdsPrivateKey } from "#protocol/file-names.ts";
import { assertSupportedPlatform } from "#protocol/fs-path.ts";
import { relativePathProblem } from "#protocol/path.ts";
import type { AgentAction, AgentCall, AgentCommand, CommandEnd, Gate, Hands, TextMatches } from "#protocol/run.ts";
import { codeOf, disk, ensureDirectory, replaceFile, statOrNull } from "#storage/files.ts";
import { type GateRule, type GateScope, REFUSALS, ruleAgainst } from "#execution/gate-rules.ts";
import { git } from "#execution/git.ts";
import { globMatcher, lineMatcher } from "#execution/search.ts";

/** Something is not allowed. Its message is for the model. */
export class Refusal extends StudioError<"PERMISSION_DENIED"> {
  readonly rule: GateRule;
  /** `said`: the words of a person, for the model. */
  constructor(rule: GateRule, cause?: unknown, said: string | null = null) {
    super("PERMISSION_DENIED", { reason: rule === "path.outside" ? "pathEscape" : rule === "file.hardLink" ? "hardLink" : "policy" }, { message: said === null ? REFUSALS[rule] : `${REFUSALS[rule]} The person says: ${said}`, cause });
    this.rule = rule;
  }
}
/** With the code that a host's tools know, so that they can try another spelling. */
const missing = () => Object.assign(new Error("There is no such file or folder."), { code: "ENOENT" });

const MAX_READ_BYTES = 20 * 1024 * 1024;
/** What a search looks into. A larger file is hardly text that somebody wrote. */
const MAX_SEARCHED_BYTES = 2 * 1024 * 1024;
const MAX_SEARCH_MS = 10_000;
/** So many files are read at once. */
const TOGETHER = 32;
const isBinary = (bytes: Uint8Array) => bytes.subarray(0, 8192).includes(0);

/** Where a path leads: below the project's folder, spelled as on the disk. */
interface Place { path: string; absolute: string; stat: BigIntStats | null }

export interface GateOptions extends GateScope {
  /** The project's folder. */
  folder: string;
  /** Once this is aborted, nothing more is let through. */
  signal: AbortSignal;
  onRefusal(refused: { callId: string | null; tool: string; rule: GateRule }): void;
  /** Decides about a command, and asks a person where that is needed. Without it there are none. */
  onCommand?(command: AgentCommand, callId: string, locate: () => Promise<CommandPlace>): Promise<() => Promise<CommandEnd>>;
}
/** The folder of a command: as it is below the project's, and absolute. */
export interface CommandPlace { path: string; absolute: string }

export async function openGate({ folder, signal, onRefusal, onCommand, ...scope }: GateOptions): Promise<Gate> {
  assertSupportedPlatform();
  const root = await disk(realpath(folder));
  // Asked once, before the agent does anything. Git would take a folder with a HEAD, refs and objects for a
  // repository, and an agent can write these, with settings of its own.
  // A command can do the same, and change the `.git` file.
  const [GIT_DIR, GIT_WORK_TREE, GIT_COMMON_DIR] = (await git(root, ["rev-parse", "--path-format=absolute", "--absolute-git-dir", "--show-toplevel", "--git-common-dir"])).split("\n");

  /** Follows every link, and gives the names that are not there yet as they are. */
  async function locate(action: AgentAction, given: string): Promise<Place> {
    if (signal.aborted) throw new Refusal("gate.closed");
    if (given.includes("\0")) throw new Refusal("path.notReadable");
    const names: string[] = [];
    let real: string | null = null;
    for (let at = resolve(root, given); real === null; at = dirname(at)) {
      try {
        real = await realpath(at);
      } catch (error) {
        if (codeOf(error) !== "ENOENT") throw new Refusal("path.notReadable", error);
        if (await statOrNull(at).catch(() => null)) throw new Refusal("path.dangling");
        names.unshift(basename(at));
      }
    }
    const absolute = join(real, ...names);
    const path = relative(root, absolute);
    if (path === ".." || path.startsWith(`..${sep}`) || isAbsolute(path)) throw new Refusal("path.outside");
    const rule = ruleAgainst(action, path, scope);
    if (rule) throw new Refusal(rule);
    const stat = names.length > 0 ? null : await statOrNull(absolute).catch((error: unknown) => { throw new Refusal("path.notReadable", error); });
    return { path, absolute, stat };
  }
  async function existing(action: AgentAction, given: string): Promise<Place & { stat: BigIntStats }> {
    const { stat, ...place } = await locate(action, given);
    if (!stat) throw missing();
    if (!stat.isFile() && !stat.isDirectory()) throw new Refusal("file.special");
    return { ...place, stat };
  }

  /** The bytes of the very file that was judged. */
  async function bytesOf(action: AgentAction, given: string, maxBytes: number): Promise<Uint8Array> {
    const { absolute, path, stat } = await existing(action, given);
    if (!stat.isFile()) throw Object.assign(new Error("This is a folder."), { code: "EISDIR" });
    // NONBLOCK: a pipe that was put there meanwhile must not hang.
    const handle = await open(absolute, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch((error: unknown) => { throw new Refusal("path.notReadable", error); });
    try {
      const opened = await handle.stat({ bigint: true });
      const again = await existing(action, given);
      if (again.path !== path || again.stat.dev !== opened.dev || again.stat.ino !== opened.ino) throw new Refusal("path.moved");
      if (!opened.isFile()) throw new Refusal("file.special");
      if (Number(opened.nlink) > 1) throw new Refusal("file.hardLink");
      if (opened.size > maxBytes) throw new Refusal("file.tooLarge");
      const bytes = await disk(handle.readFile());
      if (holdsPrivateKey(bytes)) throw new Refusal("file.privateKey");
      return bytes;
    } finally {
      await handle.close();
    }
  }

  async function write(given: string, text: string): Promise<void> {
    const { absolute, path, stat } = await locate("change", given);
    if (stat && !stat.isFile()) throw new Refusal("file.special");
    if (!stat && relativePathProblem(path)) throw new Refusal("path.name");
    const parent = dirname(path);
    if (parent !== ".") await ensureDirectory(root, parent);
    const folderBefore = await disk(statOrNull(dirname(absolute)));
    // Another name of the same file, somewhere else, keeps what it had.
    await replaceFile(absolute, Buffer.from(text, "utf8"), stat ? Number(stat.mode) & 0o777 : 0o644, async () => {
      const [again, folderNow] = [await locate("change", given), await statOrNull(dirname(absolute))];
      if (again.path !== path || again.stat?.ino !== stat?.ino || !folderNow?.isDirectory() || folderNow.ino !== folderBefore?.ino || folderNow.dev !== folderBefore.dev) throw new Refusal("path.moved");
    });
  }

  /** The files below a folder that Git does not ignore, by their paths below it. Each is judged again when it is opened. */
  async function filesBelow(action: AgentAction, given: string): Promise<{ absolute: string; files: string[] }> {
    const { absolute, path, stat } = await existing(action, given);
    if (stat.isFile()) return { absolute: dirname(absolute), files: [basename(absolute)] };
    const listed = await git(absolute, ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--deduplicate"], undefined, undefined, { GIT_DIR, GIT_WORK_TREE, GIT_COMMON_DIR });
    const files = listed.split("\0").filter((name) => name !== "" && !name.endsWith("/") && ruleAgainst(action, path === "" ? name : `${path}/${name}`, scope) === null);
    return { absolute, files: files.sort() };
  }

  async function commandPlace(given: string): Promise<CommandPlace> {
    const { path, absolute, stat } = await existing("run", given);
    if (!stat.isDirectory()) throw new Refusal("command.directory");
    return { path, absolute };
  }

  const handsFor = (action: AgentAction, run?: () => Promise<CommandEnd>): Hands => {
    const only = (...actions: AgentAction[]) => { if (!actions.includes(action)) throw new Refusal("gate.closed"); };
    return {
      kindOf: async (path) => ((await existing(action, path)).stat.isDirectory() ? "directory" : "file"),
      async read(path) {
        only("read", "change");
        const bytes = await bytesOf(action, path, MAX_READ_BYTES);
        if (isBinary(bytes)) throw new Refusal("file.notText");
        return bytes;
      },
      async list(path) {
        only("list");
        const { absolute, path: folder } = await existing(action, path);
        // What could not be opened anyway is not named, and nobody has asked for it.
        return (await disk(readdir(absolute))).filter((name) => ruleAgainst(action, folder === "" ? name : `${folder}/${name}`, scope) === null);
      },
      async glob(pattern, path, limit) {
        only("search");
        const { absolute, files } = await filesBelow(action, path);
        return globMatcher(pattern)(files).slice(0, limit).map((file) => join(absolute, file));
      },
      async grep({ path, pattern, glob, isLiteral = false, ignoreCase = false, context = 0, limit }) {
        only("search");
        const matching = lineMatcher(pattern, { isLiteral, ignoreCase });
        const { absolute, files } = await filesBelow(action, path);
        const found: TextMatches = { lines: [], isCut: false };
        const until = performance.now() + MAX_SEARCH_MS;
        let count = 0;
        const chosen = glob === undefined ? files : globMatcher(glob)(files);
        for (let first = 0; first < chosen.length; first += TOGETHER) {
          if (signal.aborted) throw new Refusal("gate.closed");
          const read = await Promise.all(chosen.slice(first, first + TOGETHER).map(async (file) => {
            // What a link leads to is searched where it is.
            const isFile = (await statOrNull(join(absolute, file)).catch(() => null))?.isFile();
            return { file, bytes: isFile ? await bytesOf(action, join(absolute, file), MAX_SEARCHED_BYTES).catch(() => null) : null };
          }));
          for (const { file, bytes } of read) {
            if (!bytes || isBinary(bytes)) continue;
            // One file may take as long as a pattern may, and nothing else of the runner goes on meanwhile.
            await breathe();
            if (performance.now() > until) return { ...found, isCut: true };
            const texts = Buffer.from(bytes).toString("utf8").split("\n").map((line) => line.replace(/\r$/, ""));
            let shown = -1;
            for (const at of matching(texts)) {
              if (count === limit) return { ...found, isCut: true };
              count += 1;
              for (let line = Math.max(shown + 1, at - context); line <= Math.min(texts.length - 1, at + context); line += 1) {
                found.lines.push({ path: file, line: line + 1, text: texts[line], isMatch: line === at });
                shown = line;
              }
              // Shown before as a line around another match.
              const known = found.lines.findLast((one) => one.path === file && one.line === at + 1);
              if (known) known.isMatch = true;
            }
          }
        }
        return found;
      },
      async write(path, text) {
        only("change");
        await write(path, text);
      },
      async run() {
        if (!run) throw new Refusal("gate.closed");
        return run();
      },
    };
  };

  /** One thing at a time: a command could swap a folder between two looks at it. */
  let last: Promise<unknown> = Promise.resolve();
  const inTurn = <T>(work: () => Promise<T>): Promise<T> => {
    const done = last.then(work);
    last = done.catch(() => {});
    return done;
  };

  const ACTIONS: readonly AgentAction[] = ["read", "list", "search", "change", ...(onCommand ? ["run" as const] : [])];
  return {
    async enter({ callId, tool, action, command }: AgentCall): Promise<Hands> {
      const told = (error: unknown) => {
        // What the gate itself cannot do is a no, too.
        const isMissing = codeOf(error) === "ENOENT" || codeOf(error) === "EISDIR";
        const known = error instanceof Refusal || error instanceof StudioError || isMissing ? error as Error : new Refusal("gate.closed", error);
        if (known instanceof Refusal) onRefusal({ callId, tool, rule: known.rule });
        return known;
      };
      const refused = signal.aborted ? "gate.closed" : !ACTIONS.includes(action) ? "tool.unknown" : null;
      if (refused) throw told(new Refusal(refused));
      let run: (() => Promise<CommandEnd>) | undefined;
      if (action === "run") {
        if (typeof command?.text !== "string") throw told(new Refusal("command.unreadable"));
        run = await onCommand!(command, callId, () => commandPlace(command.directory ?? "")).catch((error: unknown) => { throw told(error); });
      }
      const hands = handsFor(action, run);
      // Everything that hands say no to is written down, wherever it comes from.
      return Object.fromEntries(Object.entries(hands).map(([name, work]) => [name, async (...args: never[]) => {
        try {
          return await inTurn(() => (work as (...args: never[]) => Promise<unknown>)(...args));
        } catch (error) {
          // Only a pattern's own mistake is told as it is.
          throw error instanceof SyntaxError ? error : told(error);
        }
      }])) as unknown as Hands;
    },
    refuse(tool) {
      onRefusal({ callId: null, tool, rule: "tool.unknown" });
      return REFUSALS["tool.unknown"];
    },
  };
}
