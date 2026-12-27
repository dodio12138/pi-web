// Damages a Studio, and does exactly what the look at it then says.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { rmSync } from "node:fs";
import { main } from "../../scripts/studio-cli.mjs";
import { examineStudio } from "../../src/doctor/index.ts";

export const examine = (studioRoot, options) => examineStudio({ studioRoot, pauseMs: 0, ...options });
/** Each finding in few words, without what harms nothing. */
export const brief = ({ findings }) => findings.filter(({ severity }) => severity !== "note").map(({ rule, what, name }) => [rule, ...(what ? [what] : name && !/^(\/|prj_)/.test(name) ? [name] : [])].join(" ")).sort();

async function run(words) {
  let text = "";
  const add = (more) => { text += more; };
  const code = await main(words, { out: add, err: add });
  // 3 also says that a part is lost, which is so.
  assert.notEqual(code, 2, `${words.join(" ")}: the command line is wrong`);
  assert.ok(code !== 1 && !/^[A-Z_]+: /.test(text), `${words.join(" ")}: ${text}`);
  return text;
}
/** What a preview says to do comes after it. */
async function studio(words) {
  if (words.includes("--apply") || ["init", "backup"].includes(words[0]) || words[1] === "list" || words[1] === "rebuild" || (words[0] === "project" && words[1] !== "bind") || ["publish", "lifecycle"].includes(words[1]) || words[0] === "source") return run(words);
  if (words[0] === "resolve") {
    const { plan } = JSON.parse(await run([...words, "--json"]));
    return run(["apply", words[1], "--digest", plan.digest, ...words.slice(2).filter((word) => word !== "--preview")]);
  }
  // First, because names of files can come last.
  if (words[1] === "keep") return run(["--digest", JSON.parse(await run(["--json", ...words])).digest, "--apply", ...words]);
  await run(words);
  return run([...words, "--apply"]);
}
/** `fill`: what only a person knows, by what stands in its place. */
export async function follow({ commands }, fill = {}) {
  for (const [program, ...words] of commands) {
    const said = words.map((word) => (word.startsWith("<") ? fill[word] ?? assert.fail(`nobody knows ${word}`) : word));
    if (program === "studio") await studio(said);
    else execFileSync(program, said, { stdio: "pipe" });
  }
}

/** A place on the disk that can be brought back to how it is now. */
export function savepoint(place) {
  const saved = `${place}.saved`;
  execFileSync("cp", ["-pR", place, saved]);
  return {
    restore() {
      execFileSync("chmod", ["-R", "u+w", place]);
      rmSync(place, { recursive: true, force: true });
      execFileSync("cp", ["-pR", saved, place]);
    },
    remove: () => { execFileSync("chmod", ["-R", "u+w", saved]); rmSync(saved, { recursive: true, force: true }); },
  };
}
