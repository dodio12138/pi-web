import { answerStudio, assertFromPage } from "@/lib/studio-http";
import { studioDoctor, studioIsOn } from "@/lib/studio-service";

export const dynamic = "force-dynamic";

// POST /api/studio/doctor  whether the whole Studio is sound (M6-ADR-0080). Each answers { job, isDoubtful, isEmpty }:
//   { action: "status" }                              whether something damaged was met since the server began, and the look that goes on or has just ended
//   { action: "look" }                                at everything, in a process of its own. It only reads
//   { action: "stop", job }    { action: "dismiss", job }
// Its findings hold paths and commands for the person at this machine.
export function POST(request: Request) {
  return answerStudio(request, () => { assertFromPage(request); return studioIsOn(); }, async (settings, body) => studioDoctor(settings, body));
}
