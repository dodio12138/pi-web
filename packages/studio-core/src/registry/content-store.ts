// The port to content-addressed storage, and putting a release's content into
// it. What a store must do is fixed by the contract tests in
// test/support/content-store-contract.mjs (M1-ADR-0022); disk-store.ts is one.

import { createHash } from "node:crypto";
import { canonicalBytes } from "#protocol/canonical.ts";
import { blobDigest } from "#protocol/digest.ts";
import { parseJsonDocument } from "#protocol/document.ts";
import { StudioError, toStudioError, type PublicError } from "#protocol/errors.ts";
import { withFileInsideRoot } from "#protocol/fs-path.ts";
import type { TreeManifest } from "#protocol/manifest.ts";
import type { BlobDigest, RevisionDigest, TreeDigest } from "#protocol/schema/common.ts";
import { chunksOf, draftChanged, isReplaced } from "#registry/draft-files.ts";
import type { Layout, ValidatedDraft } from "#registry/draft.ts";
import { fileError } from "#storage/files.ts";

/** Each kind is a space of its own: a blob is never answered for as a tree. */
export type ContentRef = { sizeBytes: number } & (
  | { kind: "blob"; digest: BlobDigest }
  | { kind: "tree"; digest: TreeDigest }
  | { kind: "manifest"; digest: RevisionDigest }
);

/** Content of which only the digest is known, as a release record names its manifest. More than `maxBytes` is BUDGET_EXCEEDED. */
export type ContentLookup = Pick<ContentRef, "kind" | "digest"> & { maxBytes: number };

export interface ContentStore {
  /**
   * Whether `put` can be left out: false when the content is missing or plainly
   * wrong, true only when it is as durable as after `put`. Not a proof: bytes
   * that changed without a visible trace are found by reading.
   */
  has(ref: ContentRef): Promise<boolean>;
  /**
   * Stores `content` durably under `ref`, or fails and leaves nothing visible:
   * when its bytes or length are not those of `ref`, and when `content` itself
   * throws, in which case that error is passed on. Storing what is already
   * there succeeds, and replaces what is there but damaged. The store may keep
   * the chunks.
   */
  put(ref: ContentRef, content: AsyncIterable<Uint8Array>): Promise<void>;
  /**
   * The stored bytes. Missing content is SOURCE_UNAVAILABLE (`missingBlob`), known
   * damage INTEGRITY_FAILED. **Chunks are verified only once the iteration has
   * ended without an error**: act on nothing before that. It checks no permission;
   * release-reader.ts does.
   */
  read(ref: ContentRef | ContentLookup): AsyncIterable<Uint8Array>;
}

/** All that reading needs, which an export's directory can do, too. */
export type ContentReader = Pick<ContentStore, "read">;

export async function* once(bytes: Uint8Array): AsyncGenerator<Uint8Array> {
  yield bytes;
}

/** The chunks, ending in an error of this kind unless they are the bytes that `ref` names. */
export async function* verified(ref: Pick<ContentRef, "digest" | "sizeBytes">, chunks: AsyncIterable<Uint8Array>, wrong: () => StudioError): AsyncGenerator<Uint8Array> {
  const hash = createHash("sha256");
  let length = 0;
  for await (const chunk of chunks) {
    length += chunk.length;
    if (length > ref.sizeBytes) throw wrong();
    hash.update(chunk);
    yield chunk;
  }
  if (length !== ref.sizeBytes || `sha256:${hash.digest("hex")}` !== ref.digest) throw wrong();
}

/** Content read back and compared. What the store says about itself is not enough. */
const readVerified = (store: ContentReader, ref: ContentRef) => verified(ref, store.read(ref), () =>
  new StudioError("INTEGRITY_FAILED", { reason: "digestMismatch" }, { message: "The content store does not hold the bytes that were published." }));

async function assertStored(store: ContentReader, ref: ContentRef): Promise<void> {
  const chunks = readVerified(store, ref);
  while (!(await chunks.next()).done) { /* Only how it ends matters. */ }
}

async function putFile(store: ContentStore, ref: ContentRef, directory: string, path: string): Promise<void> {
  let isOpen = false;
  try {
    await withFileInsideRoot(directory, path, { refuseHardLinks: true }, (handle) => {
      isOpen = true;
      return store.put(ref, verified(ref, chunksOf(handle, ref.sizeBytes), draftChanged));
    });
  } catch (error) {
    if (!isOpen && error instanceof StudioError && isReplaced(error)) throw draftChanged(error);
    throw error;
  }
}

/** Whether reading failed because of the content, so that storing it again may help. A store that claims to have what it cannot find is beyond that. */
async function isRepairable(store: ContentStore, ref: ContentRef, error: unknown): Promise<boolean> {
  if (!(error instanceof StudioError)) return false;
  if (error.code === "INTEGRITY_FAILED") return true;
  return error.code === "SOURCE_UNAVAILABLE" && (error as StudioError<"SOURCE_UNAVAILABLE">).details.reason === "missingBlob" && !await store.has(ref);
}

export interface ContentSource {
  ref: ContentRef;
  /** Stores it. May be asked for twice. */
  put(): Promise<void>;
}

