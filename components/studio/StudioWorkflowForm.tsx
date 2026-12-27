import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { useI18n } from "@/hooks/useI18n";
import { ConfigButton } from "../SettingsUi";
import { TrashIcon } from "../SidebarIcons";
import { OWN, draftName, type KeepDraft, type KeepWords, type Missing } from "./keep-form";
import { MISSING, Naming, PutFooter } from "./StudioKeepForm";
import { Tick } from "./StudioKeepPick";
import { BackRow, Busy, ErrorText, Notice, Scroller, WarningIcon } from "./StudioParts";
import { afterText, TaskSteps } from "./StudioTaskSteps";
import { asClientError, workflowApi, type ClientError, type SetLook, type WorkflowOrder } from "./studio-client";
import { placesOf, targetOf, workflowOrder, workflowStateOf } from "./workflow-form";

// One page before tasks go into the library as a workflow (M6-ADR-0079): what
// is in the way, what it is called, the tasks in their order, and at the end
// the version beside the button that publishes it, as for files.

/** What Studio says of these tasks. The answer before stays while another one is on its way, and is never published. */
function useLook(cwd: string, draft: KeepDraft, isShown: boolean, refused: ClientError | null) {
  const key = JSON.stringify([draft.tasks, targetOf(draft)]);
  const [answer, setAnswer] = useState<{ key: string; look: SetLook | null; error: ClientError | null } | null>(null);
  const [turn, setTurn] = useState(0);
  const again = useCallback(() => setTurn((before) => before + 1), []);
  const isSent = draft.sent !== null;
  useEffect(() => {
    if (!isShown || isSent) return;
    const own = new AbortController();
    const [tasks, target] = JSON.parse(key) as [string[], ReturnType<typeof targetOf>];
    setAnswer((before) => before && { ...before, key: "" });
    workflowApi.look(cwd, { tasks, ...target }, own.signal).then(
      (look) => { if (!own.signal.aborted) setAnswer({ key, look, error: null }); },
      (cause: unknown) => { if (!own.signal.aborted) setAnswer((before) => ({ key, look: before?.look ?? null, error: asClientError(cause) })); },
    );
    return () => own.abort();
    // `refused`: what did not work is looked at again by itself, because something may be otherwise by now.
  }, [cwd, key, isShown, isSent, turn, refused]);
  return { look: answer?.look ?? null, error: answer?.error ?? null, isCurrent: answer !== null && answer.key === key && answer.error === null, again };
}

