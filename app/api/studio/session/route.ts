import { answerStudio } from "@/lib/studio-http";
import { studioIsOn, studioSession } from "@/lib/studio-service";

export const dynamic = "force-dynamic";

// POST /api/studio/session  about an open chat, by Pi's ID of it. Each also takes { cwd, session }:
//   { action: "add", apply, move?, restart? }                  puts it into the project of its folder
//   { action: "view", leaf, open?, window, lock, exclude }     brings the record up to date, and plans the next request
//   { action: "entry", leaf, entry, isPartly, window, lock, exclude }  the parts of one entry, and the notes on it
export function POST(request: Request) {
  return answerStudio(request, studioIsOn, (settings, body) => studioSession(settings, body, request.signal));
}
