import { answerStudio } from "@/lib/studio-http";
import { previewStudioPlan, studioIsOn } from "@/lib/studio-service";

export const dynamic = "force-dynamic";

// POST /api/studio/preview  { cwd, mode?, targets?, choices?: { keep?, replace?, beside? } }  writes nothing
export function POST(request: Request) {
  return answerStudio(request, studioIsOn, previewStudioPlan);
}
