import { useCallback, useEffect, useRef, useState } from "react";
import { useI18n } from "@/hooks/useI18n";
import type { MessageKey } from "@/lib/i18n/types";
import type { ConflictChoice } from "@/packages/studio-core/src/project/index";
import { ConfigButton } from "../SettingsUi";
import { SpinnerIcon } from "../SidebarIcons";
import { BackRow, Batches, Busy, ErrorText, Fold, Notice, Scroller, StateMessage, useTextDirection, WarningIcon } from "./StudioParts";
import { asClientError, planRequest, previewWithChoices, StudioCallError, type ApplyRequest, type BindingOverview, type ClientError, type FileOperation, type PlanIntent, type StudioPreview } from "./studio-client";
import type { ApplyRun } from "./studio-runs";
import {
  baseName, byFolder, canChoose, chooseFor, conflictRows, countKinds, isStaleError, keyOf, MAX_OPEN_FILES, notesOf, reasonsOf, sharedChoice, someNames, summaryOf, undecidedCount,
  type Choices, type ConflictRow, type PreviewSummary,
} from "./studio-view";

// What applying would do, the choices it needs first, and the button for it.
// Only what is on the screen is ever applied: its digest goes with the request.

const SETTLE_MS = 200;

interface Props {
  cwd: string;
  intent: PlanIntent;
  /** What is known of the same changes already: shown until the answer is there, but never applied. */
  known: StudioPreview | null;
  names: ReadonlyMap<string, string>;
  bindings: readonly BindingOverview[];
  run: ApplyRun | null;
  isShown: boolean;
  onBack: () => void;
  onApply: (request: ApplyRequest) => void;
  /** A failed apply is answered here, by what is there now. */
  onStale: () => void;
}

