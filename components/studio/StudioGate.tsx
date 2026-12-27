import { useState } from "react";
import { useI18n } from "@/hooks/useI18n";
import { seen, seenName } from "@/lib/studio-seen";
import { ConfigButton } from "../SettingsUi";
import { Busy, ErrorText, StateMessage, TemplateOnce } from "./StudioParts";
import { asClientError, studioApi, type ClientError, type OfferedTemplate } from "./studio-client";
import { folderName, type Gate } from "./studio-view";

/** In place of the views, while the folder is no project that can be shown: why, and the one thing to do about it (M5-ADR-0076). */
export function GateState({ gate, cwd, name, error, templates = [], onCreated, onChanged, onOpenSettings, onOpenFolder }: {
  gate: Gate; cwd: string | null; name: string | null; error: ClientError | null; /** That a new project could begin with. */ templates?: readonly OfferedTemplate[]; /** It is a project now, with a template or without. */ onCreated?: (hasTemplate: boolean) => void; onChanged: () => Promise<void>; onOpenSettings: () => void; onOpenFolder: (opener: HTMLElement) => void;
}) {
  const { t } = useI18n();
  const [isBusy, setBusy] = useState(false);
  const [failure, setFailure] = useState<ClientError | null>(null);
  const [picked, setPicked] = useState("");
  const template = templates.find(({ key }) => key === picked) ?? null;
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
    case "none": return (
      <StateMessage action={(
        <>
          {templates.length > 0 && (
            <div className="studio-field studio-gate-template">
              <select className="studio-input is-wide" aria-label={t("studio.kind.template")} value={template?.key ?? ""} disabled={isBusy} onChange={(event) => setPicked(event.target.value)}>
                <option value="">{t("studio.template.none")}</option>
                {templates.map(({ key, name: title }) => <option key={key} value={key}>{seenName(title)}</option>)}
              </select>
              {template && <>{template.description && <p className="studio-aside" dir="auto">{seen(template.description)}</p>}<TemplateOnce /></>}
            </div>
          )}
          {button(t("studio.makeProject"), () => studioApi.createProject(cwd!, folderName(cwd!), template?.key ?? null).then(() => onCreated?.(template !== null)))}
          {failed}
        </>
      )}>{t("studio.notProject", { name: folderName(cwd!) })}</StateMessage>
    );
    case "unregistered": return <StateMessage action={<>{button(t("studio.register"), () => studioApi.registerProject(cwd!))}{failed}</>}>{t("studio.unregistered", { name: name ?? folderName(cwd!) })}</StateMessage>;
    case "otherStudio": return <StateMessage action={toSettings}>{t("studio.otherStudio", { name: name ?? folderName(cwd!) })}</StateMessage>;
    case "studioGone": return <StateMessage action={toSettings}>{t("studio.error.unreachable")}</StateMessage>;
    case "failed": return <StateMessage action={<ConfigButton onClick={() => void onChanged()}>{t("studio.retry")}</ConfigButton>}>{error && <ErrorText error={error} />}</StateMessage>;
    case "ready": return null;
  }
}
