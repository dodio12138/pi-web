import { useCallback, useEffect, useRef, useState } from "react";
import { useI18n } from "@/hooks/useI18n";
import { readJsonOrThrow } from "@/lib/fetch-json";
import type { ModelsData } from "@/lib/models-cache";
import { getBrowserStorage } from "@/lib/browser-storage";
import { ConfigButton } from "../SettingsUi";
import { SpinnerIcon } from "../SidebarIcons";
import { ModelSelector, type ModelSelectorOption } from "../ModelSelector";
import { BackRow, Busy, ErrorText, Notice, Scroller, useTextDirection } from "./StudioParts";
import { Commands, CopyLine, Disclosure, OrderButton, PlayIcon, Warned, type Orders } from "./StudioTaskParts";
import { asClientError, taskApi, type ClientError, type TaskPlan, type TaskRow } from "./studio-client";
import { isStaleError } from "./studio-view";
import { amountsText } from "./task-view";

// What the person agrees to before Pi begins (M4-ADR-0064): the model, the most
// that it can use, and what runs without another question. Only what is on the
// screen begins: its digest goes with the request.

const MODEL_KEY = "pi-web:studio-task-model";
const nameOf = ({ provider, modelId }: { provider: string; modelId: string }) => `${provider}/${modelId}`;
const remembered = () => { try { return getBrowserStorage()?.getItem(MODEL_KEY) ?? null; } catch { return null; } };

function useModels(cwd: string) {
  const [state, setState] = useState<{ options: ModelSelectorOption[]; first: string | null; error: ClientError | null } | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    fetch(`/api/models?cwd=${encodeURIComponent(cwd)}`, { signal: controller.signal }).then((response) => readJsonOrThrow<Partial<ModelsData>>(response)).then(({ modelList = [], defaultModel }) => {
      const options = modelList.map(({ id, name, provider, providerName }) => ({ modelId: id, name, provider, providerName }));
      const last = remembered();
      setState({ options, first: options.some((one) => nameOf(one) === last) ? last : defaultModel ? nameOf(defaultModel) : null, error: null });
    }).catch((cause: unknown) => { if (!controller.signal.aborted) setState({ options: [], first: null, error: asClientError(cause) }); });
    return () => controller.abort();
  }, [cwd]);
  return state;
}

/** What the person has to run first, when the folder is not ready for an attempt. */
const FIRST: Record<string, string> = {
  "repository.none": "git init && git add project.yaml && git commit -m \"Studio\"", "repository.noCommit": "git add project.yaml && git commit -m \"Studio\"", "repository.projectNotCommitted": "git add project.yaml && git commit -m \"Studio\"",
};
const ruleOf = ({ details }: ClientError) => (details as { issues?: { rule: string }[] } | undefined)?.issues?.[0]?.rule ?? "";

