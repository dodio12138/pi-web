import { useEffect, useId, useState, type MouseEvent } from "react";
import { useIsMobile } from "@/hooks/useIsMobile";
import { useI18n } from "@/hooks/useI18n";
import { sendAgentCommand } from "@/lib/agent-client";
import { ConfigButton } from "../SettingsUi";
import { FolderIcon, MoreIcon, PencilIcon, PinIcon, PinOffIcon, TrashIcon } from "../SidebarIcons";
import { SidebarMenu, type SidebarMenuAnchor, type SidebarMenuItem } from "../SidebarMenu";
import { Batches, ErrorText, KindIcon, LineForm, Notice, StateMessage, UpIcon, WarningIcon } from "./StudioParts";
import type { OpenedResource } from "./StudioPanel";
import { Parts } from "./StudioResource";
import { Disclosure } from "./StudioTaskParts";
import { asClientError, studioApi, StudioCallError, type ApplyAnswer, type BindRequest, type BindingOverview, type ClientError, type ReadyProject, type StudioPreview } from "./studio-client";
import { forgetRun, type ApplyRun } from "./studio-runs";
import { bindingRows, nameOf, removedKeys, typedFolder, type BindingRow } from "./studio-view";

// The project's resources, and what is out of the ordinary with each.

interface Props {
  cwd: string;
  project: ReadyProject;
  /** Of the last reading; `project` is from the one before then. */
  error: ClientError | null;
  preview: StudioPreview | null;
  previewError: ClientError | null;
  names: ReadonlyMap<string, string>;
  run: ApplyRun | null;
  /** The preview may be about the project of a moment ago. */
  isLoading: boolean;
  isSolverMissing: boolean;
  onChanged: () => Promise<void>;
  onLearn: (names: Iterable<readonly [string, string]>) => void;
  onOpen: (resource: OpenedResource) => void;
  onUpdate: (key: string) => void;
  onOpenSettings: () => void;
  onOpenLibrary: () => void;
  onFocus: (name: string) => void;
  sessionId: string | null;
  /** The open chat cannot be reloaded before its answer is there. */
  isChatRunning: boolean;
  onSessionReloaded: () => void;
}
/** More parts than this begin closed. */
const MAX_OPEN_PARTS = 6;
type Edit = { key: string; field: "range" | "mount"; initial: string };
type Failure = { key: string; error: ClientError; yaml?: string };

