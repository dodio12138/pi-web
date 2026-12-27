import { useId, useState, type ReactNode } from "react";
import { useI18n } from "@/hooks/useI18n";
import type { Translate } from "@/lib/i18n/types";
import { ConfigButton } from "../SettingsUi";
import { CheckIcon, CloseIcon, FolderIcon, PlusIcon, SpinnerIcon } from "../SidebarIcons";
import type { BundleState } from "./bundle-form";
import { byName, clashingIn, comersIn, licenseText, switchOf, verdictOf } from "./selection";
import type { OpenedResource } from "./StudioPanel";
import { BackRow, Batches, ErrorText, KindIcon, LineForm, Notice, Scroller, TemplateOnce, useTextDirection, WarningIcon } from "./StudioParts";
import { Asked, CHANGE, Reasons, Sign } from "./StudioPreview";
import type { SelectTrial } from "./studio-client";
import { askedOf, errorText, keyOf, nameOf, reasonsOf, someNames, typedFolder } from "./studio-view";
import type { SelectionState } from "./useSelection";

// What is chosen for the project (M5-ADR-0073): the line under the library, and
// the page with what comes along, what does not go together, and the button
// that adds all of it. The parts of a bundle are a choice of the same kind
// (StudioBundleForm.tsx).

/** Names inside a sentence, each with a direction of its own. */
export const namesText = (names: readonly string[]): string => someNames(names.map((name) => `\u2068${name}\u2069`));
export const neededText = (names: readonly string[], t: Translate): string => t("studio.select.for", { names: namesText(names) });
/** What people call them: as Studio says, else as it was when it was chosen. */
const namesIn = ({ trial, chosen }: SelectionState): ReadonlyMap<string, string> => new Map([...[...chosen].map(([key, { name }]) => [key, name] as const), ...Object.entries(trial?.names ?? {})]);

/** What it comes to, in a few words. */
function Verdict({ selection }: { selection: SelectionState }) {
  const { t } = useI18n();
  const { chosen, trial, isPending, error } = selection;
  const count = <span>{t("studio.put.chosen", { count: chosen.size })}</span>;
  if (isPending) return <>{count}<SpinnerIcon className="sidebar-spin" /><span className="sr-only">{t("studio.loading")}</span></>;
  const warned = (text: ReactNode) => <>{count}<span className="studio-tag is-warning"><WarningIcon />{text}</span></>;
  if (error || !trial) return warned(error && errorText(error, t).text);
  const verdict = verdictOf(trial);
  const names = namesIn(selection);
  switch (verdict.state) {
    case "clash": return warned(<span>{t("studio.context.conflict")}: <bdi>{someNames([...clashingIn(trial, chosen)].map((key) => nameOf(key, names)))}</bdi></span>);
    case "refused": return warned(<span>{errorText(trial.refused[0].error, t).text} <bdi>{someNames(trial.refused.map(({ resource }) => nameOf(keyOf(resource), names)))}</bdi></span>);
    case "present": return <>{count}<span>{t("studio.inProject")}</span></>;
    case "noSolver": return warned(t("studio.noSolver"));
    case "unknown": return warned(errorText(verdict.error, t).text);
    case "fits": {
      const along = trial.along.filter(({ from }) => from === null).length;
      return <>{count}{along > 0 && <span>{t("studio.select.alongCount", { count: along })}</span>}</>;
    }
  }
}

/** Under the library, for as long as something is chosen there. */
export function SelectionBar({ selection, onNext }: { selection: SelectionState; onNext: () => void }) {
  const { t } = useI18n();
  return (
    <footer className="studio-footer">
      <div className="studio-width">
        <div className="studio-footer-status studio-verdict" role="status" dir={useTextDirection()}><Verdict selection={selection} /></div>
        <div className="studio-footer-buttons"><ConfigButton variant="primary" data-studio-focus="select-next" onClick={onNext}>{t("studio.put.next")}</ConfigButton></div>
      </div>
    </footer>
  );
}

interface Props {
  selection: SelectionState;
  isShown: boolean;
  onBack: () => void;
  onClear: () => void;
  onOpen: (resource: OpenedResource) => void;
  onFocus: (name: string) => void;
  onAdd: () => void;
  /** Keeps them as one. */
  onBundle: () => void;
  onOpenSettings: () => void;
}