/** Puts all of it into the store, then proves that it is there. Damaged content is stored again, once. */
export async function storeAll(store: ContentStore, all: readonly ContentSource[]): Promise<void> {
  try {
    for (const { ref, put } of all) if (!await store.has(ref)) await put();
    for (const { ref, put } of all) {
      try {
        await assertStored(store, ref);
      } catch (error) {
        if (!await isRepairable(store, ref, error)) throw error;
        await put();
        await assertStored(store, ref);
      }
    }
  } catch (error) {
    throw storeError(error);
  }
}

const NOT_MOVED: Layout = { into: "", made: new Map() };

/** A document in the canonical order of its digest, so that its bytes hash to it. */
function documentSource(store: ContentStore, kind: "tree" | "manifest", document: object, digest: string): ContentSource {
  const bytes = canonicalBytes(document);
  if ((blobDigest(bytes) as string) !== digest) throw new StudioError("INTEGRITY_FAILED", { reason: "digestMismatch" });
  const ref = { kind, digest, sizeBytes: bytes.length } as ContentRef;
  return { ref, put: () => store.put(ref, once(bytes)) };
}

/** Everything that a tree consists of, from the directory that has its files. */
function treeSources(store: ContentStore, directory: string, tree: TreeManifest, digest: string, { into, made }: Layout = NOT_MOVED): ContentSource[] {
  const blobs = new Map<string, ContentSource>();
  for (const entry of tree.entries) {
    if (entry.type !== "file") continue;
    const ref: ContentRef = { kind: "blob", digest: entry.blobDigest, sizeBytes: entry.sizeBytes };
    const own = made.get(entry.path);
    blobs.set(entry.blobDigest, { ref, put: () => (own ? store.put(ref, once(own)) : putFile(store, ref, directory, into === "" ? entry.path : entry.path.slice(into.length + 1))) });
  }
  return [...blobs.values(), documentSource(store, "tree", tree, digest)];
}

/** Puts a draft's blobs, tree and manifest into the store. */
export const storeDraft = async (store: ContentStore, directory: string, { tree, manifest, revisionDigest, layout }: ValidatedDraft): Promise<void> =>
  storeAll(store, [...treeSources(store, directory, tree, manifest.treeDigest, layout), documentSource(store, "manifest", manifest, revisionDigest)]);
/** Puts back what the store lacks of a tree. A file that is another one by now is an error. */
export const storeTree = async (store: ContentStore, directory: string, tree: TreeManifest, digest: TreeDigest, layout: Layout): Promise<void> => storeAll(store, treeSources(store, directory, tree, digest, layout));

/** A whole document, of which only the digest is known. */
export async function readDocument(store: ContentReader, ref: ContentLookup): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for await (const chunk of store.read(ref)) {
      length += chunk.length;
      if (length > ref.maxBytes) throw new StudioError("BUDGET_EXCEEDED", { dimension: "content.bytes" });
      chunks.push(chunk);
    }
  } catch (error) {
    throw storeError(error);
  }
  const bytes = Buffer.concat(chunks);
  // The store's word is not enough.
  if ((blobDigest(bytes) as string) !== ref.digest) throw new StudioError("INTEGRITY_FAILED", { reason: "digestMismatch" });
  return bytes;
}

/** One file of a tree. As with `ContentStore.read`: act on nothing before the end. */
export async function* readBlob(store: ContentReader, digest: BlobDigest, sizeBytes: number): AsyncGenerator<Uint8Array> {
  try {
    yield* readVerified(store, { kind: "blob", digest, sizeBytes });
  } catch (error) {
    throw storeError(error);
  }
}

/** An object that is not there, or is not what its digest says. */
export interface ContentProblem {
  object: Pick<ContentRef, "kind" | "digest">;
  error: PublicError;
}

/** More than the largest tree of a draft: 20,000 paths of up to 3 KiB each. */
const TREE_LIMITS = { maxBytes: 128 * 1024 * 1024, maxDepth: 3, maxNodes: Infinity };

export async function readTree(store: ContentReader, digest: TreeDigest): Promise<TreeManifest> {
  return parseJsonDocument("TreeManifest", await readDocument(store, { kind: "tree", digest, maxBytes: TREE_LIMITS.maxBytes }), {}, TREE_LIMITS);
}

/** Reads trees back, each with every blob it names. A blob that several of them share is read once. */
export function treeChecker(store: ContentStore): (digest: TreeDigest) => Promise<ContentProblem[]> {
  const failures = new Map<string, PublicError | null>();
  return async (digest) => {
    let tree: TreeManifest;
    try {
      tree = await readTree(store, digest);
    } catch (error) {
      return [{ object: { kind: "tree", digest }, error: storeError(error).toPublic() }];
    }
    const problems = new Map<string, ContentProblem>();
    for (const entry of tree.entries) {
      if (entry.type !== "file") continue;
      const { blobDigest: blob, sizeBytes } = entry;
      const name = `${blob} ${sizeBytes}`;
      if (!failures.has(name)) failures.set(name, await assertStored(store, { kind: "blob", digest: blob, sizeBytes }).then(() => null, (error) => storeError(error).toPublic()));
      const error = failures.get(name);
      if (error) problems.set(name, { object: { kind: "blob", digest: blob }, error });
    }
    return [...problems.values()];
  };
}

/** What a store threw, in public form. */
export function storeError(error: unknown): StudioError {
  const isSystemError = typeof (error as NodeJS.ErrnoException | null)?.syscall === "string";
  return isSystemError ? fileError(error) : toStudioError(error);
}