export function StudioTaskStart({ cwd, row, orders, isShown, onBack, onBegun }: { cwd: string; row: TaskRow; orders: Orders; isShown: boolean; onBack: () => void; onBegun: () => void }) {
  const { t, locale } = useI18n();
  const dir = useTextDirection();
  const models = useModels(cwd);
  const [chosen, setChosen] = useState<string | null>(null);
  const model = chosen ?? models?.first ?? null;
  const { id: task, revision } = row;
  const [plan, setPlan] = useState<{ model: string; plan: TaskPlan } | null>(null);
  const [error, setError] = useState<ClientError | null>(null);
  const [hasChanged, setChanged] = useState(false);
  const asked = useRef<AbortController | null>(null);
  const look = useCallback(() => {
    asked.current?.abort();
    if (model === null) return;
    const controller = new AbortController();
    asked.current = controller;
    setError(null);
    taskApi.plan(cwd, { task, revision, model }, controller.signal).then(
      (found) => { if (!controller.signal.aborted) setPlan({ model, plan: found }); },
      (cause: unknown) => { if (!controller.signal.aborted) { setPlan(null); setError(asClientError(cause)); } },
    );
  }, [cwd, task, revision, model]);
  useEffect(() => {
    look();
    return () => asked.current?.abort();
  }, [look]);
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

  const shown = plan?.model === model ? plan!.plan : null;
  const inTheWay = shown?.why ? t(({ model: "studio.task.stuck.model", credentials: "studio.task.stuck.credentials", room: "studio.task.is.noRoom", elsewhere: "studio.task.error.begun" } as const)[shown.why as "model"] ?? "studio.task.error.refused")
    : shown?.first?.why === "unknownTree" ? t("studio.task.unknownTree") : shown?.first?.why === "unmerged" ? t("studio.task.is.merge") : null;
  const isReady = Boolean(shown?.digest) && inTheWay === null;
  const start = async () => {
    if (!isReady || model === null) return;
    try { getBrowserStorage()?.setItem(MODEL_KEY, model); } catch { /* storage is optional */ }
    if (await orders.give("start", { action: "start", task, revision, model, digest: shown!.digest! })) onBegun();
  };
  const selected = models?.options.find((one) => nameOf(one) === model) ?? null;
  const first = error && FIRST[ruleOf(error)];

  return (
    <div className="studio-fill" hidden={!isShown}>
      <Scroller isShown={isShown}>
        <BackRow title={row.title} onBack={onBack} />
        {hasChanged && <Notice tone="warning" onClose={() => setChanged(false)}>{t("studio.error.stale")}</Notice>}
        <div className="studio-start">
          <section className="studio-field">
            <h4>{t("studio.task.model")}</h4>
            {models === null ? <Busy label={t("studio.loading")} /> : (
              <div className="studio-model">
                <ModelSelector variant="field" placement="auto" options={models.options} value={selected} ariaLabel={t("studio.task.model")} onChange={(provider, modelId) => setChosen(nameOf({ provider, modelId }))} />
              </div>
            )}
            {models?.error && <p role="alert" className="studio-error"><ErrorText error={models.error} /></p>}
            {shown?.model && (shown.model.isPriced ? <Warned>{t("studio.task.costs")}</Warned> : <p className="studio-aside" dir={dir}>{t("studio.task.mayCost")}</p>)}
          </section>
          {error && (
            <Notice tone="error" action={<ConfigButton size="small" onClick={look}>{t("studio.retry")}</ConfigButton>}>
              <ErrorText error={error} />
              {first && <CopyLine text={first} />}
            </Notice>
          )}
          {model !== null && !shown && !error && <Busy label={t("studio.loading")} />}
          {shown?.most && <section className="studio-field"><h4>{t("studio.task.most")}</h4><p className="studio-most"><bdi>{amountsText(shown.most, t, locale)}</bdi></p></section>}
          {shown && shown.commands.length > 0 && (
            <section className="studio-field"><h4>{t("studio.task.runs")}</h4><Commands commands={shown.commands} isAsked /><Warned>{t("studio.task.runsOwnCode")}</Warned></section>
          )}
          {shown?.first?.commit && (
            <section className="studio-field">
              <h4>{t("studio.task.beginsFrom")}</h4>
              <p><code className="studio-inline-code" dir="ltr">{shown.first.branch ? `${shown.first.branch} · ` : ""}{shown.first.commit}</code></p>
              {shown.first.missing.length > 0 && <Disclosure label={t("studio.task.notCommitted", { count: shown.first.missing.length })}><Names names={shown.first.missing} /></Disclosure>}
              {shown.first.merge.map((line) => <CopyLine key={line} text={line} />)}
            </section>
          )}
        </div>
      </Scroller>
      <footer className="studio-footer">
        <div className="studio-width">
          <div className="studio-footer-status" role="status" dir={dir}>
            {orders.error ? <span className="studio-error"><ErrorText error={orders.error} /></span> : inTheWay ?? (models !== null && model === null ? t("chat.selectModel") : shown?.first?.why === "writer" ? t("studio.task.follows") : model !== null && !shown && !error ? <><SpinnerIcon className="sidebar-spin" /><span className="sr-only">{t("studio.loading")}</span></> : null)}
          </div>
          <OrderButton orders={orders} name="start" variant="primary" focus="start" isDisabled={!isReady} onPress={() => void start()}><PlayIcon />{t("studio.task.start")}</OrderButton>
        </div>
      </footer>
    </div>
  );
}

const MOST_NAMES = 200;
export function Names({ names }: { names: readonly string[] }) {
  return <ul className="studio-files">{names.slice(0, MOST_NAMES).map((name) => <li key={name} className="studio-file"><span className="studio-path" dir="ltr" title={name}>{name}</span></li>)}{names.length > MOST_NAMES && <li className="studio-file">+{names.length - MOST_NAMES}</li>}</ul>;
}
