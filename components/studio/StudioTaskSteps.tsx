import type { ReactNode } from "react";
import type { Translate } from "@/lib/i18n/types";
import { Commands } from "./StudioTaskParts";
import { namesText } from "./StudioSelection";
import type { TaskCommand } from "./studio-client";

// Tasks in the order in which they are done (M6-ADR-0079): before several begin,
// before they are kept as a workflow, and in a workflow of the library.

export interface Step { id: string; title: ReactNode; /** Beside each other, below the title. */ notes?: readonly ReactNode[]; /** At the end of the line. */ end?: ReactNode; below?: ReactNode }

export function TaskSteps({ steps }: { steps: readonly Step[] }) {
  return (
    <ol className="studio-steps">
      {steps.map(({ id, title, notes = [], end, below }, index) => {
        const shown = notes.filter(Boolean);
        return (
          <li key={id}>
            <span className="studio-step-number" aria-hidden="true">{index + 1}</span>
            <div className="studio-step">
              <div className="studio-step-line"><span className="studio-step-title">{title}</span>{end}</div>
              {shown.length > 0 && <p className="studio-meta">{shown.map((note, at) => <span key={at}>{note}</span>)}</p>}
              {below}
            </div>
          </li>
        );
      })}
    </ol>
  );
}
/** What has to be accepted before it, by title. */
export const afterText = (titles: readonly string[], t: Translate): string | null => (titles.length > 0 ? t("studio.task.after", { names: namesText(titles) }) : null);

/** The commands of several tasks, each whole, under the task that they are of. */
export function StepCommands({ tasks }: { tasks: readonly { id: string; title: string; commands: readonly TaskCommand[] }[] }) {
  return <>{tasks.filter(({ commands }) => commands.length > 0).map(({ id, title, commands }) => <div key={id} className="studio-step-commands"><p dir="auto">{title}</p><Commands commands={commands} isAsked /></div>)}</>;
}
