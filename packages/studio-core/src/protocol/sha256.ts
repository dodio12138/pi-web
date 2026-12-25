import { hash } from "node:crypto";

/** `sha256:<64 lower-case hex>`. The caller names which kind of digest these bytes make. */
export function digestOf<D extends string>(bytes: Uint8Array): D {
  return `sha256:${hash("sha256", bytes, "hex")}` as D;
}
