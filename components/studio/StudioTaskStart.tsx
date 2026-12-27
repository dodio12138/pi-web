import { useCallback, useEffect, useRef, useState } from "react";
import { useI18n } from "@/hooks/useI18n";
import { readJsonOrThrow } from "@/lib/fetch-json";
import type { ModelsData } from "@/lib/models-cache";
import { getBrowserStorage } from "@/lib/browser-storage";
import { ConfigButton } from "../SettingsUi";
import { CloseIcon, SpinnerIcon } from "../SidebarIcons";
import { ModelSelector, type ModelSelectorOption } from "../ModelSelector";
import { BackRow, Busy, ErrorText, Notice, Scroller, useTextDirection } from "./StudioParts";
import { Commands, CopyLine, Disclosure, OrderButton, PlayIcon, Warned, type Orders } from "./StudioTaskParts";
import { neededText } from "./StudioSelection";
import { afterText, StepCommands, TaskSteps, type Step } from "./StudioTaskSteps";
import { asClientError, taskApi, type ClientError, type SeenTask, type TaskPlan, type TaskRow } from "./studio-client";
import { isStaleError } from "./studio-view";
import type { TaskChoice } from "./task-choice";
import { amountsText, momentText } from "./task-view";

// What the person agrees to before Pi begins (M4-ADR-0064): the model, the most
// that it can use, and what runs without another question. Only what is on the
// screen begins: its digest goes with the request.

const MODEL_KEY = "pi-web:studio-task-model";
const nameOf = ({ provider, modelId }: { provider: string; modelId: string }) => `${provider}/${modelId}`;
const remembered = () => { try { return getBrowserStorage()?.getItem(MODEL_KEY) ?? null; } catch { return null; } };

interface Models { options: ModelSelectorOption[]; first: string | null; error: ClientError | null }
function useModels(cwd: string, turn: number) {
  const [state, setState] = useState<Models | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    fetch(`/api/models?cwd=${encodeURIComponent(cwd)}`, { signal: controller.signal }).then((response) => readJsonOrThrow<Partial<ModelsData>>(response)).then(({ modelList = [], defaultModel }) => {
      const options = modelList.map(({ id, name, provider, providerName }) => ({ modelId: id, name, provider, providerName }));
      const last = remembered();
      setState({ options, first: options.some((one) => nameOf(one) === last) ? last : defaultModel ? nameOf(defaultModel) : null, error: null });
    }).catch((cause: unknown) => { if (!controller.signal.aborted) setState({ options: [], first: null, error: asClientError(cause) }); });
    return () => controller.abort();
  }, [cwd, turn]);
  return state;
}

const COMMIT = "git add {files} && git commit -m \"Studio\"";
/** What the person has to run first, when the folder is not ready for an attempt. */
const FIRST: Record<string, string> = { "repository.none": `git init && ${COMMIT}`, "repository.noCommit": COMMIT, "repository.projectNotCommitted": COMMIT, "repository.notLocked": COMMIT };
/** The lock belongs into the commit as well, once the resources were applied: without it Pi has none of them. */
export const firstCommand = (rule: string, isLocked: boolean): string | null => (rule === "repository.notLocked" && !isLocked ? null : FIRST[rule]?.replace("{files}", isLocked ? "project.yaml project.lock.yaml" : "project.yaml") ?? null);
const ruleOf = ({ details }: ClientError) => (details as { issues?: { rule: string }[] } | undefined)?.issues?.[0]?.rule ?? "";

/** What stands in the way can be put right in the settings of the models. */
export const isAboutModel = (why: string | null | undefined): boolean => why === "model" || why === "credentials";
export function ToModels({ onPress }: { onPress: () => void }) {
  const { t } = useI18n();
  return <div><ConfigButton onClick={onPress}>{t("workspace.stepModel")}</ConfigButton></div>;
}

const hasNone = (models: Models | null): boolean => models !== null && models.error === null && models.options.length === 0;

/** Which model does it. With none, or one that cannot be used, the way to where that is put right. */
export function ModelChoice({ models, model, why, onChoose, onOpenModels }: { models: Models | null; model: string | null; why: string | null | undefined; onChoose: (model: string) => void; onOpenModels: () => void }) {
  const { t } = useI18n();
  if (models === null) return <Busy label={t("studio.loading")} />;
  const { options, error } = models;
  return (
    <>
      {hasNone(models) ? <p className="studio-aside">{t("chat.noAvailableModels")}</p> : (
        <div className="studio-model">
          <ModelSelector variant="field" placement="auto" options={options} value={options.find((one) => nameOf(one) === model) ?? null} ariaLabel={t("studio.task.model")} onChange={(provider, modelId) => onChoose(nameOf({ provider, modelId }))} />
        </div>
      )}
      {(hasNone(models) || isAboutModel(why)) && <ToModels onPress={onOpenModels} />}
      {error && <p role="alert" className="studio-error"><ErrorText error={error} /></p>}
    </>
  );
}

