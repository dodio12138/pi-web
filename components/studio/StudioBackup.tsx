"use client";

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { useI18n } from "@/hooks/useI18n";
import { formatRelativeTime } from "@/lib/i18n/format";
import { listenForStackedDialogEscape } from "@/lib/stacked-dialog";
import { DirectoryPicker } from "../DirectoryPicker";
import { ConfigButton } from "../SettingsUi";
import { backupError, isOld, isWorthSaying, listsOf, runningText, sizeOf } from "./backup-view";
import { asClientError, askBackup, type BackupAsk, type BackupJobView, type BackupView, type ClientError, type StudioSettingsChange } from "./studio-client";

// Settings › General › Studio (fork only, M6-ADR-0077): when the whole Studio was
// last backed up, a new backup, and a Studio from one. The work itself goes on
// beside the server, so this only shows how it stands, also when the settings
// were closed or the page loaded again meanwhile.

const PAUSE_MS = 700;

/** Asks how it stands when it is opened, and again while something goes on. */
function useBackup(studioRoot: string | null, enabled: boolean) {
  const [view, setView] = useState<BackupView | null>(null);
  const [error, setError] = useState<ClientError | null>(null);
  const turn = useRef(0);
  const ask = useCallback(async (body: BackupAsk) => {
    const mine = turn.current += 1;
    try {
      const next = await askBackup(body);
      if (mine === turn.current) { setView(next); setError(null); }
    } catch (cause) {
      if (mine === turn.current) setError(asClientError(cause));
    }
  }, []);
  // Of another Studio it is another backup.
  useEffect(() => { void ask({ action: "status" }); }, [ask, studioRoot, enabled]);
  const isGoing = view?.job?.state === "running" || view?.job?.state === "stopping";
  useEffect(() => {
    if (!isGoing) return;
    const timer = setTimeout(() => void ask({ action: "status" }), PAUSE_MS);
    return () => clearTimeout(timer);
  }, [view, error, isGoing, ask]);
  return { view, error, ask, isGoing };
}

type Picking = { for: "backup" } | { for: "look" } | { for: "restore"; folder: string; name?: string; isPartly: boolean };

/** A sentence of ours with a name or place in it, which keeps its own direction. */
function Sentence({ children }: { children: ReactNode }) {
  return <p dir={useI18n().locale === "ar" ? "rtl" : "ltr"}>{children}</p>;
}

export function BackupOutcome({ job, onAsk, onPick, onUse }: { job: BackupJobView; onAsk: (body: BackupAsk) => void; onPick: (picking: Picking) => void; onUse: (folder: string) => void }) {
  const { t, locale } = useI18n();
  const { answer, error, folder, kind, id } = job;
  const time = (startedAt: string) => <time dateTime={startedAt}>{new Date(startedAt).toLocaleString(locale, { dateStyle: "medium", timeStyle: "short" })}</time>;
  const close = (label: "sidebar.cancel" | "i18n.close") => <ConfigButton size="small" variant="ghost" onClick={() => onAsk({ action: "dismiss", job: id })}>{t(label)}</ConfigButton>;
  if (job.state === "failed") return <div className="settings-studio-outcome"><p role="alert" className="settings-general-error">{backupError(error!, kind, t)}</p><div>{close("i18n.close")}</div></div>;
  if (!answer) return null;
  if (answer.kind === "found") {
    return (
      <div className="settings-studio-outcome">
        <ul className="settings-studio-backups">
          {answer.backups.map(({ name, studioName, startedAt, sizeBytes }, index) => (
            <li key={name}><button type="button" autoFocus={index === 0} title={name} onClick={() => onAsk({ action: "look", folder, name })}><bdi>{studioName}</bdi>{time(startedAt)}<span dir="ltr">{sizeOf(sizeBytes)}</span></button></li>
          ))}
        </ul>
        <div>{close("sidebar.cancel")}</div>
      </div>
    );
  }
  const lists = listsOf(answer, t).map(({ title, names, more }) => (
    <div key={title} className="settings-studio-named" role={title === "settings.backupLosses" ? "alert" : undefined}>
      <Sentence>{t(title)}</Sentence>
      <ul>{names.map((name) => <li key={name}><bdi>{name}</bdi></li>)}{more > 0 && <li>{t("settings.backupMore", { count: more })}</li>}</ul>
    </div>
  ));
  if (answer.kind === "backup") return <div className="settings-studio-outcome">{!answer.isNoted && <Sentence>{t("settings.backupNotNoted")}</Sentence>}{lists}<div>{close("i18n.close")}</div></div>;
  if (answer.kind === "restored") {
    return (
      <div className="settings-studio-outcome">
        <Sentence>{t("settings.backupRestored")} <bdi dir="ltr" className="settings-studio-place">{answer.folder}</bdi></Sentence>
        {lists}
        {answer.untold.length > 0 && <Sentence>{t("settings.backupUntold")}</Sentence>}
        <Sentence>{t("settings.backupEnded")}</Sentence>
        {answer.knowsSince && <Sentence>{t("settings.backupUseOne")}</Sentence>}
        <div><ConfigButton size="small" variant="primary" autoFocus onClick={() => onUse(answer.folder)}>{t("settings.backupUse")}</ConfigButton>{close("i18n.close")}</div>
      </div>
    );
  }
  const { counts, losses, problems, name, studioName, startedAt, sizeBytes, knowsSince } = answer;
  // Also what was damaged before the backup was made: with the rest it would come back damaged.
  const isDamaged = losses.count > 0 || problems.count > 0;
  const amounts = ([["resources", counts.resources], ["chats", counts.chats], ["tasks", counts.tasks]] as const).filter(([, count]) => count !== null);
  return (
    <div className="settings-studio-outcome">
      <p className="settings-studio-which"><bdi>{studioName}</bdi>{time(startedAt)}<span dir="ltr">{sizeOf(sizeBytes)}</span></p>
      <p className="settings-studio-amounts">{amounts.map(([what, count]) => <span key={what}>{t(`settings.backupCount.${what}`, { count: count! })}</span>)}</p>
      {lists}
      <Sentence>{t(knowsSince ? "settings.backupStaysDeleted" : "settings.backupComesBack")}</Sentence>
      <div>
        <ConfigButton size="small" variant="primary" autoFocus onClick={() => onPick({ for: "restore", folder, ...(name === undefined ? {} : { name }), isPartly: isDamaged })}>{t(isDamaged ? "settings.backupRestoreRest" : "settings.backupRestoreTo")}</ConfigButton>
        {close("sidebar.cancel")}
      </div>
    </div>
  );
}

