// A plan as lines to compare and to read, and what became of it when it was
// made again. No text of the session is in them (M3-ADR-0042): titles are left
// out, and a changed one shows in the digest alone.
import { createHash } from "node:crypto";
import { inputFor } from "./replay-corpus.mjs";
import { planOf } from "../../src/context/plan.ts";

export const digestOf = (value) => `sha256:${createHash("sha256").update(JSON.stringify(value)).digest("hex")}`;
const tokensText = ({ estimate, upTo }) => `${estimate}/${upTo}`;

export function recordOf(plan) {
  // What is usual is not said: a whole entry, `raw`, and `sent`.
  const row = (sign) => ({ nodeId, entryId, reason, tokens, host, fidelity, outdatedBy, note }) => [
    sign, entryId, note ? `${note.noteId} r${note.revision} ${note.kind} ${note.state}${note.conflictsWith.length > 0 ? ` against ${note.conflictsWith}` : ""}` : nodeId.includes(`${entryId}:-:-:`) ? null : nodeId.split(":").slice(-3).join(":"),
    fidelity === "excerpt" ? fidelity : null, reason, tokensText(tokens), host === "sent" ? null : host, ...(outdatedBy ? [`outdated by ${outdatedBy}`] : []),
  ].filter((part) => part !== null).join(" ");
  const { budget, host, conflicts, included, omitted, status, cutoffEntryId } = plan;
  return {
    digest: digestOf(plan),
    rows: [`${status} up to ${cutoffEntryId}`, `budget ${JSON.stringify(budget)}`, `host ${tokensText(host.tokens)} counted ${JSON.stringify(host.counted)}`, ...conflicts.map((one) => `conflict ${JSON.stringify(one)}`), ...included.map(row("+")), ...omitted.map(row("-"))],
  };
}

/** The first difference between two records in words, or null. */
export function firstDifference(before, now) {
  const at = Array.from({ length: Math.max(before.rows.length, now.rows.length) }).findIndex((_, index) => before.rows[index] !== now.rows[index]);
  if (at >= 0) return `line ${at + 1}\n  recorded: ${before.rows[at] ?? "(nothing)"}\n  now:      ${now.rows[at] ?? "(nothing)"}`;
  return before.digest === now.digest ? null : "only a title, which is not recorded";
}

/** What replaying came to. Other rules or another input explain a difference, so it is no fault; without one of them it is. */
export function verdictOf({ before, now, rules, input = [] }) {
  const difference = firstDifference(before, now);
  if (rules[0] !== rules[1]) return { status: "otherRules", said: `The rules are others now: ${rules[0]}, then ${rules[1]}. ${difference ? `First difference: ${difference}` : "The plan is the same."}` };
  if (input[0] !== input[1]) return { status: "otherInput", said: `The input is another one now: ${input[0]}, then ${input[1]}. ${difference ? `First difference: ${difference}` : "The plan is the same."}` };
  return difference ? { status: "different", said: `First difference: ${difference}` } : { status: "same", said: "The same." };
}
export const rulesText = ({ plan, nodes, counter }) => `plan ${plan}, nodes ${nodes}, counter ${counter}`;

/** Every question at every budget: its name, input and plan with notes. */
export function* plannedCorpus(corpus, budgets) {
  for (const session of corpus) {
    for (const question of session.questions) {
      for (const budget of budgets) {
        const input = inputFor(session, question.leaf, question.directives, budget);
        yield { name: `${question.name}@${budget}`, session, question, budget, input, plan: planOf(input) };
      }
    }
  }
}
