import { useI18n } from "@/hooks/useI18n";
import { TerminalIcon } from "../SidebarIcons";
import { EyeMark } from "./StudioTaskParts";
import type { TaskContent } from "./studio-client";
import { formOf, withoutTitle } from "./task-form";
import { amountsText, timeText } from "./task-view";

/** All that a task says, as the person wrote it. `hasHeading`: its title stands above already, and is not said twice. */
export function TaskWords({ content, hasHeading = false }: { content: TaskContent; hasHeading?: boolean }) {
  const { t, locale } = useI18n();
  const { scope, checks } = formOf(content);
  const said = hasHeading ? withoutTitle(content) : content.objective;
  return (
    <div className="studio-words">
      {said && <p className="studio-text" dir="auto">{said}</p>}
      <dl>
        <dt>{t("studio.task.where")}</dt>
        <dd>{scope === null ? t("studio.task.whole") : content.allowedChanges.map((path) => <code key={path} className="studio-inline-code" dir="ltr">{path}</code>)}</dd>
        {checks.length > 0 && <><dt>{t("studio.task.how")}</dt>
          <dd>{checks.map((row) => (
            <span key={row.id} className="studio-word-check">
              {row.kind === "command" ? <TerminalIcon size={13} /> : <EyeMark size={13} />}
              {row.kind === "manual" ? <span dir="auto">{row.text}</span> : <code className="studio-inline-code" dir="ltr">{row.kind === "command" ? row.line : row.path}</code>}
              {row.kind === "command" && row.directory && <code className="studio-inline-code studio-dim" dir="ltr">{row.directory}/</code>}
              {row.kind === "command" && row.seconds !== 600 && <span className="studio-dim">{t("studio.task.upTo", { time: timeText(row.seconds / 60, locale) })}</span>}
            </span>
          ))}</dd></>}
        {content.limits && <><dt>{t("studio.task.limits")}</dt><dd><bdi>{amountsText(content.limits, t, locale)}</bdi></dd></>}
      </dl>
    </div>
  );
}
