import { Type, type TProperties } from "typebox";

/** An object that rejects fields the protocol does not define. */
export function strictObject<T extends TProperties>(properties: T) {
  return Type.Object(properties, { additionalProperties: false });
}
