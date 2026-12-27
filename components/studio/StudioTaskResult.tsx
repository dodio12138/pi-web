import { useCallback, useEffect, useMemo, useState } from "react";
import { useI18n } from "@/hooks/useI18n";
import { parseUnifiedPatch } from "@/lib/patch";
import { PatchDiffFiles } from "../MessageView";
import { ConfigButton } from "../SettingsUi";
import { CheckIcon, ChevronIcon, CloseIcon, RefreshIcon, SpinnerIcon, TerminalIcon } from "../SidebarIcons";
import { Batches, ErrorText, Icon, WarningIcon } from "./StudioParts";
import { EyeMark, type Orders } from "./StudioTaskParts";
import { asClientError, taskApi, type ClientError, type TaskCheck, type TaskDetail, type TaskFile } from "./studio-client";
import { commandBeside } from "./task-form";
import { checkText } from "./task-view";

// What an attempt has made: what is known of each way to tell that it is done,
// and every file with its changes. What cannot be shown says so.

type Review = NonNullable<TaskDetail["review"]>;

function StateMark({ state, kind }: Pick<TaskCheck, "state" | "kind">) {
  if (state === "running") return <SpinnerIcon size={14} className="sidebar-spin studio-state-mark" />;
  if (state === "passed") return <span className="studio-state-mark is-passed"><CheckIcon size={14} /></span>;
  if (state === "failed") return <span className="studio-state-mark is-failed"><CloseIcon size={14} /></span>;
  if (state === "couldNotRun") return <span className="studio-state-mark is-unknown"><WarningIcon /></span>;
  return <span className="studio-state-mark">{kind === "manual" ? <EyeMark /> : <Icon size={14}><circle cx="12" cy="12" r="8" strokeDasharray="4 4" /></Icon>}</span>;
}

export function Checks({ cwd, review, orders, revision, canDecide }: { cwd: string; review: Review; orders: Orders; revision: number; canDecide: boolean }) {
  const { t } = useI18n();
  const { checks, attempt, digest } = review;
  return (
    <section className="studio-section">
      <h4>{t("studio.task.checks")}</h4>
      <ul className="studio-checks">
        {checks.map((check) => (
          <CheckLine
            key={check.id} cwd={cwd} attempt={attempt} check={check} canDecide={canDecide} busy={orders.busy}
            onJudge={(isPassed) => void orders.give(`judge ${check.id}`, { action: "judge", attempt, digest: digest!, criterion: check.id, isPassed })}
            onAgain={() => void orders.give(`check ${check.id}`, { action: "check", attempt, digest: digest!, revision, criterion: check.id })}
          />
        ))}
      </ul>
    </section>
  );
}

function CheckLine({ cwd, attempt, check, canDecide, busy, onJudge, onAgain }: { cwd: string; attempt: string; check: TaskCheck; canDecide: boolean; busy: string | null; onJudge: (isPassed: boolean) => void; onAgain: () => void }) {
  const { t } = useI18n();
  const { id, kind, state, description, hasOutput, endedAt, altered } = check;
  const command = commandBeside(check);
  const isCode = kind !== "manual" && command === null;
  /** Of the very check whose output it is: another one began at another time. */
  const [output, setOutput] = useState<{ of: string | null; text: string | null; error: ClientError | null } | null>(null);
  const isOpen = output !== null && output.of === endedAt;
  const toggle = () => {
    if (isOpen) return setOutput(null);
    setOutput({ of: endedAt, text: null, error: null });
    taskApi.output(cwd, attempt, id).then(({ text }) => setOutput((now) => now && { ...now, text }), (cause: unknown) => setOutput((now) => now && { ...now, error: asClientError(cause) }));
  };
  const isOff = busy !== null;
  return (
    <li>
      <div className="studio-check">
        <StateMark state={state} kind={kind} />
        <span className={isCode ? "studio-check-name is-mono" : "studio-check-name"} dir={isCode ? "ltr" : "auto"}>{description}</span>
        {kind === "manual" && canDecide ? (
          <span role="group" aria-label={description} className="studio-choices">
            <button type="button" aria-pressed={state === "failed"} aria-disabled={isOff} onClick={() => { if (!isOff && state !== "failed") onJudge(false); }}>{t("studio.task.fitsNot")}</button>
            <button type="button" aria-pressed={state === "passed"} aria-disabled={isOff} onClick={() => { if (!isOff && state !== "passed") onJudge(true); }}>{t("studio.task.fits")}</button>
          </span>
        ) : <span className={`studio-check-state is-${state}`}>{checkText(check, t)}</span>}
        {hasOutput && <button type="button" className="studio-icon-button" aria-expanded={isOpen} title={t("studio.task.output")} aria-label={`${t("studio.task.output")}: ${description}`} onClick={toggle}><TerminalIcon size={14} /></button>}
        {kind !== "manual" && canDecide && state !== "passed" && state !== "running" && (
          <button type="button" className="studio-icon-button" aria-disabled={isOff} aria-busy={busy === `check ${id}` || undefined} title={t("studio.task.checkAgain")} aria-label={`${t("studio.task.checkAgain")}: ${description}`} onClick={() => { if (!isOff) onAgain(); }}><RefreshIcon size={14} className={busy === `check ${id}` ? "sidebar-spin" : undefined} /></button>
        )}
      </div>
      {command && <p className="studio-check-more"><code className="studio-inline-code" dir="ltr">{command}</code></p>}
      {altered.length > 0 && <p className="studio-aside studio-check-more" dir="ltr">{altered.join("  ")}</p>}
      {isOpen && (output.error ? <p role="alert" className="studio-error studio-check-more"><ErrorText error={output.error} /></p> : output.text === null ? <p className="studio-check-more"><SpinnerIcon className="sidebar-spin" /></p> : <pre className="studio-code" dir="ltr" tabIndex={0}>{output.text}</pre>)}
    </li>
  );
}