export function StudioPreviewView({ cwd, intent, known, names, bindings, run, isShown, onBack, onApply, onStale }: Props) {
  const { t } = useI18n();
  const dir = useTextDirection();
  const [choices, setChoices] = useState<Choices>(new Map());
  /** The last answer, and the choices that it is about. */
  const [shown, setShown] = useState<{ preview: StudioPreview; choices: Choices } | null>(() => (known ? { preview: known, choices: new Map() } : null));
  const [error, setError] = useState<ClientError | null>(null);
  const [isLoading, setLoading] = useState(true);
  const [hasChanged, setChanged] = useState(false);
  const latest = useRef(0);

  const load = useCallback(async (wanted: Choices) => {
    const turn = ++latest.current;
    setLoading(true);
    try {
      const next = await previewWithChoices(cwd, intent, wanted);
      if (turn !== latest.current) return;
      setShown(next);
      setChoices(next.choices);
      setError(null);
    } catch (cause) {
      if (turn !== latest.current) return;
      const body = cause instanceof StudioCallError ? cause.body as Partial<StudioPreview> | null : null;
      if (body?.result) setShown({ preview: body as StudioPreview, choices: wanted });
      setError(asClientError(cause));
    } finally {
      if (turn === latest.current) setLoading(false);
    }
  }, [cwd, intent]);
  useEffect(() => {
    void load(new Map());
    return () => { latest.current += 1; };
  }, [load]);

  // Several choices in a row are one question.
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const choose = (rows: readonly ConflictRow[], choice: ConflictChoice) => {
    const next = chooseFor(choices, rows, choice);
    setChoices(next);
    // Nothing that is on its way is an answer to this any more.
    latest.current += 1;
    setLoading(true);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => void load(next), SETTLE_MS);
  };

  const isRunning = run?.state === "running";
  const failed = run?.state === "failed" ? run.error : null;
  const isStale = failed !== null && isStaleError(failed);
  useEffect(() => {
    if (!isStale) return;
    setChanged(true);
    onStale();
    void load(choices);
  }, [isStale, choices, load, onStale]);

  // Somebody may have worked on the files meanwhile.
  useEffect(() => {
    if (!isShown || isRunning) return;
    const onReturn = () => { clearTimeout(timer.current); void load(choices); };
    window.addEventListener("focus", onReturn);
    return () => window.removeEventListener("focus", onReturn);
  }, [isShown, isRunning, choices, load]);

  const preview = shown?.preview ?? null;
  const plan = preview?.plan ?? null;
  const rows = plan ? conflictRows(plan) : [];
  const left = undecidedCount(rows, choices);
  const isReady = plan !== null && !plan.isCurrent && !isLoading && !isRunning && error === null && left === 0 && plan.conflicts.length === 0 && shown?.choices === choices;
  const slugs = new Map([...Object.entries(preview?.slugs ?? {}), ...names, ...(preview?.releases ?? []).map((release) => [keyOf(release), release.name] as const)]);
  const updating = intent.mode === "update" ? intent.targets.map((key) => slugs.get(key) ?? key).join(", ") : null;

  return (
    <>
      <Scroller isShown={isShown}>
        <BackRow title={updating ? t("studio.updateTitle", { name: updating }) : t("studio.preview")} dir={dir} onBack={onBack} />
        {hasChanged && <Notice tone="warning" onClose={() => setChanged(false)}>{t("studio.error.stale")}</Notice>}
        {error && (
          <Notice tone="error" action={<ConfigButton size="small" onClick={() => void load(choices)}>{t("studio.retry")}</ConfigButton>}>
            <ErrorText error={error} />
            {preview && <Reasons lines={reasonsOf(preview.result, slugs, t)} />}
          </Notice>
        )}
        {!preview && !error && <Busy label={t("studio.loading")} />}
        {preview && plan && (
          <div className="studio-preview" aria-busy={isLoading || undefined}>
            {plan.isCurrent && <StateMessage>{updating && isHeldBack(intent, bindings) ? t("studio.heldBack") : t("studio.inPlace")}</StateMessage>}
            {rows.length > 0 && <Conflicts rows={rows} choices={choices} isDisabled={isRunning} onChoose={choose} />}
            <Summary preview={preview} names={slugs} />
            <Files operations={plan.operations} takenOver={plan.takenOver} />
            <Notes preview={preview} names={slugs} />
          </div>
        )}
      </Scroller>
      {plan && !plan.isCurrent && (
        <footer className="studio-footer">
          <div className="studio-width">
            <div className="studio-footer-status" role="status" dir={dir}>
              {isRunning ? t("studio.goesOn") : failed && !isStale ? <span className="studio-error"><ErrorText error={failed} /></span> : left > 0 ? t("studio.left", { count: left }) : isLoading ? <><SpinnerIcon className="sidebar-spin" /><span className="sr-only">{t("studio.loading")}</span></> : null}
            </div>
            <ConfigButton
              variant="primary" className="studio-apply" aria-disabled={!isReady} aria-busy={isRunning || undefined}
              onClick={() => { if (isReady) onApply({ ...planRequest(cwd, intent, choices), digest: plan.digest }); }}
            >
              {isRunning && <SpinnerIcon className="sidebar-spin" />}{t(isRunning ? "studio.applying" : "studio.apply")}
            </ConfigButton>
          </div>
        </footer>
      )}
    </>
  );
}

/** There is something newer, but another resource or the range does not go with it. */
const isHeldBack = (intent: PlanIntent, bindings: readonly BindingOverview[]) => intent.mode === "update" && bindings.some(({ target, newer }) => newer !== null && intent.targets.includes(keyOf(target)));

export function Reasons({ lines }: { lines: string[] }) {
  const dir = useTextDirection();
  if (lines.length === 0) return null;
  return <ul className="studio-reasons"><Batches items={lines}>{(text) => <li key={text} dir={dir}>{text}</li>}</Batches></ul>;
}

const CHOICES: { choice: ConflictChoice; label: MessageKey; effect: MessageKey; effectOnGone: MessageKey }[] = [
  { choice: "keep", label: "studio.keep", effect: "studio.keepEffect", effectOnGone: "studio.keepGoneEffect" },
  { choice: "replace", label: "studio.replace", effect: "studio.replaceEffect", effectOnGone: "studio.replaceGoneEffect" },
  { choice: "beside", label: "studio.beside", effect: "studio.besideEffect", effectOnGone: "studio.besideEffect" },
];

