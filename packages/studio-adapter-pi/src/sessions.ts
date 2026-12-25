// Pi's session files as studio-core records them (M3-ADR-0038).

import { blobDigest, type SessionHost } from "#core";
import { recordEvents } from "#adapter/events.ts";
import { readSessionBytes } from "#adapter/session/read.ts";
import { compareRevision } from "#adapter/session/revision.ts";
import { importSession } from "#adapter/session/snapshot.ts";
import { contentOf, textBlocksOf } from "#adapter/session/source.ts";

function bytesAt(path: string): Promise<Uint8Array> {
  const end = path.lastIndexOf("/");
  return readSessionBytes(path.slice(0, end) || "/", path.slice(end + 1));
}

export const piSessions: SessionHost = Object.freeze<SessionHost>({
  name: "pi",
  async open(path) {
    const snapshot = importSession(await bytesAt(path));
    const { header: { hostSessionId, cwd }, revision, incompleteTail, issues } = snapshot;
    return {
      hostSessionId,
      ...(cwd === undefined ? {} : { folder: cwd }),
      revision,
      incompleteTail,
      damage: issues.filter(({ severity, rule }) => severity === "damage" && rule !== "line.incomplete").map(({ line, rule }) => ({ line, rule })),
      changeSince: (earlier) => snapshot.changeSince(earlier),
      record: (ledger, options) => recordEvents(snapshot, ledger, options),
      textOf(entryId) {
        const entry = snapshot.entry(entryId);
        return { digest: blobDigest(snapshot.rawBytes(entry)), blocks: textBlocksOf(entry) };
      },
      contentOf: (entryId) => contentOf(snapshot.entry(entryId)),
    };
  },
  compare: async (path, earlier) => compareRevision(earlier, await bytesAt(path)),
});