const SIGNS = { added: ["+", "studio.added"], deleted: ["−", "studio.removed"], changed: ["~", "studio.changed"], type: ["~", "studio.changed"] } as const;

export function Files({ cwd, review: { attempt } }: { cwd: string; review: Review }) {
  const { t } = useI18n();
  const [files, setFiles] = useState<readonly TaskFile[] | null>(null);
  const [error, setError] = useState<ClientError | null>(null);
  const load = useCallback(() => {
    setError(null);
    taskApi.changes(cwd, attempt).then((found) => setFiles(found.files), (cause: unknown) => setError(asClientError(cause)));
  }, [cwd, attempt]);
  useEffect(load, [load]);
  const added = files?.reduce((sum, file) => sum + (file.added ?? 0), 0) ?? 0;
  const removed = files?.reduce((sum, file) => sum + (file.removed ?? 0), 0) ?? 0;
  return (
    <section className="studio-section">
      <h4>{t("studio.task.changes")}{files && files.length > 0 && <span className="studio-fold-note"><Lines added={added} removed={removed} /></span>}</h4>
      {error ? <p role="alert" className="studio-error"><ErrorText error={error} /> <ConfigButton size="small" onClick={load}>{t("studio.retry")}</ConfigButton></p>
        : !files ? <p className="studio-aside"><SpinnerIcon className="sidebar-spin" /><span className="sr-only">{t("studio.loading")}</span></p>
          : files.length === 0 ? <p className="studio-aside">{t("studio.task.is.nothing")}</p>
            : <ul className="studio-files studio-changed"><Batches items={files}>{(file) => <ChangedFile key={file.path} cwd={cwd} attempt={attempt} file={file} defaultOpen={files.length === 1} />}</Batches></ul>}
    </section>
  );
}

const Lines = ({ added, removed }: { added: number; removed: number }) => <span className="studio-lines" dir="ltr">{added > 0 && <ins>+{added}</ins>}{removed > 0 && <del>−{removed}</del>}</span>;

function ChangedFile({ cwd, attempt, file, defaultOpen }: { cwd: string; attempt: string; file: TaskFile; defaultOpen: boolean }) {
  const { t } = useI18n();
  const [isOpen, setOpen] = useState(defaultOpen);
  const [whole, setWhole] = useState<TaskFile | null>(null);
  const [error, setError] = useState<ClientError | null>(null);
  const [sign, word] = SIGNS[file.kind];
  const { patch, missing, modes } = whole ?? file;
  const shown = useMemo(() => (isOpen && patch ? parseUnifiedPatch(patch) : null), [isOpen, patch]);
  const more = () => { setError(null); taskApi.changes(cwd, attempt, file.path).then(({ files: [found] }) => setWhole(found), (cause: unknown) => setError(asClientError(cause))); };
  return (
    <li>
      <button type="button" className="studio-file" aria-expanded={isOpen} onClick={() => setOpen(!isOpen)}>
        <ChevronIcon size={12} className="studio-chevron" />
        <span className={`studio-sign is-${file.kind}`} aria-label={t(word)}>{sign}</span>
        <span className="studio-path" dir="ltr" title={file.name}>{file.name}</span>
        {file.marks.map((mark) => <span key={mark} className={mark === "outside" ? "studio-tag is-warning" : "studio-tag"}>{mark === "outside" && <WarningIcon />}{t(`studio.task.file.${mark}`)}</span>)}
        {(file.added !== null || file.removed !== null) && <Lines added={file.added ?? 0} removed={file.removed ?? 0} />}
      </button>
      {isOpen && (
        <div className="studio-patch">
          {modes && <p className="studio-aside">{t("studio.task.file.mode", { from: modes[0], to: modes[1] })}</p>}
          {shown && <PatchDiffFiles files={shown} layout="stacked" />}
          {missing && <p className="studio-aside">{t(`studio.task.file.${missing}`)}{(missing === "cut" || missing === "notShown") && !whole && <ConfigButton size="small" variant="ghost" onClick={more}>{t("studio.task.file.show")}</ConfigButton>}</p>}
          {error && <p role="alert" className="studio-error"><ErrorText error={error} /></p>}
        </div>
      )}
    </li>
  );
}