export function StudioProjectList({ cwd, project, error, preview, previewError, names, run, isLoading, isSolverMissing, onChanged, onLearn, onOpen, onUpdate, onOpenSettings, onOpenLibrary, onFocus, sessionId, isChatRunning, onSessionReloaded }: Props) {
  const { t } = useI18n();
  const isMobile = useIsMobile();
  const [menu, setMenu] = useState<{ row: BindingRow; anchor: SidebarMenuAnchor; opener: HTMLElement } | null>(null);
  const [edit, setEdit] = useState<Edit | null>(null);
  const [failure, setFailure] = useState<Failure | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  // What was taken out here, for as long as it can be put back as it was.
  const [taken, setTaken] = useState<ReadonlyMap<string, BindingOverview>>(new Map());
  // Without the solver, or before the last change has come to its end, no other version can be worked out.
  const canUpdate = !isSolverMissing && !project.isInterrupted;
  const rows = bindingRows(project.bindings, preview, names).map((row) => (canUpdate || !row.newer?.isInRange ? row : { ...row, newer: null }));
  const removed = [...new Set([
    ...removedKeys(preview, project.bindings),
    ...(isLoading ? [...taken].filter(([key, { lockedVersion }]) => lockedVersion !== null && !rows.some((row) => row.key === key)).map(([key]) => key) : []),
  ])];
  // Once that is applied there is nothing to put back.
  const isApplying = run?.state === "running";
  useEffect(() => { if (isApplying) setTaken(new Map()); }, [isApplying]);

  const change = async (key: string, work: () => Promise<unknown>, focusAfter = `more:${key}`) => {
    if (busyKey) return false;
    setBusyKey(key);
    setFailure(null);
    try {
      await work();
      setEdit(null);
      onFocus(focusAfter);
      await onChanged();
      return true;
    } catch (cause) {
      const yaml = cause instanceof StudioCallError ? (cause.body as { change?: { yaml?: string } } | null)?.change?.yaml : undefined;
      setFailure({ key, error: asClientError(cause), yaml });
      return false;
    } finally {
      setBusyKey(null);
    }
  };
  const bind = (key: string, given: Omit<BindRequest, "cwd" | "resource">) => change(key, () => studioApi.bind({ cwd, resource: key, ...given }));
  const startEdit = (next: Edit) => {
    setFailure(null);
    setEdit(next);
  };
  const update = ({ key, newer }: BindingRow) => {
    if (newer?.isInRange) onUpdate(key);
    // The range holds it back, and widening that is the person's to say.
    else if (newer) startEdit({ key, field: "range", initial: `^${newer.version}` });
  };
  const remove = async ({ key, binding, name }: BindingRow) => {
    const index = rows.findIndex((row) => row.key === key);
    const next = rows[index + 1] ?? rows[index - 1];
    onLearn([[key, name]]);
    if (await change(key, () => studioApi.unbind(cwd, key), next ? `more:${next.key}` : "main")) setTaken((before) => new Map(before).set(key, binding));
  };
  const putBack = (key: string, { range, updateMode, features, mount }: BindingOverview) =>
    bind(key, { range, isPinned: updateMode === "pinned", features, ...(mount.mode !== "agent-only" && mount.path !== undefined ? { mountPath: mount.path } : {}) });

  const itemsFor = (row: BindingRow): SidebarMenuItem[] => {
    const { key, binding: { range, updateMode, mount }, newer, isUnreadable } = row;
    const isPinned = updateMode === "pinned";
    // It is used once, so there is nothing about its version that would change anything.
    const isDone = row.binding.kind === "template" && row.binding.lockedVersion !== null;
    return [
      ...(newer ? [{ type: "item" as const, id: "update", label: t("studio.updateTo", { version: newer.version }), icon: <UpIcon size={13} />, onSelect: () => update(row) }] : []),
      ...(isUnreadable || isDone ? [] : [
        { type: "item" as const, id: "pin", label: t(isPinned ? "studio.unpin" : "studio.pin"), icon: isPinned ? <PinOffIcon /> : <PinIcon />, onSelect: () => void bind(key, { isPinned: !isPinned }) },
        { type: "item" as const, id: "range", label: t("studio.range"), icon: <PencilIcon />, note: range, onSelect: () => startEdit({ key, field: "range", initial: range }) },
        ...(mount.mode === "managed-asset" ? [{ type: "item" as const, id: "mount", label: t("studio.folder"), icon: <FolderIcon />, note: mount.path, onSelect: () => startEdit({ key, field: "mount", initial: mount.path }) }] : []),
        { type: "separator" as const, id: "line" },
      ]),
      { type: "item", id: "remove", label: t("studio.remove"), icon: <TrashIcon />, danger: true, onSelect: () => void remove(row) },
    ];
  };
  const openMenu = (row: BindingRow, event: MouseEvent<HTMLButtonElement>) => {
    const opener = event.currentTarget;
    setMenu({ row, anchor: { kind: "rect", rect: opener.getBoundingClientRect(), align: "end" }, opener });
  };

  return (
    <>
      {error && <Notice tone="error" action={<ConfigButton size="small" onClick={() => void onChanged()}>{t("studio.retry")}</ConfigButton>}><ErrorText error={error} /></Notice>}
      {project.isInterrupted && !isApplying && <Interrupted cwd={cwd} onChanged={onChanged} />}
      {isSolverMissing && <Notice tone="warning" action={<ConfigButton size="small" onClick={onOpenSettings}>{t("common.settings")}</ConfigButton>}>{t("studio.noSolver")}</Notice>}
      {previewError && !isSolverMissing && <Notice tone="error"><ErrorText error={previewError} /></Notice>}
      {run?.state === "failed" && <Notice tone="error" onClose={() => forgetRun(cwd)}><ErrorText error={run.error} /></Notice>}
      {run?.state === "done" && <Applied key={run.answer.generationId} answer={run.answer} sessionId={sessionId} isChatRunning={isChatRunning} onSessionReloaded={onSessionReloaded} onFocus={onFocus} onClose={() => forgetRun(cwd)} />}
      {project.problems.length > 0 && <Notice tone="warning"><ErrorText error={project.problems[0].error} /></Notice>}

      {rows.length === 0 && removed.length === 0 ? (
        <StateMessage action={<ConfigButton variant="primary" onClick={onOpenLibrary}>{t("studio.openLibrary")}</ConfigButton>}>{t("studio.empty")}</StateMessage>
      ) : (
        <ul className="studio-list">
          <Batches items={rows}>{(row) => (
            <li key={row.key}>
              <div className="studio-row" aria-busy={busyKey === row.key || undefined}>
                <RowMain row={row} onOpen={onOpen} />
                {row.newer && (
                  <button type="button" className="studio-icon-button is-accent" title={t("studio.updateTo", { version: row.newer.version })} aria-label={`${t("studio.updateTo", { version: row.newer.version })}: ${row.name}`} onClick={() => update(row)}>
                    <UpIcon /><span className="studio-newer">{row.newer.version}</span>
                  </button>
                )}
                <button type="button" className="studio-icon-button" data-studio-focus={`more:${row.key}`} title={t("sidebar.moreActions")} aria-label={`${t("sidebar.moreActions")}: ${row.name}`} aria-haspopup="menu" aria-expanded={menu?.row.key === row.key} onClick={(event) => openMenu(row, event)}><MoreIcon size={16} /></button>
              </div>
              {row.binding.parts && row.binding.parts.length > 0 && (
                <div className="studio-inside">
                  <Disclosure label={t("studio.bundle.count", { count: row.binding.parts.length })} defaultOpen={row.binding.parts.length <= MAX_OPEN_PARTS}><Parts items={row.binding.parts} names={names} onOpen={onOpen} /></Disclosure>
                </div>
              )}
              {edit?.key === row.key ? (
                <EditLine
                  key={`${edit.field}:${edit.initial}`} edit={edit} isBusy={busyKey === row.key} failure={failure?.key === row.key ? failure : null}
                  onSubmit={(value) => void bind(row.key, edit.field === "range" ? { range: value } : { mountPath: typedFolder(value) })}
                  onCancel={() => { onFocus(`more:${row.key}`); setFailure(null); setEdit(null); }}
                />
              ) : failure?.key === row.key && <div role="alert" className="studio-error studio-under-row"><ErrorText error={failure.error} yaml={failure.yaml} /></div>}
            </li>
          )}</Batches>
          {removed.map((key) => (
            <li key={key}>
              <div className="studio-row is-removed" aria-busy={busyKey === key || undefined}>
                <KindIcon kind={taken.get(key)?.kind ?? null} />
                <div className="studio-row-text"><span className="studio-name" dir="auto"><s>{nameOf(key, names)}</s></span><span className="studio-meta">{t("studio.willBeRemoved")}</span></div>
                {taken.has(key) && <ConfigButton size="small" variant="ghost" onClick={() => void putBack(key, taken.get(key)!)}>{t("studio.undo")}</ConfigButton>}
              </div>
              {failure?.key === key && <div role="alert" className="studio-error studio-under-row"><ErrorText error={failure.error} yaml={failure.yaml} /></div>}
            </li>
          ))}
        </ul>
      )}

      <SidebarMenu
        open={menu !== null} anchor={menu?.anchor ?? null} sheet={isMobile} ariaLabel={t("sidebar.moreActions")} title={menu?.row.name}
        items={menu ? itemsFor(menu.row) : undefined} cancelLabel={t("sidebar.cancel")} onClose={() => setMenu(null)} returnFocusTo={menu?.opener ?? null} width={240}
      />
    </>
  );
}

