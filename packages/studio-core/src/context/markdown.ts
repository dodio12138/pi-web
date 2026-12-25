// Where the blocks of a Markdown text stand. Line by line and by CommonMark's
// rules for blocks, as far as they decide where one ends: headings, list items
// with what is nested in them, code, tables, quotes and paragraphs. Emphasis,
// links and HTML change no border here. A quote is one piece, whatever is in it.
//
// Every character that is not blank is in a part without parts of its own, so
// nothing of the text can get lost on the way to a node.

export type BlockShape = "section" | "heading" | "item" | "paragraph" | "code" | "table" | "quote" | "rule";

/** A block, by UTF-16 offsets. What it contains stands in order and within it. */
export interface TextBlock {
  shape: BlockShape;
  start: number;
  end: number;
  parts: TextBlock[];
}

/** More levels of nested items than anybody writes; deeper ones stay text. It keeps a hostile text from using up the stack. */
const MAX_NESTING = 32;

const RULE = /^([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
const HEADING = /^(#{1,6})(?:[ \t]|$)/;
// `$$` alone on its line begins a formula, as in the chat.
const FENCE = /^(?:(`{3,})[^`]*|(~{3,}).*|(\$\$)[ \t]*)$/;
const ITEM = /^(?:[-+*]|(\d{1,9})[.)])(?=[ \t]|$)/;
const UNDERLINE = /^(?:=+|-+)[ \t]*$/;
const TABLE_RULE = /^\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*$/;

/** How many cells a row of a table has. */
function cells(line: string): number {
  const row = line.trim().replace(/^\|/, "").replace(/(^|[^\\])\|$/, "$1");
  return row.length - row.replace(/\\\||\|/g, (found) => (found === "|" ? "" : found)).length + 1;
}

interface Item {
  block: TextBlock;
  /** The column where its content begins. */
  column: number;
}
interface Leaf {
  block: TextBlock;
  /** In how many items it stands. */
  depth: number;
  /** What closes a fence. */
  fence?: string;
  /** Where its last line begins, or -1 when nothing may build on that line; and where the line before it ends, the same as the end when there is only one. */
  line: number;
  before: number;
}

export function splitMarkdown(text: string): TextBlock[] {
  const root: TextBlock[] = [];
  const levels = new Map<TextBlock, number>();
  let items: Item[] = [];
  let open = null as Leaf | null;

  /** Puts a block where `depth` items are open. The first one in an item takes the item's marker along. */
  const add = (shape: BlockShape, start: number, end: number, depth: number): TextBlock => {
    items = items.slice(0, depth);
    const item = items.at(-1)?.block;
    const isFirst = item?.parts.length === 0;
    if (item && isFirst && shape === "item") item.parts.push({ shape: "paragraph", start: item.start, end: item.end, parts: [] });
    const block = { shape, start: item && isFirst && shape !== "item" ? item.start : start, end, parts: [] };
    (item?.parts ?? root).push(block);
    return block;
  };
  const extend = (end: number) => { if (open) open.block.end = end; };

  for (const { index: lineStart, 0: whole } of text.matchAll(/[^\r\n]*(?:\r\n?|\n|$)/g)) {
    const line = whole.trimEnd();
    const end = lineStart + line.length;
    if (line.trimStart() === "") {
      if (open && !open.fence && open.block.shape !== "code") open = null;
      // An item that begins with an empty line has no second one.
      if (items.length > 0 && items.at(-1)!.block.parts.length === 0) items.pop();
      continue;
    }

    let at = 0;
    let column = 0;
    const skipBlank = () => {
      for (; line[at] === " " || line[at] === "\t"; at += 1) column += line[at] === "\t" ? 4 - (column % 4) : 1;
    };
    skipBlank();
    let depth = 0;
    while (depth < items.length && column >= items[depth].column) depth += 1;
    /** How far the text is indented within the items that go on. */
    const indent = () => column - (depth > 0 ? items[depth - 1].column : 0);
    let rest = line.slice(at);

    if (open?.fence) {
      if (depth >= open.depth) {
        extend(end);
        const { fence } = open;
        if (indent() < 4 && rest.startsWith(fence) && rest === fence[0].repeat(rest.length)) open = null;
        continue;
      }
      open = null;
    }
    if (open?.block.shape === "code") {
      if (depth === open.depth && indent() >= 4) {
        extend(end);
        continue;
      }
      open = null;
    }

    // A line may begin several items at once, and then something in the innermost.
    for (;;) {
      const start = lineStart + at;
      const goesOn: Leaf | null = open && depth === open.depth ? open : null;
      const paragraph: Leaf | null = goesOn?.block.shape === "paragraph" ? goesOn : null;
      const fresh = (shape: BlockShape, from = start): Leaf => ({ block: add(shape, from, end, depth), depth, line: start, before: end });
      if (indent() < 4) {
        if (paragraph && UNDERLINE.test(rest)) {
          paragraph.block.shape = "heading";
          levels.set(paragraph.block, rest[0] === "=" ? 1 : 2);
          extend(end);
          open = null;
          break;
        }
        const head: string = paragraph && paragraph.line >= 0 ? text.slice(paragraph.line, paragraph.block.end) : "";
        if (paragraph && head !== "" && /[|:]/.test(rest) && !ITEM.test(rest) && TABLE_RULE.test(rest) && cells(head) === cells(rest)) {
          // The heads are the paragraph's last line. What stands before it stays a paragraph.
          if (paragraph.before === paragraph.block.end) paragraph.block.shape = "table";
          else {
            paragraph.block.end = paragraph.before;
            open = { ...paragraph, block: add("table", paragraph.line, end, depth) };
          }
          extend(end);
          break;
        }
        if (RULE.test(rest)) {
          add("rule", start, end, depth);
          open = null;
          break;
        }
        const heading = HEADING.exec(rest);
        if (heading) {
          levels.set(add("heading", start, end, depth), heading[1].length);
          open = null;
          break;
        }
        const fence = FENCE.exec(rest);
        if (fence) {
          open = { ...fresh("code"), fence: fence[1] ?? fence[2] ?? fence[3] };
          break;
        }
        if (rest[0] === ">") {
          const isMore = goesOn?.block.shape === "quote";
          if (isMore) extend(end);
          // After an empty line in the quote, a line without its sign is outside.
          open = { ...(isMore ? goesOn : fresh("quote")), line: /^[> \t]*$/.test(rest) ? -1 : start };
          break;
        }
        const item = ITEM.exec(rest);
        // Within a paragraph a number may only happen to stand at the beginning of a line.
        if (item && depth < MAX_NESTING && !(paragraph && (item[0] === rest || (item[1] !== undefined && Number(item[1]) !== 1)))) {
          const block = add("item", start, start + item[0].length, depth);
          at += item[0].length;
          column += item[0].length;
          const after = column + 1;
          skipBlank();
          rest = line.slice(at);
          // Five or more spaces: one belongs to the marker, and the others make it code.
          items.push({ block, column: rest === "" || column - after >= 4 ? after : column });
          depth += 1;
          open = null;
          if (rest === "") break;
          continue;
        }
      }
      // A paragraph also goes on without the indentation of its items, and nothing indented interrupts it.
      if (open && (open.block.shape === "paragraph" || (open.block.shape === "quote" && open.line >= 0))) {
        open.before = open.block.end;
        // Indented like code it is no head of a table.
        open.line = indent() < 4 || open.block.shape === "quote" ? start : -1;
        extend(end);
      } else if (indent() >= 4) {
        open = fresh("code", Math.max(lineStart, start - indent()));
      } else if (goesOn?.block.shape === "table") {
        extend(end);
      } else open = fresh("paragraph");
      break;
    }
  }
  return arranged(root, levels);
}

/** Puts what follows a heading under it, sets where everything ends, and leaves out a level that would hold a single part of the same text. */
function arranged(blocks: readonly TextBlock[], levels: ReadonlyMap<TextBlock, number>): TextBlock[] {
  const result: TextBlock[] = [];
  const open: { section: TextBlock; level: number }[] = [];
  for (const block of blocks) {
    if (block.parts.length > 0) {
      block.parts = arranged(block.parts, levels);
      block.end = block.parts.at(-1)!.end;
      if (block.parts.length === 1 && block.parts[0].shape === "paragraph") block.parts = [];
    }
    const level = levels.get(block);
    if (level !== undefined) {
      while (open.length > 0 && open.at(-1)!.level >= level) open.pop();
      const section: TextBlock = { shape: "section", start: block.start, end: block.end, parts: [block] };
      (open.at(-1)?.section.parts ?? result).push(section);
      open.push({ section, level });
    } else (open.at(-1)?.section.parts ?? result).push(block);
    for (const { section } of open) section.end = block.end;
  }
  const withoutLone = (list: TextBlock[]): TextBlock[] => list.map((block) => {
    if (block.shape !== "section") return block;
    if (block.parts.length === 1) return block.parts[0];
    block.parts = withoutLone(block.parts);
    return block;
  });
  return withoutLone(result);
}
