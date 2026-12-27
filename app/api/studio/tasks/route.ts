import { answerStudio, assertFromPage } from "@/lib/studio-http";
import { studioIsOn, studioTasks } from "@/lib/studio-service";

export const dynamic = "force-dynamic";

// POST /api/studio/tasks  the tasks of the project in a folder. Each takes { cwd, action }:
//   list                                  how everything stands, and the questions that wait; asked again and again
//   task { task }    changes { attempt, path? }    output { attempt, criterion }    merge { attempt }
//   plan { task, revision, model }        what a start would be, with the digest that `start` needs
//   upgrade { apply }                     the database of an older Studio, after a backup
// What a person decides also takes { request }: an ID for just this. The same once more does nothing more, and
// with another content it is 409, as is a revision, digest or attempt that is not the one there is now:
//   write { task, revision, content, origin? }    `revision` is null for a new one, whose ID the page has made up, and `origin` the passage of a chat that it is from
//   start { task, revision, model, digest }    goOn { workflow, again? }    pause, cancel { workflow }    giveUp { task, revision }
//   answer { question, digest, answer, note? }
//   judge, check { attempt, digest, criterion, … }    stopCheck { attempt }    accept { attempt, digest, revision }    sendBack { …, note, goesOn }
// The types are in lib/studio-tasks-child.ts.
//
// All of it is written down as a person's (`by: "human"`), because a person
// pressed the button. That is a claim: see `assertFromPage()`.
export function POST(request: Request) {
  return answerStudio(request, () => { const settings = studioIsOn(); assertFromPage(request); return settings; }, studioTasks);
}
