import type { ReactNode } from "react";
import { useI18n } from "@/hooks/useI18n";
import { TerminalIcon } from "../SidebarIcons";
import { EyeMark } from "./StudioTaskParts";
import type { TaskCommand, TaskContent } from "./studio-client";
import { formOf, withoutTitle } from "./task-form";
import { amountsText, timeText } from "./task-view";

/** All that a task says, with every character to be seen (`seenContent`). `commands`: those of its checks. `hasHeading`: its title stands above already, and is not said twice. `first`: the tasks that come before it. `from`: where it is from. */
export function TaskWords({ content, commands = [], hasHeading = false, first, from }: { content: TaskContent; commands?: readonly TaskCommand[]; hasHeading?: boolean; first?: ReactNode; from?: ReactNode }) {
  const { t, locale } = useI18n();
  const { scope, checks } = formOf(content);
  const said = hasHeading ? withoutTitle(content) : content.objective;
  return (
    <div className="studio-words">
      {said && <p className="studio-text" dir="auto">{said}</p>}
      <dl>
        {first && <><dt>{t("studio.task.first")}</dt><dd>{first}</dd></>}
        <dt>{t("studio.task.where")}</dt>
        <dd>{scope === null ? t("studio.task.whole") : content.allowedChanges.map((path) => <code key={path} className="studio-inline-code" dir="ltr">{path}</code>)}</dd>
        {content.inputs.length > 0 && <><dt>{t("studio.task.inputs")}</dt><dd>{content.inputs.map((path) => <code key={path} className="studio-inline-code" dir="ltr">{path}</code>)}</dd></>}
        {commands.length + checks.length > 0 && <><dt>{t("studio.task.how")}</dt>
          <dd>
            {commands.map(({ id, text, directory, seconds }) => (
              <span key={id} className="studio-word-check">
                <TerminalIcon size={13} />
                <code className="studio-inline-code" dir="ltr">{text.lines.join("")}</code>
                {directory.lines[0] && <code className="studio-inline-code studio-dim" dir="ltr">{directory.lines.join("")}/</code>}
                {seconds !== 600 && <span className="studio-dim">{t("studio.task.upTo", { time: timeText(seconds / 60, locale) })}</span>}
              </span>
            ))}
            {checks.map((row) => row.kind !== "command" && (
              <span key={row.id} className="studio-word-check"><EyeMark size={13} />{row.kind === "manual" ? <span dir="auto">{row.text}</span> : <code className="studio-inline-code" dir="ltr">{row.path}</code>}</span>
            ))}
          </dd></>}
        {content.limits && <><dt>{t("studio.task.limits")}</dt><dd><bdi>{amountsText(content.limits, t, locale)}</bdi></dd></>}
        {from && <><dt>{t("studio.task.from")}</dt><dd>{from}</dd></>}
      </dl>
    </div>
  );
}