function RowMain({ row, onOpen }: { row: BindingRow; onOpen: Props["onOpen"] }) {
  const { t } = useI18n();
  const { key, binding, name, version, isWaiting, isUnreadable } = row;
  const content = (
    <>
      <KindIcon kind={binding.kind} />
      <span className="studio-row-text">
        <span className="studio-name" dir="auto">{name}</span>
        <span className="studio-meta">
          {version && <span dir="ltr">{version}</span>}
          {binding.updateMode === "pinned" && <span className="studio-tag" title={t("studio.pinned")}><PinIcon size={11} label={t("studio.pinned")} /></span>}
          {isWaiting && <span className="studio-tag is-waiting">{t(binding.lockedVersion === null ? "studio.notApplied" : "studio.changesWaiting")}</span>}
          {binding.kind === "template" && binding.lockedVersion !== null && !isWaiting && <span>{t("studio.template.yours")}</span>}
          {isUnreadable && <span className="studio-tag is-warning"><WarningIcon />{t("studio.unreadable")}</span>}
        </span>
      </span>
    </>
  );
  // Of what cannot be read there is nothing to open.
  if (isUnreadable || !version) return <div className="studio-row-main">{content}</div>;
  return <button type="button" className="studio-row-main" data-studio-focus={`row:${key}`} onClick={() => onOpen({ key, version })}>{content}</button>;
}

