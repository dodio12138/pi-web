import { answerStudio } from "@/lib/studio-http";
import { applyStudioPlan, studioIsOn } from "@/lib/studio-service";

export const dynamic = "force-dynamic";

// POST /api/studio/apply  { digest, … }  the rest as for the preview that showed this digest
export function POST(request: Request) {
  return answerStudio(request, studioIsOn, applyStudioPlan);
}
