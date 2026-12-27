import { answerStudio, assertFromPage } from "@/lib/studio-http";
import { studioIsOn, studioKeep } from "@/lib/studio-service";

export const dynamic = "force-dynamic";

// POST /api/studio/library  from the project in a folder into the person's own library. Each takes { cwd, action },
// and { attempt } for the files of an accepted result instead of those in the folder:
//   folder { folder }                     what stands in one of its folders
//   look { paths, also, resource? }       what is there, what is in the way, and what would be published
//   file { path, last? }                  one file, and how it differs from a release
//   publish { paths, also, resource, library, isNew, words, entries, basis, within? }
// `resource` and the version make a publication one of a kind: the same once more does nothing more, with another
// content it is 409, as are files that are not the ones that the page has shown.
// The types are in lib/studio-keep.ts.
export function POST(request: Request) {
  return answerStudio(request, () => { const settings = studioIsOn(); assertFromPage(request); return settings; }, (settings, body) => studioKeep(settings, body, request.signal));
}
