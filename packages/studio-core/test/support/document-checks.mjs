// Checks for committed text: links that lead nowhere, and things that belong to one person's machine.
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";

/** All files below a directory. */
export function filesBelow(directory) {
  return readdirSync(directory, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name))
    .filter((path) => !path.split(sep).includes("node_modules") && !path.endsWith(".DS_Store"));
}

/** Whether every part of the path is spelled as on disk; macOS would also accept another case, Linux would not. */
function existsExactly(root, path) {
  const parts = relative(root, path).split(sep).filter(Boolean);
  if (parts[0] === "..") return false;
  let current = root;
  for (const part of parts) {
    if (!existsSync(current) || !statSync(current).isDirectory() || !readdirSync(current).includes(part)) return false;
    current = join(current, part);
  }
  return existsSync(current);
}

/** Markdown with code blocks and inline code blanked out. */
const withoutCode = (text) => text.replace(/^( {0,3})(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:^ {0,3}\2[`~]*[ \t]*$|$(?![\s\S]))/gm, "").replace(/(`+)(?!`)[\s\S]*?[^`]\1(?!`)/g, "");

/** GitHub's heading anchors. */
function anchorsOf(path) {
  const seen = new Map();
  const text = withoutCode(readFileSync(path, "utf8").replace(/`([^`\n]*)`/g, "$1"));
  const anchors = [...text.matchAll(/^ {0,3}#{1,6}[ \t]+(.+?)[ \t#]*$/gm)].map(([, heading]) => {
    const slug = heading.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1").toLowerCase().replace(/[^\p{L}\p{N}\p{M}\p{Pc} -]/gu, "").replaceAll(" ", "-");
    const repeat = seen.get(slug) ?? 0;
    seen.set(slug, repeat + 1);
    return repeat === 0 ? slug : `${slug}-${repeat}`;
  });
  return new Set([...anchors, ...[...text.matchAll(/<a\s+(?:id|name)="([^"]+)"/g)].map(([, id]) => id)]);
}

/** Relative links of a Markdown file whose file, or heading, does not exist inside `root`. */
export function brokenLinks(root, path) {
  const text = withoutCode(readFileSync(path, "utf8"));
  const targets = [
    ...text.matchAll(/\]\(\s*(?:<([^>\n]*)>|((?:[^\s()]|\([^\s()]*\))+))(?:\s+(?:"[^"]*"|'[^']*'|\([^)]*\)))?\s*\)/g),
    ...text.matchAll(/^ {0,3}\[[^\]\n]+\]:\s*(?:<([^>\n]*)>|(\S+))/gm),
    ...text.matchAll(/<(?:a|img)\s[^>]*?(?:href|src)="([^"]*)"/g),
  ].map((match) => match[1] ?? match[2]);
  return targets.filter((target) => {
    if (/^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith("//")) return false;
    const [file, anchor] = target.split("#");
    let decoded;
    try {
      decoded = [file.split("?")[0], anchor ?? ""].map(decodeURIComponent);
    } catch {
      return true;
    }
    const resolved = decoded[0] === "" ? path : resolve(decoded[0].startsWith("/") ? root : dirname(path), `./${decoded[0]}`);
    if (!existsExactly(root, resolved)) return true;
    return decoded[1] !== "" && resolved.endsWith(".md") && !anchorsOf(resolved).has(decoded[1].toLowerCase());
  });
}

const PRIVATE = {
  // A person's directory, in any system's notation, URL-encoded or escaped included; not a folder that is merely called home.
  homePath: /(?<![\w.@-])(?:\/|%2F|\\\/)(?:Users|home)(?:\/|%2F|\\\/)(?!(?:someone|user|username|name|you|example|runner|node)\b)[\p{L}\p{N}._-]+|\/root\/\.\w|[A-Z]:(?:\\{1,2}|\/)Users(?:\\{1,2}|\/)[\p{L}\p{N}._-]+/iu,
  // This machine's scratch directories mean nothing elsewhere.
  temporaryPath: /\/private\/(?:tmp|var)\/[\w.-]+|\/var\/folders\/\w+/,
  privateKey: /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  token: /\b(?:sk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_\w{20,}|glpat-[\w-]{20,}|npm_[A-Za-z0-9]{30,}|xox[abeoprs]-[\w-]{10,}|(?:AKIA|ASIA)[A-Z0-9]{16}|AIza[\w-]{30,}|hf_[A-Za-z0-9]{30,}|eyJ[\w-]{10,}\.eyJ[\w-]{10,}\.[\w-]{10,})/,
  authorization: /\b(?:Bearer|Basic)\s+[A-Za-z0-9+/_=.-]{20,}/,
  urlPassword: /\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@"'`]+:[^\s/@"'`]{3,}@/i,
  // A value given to a secret's name: long, unbroken and with a digit, so prose and code do not match.
  assignedSecret: /(?:password|passwd|secret|token|api[_-]?key|access[_-]?key)["']?\s*[:=]\s*["']?(?=[\w+/.-]*\d)[\w+/.-]{12,}/i,
};

/** What kinds of private content a text holds, with the line of the first of each. Never the content itself. */
export function privateContent(text) {
  return Object.entries(PRIVATE).flatMap(([kind, pattern]) => {
    const match = pattern.exec(text);
    return match ? [`${kind} on line ${text.slice(0, match.index).split("\n").length}`] : [];
  });
}
