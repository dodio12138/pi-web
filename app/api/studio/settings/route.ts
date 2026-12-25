import { answerStudio } from "@/lib/studio-http";
import { changeStudioSettings, studioSettingsView } from "@/lib/studio-service";

// Studio's switch and folder (fork only, docs/agents/studio.md). The one Studio
// route that is there while Studio is off.

export const dynamic = "force-dynamic";

const none = () => null;

// GET /api/studio/settings
export function GET(request: Request) {
  return answerStudio(request, none, async () => ({ body: await studioSettingsView() }));
}

// PUT /api/studio/settings  { enabled?, studioRoot?, create?: { name }, solverPath?: string | null }
export function PUT(request: Request) {
  return answerStudio(request, none, async (_, body) => ({ body: await changeStudioSettings(body) }));
}
