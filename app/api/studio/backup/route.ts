import { answerStudio, assertFromPage } from "@/lib/studio-http";
import { studioBackup } from "@/lib/studio-service";

export const dynamic = "force-dynamic";

// POST /api/studio/backup  the whole Studio in a folder, and a new Studio from that (M6-ADR-0077). Each answers { job, last }:
//   { action: "status" }                                  the job that goes on or has just ended, and the last backup of this Studio
//   { action: "backup", to }                              into a new folder in this one
//   { action: "look", folder, name? }                     what a backup holds and what of it is damaged; the folder may be the one that it is in
//   { action: "restore", folder, name?, into, isPartly }  into this folder if it is empty, or else a new one in it
//   { action: "stop", job }    { action: "dismiss", job }
// With the settings it is what answers while Studio is off, because one who has
// lost the Studio has none to switch on. Nothing of Studio is loaded before the
// person has picked a folder, and then in a process of its own.
// Its answers hold paths: those that the person picked, and the name of the new folder in them.
export function POST(request: Request) {
  return answerStudio(request, () => assertFromPage(request), (_, body) => studioBackup(body));
}
