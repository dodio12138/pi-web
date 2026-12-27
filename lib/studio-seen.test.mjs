// What cannot be seen gets its number, and what can stays as it is (M4-ADR-0068).
import assert from "node:assert/strict";
import test from "node:test";
import { seen, seenName } from "./studio-seen.ts";

test("ST-605: every character that hides or turns others round is told, and an emoji of several is one", () => {
  for (const text of ["中文、é\n\tа", "⚙️ 👩‍🚀 👍🏽 ❤️‍🔥 ©"]) assert.equal(seen(text), text);
  assert.equal(seen("a\u202eb\u200dc\u200b\u00ad\r\ufe0f"), "a⟦U+202E⟧b⟦U+200D⟧c⟦U+200B⟧⟦U+00AD⟧⟦U+000D⟧⟦U+FE0F⟧");
  // Beside an emoji, and not a part of it.
  assert.equal(seen("⚙\u202e️\u200da"), "⚙⟦U+202E⟧⟦U+FE0F⟧⟦U+200D⟧a");
  assert.equal(seenName("a\nb\t"), "a⟦U+000A⟧b⟦U+0009⟧");
  assert.equal(seen(seen("\u202e")), seen("\u202e"));
});
