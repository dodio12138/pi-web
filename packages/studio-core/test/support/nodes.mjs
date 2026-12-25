// Random Markdown and random sessions, with what a simple model says about them.
import { entry, header, reply, user } from "../../../studio-adapter-pi/test/support/sessions.mjs";

/** A text written block by block, and the blocks as they were written, headings beside what follows them. */
export function randomMarkdown({ below, pick }) {
  const words = ["引擎", "用 Rust", "**ECS**", "Vulkan 🦀", "é", "（一）", "a|b", "C++", "1. 里面", "`x`"];
  // Nothing at the beginning that would make it another block.
  const line = () => `文${Array.from({ length: 1 + below(4) }, () => pick(words)).join("，")}`;
  const leaves = [
    () => ["paragraph", Array.from({ length: 1 + below(3) }, line)],
    () => ["code", ["```js", "- 不是条目", "", "# 不是标题", "  | 不是 | 表格 |", "```"]],
    () => ["code", ["~~~~", "```", line(), "~~~~"]],
    () => ["table", ["| 甲 | 乙 |", "|---|:-:|", `| ${line().replaceAll("|", "")} | 2 |`]],
    () => ["quote", ["> - 引用", "> ```", `> ${line()}`]],
    () => ["rule", ["***"]],
  ];
  let text = "";
  const writeLeaf = ([shape, lines], indent, start = text.length) => {
    text += lines.map((one, index) => (index > 0 && one !== "" ? indent : "") + one).join("\n");
    return { shape, start, end: text.length, parts: [] };
  };
  const writeItem = (indent, depth) => {
    const start = text.length;
    const marker = pick(["- ", "* ", "1. ", "12) ", "-   "]);
    text += marker;
    const inner = indent + " ".repeat(marker.length);
    const parts = [writeLeaf(["paragraph", [line()]], inner, start)];
    for (let more = depth < 4 ? below(3) : 0; more > 0; more -= 1) {
      text += `\n\n${inner}`;
      parts.push(below(2) ? writeItem(inner, depth + 1) : writeLeaf(pick(leaves)(), inner));
    }
    return { shape: "item", start, end: text.length, parts: parts.length === 1 ? [] : parts };
  };
  const blocks = Array.from({ length: 1 + below(8) }, (_, index) => {
    if (index > 0) text += "\n\n";
    const kind = below(3);
    if (kind === 0) return writeItem("", 0);
    if (kind === 1) return writeLeaf(pick(leaves)(), "");
    const level = 1 + below(4);
    return { ...writeLeaf(["heading", [`${"#".repeat(level)} ${line()}`]], ""), level };
  });
  return { text, blocks };
}

/**
 * A session with branches, tools, summaries and entries that only set something,
 * and for each entry its parent, type and what it names.
 */
export function randomSession({ below, pick }, count) {
  const made = [];
  const lines = [header({ id: `s${below(1e9)}` })];
  for (let index = 0; index < count; index += 1) {
    // Mostly straight on, sometimes back to any entry before.
    const parent = index === 0 ? null : below(5) === 0 ? pick(made) : made.at(-1);
    const id = `e${index}`;
    const parentId = parent?.id ?? null;
    const path = [];
    for (let at = parent; at; at = at.parent) path.unshift(at);
    const calls = path.flatMap((one) => one.calls ?? []);
    const one = { id, parent, type: pick(["user", "reply", "reply", "call", "result", "result", "setting", "compaction"]) };
    if (one.type === "result" && calls.length === 0) one.type = "user";
    const text = randomMarkdown({ below, pick }).text;
    if (one.type === "user") lines.push(user(id, parentId, text));
    if (one.type === "reply") lines.push(reply(id, parentId, text));
    if (one.type === "call") {
      one.calls = Array.from({ length: 1 + below(2) }, (_, call) => `${id}:${call}`);
      lines.push(reply(id, parentId, "", { content: [{ type: "thinking", thinking: "MARKEDTHOUGHT" }, { type: "text", text }, ...one.calls.map((call) => ({ type: "toolCall", id: call, name: "read", arguments: { path: "MARKEDARGUMENT" } }))] }));
    }
    if (one.type === "result") {
      one.answers = pick(calls);
      one.isError = below(3) === 0;
      lines.push(entry("message", id, parentId, { message: { role: "toolResult", toolCallId: one.answers, toolName: "read", content: [{ type: "text", text: `# 输出\n- ${id}` }, { type: "image", data: "MARKEDIMAGE", mimeType: "image/png" }], isError: one.isError } }));
    }
    if (one.type === "setting") lines.push(entry("model_change", id, parentId, { provider: "p", modelId: "m" }));
    if (one.type === "compaction") {
      one.keeps = below(4) === 0 || path.length === 0 ? "none" : pick(path).id;
      lines.push(entry("compaction", id, parentId, { summary: "MARKEDSUMMARY", firstKeptEntryId: one.keeps, tokensBefore: 1 }));
    }
    made.push(one);
  }
  return { lines, made };
}
