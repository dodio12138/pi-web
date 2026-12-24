// studio.yaml: which Studio a directory is. Everything else about it lives in
// the directories beside this file.

import type { Static } from "typebox";
import { StudioIdSchema } from "#protocol/ids.ts";
import { LabelSchema, SchemaVersionSchema } from "#protocol/schema/common.ts";
import { strictObject } from "#protocol/schema/strict-object.ts";

export const StudioManifestSchema = strictObject({
  schemaVersion: SchemaVersionSchema,
  studioId: StudioIdSchema,
  name: LabelSchema,
});
export type StudioManifest = Static<typeof StudioManifestSchema>;
