// A walk over JSON text that JSON.parse has already accepted. It finds what
// parsing hides: a key given twice, nesting too deep for later recursion, and
// where in the text a string stands.

type Frame = { keys: Set<string>; key: string | null } | { index: number };

/** Index after the closing quote of the string that opens at `start`. */
function stringEnd(text: string, start: number): number {
  let quote = start;
  for (;;) {
    quote = text.indexOf('"', quote + 1);
    let slashes = 0;
    while (text.charCodeAt(quote - 1 - slashes) === 0x5c) slashes++;
    // An odd run of backslashes escapes the quote.
    if (slashes % 2 === 0) return quote + 1;
  }
}

export type ScanProblem = "line.duplicateKey" | "line.tooDeep";

/**
 * Calls `onString` for every string value with its path and its place in the
 * text, quotes included. The path array is reused: read it, do not keep it.
 */
export function scanJson(
  text: string, maxDepth: number, onString?: (path: readonly (string | number | null)[], start: number, end: number) => void,
): ScanProblem | null {
  const stack: Frame[] = [];
  const path: (string | number | null)[] = [];
  for (let at = 0; at < text.length; at++) {
    const top = stack[stack.length - 1];
    switch (text[at]) {
      case "{":
      case "[":
        if (stack.length >= maxDepth) return "line.tooDeep";
        stack.push(text[at] === "{" ? { keys: new Set(), key: null } : { index: 0 });
        path.push(text[at] === "{" ? null : 0);
        break;
      case "}":
      case "]":
        stack.pop();
        path.pop();
        break;
      case ",":
        if ("keys" in top) path[path.length - 1] = top.key = null;
        else path[path.length - 1] = ++top.index;
        break;
      case '"': {
        const end = stringEnd(text, at);
        if (top && "keys" in top && top.key === null) {
          const key = JSON.parse(text.slice(at, end)) as string;
          if (top.keys.has(key)) return "line.duplicateKey";
          top.keys.add(key);
          path[path.length - 1] = top.key = key;
        } else onString?.(path, at, end);
        at = end - 1;
        break;
      }
    }
  }
  return null;
}
