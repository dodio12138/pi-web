import { DOCUMENT_SCHEMAS } from "#protocol/document.ts";
import { PublicErrorSchema } from "#protocol/errors.ts";
import { RULES_KEYWORD } from "#protocol/schema/common.ts";

export const GENERATED_SCHEMA_URL = new URL("./protocol.v1.schema.json", import.meta.url);

/** The JSON Schema (2020-12) other languages read. Generated: run `npm run generate` in this package. */
export function generateJsonSchema(): string {
  const schema = {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    $id: "urn:studio:protocol:v1",
    $comment: `Generated from TypeBox; do not edit. "${RULES_KEYWORD}" names checks JSON Schema cannot express; a reader must make them too.`,
    $defs: { ...DOCUMENT_SCHEMAS, PublicError: PublicErrorSchema },
  };
  return `${JSON.stringify(schema, null, 2)}\n`;
}