function ChoiceButtons({ label, rows, choices, isDisabled, onChoose }: { label: string; rows: readonly ConflictRow[]; choices: Choices; isDisabled: boolean; onChoose: (rows: readonly ConflictRow[], choice: ConflictChoice) => void }) {
  const { t } = useI18n();
  const chosen = sharedChoice(choices, rows);
  const isGone = rows.every(({ isWanted }) => !isWanted);
  return (
    <div role="group" aria-label={label} className="studio-choices">
      {CHOICES.filter(({ choice }) => rows.some((row) => canChoose(row, choice))).map(({ choice, label: name, effect, effectOnGone }) => {
        const consequence = t(isGone ? effectOnGone : effect);
        return (
          <button key={choice} type="button" aria-pressed={chosen === choice} aria-disabled={isDisabled} title={consequence} aria-label={`${t(name)}: ${consequence}`} onClick={() => { if (!isDisabled) onChoose(rows, choice); }}>
            {t(name)}
          </button>
        );
      })}
    </div>
  );
}

function Conflicts({ rows, choices, isDisabled, onChoose }: { rows: readonly ConflictRow[]; choices: Choices; isDisabled: boolean; onChoose: (rows: readonly ConflictRow[], choice: ConflictChoice) => void }) {
  const { t } = useI18n();
  const dir = useTextDirection();
  return (
    <section className="studio-section">
      <h4><WarningIcon />{t("studio.conflicts")}</h4>
      {byFolder(rows).map(({ folder, items }) => {
        const open = items.filter(({ isBlocked }) => !isBlocked);
        const place = folder || t("studio.projectFolder");
        const list = (
          <ul className="studio-files">
            <Batches items={items}>{(row) => (
              <li key={row.path} className="studio-conflict">
                <div className="studio-conflict-row">
                  <span className="studio-path" dir="ltr" title={row.path}>{baseName(row.path)}</span>
                  {!row.isBlocked && <ChoiceButtons label={row.path} rows={[row]} choices={choices} isDisabled={isDisabled} onChoose={onChoose} />}
                </div>
                {row.isBlocked && <p className="studio-problem" dir={dir}>{t(row.rule === "file.changing" ? "studio.blockedChanging" : "studio.blocked")}</p>}
                {row.problem && choices.has(row.path) && <p className="studio-problem" dir={dir}>{t("studio.placeTaken", { path: row.problem.path })}</p>}
              </li>
            )}</Batches>
          </ul>
        );
        return (
          <div key={folder} className="studio-group">
            <div className="studio-group-head">
              <span className="studio-path" dir={folder ? "ltr" : "auto"}>{place}</span>
              {open.length > 1 && <ChoiceButtons label={t("studio.wholeFolder", { folder: place, count: open.length })} rows={open} choices={choices} isDisabled={isDisabled} onChoose={onChoose} />}
            </div>
            {items.length > MAX_OPEN_FILES ? <ul className="studio-files"><Fold label={t("studio.files", { count: items.length })} defaultOpen={false}>{list}</Fold></ul> : list}
          </div>
        );
      })}
    </section>
  );
}

export const CHANGE = {
  added: { sign: "+", label: "studio.added" }, upgraded: { sign: "↑", label: "studio.upgraded" },
  downgraded: { sign: "↓", label: "studio.downgraded" }, removed: { sign: "−", label: "studio.removed" },
} as const;

function Summary({ preview, names }: { preview: StudioPreview; names: ReadonlyMap<string, string> }) {
  const { t } = useI18n();
  const { resources, permissions, unknownLicenses } = summaryOf(preview, names);
  return (
    <>
      {resources.length > 0 && (
        <section className="studio-section">
          <h4>{t("studio.resources")}</h4>
          <ul className="studio-changes">
            <Batches items={resources}>{({ key, name, change, from, to, direct }) => (
              <li key={key}>
                <Sign {...CHANGE[change]} />
                <span className="studio-name" dir="auto">{name}</span>
                <span className="studio-meta"><span dir="ltr">{change === "added" ? to : change === "removed" ? from : `${from} → ${to}`}</span>{!direct && change !== "removed" && <span>{t("studio.needed")}</span>}</span>
              </li>
            )}</Batches>
          </ul>
        </section>
      )}
      <Asked permissions={permissions} unknownLicenses={unknownLicenses} />
    </>
  );
}