/** What stands in the way of an answer, or of adding, with the one thing to do about it. */
export function SelectionNotices({ selection: { trial, isPending, error, addFailure, hasChanged, retry }, onOpenSettings }: Pick<Props, "selection" | "onOpenSettings">) {
  const { t } = useI18n();
  const verdict = trial && !isPending ? verdictOf(trial) : null;
  const again = <ConfigButton size="small" onClick={retry}>{t("studio.retry")}</ConfigButton>;
  return (
    <>
      {hasChanged && <Notice tone="warning">{t("studio.error.stale")}</Notice>}
      {addFailure && <Notice tone="error"><ErrorText error={addFailure.error} yaml={addFailure.yaml} /></Notice>}
      {error && <Notice tone="error" action={again}><ErrorText error={error} /></Notice>}
      {verdict?.state === "unknown" && <Notice tone="error" action={again}><ErrorText error={verdict.error} /></Notice>}
      {verdict?.state === "noSolver" && <Notice tone="warning" action={<ConfigButton size="small" onClick={onOpenSettings}>{t("common.settings")}</ConfigButton>}>{t("studio.noSolver")}</Notice>}
    </>
  );
}

/** The chosen ones, with all that Studio says of them together. `changes`: of a bundle, against the version before. */
export function ChosenTogether({ selection, changes, children, onOpen, onFocus }: Pick<Props, "selection" | "onOpen" | "onFocus"> & { changes?: Pick<BundleState, "added" | "moved" | "gone">; children?: ReactNode }) {
  const [editing, setEditing] = useState<string | null>(null);
  const { chosen, folders, trial, isPending, change, toggle } = selection;
  const names = namesIn(selection);

  const takeOut = (key: string) => {
    const keys = [...chosen.keys()];
    const index = keys.indexOf(key);
    const next = keys[index + 1] ?? keys[index - 1];
    toggle(key, chosen.get(key)!);
    onFocus(next ? `out:${next}` : `row:${key}`);
  };
  const setFeature = (key: string, feature: string, isOn: boolean) => {
    const others = (chosen.get(key)?.features ?? []).filter((name) => name !== feature);
    change(key, { features: isOn ? [...others, feature] : others });
    onFocus(`row:${key}`);
  };

  return (
    <div className="studio-preview" aria-busy={isPending || undefined}>
      {trial && verdictOf(trial).state === "clash" && <Clash selection={selection} trial={trial} names={names} />}
      {trial?.refused.filter(({ resource }) => !chosen.has(keyOf(resource))).map(({ resource, error }) => <Notice key={keyOf(resource)} tone="error"><bdi>{nameOf(keyOf(resource), names)}</bdi>: <ErrorText error={error} /></Notice>)}
      <div>
        {children}
        <ul className="studio-list">
          <Batches items={[...chosen]}>{([key, { kind }]) => (
            <ChosenRow
              key={key} resourceKey={key} kind={kind} name={nameOf(key, names)} selection={selection} folder={folders.get(key)} isEditing={editing === key} isNew={changes?.added.has(key)} moved={changes?.moved.get(key)}
              onOpen={onOpen} onTakeOut={() => takeOut(key)} onEdit={() => setEditing(key)}
              onFolder={(folder) => { if (folder !== null) change(key, { folder: folder || null }); setEditing(null); onFocus(`folder:${key}`); }}
            />
          )}</Batches>
          {changes?.gone.map((key) => <li key={key}><div className="studio-row is-removed"><Sign {...CHANGE.removed} /><s className="studio-name" dir="auto">{nameOf(key, names)}</s></div></li>)}
        </ul>
      </div>
      {trial && <Along selection={selection} trial={trial} names={names} onFeature={setFeature} />}
      {trial && !trial.failure && <Asked {...askedOf(trial.releases)} />}
    </div>
  );
}

