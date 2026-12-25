// Changing the bindings in a project.yaml that a person also writes
// (M2-ADR-0029). Their text is exchanged and every other byte stays. Whether
// that was right is not left to the exchange: the result is read back.

import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { dump } from "js-yaml";
import { canonicalize } from "#protocol/canonical.ts";
import { DEFAULT_DECODE_LIMITS } from "#protocol/decode.ts";
import { parseYamlDocument } from "#protocol/document.ts";
import { StudioError } from "#protocol/errors.ts";
import { readFileInsideRoot } from "#protocol/fs-path.ts";
import type { Binding } from "#protocol/project.ts";
import { aboutFile, type ManifestFile } from "#project/files.ts";
import { withProjectLock } from "#project/write-lock.ts";
import { PROJECT_FILE } from "#registry/projects.ts";
import { replaceFile } from "#storage/files.ts";

/** The `bindings` of a project.yaml as this code writes them. */
export const bindingsYaml = (bindings: readonly Binding[]) => dump({ bindings }, { noRefs: true });

/** Null unless the old bindings stand there exactly as `bindingsYaml` writes them. Otherwise something in them, such as a comment, would be lost. */
function exchange(text: string, before: readonly Binding[], after: readonly Binding[]): string | null {
  for (const lineBreak of text.includes("\r\n") ? ["\r\n", "\n"] : ["\n"]) {
    const [old, fresh] = [before, after].map((bindings) => bindingsYaml(bindings).slice(0, -1).replaceAll("\n", lineBreak));
    // Between two line breaks, so that nothing else stands on its first or last line.
    const start = `${lineBreak}${text}${lineBreak}`.indexOf(`${lineBreak}${old}${lineBreak}`);
    if (start >= 0) return text.slice(0, start) + fresh + text.slice(start + old.length);
  }
  return null;
}

/** The file with these bindings instead of its own, or null where a program cannot put them in without a loss. */
export function withBindings({ manifest, bytes }: Pick<ManifestFile, "manifest" | "bytes">, bindings: Binding[]): Uint8Array | null {
  const text = exchange(Buffer.from(bytes).toString("utf8"), manifest.bindings, bindings);
  if (text === null) return null;
  const next = Buffer.from(text, "utf8");
  try {
    return canonicalize(parseYamlDocument("ProjectManifest", next)) === canonicalize({ ...manifest, bindings }) ? next : null;
  } catch (error) {
    if (error instanceof StudioError) return null;
    throw error;
  }
}

const stale = (cause?: unknown) => new StudioError("PLAN_STALE", { changed: ["manifest"] }, { message: "Something else changed it in the meantime, so nothing was written. Do it again.", cause });

/**
 * Writes project.yaml if it still is what was read. No other Studio process
 * can change it in between, but an editor can: what it saves after the last look
 * and before the replacement is lost.
 */
export async function replaceManifest({ project: { root }, bytes }: { project: Pick<ManifestFile["project"], "root">; bytes: Uint8Array }, next: Uint8Array): Promise<void> {
  const target = join(root, PROJECT_FILE);
  await withProjectLock(root, () => aboutFile(PROJECT_FILE, async () => {
    const { mode } = await lstat(target).catch((error: unknown) => { throw stale(error); });
    await replaceFile(target, next, mode & 0o7777, async () => {
      const now = await readFileInsideRoot(root, PROJECT_FILE, DEFAULT_DECODE_LIMITS.maxBytes).catch((error: unknown) => { throw stale(error); });
      if (Buffer.compare(now, bytes) !== 0) throw stale();
    });
  }));
}