function EditLine({ edit, isBusy, failure, onSubmit, onCancel }: { edit: Edit; isBusy: boolean; failure: Failure | null; onSubmit: (value: string) => void; onCancel: () => void }) {
  const { t } = useI18n();
  const id = useId();
  return (
    <LineForm
      id={id} label={t(edit.field === "range" ? "studio.rangeLabel" : "studio.folderLabel")} submitLabel={t("studio.save")} initial={edit.initial} isBusy={isBusy}
      error={failure && <ErrorText error={failure.error} yaml={failure.yaml} />} onSubmit={onSubmit} onCancel={onCancel}
    />
  );
}

/** What is left to know after an apply. A chat keeps the Skills it began with until it is reloaded. */
function Applied({ answer: { replaced, areSkillsChanged }, sessionId, isChatRunning, onSessionReloaded, onFocus, onClose }: Pick<Props, "sessionId" | "isChatRunning" | "onSessionReloaded" | "onFocus"> & { answer: ApplyAnswer; onClose: () => void }) {
  const { t } = useI18n();
  const [isBusy, setBusy] = useState(false);
  const [isReloaded, setReloaded] = useState(false);
  const [error, setError] = useState<ClientError | null>(null);
  const isAboutSkills = areSkillsChanged && !isReloaded;
  const reload = async (id: string) => {
    if (isBusy) return;
    setBusy(true);
    setError(null);
    try {
      await sendAgentCommand(id, { type: "reload" });
      setReloaded(true);
      onFocus("main");
      onSessionReloaded();
      if (replaced === null) onClose();
    } catch (cause) {
      setError(asClientError(cause));
    } finally {
      setBusy(false);
    }
  };
  if (replaced === null && !isAboutSkills) return null;
  return (
    <Notice onClose={onClose} action={isAboutSkills && sessionId && !isChatRunning && <ConfigButton size="small" aria-disabled={isBusy} aria-busy={isBusy || undefined} onClick={() => void reload(sessionId)}>{t("i18n.reloadSession")}</ConfigButton>}>
      {isAboutSkills && <div>{t("studio.skillsChanged")}</div>}
      {replaced !== null && <div>{t("studio.replacedAt")} <code className="studio-inline-code" dir="ltr">{replaced}</code></div>}
      {error && <div role="alert" className="studio-error"><ErrorText error={error} /></div>}
    </Notice>
  );
}

function Interrupted({ cwd, onChanged }: { cwd: string; onChanged: () => Promise<void> }) {
  const { t } = useI18n();
  const [isBusy, setBusy] = useState(false);
  const [error, setError] = useState<ClientError | null>(null);
  const restore = async () => {
    if (isBusy) return;
    setBusy(true);
    setError(null);
    try {
      await studioApi.recoverProject(cwd);
      await onChanged();
    } catch (cause) {
      setError(asClientError(cause));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Notice tone="warning" action={<ConfigButton size="small" variant="primary" aria-disabled={isBusy} aria-busy={isBusy || undefined} onClick={() => void restore()}>{t("studio.restore")}</ConfigButton>}>
      {t("studio.error.recovery")}
      {error && <span role="alert" className="studio-error"><ErrorText error={error} /></span>}
    </Notice>
  );
}