export function StudioWorkflowForm({ cwd, draft, isShown, error: refused, onChange, onBack, onDiscard, onPublish }: {
  cwd: string; draft: KeepDraft; isShown: boolean; /** Why the last try to publish it did not work. */ error: ClientError | null;
  onChange: (draft: KeepDraft) => void; onBack: () => void; onDiscard: () => void; onPublish: (draft: KeepDraft, order: WorkflowOrder) => void;
}) {
  const { t } = useI18n();
  const id = useId();
  const root = useRef<HTMLDivElement>(null);
  const [wasTried, setTried] = useState(false);
  const { look, error, isCurrent, again } = useLook(cwd, draft, isShown, refused);
  const state = useMemo(() => look && workflowStateOf(look, draft), [look, draft]);
  const isBusy = draft.sent !== null;
  const isStopped = look !== null && look.problems.length > 0;
  const isLacking = look !== null && look.outside.length > 0 && !draft.leavesOut;
  const say = (words: Partial<KeepWords>) => onChange({ ...draft, said: { ...draft.said, ...words } });
  const needs = (name: Missing) => wasTried && state?.missing.includes(name) === true;
  const wrong = (name: Missing) => needs(name) && <p id={`${id}-${name}`} role="alert" className="studio-error">{t(MISSING[name], { version: look?.last?.words.version ?? "" })}</p>;
  const field = (name: Missing) => ({ "data-put": name, "aria-invalid": needs(name) || undefined, "aria-describedby": needs(name) ? `${id}-${name}` : undefined });
  const publish = () => {
    if (!look || !state || !isCurrent || isBusy || isStopped || isLacking || state.isSame) return;
    if (state.missing.length === 0) return onPublish(draft, workflowOrder(draft, look, state));
    setTried(true);
    const [first] = state.missing;
    requestAnimationFrame(() => root.current?.querySelector<HTMLElement>(`[data-put=${JSON.stringify(first === "higher" ? "version" : first)}]`)?.focus());
  };
  const titleOf = (name: string) => look?.tasks.find((task) => task.name === name)?.title ?? "";

  return (
    <div className="studio-fill" ref={root} hidden={!isShown}>
      <Scroller isShown={isShown}>
        <BackRow title={state?.words.name || draftName(draft) || t("studio.kind.workflow")} onBack={onBack}>
          <button type="button" className="studio-icon-button studio-back-end" title={t("studio.put.discard")} aria-label={t("studio.put.discard")} aria-disabled={isBusy} onClick={() => { if (!isBusy) onDiscard(); }}><TrashIcon size={14} /></button>
        </BackRow>
        {error && <Notice tone="error" action={<ConfigButton size="small" onClick={again}>{t("studio.retry")}</ConfigButton>}><ErrorText error={error} /></Notice>}
        {!look && !error && <Busy label={t("studio.loading")} />}
        {look && state && (
          <div className="studio-form" inert={isBusy}>
            {isStopped && <section className="studio-section studio-put-stops"><h4><WarningIcon />{t("studio.put.inTheWay")}</h4><Places look={look} which="problems" /></section>}
            {look.known.length > 0 && (
              <section className="studio-field">
                <label htmlFor={`${id}-becomes`}>{t("studio.put.becomes")}</label>
                <select id={`${id}-becomes`} className="studio-input is-wide" value={look.last?.resource ?? ""} onChange={(event) => onChange({ ...draft, resource: event.target.value || OWN, said: {} })}>
                  <option value="">{t("studio.put.separate")}</option>
                  {look.known.map(({ resource, name }) => <option key={resource} value={resource}>{t("studio.put.newVersionOf", { name })}</option>)}
                </select>
              </section>
            )}
            <Naming id={id} name={state.words.name} description={state.words.description} field={field} wrong={wrong} onSay={say} />
            <section className="studio-field">
              <h4>{t("studio.workflow.tasks", { count: look.tasks.length })}</h4>
              <TaskSteps steps={look.tasks.map(({ name, title, after }) => ({ id: name, title: <span dir="auto">{title}</span>, notes: [afterText(after.map(titleOf), t)] }))} />
              {look.remarks.length > 0 && <Places look={look} which="remarks" />}
            </section>
            {look.outside.length > 0 && (
              <section className="studio-section studio-put-stops">
                <h4><WarningIcon />{t("studio.workflow.outside")}</h4>
                <ul className="studio-changes">{look.outside.map(({ name, title }, index) => <li key={index}><span className="studio-put-stop"><bdi>{titleOf(name)}</bdi><span className="studio-put-why">{t("studio.task.is.waitsFor", { title: title ?? t("studio.task.deleted") })}</span></span></li>)}</ul>
                <div className="studio-tick-line"><Tick label={t("studio.workflow.leaveOut")} state={draft.leavesOut === true} focus="leave-out" onChange={() => onChange({ ...draft, leavesOut: !draft.leavesOut })} /><span aria-hidden="true">{t("studio.workflow.leaveOut")}</span></div>
              </section>
            )}
          </div>
        )}
      </Scroller>
      {look && state && (
        <PutFooter
          status={refused ? <span className="studio-error"><ErrorText error={refused} /></span> : isBusy ? t("studio.goesOn") : state.isSame ? t("studio.put.same", { version: look.last!.words.version }) : wrong("version") || wrong("higher") || null}
          version={state.words.version} last={look.last?.words.version ?? null} isSame={state.isSame} isBusy={isBusy} isWaiting={!isCurrent && !error} canPublish={isCurrent && !isStopped && !isLacking} field={field(needs("higher") ? "higher" : "version")}
          onVersion={(version) => say({ version })} onPublish={publish}
        />
      )}
    </div>
  );
}

/** Where something was found: the task, what of it, and which line or entry. Never what it is. */
function Places({ look, which }: { look: SetLook; which: "problems" | "remarks" }) {
  const { t } = useI18n();
  return (
    <ul className="studio-changes">
      {placesOf(look[which], look).map(({ key, title, field, line, why }) => (
        <li key={key}><span className="studio-put-stop"><span><bdi>{title}</bdi> <span className="studio-dim">{t(field)}{line !== null && <span dir="ltr">:{line}</span>}</span></span><span className="studio-put-why">{t(why)}</span></span></li>
      ))}
    </ul>
  );
}
