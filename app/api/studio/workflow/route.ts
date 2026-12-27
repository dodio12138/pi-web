import { answerStudio, assertFromPage } from "@/lib/studio-http";
import { studioIsOn, studioWorkflow } from "@/lib/studio-service";

export const dynamic = "force-dynamic";

// POST /api/studio/workflow  tasks of the project in a folder as a workflow of the library (M6-ADR-0079). Each takes { cwd, action }:
//   look { tasks, resource? }             what they would be, and what stands in the way; nothing is written
//   read { resource, version }            the tasks that a workflow holds, their order and commands, and the drafts of it that are here already
//   publish { tasks, target, resource, words, tree, basis, leaveOut }    exactly what a look has shown, or 409
// `resource` is the ID of a new one, made up by the page, so the same once more does nothing more. Making drafts of a
// workflow is `use` of /api/studio/tasks. The types are in lib/studio-workflow.ts.
export function POST(request: Request) {
  return answerStudio(request, () => { const settings = studioIsOn(); assertFromPage(request); return settings; }, (settings, body) => studioWorkflow(settings, body, request.signal));
}
