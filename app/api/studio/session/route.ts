import { answerStudio } from "@/lib/studio-http";
import { studioIsOn, studioSession } from "@/lib/studio-service";

export const dynamic = "force-dynamic";

// POST /api/studio/session  about an open chat, by Pi's ID of it. Each also takes { cwd, session }:
//   { action: "add", apply, move?, restart? }                  puts it into the project of its folder
//   { action: "view", leaf, open?, window, lock, exclude }     brings the record up to date, and plans the next request
//   { action: "entry", leaf, entry, isPartly, window, lock, exclude }  the parts of one entry, and the notes on it
//   { action: "addNote", note, on, change, apply, view? }      what the person says of it; `note` is a new ID, so that sending it again writes once
//   { action: "reviseNote", note, expected, change, apply, view? }  refused when the note is not at the revision that the page showed
//   { action: "deleteNote", note, expected, apply, view? }     for good; without `apply`, what would go
// With `view` ({ leaf, open?, window, lock, exclude }) the answer also has the view as it is then.
//
// Notes are written as a person's (`by: "human"`), because a person pressed the
// button. Any program on this machine that reaches this route could say the same.
export function POST(request: Request) {
  return answerStudio(request, studioIsOn, (settings, body) => studioSession(settings, body, request.signal));
}
