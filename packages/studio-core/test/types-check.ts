// Checked by tsc only: digests and IDs of different kinds are different types.
import type {
  BlobDigest, DocumentOf, LockDigest, PublicError, ResourceManifest, RevisionDigest, StudioId, TreeDigest,
} from "../src/index";
import { StudioError, blobDigest, lockDigest, parseDocument, treeDigest } from "../src/index";

type Same<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false;
const same = <T extends true>(proof: T) => proof;

export function digestsDoNotMix(manifest: ResourceManifest, lock: DocumentOf<"ProjectLock">, tree: DocumentOf<"TreeManifest">) {
  const blob: BlobDigest = blobDigest(new Uint8Array());
  const text: string = blob;
  // @ts-expect-error a blob digest is not a tree digest
  const wrongTree: TreeDigest = blob;
  // @ts-expect-error a tree digest is not a revision digest
  const wrongRevision: RevisionDigest = treeDigest(tree);
  // @ts-expect-error a revision digest is not a lock digest
  const wrongLock: LockDigest = lock.instances[0].revisionDigest;
  // @ts-expect-error plain text is not a digest
  const plain: BlobDigest = "sha256:";
  // @ts-expect-error a resource ID is not a library ID
  const wrongId: StudioId<"library"> = manifest.identity.resourceId;
  same<Same<typeof manifest.treeDigest, TreeDigest>>(true);
  same<Same<ReturnType<typeof lockDigest>, LockDigest>>(true);
  same<Same<ResourceManifest["schemaVersion"], 1>>(true);
  return [text, wrongTree, wrongRevision, wrongLock, plain, wrongId];
}

export function errorsAreDiscriminated(error: PublicError): string {
  switch (error.code) {
    case "UNSUPPORTED_VERSION":
      return error.details.direction;
    case "INVALID_SCHEMA":
      return error.details.issues[0].rule;
    case "UNKNOWN":
      // @ts-expect-error UNKNOWN has no details to read
      return error.details.reason;
    default:
      return error.message;
  }
}

export function detailsMustFitTheCode() {
  // @ts-expect-error details of another code
  return new StudioError("CANCELLED", { reason: "version" });
}

export function documentsAreTyped(value: unknown) {
  const span = parseDocument("SourceSpan", value);
  same<Same<typeof span.startByte, number>>(true);
  // @ts-expect-error not a field
  return span.sourceVersion;
}
