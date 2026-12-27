// Projects to which the command line applies what it showed, and what is in them afterwards.
import { spawnSync } from "node:child_process";
import { lstatSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { dump } from "js-yaml";
import { createId, parseYamlDocument } from "../../src/index.ts";
import { studio } from "./cli.mjs";
import { projectSetting } from "./projects.mjs";

export const keyOf = ({ libraryId, resourceId }) => `${libraryId}/${resourceId}`;
export const requires = ({ libraryId, resourceId }, range = "^1.0.0") => [{ target: { libraryId, resourceId }, range, type: "required" }];

/** projectSetting() with its projects on the command line. */
export async function appliedSetting(t, names) {
  const setting = await projectSetting(t, names);
  const { place, studioRoot, projects, add } = setting;
  const run = (args, code) => studio([...args, "--studio", studioRoot], code);
  const preview = (project, args = [], code = 0) => run(["resolve", projects[project], "--preview", ...args, "--json"], code);
  const rootOf = (project) => join(place, project);
  const apply = (project, digest, args = [], code = 0) => run(["apply", projects[project], "--digest", digest, ...args, "--json"], code);
  return {
    ...setting, run, preview, apply,
    rootOf,
    /** Shared ones, by kind: `files` are the whole tree, for a template those below files/. */
    skill: (slug, files, more) => add("shared", { slug, files: { "SKILL.md": `# ${slug}`, ...files }, ...more }),
    asset: (slug, files, more) => add("shared", { slug, kind: "asset", files, entrypoints: { main: Object.keys(files)[0] }, ...more }),
    template: (slug, files, more) => add("shared", {
      slug, kind: "template", files: { "template.yaml": "x", ...Object.fromEntries(Object.entries(files).map(([path, content]) => [`files/${path}`, content])) }, entrypoints: { template: "template.yaml" }, ...more,
    }),
    bind: (project, release, ...more) => run(["project", "bind", projects[project], keyOf(release), ...more, "--apply"]),
    /** Writes all bindings at once, which is faster than a command for each: `[release, mount]`, the mount being "agent-only", or a mode with a path. */
    setBindings(project, bindings) {
      const file = join(rootOf(project), "project.yaml");
      const manifest = parseYamlDocument("ProjectManifest", readFileSync(file));
      manifest.bindings = bindings.map(([{ libraryId, resourceId }, mount = { mode: "agent-only" }, range = "^1.0.0"]) => ({
        bindingId: manifest.bindings.find(({ target }) => target.resourceId === resourceId)?.bindingId ?? createId("binding"), target: { libraryId, resourceId }, range, features: [], updateMode: "manual", mount,
      }));
      writeFileSync(file, dump(manifest, { noRefs: true }));
    },
    unbind: (project, release) => run(["project", "unbind", projects[project], keyOf(release), "--apply"]),
    /** Shows what there is to do and does it. */
    async install(project, ...args) {
      const { plan } = await preview(project, args);
      return apply(project, plan.digest, args);
    },
  };
}

/** Every file of a project, Studio's own included, as `mode content`: all that an apply decides, without what is new each time and what is only used while it runs. */
export function contentOf(root) {
  const isPassing = (name) => /^\.studio\/(staging($|\/)|write-lock\.sqlite)|^\.git($|\/)/.test(name);
  return Object.fromEntries(readdirSync(root, { recursive: true }).filter((name) => !isPassing(name)).sort().flatMap((name) => {
    const stat = lstatSync(join(root, name));
    if (stat.isDirectory()) return [[name, "/"]];
    const text = readFileSync(join(root, name), "latin1");
    const isRecord = name === ".studio/active-generation.json";
    return [[name, `${(stat.mode & 0o777).toString(8)} ${isRecord ? text.replace(/gen_[-0-9a-f]{36}/, "gen_<new>").replace(/"recordDigest": .*/, "") : text}`]];
  }));
}
export const generationOf = (root) => JSON.parse(readFileSync(join(root, ".studio/active-generation.json"), "utf8"));
export const receiptsOf = (root) => JSON.parse(readFileSync(join(root, ".studio/projection.json"), "utf8")).receipts;

/** Git in one directory, which knows nothing of this machine's settings. */
/** Without the maintenance that Git leaves running behind a commit: its files would come and go while a test looks. */
export const gitIn = (directory, home) => (...args) => {
  const env = { PATH: process.env.PATH, HOME: home, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", LC_ALL: "C" };
  const { status, stdout, stderr } = spawnSync("git", ["-c", "gc.auto=0", "-c", "maintenance.auto=false", "-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], { cwd: directory, env, encoding: "utf8" });
  if (status !== 0) throw new Error(`git ${args[0]}: ${stderr}`);
  return stdout;
};