export function StudioSelection({ selection, isShown, onBack, onClear, onOpen, onFocus, onAdd, onBundle, onOpenSettings }: Props) {
  const { t } = useI18n();
  const dir = useTextDirection();
  const { chosen, trial, isPending, isAdding, canAdd } = selection;
  const isNothingNew = trial !== null && !isPending && verdictOf(trial).state === "present";
  return (
    <div className="studio-fill" hidden={!isShown}>
      <Scroller isShown={isShown}>
        <BackRow title={t("studio.put.chosen", { count: chosen.size })} dir={dir} onBack={onBack}>
          <ConfigButton variant="ghost" className="studio-back-end" onClick={onClear}>{t("studio.select.clear")}</ConfigButton>
        </BackRow>
        <SelectionNotices selection={selection} onOpenSettings={onOpenSettings} />
        <ChosenTogether selection={selection} onOpen={onOpen} onFocus={onFocus} />
      </Scroller>
      <footer className="studio-footer">
        <div className="studio-width">
          {/* What is wrong stands above, where something can be done about it. Those who hear the page hear it here. */}
          <div className="studio-footer-status" role="status" dir={dir}>{isPending && !isAdding ? <SpinnerIcon className="sidebar-spin" /> : null}<span className="sr-only"><Verdict selection={selection} /></span></div>
          <div className="studio-footer-buttons">
            {chosen.size > 1 && <ConfigButton variant={isNothingNew ? "primary" : "secondary"} data-studio-focus="select-bundle" aria-disabled={isAdding} onClick={() => { if (!isAdding) onBundle(); }}>{t("studio.bundle.keep")}</ConfigButton>}
            {!isNothingNew && (
              <ConfigButton variant="primary" data-studio-focus="select-add" aria-disabled={!canAdd} aria-busy={isAdding || undefined} onClick={() => { if (canAdd) onAdd(); }}>
                {isAdding && <SpinnerIcon className="sidebar-spin" />}{t("studio.add")}
              </ConfigButton>
            )}
          </div>
        </div>
      </footer>
    </div>
  );
}

/** Why no versions go together. With none of the chosen ones among the reasons, taking one out does not help. */
function Clash({ selection: { chosen }, trial, names }: { selection: SelectionState; trial: SelectTrial; names: ReadonlyMap<string, string> }) {
  const { t } = useI18n();
  return (
    <section className="studio-section">
      <h4><WarningIcon />{t(clashingIn(trial, chosen).size > 0 ? "studio.context.conflict" : "studio.select.here")}</h4>
      {trial.failure && <Reasons lines={reasonsOf(trial.failure, names, t, chosen)} />}
    </section>
  );
}

function ChosenRow({ resourceKey, kind, name, selection: { chosen, trial }, folder, isEditing, isNew = false, moved, onOpen, onTakeOut, onEdit, onFolder }: {
  resourceKey: string; kind: string; name: string; selection: SelectionState; folder: string | undefined; isEditing: boolean; isNew?: boolean; moved?: { from: string; to: string };
  onOpen: Props["onOpen"]; onTakeOut: () => void; onEdit: () => void; onFolder: (folder: string | null) => void;
}) {
  const { t } = useI18n();
  const formId = useId();
  const isThis = ({ resource }: { resource: SelectTrial["chosen"][number]["resource"] }) => keyOf(resource) === resourceKey;
  const found = trial?.chosen.find(isThis);
  const refused = trial?.refused.find(isThis);
  const version = found?.version ?? null;
  const isPresent = trial?.present.some((resource) => keyOf(resource) === resourceKey) === true;
  const isTemplate = kind === "template";
  const isClashing = trial !== null && clashingIn(trial, chosen).has(resourceKey);
  const content = (
    <>
      {isNew && <Sign {...CHANGE.added} />}
      <KindIcon kind={kind || null} />
      <span className="studio-row-text">
        <span className="studio-name" dir="auto">{name}</span>
        <span className="studio-meta">
          {isPresent && <span className="studio-tag"><CheckIcon size={11} />{t("studio.inProject")}</span>}
          {moved && <span dir="ltr">{`${moved.from} → ${moved.to}`}</span>}
          {version && <span dir="ltr">{version}</span>}
          {version && version !== found?.newest && <span>{t("studio.select.newest", { version: found!.newest })}</span>}
          {isClashing && <span className="studio-tag is-warning"><WarningIcon />{t("studio.select.clashes")}</span>}
        </span>
      </span>
    </>
  );
  return (
    <li>
      <div className="studio-row">
        {found ? <button type="button" className="studio-row-main" data-studio-focus={`row:${resourceKey}`} onClick={() => onOpen({ key: resourceKey, version: version ?? found.newest })}>{content}</button> : <div className="studio-row-main">{content}</div>}
        <button type="button" className="studio-icon-button" data-studio-focus={`out:${resourceKey}`} title={t("studio.select.takeOut")} aria-label={`${t("studio.select.takeOut")}: ${name}`} onClick={onTakeOut}><CloseIcon size={13} /></button>
      </div>
      {folder !== undefined && (isEditing ? (
        <LineForm id={formId} label={t("studio.folderLabel")} submitLabel={t("studio.save")} initial={folder} empty={isTemplate ? t("studio.projectFolder") : undefined} isBusy={false} onSubmit={(value) => onFolder(typedFolder(value))} onCancel={() => onFolder(null)} />
      ) : (
        <button type="button" className="studio-icon-button studio-select-folder" data-studio-focus={`folder:${resourceKey}`} title={t("studio.folder")} aria-label={`${t("studio.folderLabel")}: ${folder || t("studio.projectFolder")} (${name})`} onClick={onEdit}><FolderIcon size={13} />{folder === "" ? <span>{t("studio.projectFolder")}</span> : <span className="studio-path" dir="ltr">{folder}</span>}</button>
      ))}
      {isTemplate && folder !== undefined && <TemplateOnce className="studio-under-row" />}
      {refused && <div role="alert" className="studio-error studio-under-row"><ErrorText error={refused.error} /></div>}
    </li>
  );
}

