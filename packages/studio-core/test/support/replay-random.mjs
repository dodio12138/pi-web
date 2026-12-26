// Random sessions with notes, locks and exclusions, for the hard gates.
import { graphOf } from "../../src/context/graph.ts";
import { randomSession } from "./nodes.mjs";
import { inputFor } from "./replay-corpus.mjs";
import { BRANCH, SESSION, historyOf } from "./plans-of-sessions.mjs";

export function randomCase(random) {
  const { below, pick } = random;
  const { lines, made } = randomSession(random, 8 + below(16));
  const leaf = pick(made).id;
  const history = historyOf(lines, leaf);
  const { nodes } = graphOf(SESSION, BRANCH, history);
  const quotable = nodes.filter(({ span }) => span);
  const notes = quotable.length === 0 ? [] : Array.from({ length: below(5) }, (_, index) => {
    const { entryId, span } = pick(quotable);
    const { blockIndex, text } = history.find((one) => one.entryId === entryId).content.parts.find((part) => part.blockIndex === span.target.blockIndex);
    const bytes = Buffer.from(text);
    const linked = () => (index > 0 && below(4) === 0 ? [`n${below(index)}`] : []);
    return {
      id: `n${index}`, entryId, blockIndex, start: bytes.subarray(0, span.startByte).toString().length, quote: bytes.subarray(span.startByte, span.endByte).toString(), text: pick(["", "记住这个", "a b c"]),
      state: pick(["proposed", "confirmed", "confirmed", "confirmed", "invalid", "disputed"]), supersedes: linked(), derivedFrom: linked(), contradicts: linked(),
    };
  });
  const ids = nodes.length === 0 ? [] : [...new Set(Array.from({ length: below(4) }, () => pick(nodes).nodeId))];
  const directives = ids.map((nodeId) => ({ nodeId, mode: pick(["lock", "exclude", "exclude"]) }));
  const budget = below(3) === 0 ? 1e6 : below(1500);
  return { lines, leaf, notes, directives, budget, input: inputFor({ lines, notes }, leaf, directives, budget) };
}