/** Where a Studio can be backed up, that is when it is switched on and there. Putting one back needs none. */
export function StudioBackup({ studioRoot, enabled, hasStudio, onUse, onCheck }: { studioRoot: string | null; enabled: boolean; hasStudio: boolean; onUse: (change: StudioSettingsChange) => Promise<boolean>; onCheck?: () => void }) {
  const { t, locale } = useI18n();
  const { view, error, ask, isGoing } = useBackup(studioRoot, enabled);
  const [picking, setPicking] = useState<Picking | null>(null);
  const isPicking = picking !== null;
  useEffect(() => (isPicking ? listenForStackedDialogEscape(document, () => setPicking(null)) : undefined), [isPicking]);
  const job = view?.job ?? null;
  const last = hasStudio ? view?.last ?? null : null;
  // One in order has nothing to say but the time, which stands there already.
  const isSaid = job !== null && isWorthSaying(job, t);
  const seen = job?.state === "done" && !isSaid ? job.id : null;
  useEffect(() => { if (seen) void ask({ action: "dismiss", job: seen }); }, [seen, ask]);

  const pick = (folder: string) => {
    if (!picking) return;
    setPicking(null);
    if (picking.for === "backup") void ask({ action: "backup", to: folder });
    else if (picking.for === "look") void ask({ action: "look", folder });
    else {
      const { folder: from, name, isPartly } = picking;
      void ask({ action: "restore", folder: from, ...(name === undefined ? {} : { name }), into: folder, isPartly });
    }
  };
  const use = async (folder: string) => { if (await onUse({ studioRoot: folder, enabled: true }) && job) void ask({ action: "dismiss", job: job.id }); };
  const percent = Math.floor((job?.part ?? 0) * 100);

  return (
    <div className="settings-studio-backup">
      <div className="settings-studio-backup-row">
        <div className="settings-studio-last" role="status">
          {isGoing && job ? <span>{runningText(job, t)} <bdi dir="ltr" aria-hidden="true">{percent}%</bdi></span>
            : hasStudio && view && (last ? (
              <>
                <span data-old={isOld(last.startedAt) || undefined}>{t("settings.backupLast")} <time dateTime={last.startedAt} title={new Date(last.startedAt).toLocaleString(locale)}>{formatRelativeTime(last.startedAt, locale)}</time></span>
                <bdi dir="ltr" className="settings-studio-place" title={last.folder}>{last.folder}</bdi>
              </>
            ) : <span>{t("settings.backupNone")}</span>)}
        </div>
        {isGoing && job ? <ConfigButton size="small" autoFocus aria-disabled={job.state === "stopping"} onClick={() => { if (job.state === "running") void ask({ action: "stop", job: job.id }); }}>{t("settings.backupStop")}</ConfigButton> : (
          <>
            {hasStudio && <ConfigButton size="small" onClick={() => setPicking({ for: "backup" })}>{t("settings.backupMake")}</ConfigButton>}
            <ConfigButton size="small" variant={hasStudio ? "ghost" : "secondary"} onClick={() => setPicking({ for: "look" })}>{t("settings.backupRestore")}</ConfigButton>
            {hasStudio && onCheck && <ConfigButton size="small" variant="ghost" onClick={onCheck}>{t("settings.doctor.look")}</ConfigButton>}
          </>
        )}
      </div>
      {isGoing && job && <div className="settings-studio-progress" role="progressbar" aria-label={runningText(job, t)} aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent}><span style={{ width: `${percent}%` }} /></div>}
      {hasStudio && <p className="settings-general-description">{t("settings.backupWithout")}</p>}
      {error && <p role="alert" className="settings-general-error">{backupError(error, "backup", t)}</p>}
      {isSaid && <BackupOutcome job={job} onAsk={(body) => void ask(body)} onPick={setPicking} onUse={(folder) => void use(folder)} />}
      {picking && <DirectoryPicker stacked onCancel={() => setPicking(null)} onSelect={pick} />}
    </div>
  );
}