/** What there is to do about several, besides beginning them (M6-ADR-0079). */
export interface Several { /** Those that only come along, each with the titles of the ones that wait for it. */ along: TaskChoice["along"]; onTakeOut: (task: string) => void; /** To the page of one. */ onGo: (task: string) => void; onEdit: (task: string) => void; onKeep: () => void }

/** `tasks`: one, or with `several` more, which are begun one after the other. */
export function StudioTaskStart({ cwd, isLocked, tasks, several = null, orders, isShown, modelsKey, onOpenModels, onPreview, onBack, onBegun }: { cwd: string; /** Resources of the project were applied. */ isLocked: boolean; /** To what applying them would do. */ onPreview: () => void; tasks: readonly TaskRow[]; several?: Several | null; orders: Orders; isShown: boolean; /** Another number: the person was at the settings of the models. */ modelsKey: number; onOpenModels: () => void; onBack: () => void; onBegun: () => void }) {
  const { t, locale } = useI18n();
  const dir = useTextDirection();
  const models = useModels(cwd, modelsKey);
  const [chosen, setChosen] = useState<string | null>(null);
  const model = chosen ?? models?.first ?? null;
  const asked = JSON.stringify(tasks.map(({ id, revision }): SeenTask => ({ task: id, revision })));
  const [plan, setPlan] = useState<{ model: string; asked: string; plan: TaskPlan } | null>(null);
  const [error, setError] = useState<ClientError | null>(null);
  const [hasChanged, setChanged] = useState(false);
  const asking = useRef<AbortController | null>(null);
  const look = useCallback(() => {
    asking.current?.abort();
    if (model === null) return;
    const controller = new AbortController();
    asking.current = controller;
    setError(null);
    taskApi.plan(cwd, { tasks: JSON.parse(asked) as SeenTask[], model }, controller.signal).then(
      (found) => { if (!controller.signal.aborted) setPlan({ model, asked, plan: found }); },
      (cause: unknown) => { if (!controller.signal.aborted) { setPlan(null); setError(asClientError(cause)); } },
    );
  }, [cwd, asked, model]);
  useEffect(() => {
    look();
    return () => asking.current?.abort();
  }, [look, modelsKey, isLocked]);
  // Something may have been committed meanwhile.
  useEffect(() => {
    if (!isShown) return;
    window.addEventListener("focus", look);
    return () => window.removeEventListener("focus", look);
  }, [isShown, look]);

  // Refused, because it is not as it was shown any more: here is how it is now.
  const { error: refused, clear } = orders;
  useEffect(() => {
    if (!refused || !isStaleError(refused)) return;
    clear();
    setChanged(true);
    look();
  }, [refused, clear, look]);

  const shown = plan?.model === model && plan?.asked === asked ? plan!.plan : null;
  const inTheWay = shown?.why ? t(({ model: "studio.task.stuck.model", credentials: "studio.task.stuck.credentials", room: "studio.task.is.noRoom", elsewhere: "studio.task.error.begun" } as const)[shown.why as "model"] ?? "studio.task.error.refused")
    : shown?.first?.why === "unknownTree" ? t("studio.task.unknownTree") : shown && shown.merge.length > 0 ? t("studio.task.is.merge") : null;
  const isReady = Boolean(shown?.digest) && inTheWay === null;
  const start = async () => {
    if (!isReady || model === null) return;
    try { getBrowserStorage()?.setItem(MODEL_KEY, model); } catch { /* storage is optional */ }
    if (await orders.give("start", { action: "start", tasks: JSON.parse(asked) as SeenTask[], model, digest: shown!.digest! })) onBegun();
  };
  const first = error && firstCommand(ruleOf(error), isLocked);
  const isApplyFirst = error !== null && ruleOf(error) === "repository.notLocked" && !isLocked;

  return (
    <div className="studio-fill" hidden={!isShown}>
      <Scroller isShown={isShown}>
        <BackRow title={several ? t("studio.task.together", { count: tasks.length }) : tasks[0].title} dir={several ? dir : "auto"} onBack={onBack} />
        {hasChanged && <Notice tone="warning" onClose={() => setChanged(false)}>{t("studio.error.stale")}</Notice>}
        <div className="studio-start">
          <section className="studio-field">
            <h4>{t("studio.task.model")}</h4>
            <ModelChoice models={models} model={model} why={shown?.why} onChoose={setChosen} onOpenModels={onOpenModels} />
            {shown?.model && (shown.model.isPriced ? <Warned>{t("studio.task.costs")}</Warned> : <p className="studio-aside" dir={dir}>{t("studio.task.mayCost")}</p>)}
          </section>
          {error && (
            <Notice tone="error" action={isApplyFirst ? <ConfigButton size="small" onClick={onPreview}>{t("studio.preview")}</ConfigButton> : <ConfigButton size="small" onClick={look}>{t("studio.retry")}</ConfigButton>}>
              {isApplyFirst ? t("studio.task.error.applyFirst") : <ErrorText error={error} />}
              {first && <CopyLine text={first} />}
            </Notice>
          )}
          {model !== null && !shown && !error && <Busy label={t("studio.loading")} />}
          {several && <section className="studio-field"><h4>{t("studio.task.inTurn")}</h4><Order tasks={tasks} plan={shown} {...several} /></section>}
          {shown?.most && <section className="studio-field"><h4>{t(several ? "studio.task.mostAll" : "studio.task.most")}</h4><p className="studio-most"><bdi>{amountsText(shown.most, t, locale)}</bdi></p></section>}
          {shown?.tasks.some(({ commands }) => commands.length > 0) && (
            <section className="studio-field"><h4>{t("studio.task.runs")}</h4>{several ? <StepCommands tasks={shown.tasks} /> : <Commands commands={shown.tasks[0].commands} isAsked />}<Warned>{t("studio.task.runsOwnCode")}</Warned></section>
          )}
          {shown?.first?.commit && (
            <section className="studio-field">
              <h4>{t("studio.task.beginsFrom")}</h4>
              <p><code className="studio-inline-code" dir="ltr">{shown.first.branch ? `${shown.first.branch} · ` : ""}{shown.first.commit}</code></p>
              {shown.first.missing.length > 0 && <Disclosure label={t("studio.task.notCommitted", { count: shown.first.missing.length })}><Names names={shown.first.missing} /></Disclosure>}
              {!several && shown.merge.flatMap(({ lines }) => lines).map((line) => <CopyLine key={line} text={line} />)}
            </section>
          )}
        </div>
      </Scroller>
      <footer className="studio-footer">
        <div className="studio-width">
          <div className="studio-footer-status" role="status" dir={dir}>
            {orders.error ? <span className="studio-error"><ErrorText error={orders.error} /></span> : inTheWay ?? (models !== null && model === null ? hasNone(models) ? null : t("chat.selectModel") : shown?.first?.why === "writer" ? t("studio.task.follows") : model !== null && !shown && !error ? <><SpinnerIcon className="sidebar-spin" /><span className="sr-only">{t("studio.loading")}</span></> : null)}
          </div>
          <div className="studio-footer-buttons">
            {several && <ConfigButton data-studio-focus="keep-tasks" aria-disabled={orders.busy !== null} onClick={() => { if (orders.busy === null) several.onKeep(); }}>{t("studio.workflow.keep")}</ConfigButton>}
            <OrderButton orders={orders} name="start" variant="primary" focus="start" isDisabled={!isReady} onPress={() => void start()}><PlayIcon />{t("studio.task.start")}</OrderButton>
          </div>
        </div>
      </footer>
    </div>
  );
}

