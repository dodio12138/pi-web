// The command line in this process, which is much faster than starting one each time.
import assert from "node:assert/strict";
import { main } from "../../scripts/studio-cli.mjs";

/** Runs one command, which must end with this code, and returns its JSON or its text. */
export async function studio(args, code = 0) {
  let written = "";
  const add = (text) => { written += text; };
  const status = await main(args, { out: add, err: add });
  assert.equal(status, code, `${args.slice(0, 2).join(" ")}: ${written}`);
  assert.doesNotMatch(written, /\n\s+at |studio-storage/, "a stack trace or a private path");
  return args.includes("--json") ? JSON.parse(written) : written;
}
