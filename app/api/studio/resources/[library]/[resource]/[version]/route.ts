import { answerStudio } from "@/lib/studio-http";
import { studioIsOn, studioRelease } from "@/lib/studio-service";

export const dynamic = "force-dynamic";

// GET /api/studio/resources/<library>/<resource>/<version>?cwd=…[&file=…]  one release with what it needs, or the text of one of its files
export function GET(request: Request, { params }: { params: Promise<{ library: string; resource: string; version: string }> }) {
  return answerStudio(request, studioIsOn, async (settings) => ({ body: await studioRelease(settings, await params, new URL(request.url).searchParams) }));
}
