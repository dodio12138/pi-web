import { answerStudio, assertFromPage } from "@/lib/studio-http";
import { studioIsOn, studioProjects } from "@/lib/studio-service";

export const dynamic = "force-dynamic";

// POST /api/studio/projects  all projects of the Studio, for the person who owns it (M5-ADR-0075):
//   { action: "counts" }         how much waits in each and is at work; asked again and again
//   { action: "list" }           what each is called, and whether its folder can be opened
//   { action: "open", project }  the folder of one, which only then is told, because the page is to go there
// No other route tells one project of another, and this one allows no folder:
// the page opens it as it opens any.
export function POST(request: Request) {
  return answerStudio(request, () => { const settings = studioIsOn(); assertFromPage(request); return settings; }, studioProjects);
}
