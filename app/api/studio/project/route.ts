import { answerStudio } from "@/lib/studio-http";
import { changeStudioProject, studioIsOn, studioProject } from "@/lib/studio-service";

export const dynamic = "force-dynamic";

// GET /api/studio/project?cwd=…  what this folder is to the Studio, and its bindings; for one that is no project yet, the templates that it could begin with
export function GET(request: Request) {
  return answerStudio(request, studioIsOn, async (settings) => ({ body: await studioProject(settings, new URL(request.url).searchParams.get("cwd")) }));
}

// POST /api/studio/project  { cwd, action: "create", name, template?: "<library>/<resource>" } | { cwd, action: "register" | "recover" }
export function POST(request: Request) {
  return answerStudio(request, studioIsOn, async (settings, body) => ({ body: await changeStudioProject(settings, body) }));
}
