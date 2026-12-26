// A host without a model: its agent does what the list says, by way of the gate
// and of `beforeRequest`, as a real one has to.
//   ["ask", { tokens, bytes, isSummary, stopReason }]    a request; `never: true` is one whose answer never comes
//   ["do", action, function of the hands, arguments…]    ["run", text, { directory, timeoutSeconds }]    a command
//   ["tell", event]    ["wait", ms]    ["hang"]    ["end", outcome, reason]
import { setTimeout as delay } from "node:timers/promises";

export function fakeHost(steps, { onStep = () => {}, isStubborn = false, version = "1" } = {}) {
  return {
    name: "fake", version,
    async describe(model) {
      return model === "none" ? null : { provider: "fake", id: model, name: model, contextWindow: 1000, maxOutput: 100, isPriced: true, credentials: model === "bare" ? null : "a test" };
    },
    async open({ gate, beforeRequest, onEvent, folder, instructions }) {
      if (!gate) throw new TypeError("no gate");
      if (steps[0]?.[0] === "no session") throw new Error("no session");
      onStep("open");
      const aborting = new AbortController();
      const aborted = new Promise((resolve) => { aborting.signal.addEventListener("abort", resolve); });
      let count = 0;
      return {
        sessionId: "fake-session", path: `${folder}/no-such-session.jsonl`,
        async prompt(text) {
          onStep("prompt", { text, instructions });
          for (const [kind, ...rest] of steps) {
            if (aborting.signal.aborted) return { outcome: "failed", reason: "host" };
            if (kind === "ask") {
              const { tokens = 10, bytes = 30, isSummary = false, stopReason = "stop", never = false, answerBytes = 3 } = rest[0] ?? {};
              const ended = await beforeRequest({ bytes, isSummary }).catch(() => null);
              if (!ended) return { outcome: "failed", reason: "model" };
              onStep("ask");
              if (never) await aborted;
              else ended({ tokens, answerBytes, stopReason });
            } else if (kind === "do") {
              const [action, work, ...args] = rest;
              count += 1;
              const said = await gate.enter({ callId: `c${count}`, tool: action, action }).then((hands) => hands[work](...args)).then(() => null, (error) => error.message);
              onStep("do", said);
            } else if (kind === "run") {
              count += 1;
              const [text, more] = rest;
              onStep("run", await gate.enter({ callId: `c${count}`, tool: "bash", action: "run", command: { text, ...more } }).then((hands) => hands.run()).catch((error) => ({ refused: error.message })));
            } else if (kind === "tell") onEvent(rest[0]);
            else if (kind === "wait") await Promise.race([delay(rest[0]), aborted]);
            else if (kind === "hang") await aborted;
            else if (kind === "end") return { outcome: rest[0], ...(rest[1] ? { reason: rest[1] } : {}) };
          }
          return { outcome: "finished" };
        },
        abort: () => { aborting.abort(); return isStubborn ? new Promise(() => {}) : Promise.resolve(); },
        close: () => onStep("close"),
      };
    },
  };
}