/** The tasks in the order in which they are begun, and at its own row what is in the way of one, with the way out. */
function Order({ tasks, plan, along, onTakeOut, onGo, onEdit }: { tasks: readonly TaskRow[]; plan: TaskPlan | null } & Several) {
  const { t, locale } = useI18n();
  const planned = new Map(plan?.tasks.map((one, index) => [one.id, { ...one, index }]));
  const titles = new Map(tasks.map(({ id, title }) => [id, title]));
  const rows = [...tasks].sort((a, b) => (planned.get(a.id)?.index ?? 0) - (planned.get(b.id)?.index ?? 0));
  return (
    <TaskSteps steps={rows.map((row): Step => {
      const { id, title, moment, waitsFor } = row;
      const own = planned.get(id);
      const needed = along.get(id);
      const lines = plan?.merge.find(({ task }) => task === id)?.lines ?? [];
      // Before there is an answer the list knows what comes first, too.
      const after = (own ? own.after : waitsFor.map((wait) => wait.id)).flatMap((first) => titles.get(first) ?? []);
      const isInTheWay = plan?.about.includes(id) === true;
      return {
        id, title: <button type="button" className="studio-link" dir="auto" onClick={() => onGo(id)}>{title}</button>,
        notes: [afterText(after, t), own && <bdi key="most">{amountsText(own.most, t, locale)}</bdi>, needed && neededText(needed, t)],
        end: needed || tasks.length < 2 ? null : <button type="button" className="studio-icon-button" data-studio-focus={`out:${id}`} title={t("studio.select.takeOut")} aria-label={`${t("studio.select.takeOut")}: ${title}`} onClick={() => onTakeOut(id)}><CloseIcon size={13} /></button>,
        below: (isInTheWay || lines.length > 0) && (
          <>
            <Warned>{lines.length > 0 ? t("studio.task.is.merge") : momentText(row, t)}</Warned>
            {lines.map((line) => <CopyLine key={line} text={line} />)}
            {isInTheWay && ["incomplete", "noRoom"].includes(moment) && <div><ConfigButton size="small" onClick={() => onEdit(id)}>{t("studio.task.edit")}</ConfigButton></div>}
          </>
        ),
      };
    })} />
  );
}

const MOST_NAMES = 200;
export function Names({ names }: { names: readonly string[] }) {
  return <ul className="studio-files">{names.slice(0, MOST_NAMES).map((name) => <li key={name} className="studio-file"><span className="studio-path" dir="ltr" title={name}>{name}</span></li>)}{names.length > MOST_NAMES && <li className="studio-file">+{names.length - MOST_NAMES}</li>}</ul>;
}
