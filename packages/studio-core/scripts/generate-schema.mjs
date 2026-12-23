import { writeFileSync } from "node:fs";
import { GENERATED_SCHEMA_URL, generateJsonSchema } from "../src/protocol/schema/generate.ts";

writeFileSync(GENERATED_SCHEMA_URL, generateJsonSchema());
