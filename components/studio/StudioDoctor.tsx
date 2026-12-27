import { useCallback, useEffect, useRef, useState } from "react";
import { useI18n } from "@/hooks/useI18n";
import { ConfigButton } from "../SettingsUi";
import { CopyLine } from "./CopyLine";
import { WarningIcon } from "./StudioParts";
import { shownFinding } from "./doctor-view";
import { asClientError, askDoctor, type ClientError, type DoctorAsk, type DoctorJobView, type DoctorView } from "./studio-client";
import { errorText } from "./studio-view";

// Settings › General › Studio (fork only, M6-ADR-0080): while all is well only
// a button beside those of the backups. Once something damaged was met, one line
// with that button instead; and then what is wrong, and what to do about each.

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
          {findings.map(({ key, isBroken, isQuiet, text, commands }) => (
            <li key={key} data-broken={isBroken || undefined}>
              {!isQuiet && <span className="settings-studio-finding-mark" role="img" aria-label={t(isBroken ? "settings.doctor.isBroken" : "settings.doctor.isOpen")}><WarningIcon /></span>}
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

/**
 * How it stands, asked when the settings are opened and again while something
 * goes on. `isBroken`: the settings themselves could not read the Studio, and say
 * so above. Without a Studio nothing is asked.
 */
export function useDoctor(studioRoot: string | null, isBroken: boolean) {
  const [view, setView] = useState<DoctorView | null>(null);
  // What the page asked by itself and got no answer to is no news for the person.
  const [error, setError] = useState<{ cause: ClientError; isAsked: boolean } | null>(null);
  const turn = useRef(0);
  const ask = useCallback(async (body: DoctorAsk) => {
    const mine = turn.current += 1;
    try {
      const next = await askDoctor(body);
      if (mine === turn.current) { setView(next); setError(null); }
    } catch (cause) {
      if (mine === turn.current) setError({ cause: asClientError(cause), isAsked: body.action !== "status" });
    }
  }, []);
  useEffect(() => { if (studioRoot !== null) void ask({ action: "status" }); }, [ask, studioRoot, isBroken]);
  const job = view?.job ?? null;
  const isGoing = job?.state === "running" || job?.state === "stopping";
  useEffect(() => {
    if (!isGoing) return;
    const timer = setTimeout(() => void ask({ action: "status" }), PAUSE_MS);
    return () => clearTimeout(timer);
  }, [view, error, isGoing, ask]);
  const isDamaged = isBroken || view?.isDoubtful === true;
  return { view, error, ask, isGoing, isDamaged, /** All is well as far as anybody knows: the offer stands with the backups. */ isQuiet: view !== null && !job && !isDamaged };
}

export function StudioDoctor({ doctor: { view, error, ask, isGoing, isDamaged }, isBroken }: { doctor: ReturnType<typeof useDoctor>; isBroken: boolean }) {
  const { t } = useI18n();
  const job = view?.job ?? null;
  if (!job && !isDamaged && !error?.isAsked) return view?.isEmpty ? <p className="settings-general-description settings-studio-empty">{t("settings.doctor.empty")}</p> : null;
  const percent = Math.floor((job?.part ?? 0) * 100);
  const running = t(job?.state === "stopping" ? "settings.backupStopping" : "settings.doctor.looking");
  return (
    <div className="settings-studio-doctor">
      {(isGoing || (!job && isDamaged)) && (
        <div className="settings-studio-backup-row">
          <div className="settings-studio-last" role="status">
            {isGoing ? <span>{running} <bdi dir="ltr" aria-hidden="true">{percent}%</bdi></span> : !isBroken && <span data-broken><WarningIcon /> {t("settings.doctor.doubtful")}</span>}
          </div>
          {isGoing && job
            ? <ConfigButton size="small" autoFocus aria-disabled={job.state === "stopping"} onClick={() => { if (job.state === "running") void ask({ action: "stop", job: job.id }); }}>{t("settings.backupStop")}</ConfigButton>
            : <ConfigButton size="small" onClick={() => void ask({ action: "look" })}>{t("settings.doctor.look")}</ConfigButton>}
        </div>
      )}
      {isGoing && <div className="settings-studio-progress" role="progressbar" aria-label={running} aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent}><span style={{ width: `${percent}%` }} /></div>}
      {error && <p role="alert" className="settings-general-error">{errorText(error.cause, t).text}</p>}
      {job && !isGoing && <DoctorOutcome job={job} onAsk={(body) => void ask(body)} />}
    </div>
  );
}
