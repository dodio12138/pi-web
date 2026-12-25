import { answerStudio } from "@/lib/studio-http";
import { studioIsOn, studioResources } from "@/lib/studio-service";

export const dynamic = "force-dynamic";

// GET /api/studio/resources?cwd=…&q=…&kind=…  the resources that this project may read
export function GET(request: Request) {
  return answerStudio(request, studioIsOn, async (settings) => ({ body: await studioResources(settings, new URL(request.url).searchParams) }));
}
