// A ContentStore that forgets everything when the process ends. For tests only.
import { createHash } from "node:crypto";
import { StudioError } from "../../src/index.ts";

export function memoryStore() {
  const content = new Map();
  const at = ({ kind, digest }) => `${kind} ${digest}`;
  return {
    /** What is held, by `<kind> <digest>`: tests look at it and damage it. */
    content,
    async has(ref) {
      return content.has(at(ref));
    },
    async put(ref, chunks) {
      const received = [];
      for await (const chunk of chunks) received.push(chunk);
      const bytes = Buffer.concat(received);
      if (bytes.length !== ref.sizeBytes || `sha256:${createHash("sha256").update(bytes).digest("hex")}` !== ref.digest) throw new StudioError("INTEGRITY_FAILED", { reason: "digestMismatch" });
      content.set(at(ref), bytes);
    },
    async *read(ref) {
      const bytes = content.get(at(ref));
      if (!bytes) throw new StudioError("SOURCE_UNAVAILABLE", { reason: "missingBlob" });
      if (bytes.length > ref.maxBytes) throw new StudioError("BUDGET_EXCEEDED", { dimension: "content.bytes" });
      yield bytes;
    },
  };
}
