import { answerStudio } from "@/lib/studio-http";
import { studioIsOn, unbindStudioResource } from "@/lib/studio-service";

export const dynamic = "force-dynamic";

// POST /api/studio/unbind  { cwd, resource: "<library>/<resource>", apply }  only a preview unless `apply` is true
export function POST(request: Request) {
  return answerStudio(request, studioIsOn, unbindStudioResource);
}
