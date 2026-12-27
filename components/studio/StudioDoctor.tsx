import { useCallback, useEffect, useRef, useState } from "react";
import { useI18n } from "@/hooks/useI18n";
import { ConfigButton } from "../SettingsUi";
import { CopyLine } from "./CopyLine";
import { WarningIcon } from "./StudioParts";
import { shownFinding } from "./doctor-view";
import { asClientError, askDoctor, type ClientError, type DoctorAsk, type DoctorJobView, type DoctorView } from "./studio-client";
import { errorText } from "./studio-view";

// Settings › General › Studio (fork only, M6-ADR-0080): nothing while all is
// well. Once something damaged was met, one line, from which the person has the
// whole Studio looked at; and then what is wrong, and what to do about each.

const PAUSE_MS = 700;

export function DoctorOutcome({ job, onAsk }: { job: DoctorJobView; onAsk: (body: DoctorAsk) => void }) {
  const { t, locale } = useI18n();
  const { answer, error, id } = job;
  const findings = answer?.findings.map((finding) => shownFinding(finding, t)) ?? [];
  const failure = error && errorText(error, t);
  return (
    <div className="settings-studio-outcome" dir={locale === "ar" ? "rtl" : "ltr"}>
      {failure && <p role="alert" className="settings-general-error">{failure.detail ? `${failure.text} ${failure.detail}` : failure.text}</p>}
      {answer && findings.length === 0 && <p role="status">{t("settings.doctor.sound")}</p>}
      {findings.length > 0 && (
        <ul className="settings-studio-findings" role="alert">
          {findings.map(({ key, isBroken, text, commands }) => (
            <li key={key} data-broken={isBroken || undefined}>
              <span className="settings-studio-finding-mark" role="img" aria-label={t(isBroken ? "settings.doctor.isBroken" : "settings.doctor.isOpen")}><WarningIcon /></span>
              <div><p>{text}</p>{commands.map((command) => <CopyLine key={command} text={command} />)}</div>
            </li>
          ))}
          {answer!.count > findings.length && <li><div><p>{t("settings.backupMore", { count: answer!.count - findings.length })}</p></div></li>}
        </ul>
      )}
      <div>
        {!(answer && findings.length === 0) && <ConfigButton size="small" autoFocus onClick={() => onAsk({ action: "look" })}>{t("settings.doctor.again")}</ConfigButton>}
        <ConfigButton size="small" variant="ghost" autoFocus={answer !== undefined && findings.length === 0} onClick={() => onAsk({ action: "dismiss", job: id })}>{t("i18n.close")}</ConfigButton>
      </div>
    </div>
  );
}

/** `isBroken`: the settings themselves could not read it, and say so above. */
export function StudioDoctor({ studioRoot, isBroken }: { studioRoot: string; isBroken: boolean }) {
  const { t } = useI18n();
  const [view, setView] = useState<DoctorView | null>(null);
  const [error, setError] = useState<ClientError | null>(null);
  const turn = useRef(0);
  const ask = useCallback(async (body: DoctorAsk) => {
    const mine = turn.current += 1;
    try {
      const next = await askDoctor(body);
      if (mine === turn.current) { setView(next); setError(null); }
    } catch (cause) {
      if (mine === turn.current) setError(asClientError(cause));
    }
  }, []);
  useEffect(() => { void ask({ action: "status" }); }, [ask, studioRoot, isBroken]);
  const job = view?.job ?? null;
  const isGoing = job?.state === "running" || job?.state === "stopping";
  useEffect(() => {
    if (!isGoing) return;
    const timer = setTimeout(() => void ask({ action: "status" }), PAUSE_MS);
    return () => clearTimeout(timer);
  }, [view, error, isGoing, ask]);

  // What could not even be asked is said where it was asked for, or not at all.
  if (!job && !view?.isDoubtful && !isBroken) return null;
  const percent = Math.floor((job?.part ?? 0) * 100);
  const running = t(job?.state === "stopping" ? "settings.backupStopping" : "settings.doctor.looking");
  return (
    <div className="settings-studio-doctor">
      {(!job || isGoing) && (
        <div className="settings-studio-backup-row">
          <div className="settings-studio-last" role="status">
            {isGoing ? <span>{running} <bdi dir="ltr" aria-hidden="true">{percent}%</bdi></span> : !isBroken && <span data-broken><WarningIcon /> {t("settings.doctor.doubtful")}</span>}
          </div>
          {isGoing
            ? <ConfigButton size="small" autoFocus aria-disabled={job.state === "stopping"} onClick={() => { if (job.state === "running") void ask({ action: "stop", job: job.id }); }}>{t("settings.backupStop")}</ConfigButton>
            : <ConfigButton size="small" onClick={() => void ask({ action: "look" })}>{t("settings.doctor.look")}</ConfigButton>}
        </div>
      )}
      {isGoing && <div className="settings-studio-progress" role="progressbar" aria-label={running} aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent}><span style={{ width: `${percent}%` }} /></div>}
      {error && <p role="alert" className="settings-general-error">{errorText(error, t).text}</p>}
      {job && !isGoing && <DoctorOutcome job={job} onAsk={(body) => void ask(body)} />}
    </div>
  );
}