/** What a person should have seen before these resources are used. */
export function Asked({ permissions, unknownLicenses }: Pick<PreviewSummary, "permissions" | "unknownLicenses">) {
  const { t } = useI18n();
  return (
    <>
      {permissions.length > 0 && (
        <section className="studio-section">
          <h4>{t("studio.asksFor")}</h4>
          <ul className="studio-changes">{permissions.map(({ name, resources: by }) => <li key={name}><code className="studio-inline-code" dir="ltr">{name}</code><span className="studio-meta" dir="auto">{someNames(by)}</span></li>)}</ul>
        </section>
      )}
      {unknownLicenses.length > 0 && (
        <section className="studio-section">
          <h4><WarningIcon />{t("studio.licenseUnknown")}</h4>
          <p className="studio-text" dir="auto">{someNames(unknownLicenses, 10)}</p>
        </section>
      )}
    </>
  );
}

/** Which way something goes, as a sign with its word for those who do not see it. */
export function Sign({ sign, label }: { sign: string; label: MessageKey }) {
  const { t } = useI18n();
  return <span className="studio-sign" title={t(label)}><span aria-hidden="true">{sign}</span><span className="sr-only">{t(label)}</span></span>;
}

const FILE_KINDS: Record<FileOperation["kind"] | "takeOver", { sign: string; label: MessageKey }> = {
  create: { sign: "+", label: "studio.added" }, replace: { sign: "~", label: "studio.changed" }, remove: { sign: "−", label: "studio.removed" }, takeOver: { sign: "=", label: "studio.takenOver" },
};

function Files({ operations, takenOver }: { operations: readonly FileOperation[]; takenOver: readonly string[] }) {
  const { t } = useI18n();
  const total = operations.length + takenOver.length;
  if (total === 0) return null;
  const list = (items: readonly { path: string; kind: keyof typeof FILE_KINDS }[]) => (
    <ul className="studio-files">
      <Batches items={items}>{({ path, kind }) => <li key={path} className="studio-file"><Sign {...FILE_KINDS[kind]} /><span className="studio-path" dir="ltr" title={path}>{baseName(path)}</span></li>}</Batches>
    </ul>
  );
  return (
    <section className="studio-section">
      <h4>{t("studio.files", { count: total })}</h4>
      <ul className="studio-files">
        {byFolder(operations).map(({ folder, items }) => (
          <Fold key={folder} label={folder || t("studio.projectFolder")} note={<bdi dir="ltr">{countKinds(items).map(([kind, count]) => `${FILE_KINDS[kind].sign}${count}`).join(" ")}</bdi>} defaultOpen={total <= MAX_OPEN_FILES}>{list(items)}</Fold>
        ))}
        {takenOver.length > 0 && <Fold label={t("studio.takenOver")} note={takenOver.length} defaultOpen={false}><TakenOver paths={takenOver} /></Fold>}
      </ul>
    </section>
  );
}
function TakenOver({ paths }: { paths: readonly string[] }) {
  return <ul className="studio-files"><Batches items={paths}>{(path) => <li key={path} className="studio-file"><span className="studio-path" dir="ltr">{path}</span></li>}</Batches></ul>;
}

function Notes({ preview, names }: { preview: StudioPreview; names: ReadonlyMap<string, string> }) {
  const { t } = useI18n();
  const dir = useTextDirection();
  const notes = notesOf(preview, names);
  if (notes.length === 0) return null;
  return (
    <section className="studio-section">
      <h4>{t("studio.notes")}</h4>
      <ul className="studio-notes">{notes.map(({ code, count, names: of }) => <li key={code} dir={dir}>{t(`studio.note.${code}` as MessageKey, { count, names: someNames(of) })}</li>)}</ul>
    </section>
  );
}
