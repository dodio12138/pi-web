// What Studio remembers in a project of what it put there (M2-ADR-0031):
//
//   .studio/projection.json          one receipt for each file among the project's own
//   .studio/active-generation.json   where the resources are that only agents read
//
// Both change together with the files they are about. They hold for this copy of
// the project only: Git does not see them, and a clone has none.

import { Type, type Static, type TSchema } from "typebox";
import { Compile } from "typebox/compile";
import { canonicalBytes } from "#protocol/canonical.ts";
import { blobDigest } from "#protocol/digest.ts";
import type { DecodeLimits } from "#protocol/decode.ts";
import { StudioError } from "#protocol/errors.ts";
import { readFileInsideRoot, resolveInsideRoot } from "#protocol/fs-path.ts";
import { BindingIdSchema, GenerationIdSchema } from "#protocol/ids.ts";
import { foldPath, pathSetIssues } from "#protocol/path.ts";
import { BlobDigestSchema, DIGEST_PATTERN, InstanceIdSchema, LockDigestSchema, RelativePathSchema, SchemaVersionSchema, type BlobDigest } from "#protocol/schema/common.ts";
import { strictObject } from "#protocol/schema/strict-object.ts";
import { digestOf } from "#protocol/sha256.ts";
import { LOCK_FILE, aboutFile } from "#project/files.ts";
import { STUDIO_DIRECTORY } from "#project/write-lock.ts";
import { parseSealed } from "#registry/numbered-log.ts";
import { PROJECT_FILE } from "#registry/projects.ts";

/** The rule by which no resource may have a file there, or null: what says how the project is put together is not put together itself. */
export function reservedPlace(path: string): string | null {
  const components = path.split("/").map(foldPath);
  if (components.includes(".git")) return "path.versionControl";
  if (components[0] === STUDIO_DIRECTORY) return "path.studioState";
  return [PROJECT_FILE, LOCK_FILE].includes(components[0]) ? "path.projectFile" : null;
}

const SEAL = {
  schemaVersion: SchemaVersionSchema,
  /** Covers all other fields. */
  recordDigest: Type.String({ pattern: DIGEST_PATTERN }),
};

export const ReceiptSchema = strictObject({
  path: RelativePathSchema,
  bindingId: BindingIdSchema,
  instanceId: InstanceIdSchema,
  /** What Studio put there, or found there and took for its own. Of a file that a person kept: what the release had for it then. */
  digest: BlobDigestSchema,
  executable: Type.Boolean(),
  /** `managed`: Studio's, to update and to remove. `owned`: the project's, since it came from a template or a person kept their own. */
  ownership: Type.Union([Type.Literal("managed"), Type.Literal("owned")]),
  /** The directory that project.yaml named for it then; null for the project's root. */
  mountPath: Type.Union([RelativePathSchema, Type.Null()]),
});
export type Receipt = Static<typeof ReceiptSchema>;

const ProjectionSchema = strictObject({ ...SEAL, lockDigest: LockDigestSchema, receipts: Type.Array(ReceiptSchema) });
export type Projection = Omit<Static<typeof ProjectionSchema>, keyof typeof SEAL>;

const GenerationSchema = strictObject({
  ...SEAL,
  generationId: GenerationIdSchema,
  /** The plan that was applied to get here. */
  planDigest: Type.String({ pattern: DIGEST_PATTERN }),
  lockDigest: LockDigestSchema,
  /** `directory` is relative to the project. */
  resources: Type.Array(strictObject({ instanceId: InstanceIdSchema, directory: RelativePathSchema })),
});
export type Generation = Omit<Static<typeof GenerationSchema>, keyof typeof SEAL>;

/** Room for more than 100,000 receipts. */
const LIMITS: DecodeLimits = { maxBytes: 64 * 1024 * 1024, maxDepth: 8, maxNodes: 4_000_000 };

export interface RecordFile<T> {
  path: string;
  /** Null only when there is none. */
  read(root: string): Promise<{ content: T; digest: BlobDigest } | null>;
  bytesOf(content: T): Uint8Array;
}

function recordFile<T extends object>(name: string, documentType: string, schema: TSchema, isSound: (content: T) => boolean): RecordFile<T> {
  const path = `${STUDIO_DIRECTORY}/${name}`;
  const damaged = (cause?: unknown) => new StudioError("INTEGRITY_FAILED", { reason: "corruptRecord" }, {
    message: "This record of what Studio put into the project is damaged, so nothing was changed. If it is moved away, files that are as the lock says are taken over again.", cause,
  });
  const sealed = { documentType, validator: Compile(schema), digestField: "recordDigest", damaged, limits: LIMITS };
  return {
    path,
    read: (root) => aboutFile(path, async () => {
      const { type } = await resolveInsideRoot(root, path);
      if (type === "missing") return null;
      if (type === "directory") throw damaged();
      const bytes = await readFileInsideRoot(root, path, LIMITS.maxBytes);
      const content = parseSealed<T & { schemaVersion?: 1; recordDigest?: string }>(bytes, sealed);
      delete content.schemaVersion;
      delete content.recordDigest;
      if (!isSound(content)) throw damaged();
      return { content, digest: blobDigest(bytes) };
    }, "There is one, but it cannot be read."),
    bytesOf(content) {
      const body = { schemaVersion: 1, ...content };
      const bytes = Buffer.from(`${JSON.stringify({ ...body, recordDigest: digestOf(canonicalBytes(body)) }, null, 1)}\n`);
      // One that cannot be read back would close the project.
      if (bytes.length > LIMITS.maxBytes) throw new StudioError("BUDGET_EXCEEDED", { dimension: "receipts" }, { message: "These are too many files for one project." });
      return bytes;
    },
  };
}

/** Whether these can be the receipts of one project: no two for one place, none for a file that is never Studio's, and each below its mount. */
const areReceipts = ({ receipts }: Projection) => pathSetIssues(receipts.map(({ path }) => ({ path, type: "file" }))).length === 0
  && receipts.every(({ path, ownership, mountPath }) => !reservedPlace(path) && (mountPath === null ? ownership === "owned" : path.startsWith(`${mountPath}/`)));

export const projectionFile = recordFile<Projection>("projection.json", "Projection", ProjectionSchema, areReceipts);
export const generationFile = recordFile<Generation>("active-generation.json", "Generation", GenerationSchema, () => true);
