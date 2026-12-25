import { answerStudio } from "@/lib/studio-http";
import { bindStudioResource, studioIsOn } from "@/lib/studio-service";

export const dynamic = "force-dynamic";

// POST /api/studio/bind  { cwd, resource: "<library>/<resource>", apply, range?, isPinned?, features?, mountPath? }  only a preview unless `apply` is true
export function POST(request: Request) {
  return answerStudio(request, studioIsOn, bindStudioResource);
}
