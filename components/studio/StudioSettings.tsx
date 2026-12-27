"use client";

import { useEffect, useId, useState } from "react";
import { useI18n } from "@/hooks/useI18n";
import { listenForStackedDialogEscape } from "@/lib/stacked-dialog";
import { DirectoryPicker } from "../DirectoryPicker";
import { ConfigButton, ConfigSwitch } from "../SettingsUi";
import { StudioBackup } from "./StudioBackup";
import { StudioDoctor, useDoctor } from "./StudioDoctor";
import { asClientError, type ClientError, type StudioSettingsChange } from "./studio-client";
import { changeStudioSettings, readStudioSettings, useStudioSettings } from "./studio-tab";
import { errorText, folderName } from "./studio-view";

// Settings › General › Studio (fork only): the switch and the folder of the
// person's collection. A folder that is no Studio yet can become one here.

const BUILD_COMMAND = "cargo build --release --locked --manifest-path packages/studio-solver/Cargo.toml";
const SOLVER_NAMED_IN = { settings: "solverPath, pi-web-studio.json", environment: "STUDIO_SOLVER_PATH" };

/** What can be done about it. One that was named somewhere is never replaced by the one that can be built. */
export function SolverMissing({ from }: { from: keyof typeof SOLVER_NAMED_IN | "checkout" }) {
  const { t } = useI18n();
  return (
    <p className="settings-general-description settings-studio-solver">
      {t(from === "checkout" ? "settings.studioSolverMissing" : "settings.studioSolverElsewhere")} <code dir="ltr">{from === "checkout" ? BUILD_COMMAND : SOLVER_NAMED_IN[from]}</code>
    </p>
  );
}

export function StudioSettings({ onOpen }: { onOpen: () => void }) {
  const { t } = useI18n();
  const nameId = useId();
  const settings = useStudioSettings();
  const [isRead, setRead] = useState(false);
  const [isBusy, setBusy] = useState(false);
  const [error, setError] = useState<ClientError | null>(null);
  // Turned on without a folder, the picker answers for both.
  const [picking, setPicking] = useState<{ enable: boolean } | null>(null);
  /** Switched on just now: what comes next is in the tab. */
  const [isNew, setNew] = useState(false);
  const [fresh, setFresh] = useState<{ folder: string; enable: boolean; name: string } | null>(null);

  useEffect(() => {
    let isHere = true;
    readStudioSettings().catch((cause: unknown) => { if (isHere) setError(asClientError(cause)); }).finally(() => { if (isHere) setRead(true); });
    return () => { isHere = false; };
  }, []);
  // The picker sits above Settings: one Escape closes only the picker.
  const isPicking = picking !== null;
  useEffect(() => (isPicking ? listenForStackedDialogEscape(document, () => setPicking(null)) : undefined), [isPicking]);

  const change = async (request: StudioSettingsChange): Promise<boolean> => {
    if (isBusy) return false;
    setBusy(true);
    setError(null);
    try {
      await changeStudioSettings(request);
      setNew(request.enabled === true);
      setPicking(null);
      setFresh(null);
      return true;
    } catch (cause) {
      const failure = asClientError(cause);
      // The folder is there, and no Studio: it can become one.
      if (request.studioRoot && !request.create && failure.code === "NOT_FOUND_OR_DENIED") {
        setPicking(null);
        setFresh({ folder: request.studioRoot, enable: request.enabled === true, name: folderName(request.studioRoot) });
      } else setError(failure);
      return false;
    } finally {
      setBusy(false);
    }
  };
  const words = (failure: ClientError) => {
    const { text, detail } = errorText(failure, t);
    return detail ? `${text} ${detail}` : text;
  };
  const isKnown = settings !== null;
  const root = settings?.studioRoot ?? null;
  const doctorRoot = settings?.enabled && !fresh ? root : null;
  const isBroken = ["INTEGRITY_FAILED", "INVALID_SCHEMA"].includes(settings?.studioError?.code ?? "");
  const doctor = useDoctor(doctorRoot, isBroken);
  const create = () => {
    if (fresh?.name.trim()) void change({ studioRoot: fresh.folder, create: { name: fresh.name.trim() }, ...(fresh.enable ? { enabled: true } : {}) });
  };

  return (
    <section className="settings-general-section">
      <h3 className="settings-general-heading">{t("studio.label")}</h3>
      <div className="settings-chat-options">
        <div className="settings-chat-option settings-chat-switch-option">
          <span>{t("settings.studioEnable")}</span>
          <ConfigSwitch
            checked={settings?.enabled === true} disabled={isRead && !isKnown} loading={!isRead || isBusy} label={t("settings.studioEnable")}
            onChange={(enabled) => (enabled && root === null ? setPicking({ enable: true }) : void change({ enabled }))}
          />
        </div>
      </div>
      <div className="settings-workspace-row settings-studio-row">
        <code className="settings-workspace-path" title={root ?? undefined} data-empty={root === null || undefined}>{root !== null ? <bdi dir="ltr">{root}</bdi> : (isKnown || isRead ? t("settings.workspaceNone") : "…")}</code>
        <ConfigButton size="small" disabled={!isKnown || isBusy} onClick={() => setPicking({ enable: false })}>{t("settings.workspaceChoose")}</ConfigButton>
      </div>
      {fresh && (
        <form className="settings-studio-new" onSubmit={(event) => { event.preventDefault(); create(); }}>
          <label htmlFor={nameId}>{t("settings.studioCreateHere", { folder: fresh.folder })}</label>
          <div>
            <input id={nameId} value={fresh.name} autoFocus dir="auto" placeholder={t("settings.studioName")} onChange={(event) => setFresh({ ...fresh, name: event.target.value })} />
            <ConfigButton size="small" type="submit" variant="primary" disabled={isBusy || !fresh.name.trim()}>{t("settings.studioCreate")}</ConfigButton>
            <ConfigButton size="small" variant="ghost" disabled={isBusy} onClick={() => setFresh(null)}>{t("sidebar.cancel")}</ConfigButton>
          </div>
        </form>
      )}
      {settings?.studioError && !error && <p role="alert" className="settings-general-error">{words(settings.studioError)}</p>}
      {error && <p role="alert" className="settings-general-error">{words(error)}</p>}
      {settings?.enabled && !settings.solver.isFound && <SolverMissing from={settings.solver.from} />}
      {isNew && settings?.enabled && settings.studio && <div className="settings-studio-open"><ConfigButton variant="primary" autoFocus onClick={onOpen}>{t("settings.studioOpen")}</ConfigButton></div>}
      {doctorRoot !== null && <StudioDoctor doctor={doctor} isBroken={isBroken} />}
      {(isKnown || isRead) && <StudioBackup studioRoot={root} enabled={settings?.enabled === true} hasStudio={Boolean(settings?.enabled && settings.studio)} onUse={change} onCheck={doctorRoot !== null && doctor.isQuiet ? () => void doctor.ask({ action: "look" }) : undefined} />}
      {picking && (
        <DirectoryPicker
          stacked initialPath={root !== null && !settings?.studioError ? root : undefined} busy={isBusy} error={error ? words(error) : null} onCancel={() => setPicking(null)}
          onSelect={(studioRoot) => void change({ studioRoot, ...(picking.enable ? { enabled: true } : {}) })}
        />
      )}
    </section>
  );
}
