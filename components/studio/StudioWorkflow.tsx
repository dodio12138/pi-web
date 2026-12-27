import { useCallback, useEffect, useState } from "react";
import { useI18n } from "@/hooks/useI18n";
import { ConfigButton } from "../SettingsUi";
import { Busy, ErrorText, Notice, useTextDirection } from "./StudioParts";
import { Disclosure, OrderButton, useOrders, Warned } from "./StudioTaskParts";
import { afterText, StepCommands, TaskSteps } from "./StudioTaskSteps";
import { TaskWords } from "./StudioTaskWords";
import { asClientError, workflowApi, type ClientError, type SetView } from "./studio-client";
import { someNames } from "./studio-view";

// A workflow of the library (M6-ADR-0079): the tasks that it brings, in their
// order, with all that they say, and the button that makes drafts of them here.
// Somebody else may have written any of it, so nothing is shown as a wish of
// the person's own, and nothing of it runs from this page.

export function StudioWorkflow({ cwd, resource, version, onDrafts }: { cwd: string; resource: string; version: string; /** They were made. Null when that was done by the page before. */ onDrafts: (tasks: string[] | null) => void }) {
  const { t } = useI18n();
  const dir = useTextDirection();
  const orders = useOrders(cwd);
  const [view, setView] = useState<SetView | null>(null);
  const [error, setError] = useState<ClientError | null>(null);
  const [turn, setTurn] = useState(0);
  useEffect(() => {
    const own = new AbortController();
    workflowApi.read(cwd, resource, version, own.signal).then((found) => { if (!own.signal.aborted) { setView(found); setError(null); } }, (cause: unknown) => { if (!own.signal.aborted) setError(asClientError(cause)); });
    return () => own.abort();
  }, [cwd, resource, version, turn]);
  const make = useCallback(async () => {
    const done = await orders.give("use", { action: "use", resource, version });
    if (!done) return;
    setTurn((before) => before + 1);
    onDrafts(done.made ?? null);
  }, [orders, resource, version, onDrafts]);

  // Whatever is wrong in it is nobody's to put right here, so no field is named.
  if (error) return <Notice tone="error" action={<ConfigButton size="small" onClick={() => setTurn(turn + 1)}>{t("studio.retry")}</ConfigButton>}><ErrorText error={error.code === "INVALID_SCHEMA" ? { ...error, details: { issues: [{ pointer: "", rule: "set.unusable" }] } } : error} /></Notice>;
  if (!view) return <Busy label={t("studio.loading")} />;
  const titles = new Map(view.tasks.map(({ name, content: { title } }) => [name, title]));
  const commands = view.tasks.map(({ name, content: { title }, commands: own }) => ({ id: name, title, commands: own }));
  return (
    <>
      <div className="studio-workflow-use">
        <OrderButton orders={orders} name="use" variant="primary" focus="add" onPress={() => void make()}>{t("studio.workflow.use")}</OrderButton>
        {orders.error ? <span role="alert" className="studio-error"><ErrorText error={orders.error} /></span> : view.made.length > 0 && <span className="studio-aside" dir={dir}>{t("studio.workflow.have", { versions: someNames(view.made.map((made) => made.version)) })}</span>}
      </div>
      <section className="studio-section">
        <h4>{t("studio.workflow.tasks", { count: view.tasks.length })}</h4>
        <TaskSteps steps={view.tasks.map(({ name, after, content }) => ({
          id: name, title: <Disclosure label={content.title}><TaskWords content={content} hasHeading /></Disclosure>, notes: [afterText(after.map((first) => titles.get(first)!), t)],
        }))} />
      </section>
      {commands.some(({ commands: own }) => own.length > 0) && (
        <section className="studio-section">
          <h4>{t("studio.workflow.commands")}</h4>
          <StepCommands tasks={commands} />
          <Warned>{t("studio.workflow.runs")}</Warned>
        </section>
      )}
    </>
  );
}
