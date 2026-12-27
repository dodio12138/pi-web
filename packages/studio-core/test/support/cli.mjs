// The command line in this process, which is much faster than starting one each time.
import assert from "node:assert/strict";
import { COMMANDS, main } from "../../scripts/studio-cli.mjs";

/** The text of one command, which must end with this code. It may name folders of this machine. */
export async function printed(args, code = 0) {
  let written = "";
  const add = (text) => { written += text; };
  const status = await main(args, { out: add, err: add });
  assert.equal(status, code, `${args.slice(0, 2).join(" ")}: ${written}`);
  return written;
}
/** Runs one command, which must end with this code, and returns its JSON or its text. */
export async function studio(args, code = 0) {
  const written = await printed(args, code);
  assert.doesNotMatch(written, /\n\s+at |studio-storage/, "a stack trace or a private path");
  return args.includes("--json") ? JSON.parse(written) : written;
}

/** The names of all commands of a group. */
export const commandsOf = (group) => Object.keys(COMMANDS).flatMap((name) => (name.startsWith(`${group} `) ? name.split(" ")[1] : [])).sort();
