// The content of a backup: the bytes of all its files, one after the other, cut
// into files of one length (M6-ADR-0077). A few large files, because a stick, a
// network disk and a cloud program take minutes for ten thousand small ones, and
// none of these has to know names, modes or links.

import { createHash } from "node:crypto";
import type { FileHandle } from "node:fs/promises";
import { open, rm } from "node:fs/promises";
import { join } from "node:path";
import { StudioError } from "#protocol/errors.ts";
import { type BackupList, type ListedFile, openPart } from "#backup/list.ts";
import { type ContentReader, verified } from "#registry/content-store.ts";
import { objectPath } from "#registry/disk-store.ts";
import { digestMismatch, disk } from "#storage/files.ts";

/** Small enough for a FAT stick, and for a cloud program to begin again with. */
export const VOLUME_BYTES = 256 * 1024 * 1024;
const CHUNK_BYTES = 256 * 1024;
const contentName = (volume: number) => `content-${String(volume + 1).padStart(4, "0")}.bin`;

export class ContentWriter {
  readonly #directory: string;
  readonly #volumeBytes: number;
  #open: { volume: number; handle: FileHandle } | null = null;
  #made = 0;
  /** How many bytes there are. Set back, what was written after that is written over. */
  position = 0;

  constructor(directory: string, volumeBytes: number) {
    this.#directory = directory;
    this.#volumeBytes = volumeBytes;
  }

  async #handleOf(volume: number): Promise<FileHandle> {
    if (this.#open?.volume === volume) return this.#open.handle;
    await this.#close();
    const handle = await disk(open(join(this.#directory, contentName(volume)), volume < this.#made ? "r+" : "wx", 0o600));
    this.#made = Math.max(this.#made, volume + 1);
    this.#open = { volume, handle };
    return handle;
  }

  async #close(isKept = true): Promise<void> {
    const handle = this.#open?.handle;
    this.#open = null;
    try {
      if (isKept) await disk(handle?.sync() ?? Promise.resolve());
    } finally {
      await handle?.close();
    }
  }

  async write(chunk: Uint8Array): Promise<void> {
    for (let from = 0; from < chunk.length;) {
      const at = this.position % this.#volumeBytes;
      const handle = await this.#handleOf((this.position - at) / this.#volumeBytes);
      const { bytesWritten } = await disk(handle.write(chunk, from, Math.min(chunk.length - from, this.#volumeBytes - at), at));
      if (bytesWritten === 0) throw new StudioError("SOURCE_UNAVAILABLE", { reason: "unreachable" });
      from += bytesWritten;
      this.position += bytesWritten;
    }
  }

  /** Takes away what was written over the end, and flushes the rest. */
  async finish(): Promise<void> {
    const volumes = Math.ceil(this.position / this.#volumeBytes);
    if (volumes > 0) await disk((await this.#handleOf(volumes - 1)).truncate(this.position - (volumes - 1) * this.#volumeBytes));
    await this.#close();
    for (let volume = volumes; volume < this.#made; volume += 1) await disk(rm(join(this.#directory, contentName(volume))));
  }

  /** Of all the files that it has made. */
  names(): string[] {
    return Array.from({ length: this.#made }, (_, volume) => contentName(volume));
  }

  /** Lets go of its file. For whoever does not finish. */
  abandon(): Promise<void> {
    return this.#close(false);
  }
}

/** Reads the files of a backup, each compared with its digest. */
export class BackupContent implements ContentReader {
  readonly #directory: string;
  readonly #volumeBytes: number;
  readonly #places = new Map<string, { file: ListedFile; start: number }>();
  #open: { volume: number; handle: FileHandle | null } | null = null;

  constructor(directory: string, { head, files }: Pick<BackupList, "head" | "files">) {
    this.#directory = directory;
    this.#volumeBytes = head.volumeBytes;
    let start = 0;
    for (const file of files) {
      this.#places.set(file.path, { file, start });
      start += file.sizeBytes;
    }
  }

  file(path: string): ListedFile | null {
    return this.#places.get(path)?.file ?? null;
  }

  async #handleOf(volume: number): Promise<FileHandle | null> {
    if (this.#open?.volume !== volume) {
      await this.close();
      this.#open = { volume, handle: await openPart(this.#directory, contentName(volume)) };
    }
    return this.#open!.handle;
  }

  async *#bytes(start: number, length: number): AsyncGenerator<Uint8Array> {
    for (const end = start + length; start < end;) {
      const at = start % this.#volumeBytes;
      const handle = await this.#handleOf((start - at) / this.#volumeBytes);
      const chunk = Buffer.allocUnsafeSlow(Math.min(end - start, this.#volumeBytes - at, CHUNK_BYTES));
      // A disk that does not give a piece of it: that piece is lost like one that was changed.
      const { bytesRead } = await handle?.read(chunk, 0, chunk.length, at).catch(() => null) ?? { bytesRead: 0 };
      if (bytesRead === 0) return;
      yield chunk.subarray(0, bytesRead);
      start += bytesRead;
    }
  }

  /** The bytes of a file. Ends in INTEGRITY_FAILED when they are not all there or not those that were written: act on nothing before that. */
  async *readFile(path: string): AsyncGenerator<Uint8Array> {
    const place = this.#places.get(path);
    if (!place) throw new StudioError("SOURCE_UNAVAILABLE", { reason: "missingBlob" });
    yield* verified(place.file, this.#bytes(place.start, place.file.sizeBytes), digestMismatch);
  }

  /** A small file as a whole. */
  async bytes(path: string, maxBytes: number): Promise<Uint8Array> {
    if ((this.file(path)?.sizeBytes ?? 0) > maxBytes) throw new StudioError("BUDGET_EXCEEDED", { dimension: "content.bytes" });
    const chunks: Uint8Array[] = [];
    for await (const chunk of this.readFile(path)) chunks.push(chunk);
    return Buffer.concat(chunks);
  }

  /** Whether all of it is as it was written. */
  async isSound(path: string, onBytes: (count: number) => void = () => {}): Promise<boolean> {
    try {
      for await (const chunk of this.readFile(path)) onBytes(chunk.length);
      return true;
    } catch (error) {
      if (error instanceof StudioError && error.code === "INTEGRITY_FAILED") return false;
      throw error;
    }
  }

  /** An object of the store, as the release that names it asks for it. */
  async *read(ref: Parameters<ContentReader["read"]>[0]): AsyncGenerator<Uint8Array> {
    const path = `.studio/store/${objectPath(ref)}`;
    if ("maxBytes" in ref && (this.file(path)?.sizeBytes ?? 0) > ref.maxBytes) throw new StudioError("BUDGET_EXCEEDED", { dimension: "content.bytes" });
    yield* this.readFile(path);
  }

  async close(): Promise<void> {
    const handle = this.#open?.handle;
    this.#open = null;
    await handle?.close();
  }
}

/** SHA-256 of what goes through. */
export async function* hashing(chunks: AsyncIterable<Uint8Array>, done: (digest: string, sizeBytes: number) => void): AsyncGenerator<Uint8Array> {
  const hash = createHash("sha256");
  let sizeBytes = 0;
  for await (const chunk of chunks) {
    hash.update(chunk);
    sizeBytes += chunk.length;
    yield chunk;
  }
  done(`sha256:${hash.digest("hex")}`, sizeBytes);
}
