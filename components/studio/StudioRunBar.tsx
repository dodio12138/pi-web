import { useI18n } from "@/hooks/useI18n";
import { Icon } from "./StudioParts";
import { useTasks } from "./studio-watch";
import { taskOfRun } from "./task-view";
import "./studio.css";

/**
 * In the composer's place, in the chat of a run (M5-ADR-0074): that it can only
 * be read, and the task that it belongs to. Without Studio, or before it has
 * answered, only the first.
 */
export function StudioRunBar({ cwd, attempt, isOn, onOpenTask }: { /** The project's folder. */ cwd: string; attempt: string; isOn: boolean; onOpenTask: (task: string) => void }) {
  const { t } = useI18n();
  const { view } = useTasks(isOn ? cwd : null);
  const task = taskOfRun(view, attempt);
  return (
    <div className="studio-run-bar">
      <div>
        <span className="studio-run-note"><Icon size={14}><rect x="5" y="11" width="14" height="9" rx="2" /><path d="M8 11V8a4 4 0 0 1 8 0v3" /></Icon>{t("studio.task.readOnly")}</span>
        {task && (
          <button type="button" data-studio-run-task title={task.title} aria-label={t("studio.task.goTo", { title: task.title })} onClick={() => onOpenTask(task.id)}>
            <Icon size={14}><path d="M4 7l2 2 3-4M4 17l2 2 3-4M13 7h7M13 17h7" /></Icon><span dir="auto">{task.title}</span>
          </button>
        )}
      </div>
    </div>
  );
}
