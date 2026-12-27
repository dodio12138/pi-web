import { answerStudio } from "@/lib/studio-http";
import { selectStudioResources, studioIsOn } from "@/lib/studio-service";

export const dynamic = "force-dynamic";

// POST /api/studio/select  { cwd, selected: [{ resource: "<library>/<resource>", features?, mountPath? }], apply, digest? }
//   apply false  what they come to in the project together, and what does not go together, which is 422; nothing is written
//   apply true   binds all of them or none, if that is still what `digest` of a trial stands for, or else 409
export function POST(request: Request) {
  return answerStudio(request, studioIsOn, (settings, body) => selectStudioResources(settings, body, request.signal));
}
