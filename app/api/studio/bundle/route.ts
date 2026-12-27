import { answerStudio, assertFromPage } from "@/lib/studio-http";
import { bundleStudioResources, studioIsOn } from "@/lib/studio-service";

export const dynamic = "force-dynamic";

// POST /api/studio/bundle  { cwd, bundle: "<library>/<resource>" | null, selected: [{ resource, features? }], apply }  several resources as one (M6-ADR-0078)
//   apply false  what the bundle would be: its parts with their ranges, and what stands in the way, as for `select`; nothing is written
//   apply true   { resource, words: { name, description, version }, parts }  publishes exactly these parts into the person's own library, or 409
// `bundle` is the one to make a new version of. `resource` is the ID of a new one, made up by the page, so the same once more does nothing more.
export function POST(request: Request) {
  return answerStudio(request, () => { const settings = studioIsOn(); assertFromPage(request); return settings; }, (settings, body) => bundleStudioResources(settings, body, request.signal));
}
