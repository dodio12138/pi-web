import { useState } from "react";
import { useI18n } from "@/hooks/useI18n";
import { ConfigButton } from "../SettingsUi";
import { Busy, ErrorText, StateMessage } from "./StudioParts";
import { asClientError, studioApi, type ClientError } from "./studio-client";
import { folderName, type Gate } from "./studio-view";

/** In place of the views, while the folder is no project that can be shown: why, and the one thing to do about it (M5-ADR-0076). */
export function GateState({ gate, cwd, name, error, onChanged, onOpenSettings, onOpenFolder }: {
  gate: Gate; cwd: string | null; name: string | null; error: ClientError | null; onChanged: () => Promise<void>; onOpenSettings: () => void; onOpenFolder: (opener: HTMLElement) => void;
}) {
  const { t } = useI18n();
  const [isBusy, setBusy] = useState(false);
  const [failure, setFailure] = useState<ClientError | null>(null);
  const act = async (work: () => Promise<unknown>) => {
    if (isBusy) return;
    setBusy(true);
    setFailure(null);
    try {
      await work();
      await onChanged();
    } catch (cause) {
      setFailure(asClientError(cause));
    } finally {
      setBusy(false);
    }
  };
  const button = (label: string, work: () => Promise<unknown>) => <ConfigButton variant="primary" aria-disabled={isBusy} aria-busy={isBusy || undefined} onClick={() => void act(work)}>{label}</ConfigButton>;
  // The Studio's folder is chosen there.
  const toSettings = <ConfigButton onClick={onOpenSettings}>{t("common.settings")}</ConfigButton>;
  const failed = failure && <p role="alert" className="studio-error"><ErrorText error={failure} /></p>;

  switch (gate) {
    case "loading": return <Busy label={t("studio.loading")} />;
    case "noFolder": return <StateMessage action={<ConfigButton variant="primary" onClick={(event) => onOpenFolder(event.currentTarget)}>{t("workspace.openFolder")}</ConfigButton>}>{t("studio.noFolder")}</StateMessage>;
    case "none": return <StateMessage action={<>{button(t("studio.makeProject"), () => studioApi.createProject(cwd!, folderName(cwd!)))}{failed}</>}>{t("studio.notProject", { name: folderName(cwd!) })}</StateMessage>;
    case "unregistered": return <StateMessage action={<>{button(t("studio.register"), () => studioApi.registerProject(cwd!))}{failed}</>}>{t("studio.unregistered", { name: name ?? folderName(cwd!) })}</StateMessage>;
    case "otherStudio": return <StateMessage action={toSettings}>{t("studio.otherStudio", { name: name ?? folderName(cwd!) })}</StateMessage>;
    case "studioGone": return <StateMessage action={toSettings}>{t("studio.error.unreachable")}</StateMessage>;
    case "failed": return <StateMessage action={<ConfigButton onClick={() => void onChanged()}>{t("studio.retry")}</ConfigButton>}>{error && <ErrorText error={error} />}</StateMessage>;
    case "ready": return null;
  }
}