/** What nobody has chosen: what comes along, what gets another version, and what could come along, too. */
function Along({ selection: { chosen }, trial, names, onFeature }: { selection: SelectionState; trial: SelectTrial; names: ReadonlyMap<string, string>; onFeature: (key: string, feature: string, isOn: boolean) => void }) {
  const { t } = useI18n();
  const name = (key: string) => nameOf(key, names);
  const comers = comersIn(trial, name);
  const along = [...trial.along].sort((a, b) => byName(name(keyOf(a.resource)), name(keyOf(b.resource))));
  const moves = along.filter(({ from }) => from !== null);
  const releases = new Map(trial.releases.map((release) => [keyOf(release), release]));
  const needers = (names: readonly string[]) => names.length > 0 && <span>{neededText(names, t)}</span>;
  return (
    <>
      {comers.size > 0 && (
        <section className="studio-section">
          <h4>{t("studio.select.along")}</h4>
          <ul className="studio-changes studio-select-along">
            <Batches items={along.filter(({ from }) => from === null)}>{(one) => {
              const key = keyOf(one.resource);
              const release = releases.get(key);
              const off = switchOf(one, chosen);
              return (
                <li key={key}>
                  <Sign {...CHANGE.added} />
                  <span className="studio-name" dir="auto">{name(key)}</span>
                  <span className="studio-meta"><span dir="ltr">{one.version}</span>{release && licenseText(release) && <span dir="auto">{licenseText(release)}</span>}{needers(comers.get(key)!)}</span>
                  {off && <button type="button" className="studio-icon-button" title={t("studio.select.takeOut")} aria-label={`${t("studio.select.takeOut")}: ${name(key)}`} onClick={() => onFeature(off.key, off.feature, false)}><CloseIcon size={13} /></button>}
                </li>
              );
            }}</Batches>
          </ul>
        </section>
      )}
      {moves.length > 0 && (
        <section className="studio-section">
          <h4>{t("studio.select.moves")}</h4>
          <ul className="studio-changes studio-select-along">
            <Batches items={moves}>{({ resource, from, version, by }) => (
              <li key={keyOf(resource)}><span className="studio-name" dir="auto">{name(keyOf(resource))}</span><span className="studio-meta"><span dir="ltr">{`${from} → ${version}`}</span>{needers(by.map((one) => name(keyOf(one.resource))).sort(byName))}</span></li>
            )}</Batches>
          </ul>
        </section>
      )}
      {trial.offered.length > 0 && (
        <section className="studio-section">
          <h4>{t("studio.select.offers")}</h4>
          <ul className="studio-changes studio-select-along">
            <Batches items={trial.offered}>{({ by, feature, resources }) => {
              const brought = someNames(resources.map((resource) => name(keyOf(resource))));
              return (
                <li key={`${keyOf(by)} ${feature}`}>
                  <span className="studio-name" dir="auto">{brought}</span><span className="studio-meta"><span>{t("studio.select.goesWith", { names: namesText([name(keyOf(by))]) })}</span></span>
                  <button type="button" className="studio-icon-button" title={t("studio.put.take")} aria-label={`${t("studio.put.take")}: ${brought}`} onClick={() => onFeature(keyOf(by), feature, true)}><PlusIcon size={14} /></button>
                </li>
              );
            }}</Batches>
          </ul>
        </section>
      )}
    </>
  );
}
