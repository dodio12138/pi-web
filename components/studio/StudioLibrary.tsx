import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useI18n } from "@/hooks/useI18n";
import { seen, seenName } from "@/lib/studio-seen";
import { ConfigButton } from "../SettingsUi";
import { CheckIcon, CloseIcon, PencilIcon, PlusIcon, SearchIcon, SpinnerIcon } from "../SidebarIcons";
import { comersIn } from "./selection";
import { Tick } from "./StudioKeepPick";
import type { OpenedResource } from "./StudioPanel";
import { BackRow, Batches, Busy, ErrorText, KindIcon, kindLabel, LineForm, Notice, Scroller, StateMessage, TemplateOnce, useTextDirection } from "./StudioParts";
import { StudioResource } from "./StudioResource";
import { neededText, SelectionBar } from "./StudioSelection";
import { asClientError, studioApi, type BindingOverview, type ClientError, type FoundResource, type SearchReport, type StudioRelease } from "./studio-client";
import { keyOf, nameOf, suggestedFolder, typedFolder } from "./studio-view";
import type { SelectionState } from "./useSelection";

// The person's own collection, as this project may see it.

const PAUSE_MS = 150;

interface Props {
  cwd: string;
  isShown: boolean;
  bindings: readonly BindingOverview[];
  names: ReadonlyMap<string, string>;
  opened: OpenedResource | null;
  /** Several at once. */
  selection: SelectionState;
  /** The page of what is chosen stands in the place of the list. */
  isCovered: boolean;
  onNext: () => void;
  /** For a bundle that is being made: then nothing else is done here, and the choice for the project waits. */
  bundle: { name: string; key: string | null; first: readonly string[]; selection: SelectionState; onBack: () => void } | null;
  /** Another number asks again: something has come in. */
  turn: number;
  /** What is not in it yet. */
  drafts: readonly { id: string; name: string; isSent: boolean }[];
  onDraft: (id: string) => void;
  onNew: () => void;
  onNewVersion: (key: string, release: StudioRelease) => void;
  /** Whether there is anything at all. */
  onEmpty: (isEmpty: boolean) => void;
  onOpen: (resource: OpenedResource | null) => void;
  onOpenPart: (resource: OpenedResource) => void;
  onCloseOpened: () => void;
  onChanged: () => Promise<void>;
  onLearn: (names: Iterable<readonly [string, string]>) => void;
  onAnnounce: (text: string) => void;
  /** Drafts were made of a workflow. */
  onDrafts: (tasks: string[] | null) => void;
}

export function StudioLibrary({ cwd, isShown, bindings, names, opened, selection: own, isCovered, onNext, bundle, turn, drafts, onDraft, onNew, onNewVersion, onEmpty, onOpen, onOpenPart, onCloseOpened, onChanged, onLearn, onAnnounce, onDrafts }: Props) {
  const { t } = useI18n();
  const [text, setText] = useState("");
  const [kind, setKind] = useState<string | null>(null);
  const [report, setReport] = useState<SearchReport | null>(null);
  /** Of everything there is, so that searching does not take the filter away. */
  const [kinds, setKinds] = useState<string[]>([]);
  const [error, setError] = useState<ClientError | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const latest = useRef(0);
  const bound = useMemo(() => new Set(bindings.map(({ target }) => keyOf(target))), [bindings]);

  const wanted = text.trim();
  const search = useCallback(async () => {
    const turn = ++latest.current;
    try {
      const found = await studioApi.resources(cwd, wanted);
      if (turn !== latest.current) return;
      setReport(found);
      setError(null);
      if (!wanted) onEmpty(found.resources.length === 0);
      if (!wanted) setKinds([...new Set(found.resources.map((resource) => resource.kind))].sort());
      onLearn(found.resources.map((resource) => [keyOf(resource), resource.name]));
    } catch (cause) {
      if (turn === latest.current) setError(asClientError(cause));
    }
  }, [cwd, wanted, onLearn, onEmpty]);
  // As one types, and again on coming back to it.
  useEffect(() => {
    if (!isShown) return;
    const timer = setTimeout(() => void search(), wanted ? PAUSE_MS : 0);
    const onReturn = () => void search();
    window.addEventListener("focus", onReturn);
    return () => {
      clearTimeout(timer);
      window.removeEventListener("focus", onReturn);
    };
  }, [isShown, wanted, search, turn]);

  const isListShown = isShown && opened === null && !isCovered;
  const selection = bundle?.selection ?? own;
  const { chosen, trial } = selection;
  const comers = useMemo(() => (trial ? comersIn(trial, (key) => (trial.names[key] ? seenName(trial.names[key]) : nameOf(key, names))) : new Map<string, string[]>()), [trial, names]);
  // On opening, but not over a row that one comes back to; and not on a touch screen, where a keyboard would cover the list.
  const wasOpened = useRef(false);
  useEffect(() => {
    if (opened || isCovered) wasOpened.current = true;
    else if (isListShown && wasOpened.current) wasOpened.current = false;
    else if (isListShown && !window.matchMedia?.("(pointer: coarse)").matches) inputRef.current?.focus();
  }, [isListShown, opened, isCovered]);

  const found = report?.resources.filter((resource) => (kind === null || resource.kind === kind) && keyOf(resource) !== bundle?.key) ?? [];
  // What it began with comes first, and stays there: a row that was pressed does not jump.
  const first = new Set(bundle?.first);
  const resources = first.size === 0 ? found : [...found.filter((resource) => first.has(keyOf(resource))), ...found.filter((resource) => !first.has(keyOf(resource)))];
  const clear = () => {
    setText("");
    setKind(null);
    inputRef.current?.focus();
  };

  return (
    <>
      <div className="studio-fill" hidden={!isListShown}>
        <div className="studio-toolbar">
          <div className="studio-width">
            <div className="studio-search">
              <SearchIcon />
              <input
                ref={inputRef} type="text" role="searchbox" value={text} aria-label={t("studio.search")} placeholder={t("studio.search")} dir="auto" spellCheck={false} autoCapitalize="off" autoCorrect="off"
                onChange={(event) => setText(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key !== "Escape" || event.nativeEvent.isComposing || !text) return;
                  event.preventDefault();
                  event.stopPropagation();
                  setText("");
                }}
              />
              {text && <button type="button" className="studio-icon-button" title={t("studio.clearSearch")} aria-label={t("studio.clearSearch")} onClick={() => { setText(""); inputRef.current?.focus(); }}><CloseIcon size={12} /></button>}
            </div>
            {kinds.length > 1 && (
              <div role="group" aria-label={t("studio.kinds")} className="studio-kinds">
                {kinds.map((name) => <button key={name} type="button" className="studio-icon-button" aria-pressed={kind === name} title={t(kindLabel(name))} onClick={() => setKind(kind === name ? null : name)}><KindIcon kind={name} /></button>)}
              </div>
            )}
          </div>
        </div>
        <Scroller isShown={isListShown}>
          {bundle && <BackRow title={bundle.name || t("studio.kind.bundle")} onBack={bundle.onBack} />}
          {error && <Notice tone="error" action={<ConfigButton size="small" onClick={() => void search()}>{t("studio.retry")}</ConfigButton>}><ErrorText error={error} /></Notice>}
          {report && report.problems.length > 0 && <Notice tone="warning"><ErrorText error={report.problems[0].error} /></Notice>}
          {!report && !error && <Busy label={t("studio.loading")} />}
          {report && resources.length === 0 && (wanted || kind ? (
            <StateMessage action={<ConfigButton onClick={clear}>{t("studio.clearSearch")}</ConfigButton>}>{t("studio.nothingFound")}</StateMessage>
          ) : drafts.length === 0 && <StateMessage action={<ConfigButton variant="primary" data-studio-focus="put-new" onClick={onNew}>{t("studio.put.new")}</ConfigButton>}>{t("studio.libraryEmpty")}</StateMessage>)}
          {!bundle && !wanted && !kind && drafts.length > 0 && (
            <ul className="studio-list studio-put-drafts">{drafts.map(({ id, name, isSent }) => (
              <li key={id}><button type="button" className="studio-row-main" data-studio-focus={`put:${id}`} onClick={() => onDraft(id)}>
                <span className="studio-moment">{isSent ? <SpinnerIcon size={15} className="sidebar-spin" /> : <PencilIcon size={15} />}</span>
                <span className="studio-row-text"><span className="studio-name" dir="auto">{name}</span><span className="studio-meta">{t(isSent ? "studio.goesOn" : "studio.put.unfinished")}</span></span>
              </button></li>
            ))}</ul>
          )}
          {/* A new search starts at the first batch again. */}
          <ul key={`${wanted}:${kind ?? ""}:${bundle ? "bundle" : ""}`} className="studio-list studio-select-list">
            <Batches items={resources}>{(resource) => (
              <LibraryRow
                key={keyOf(resource)} cwd={cwd} resource={resource} isBound={bound.has(keyOf(resource))} isForBundle={bundle !== null} isChosen={chosen.has(keyOf(resource))} neededBy={comers.get(keyOf(resource))}
                onToggle={() => selection.toggle(keyOf(resource), resource)} onOpen={onOpen} onChanged={onChanged} onAnnounce={onAnnounce}
              />
            )}</Batches>
          </ul>
        </Scroller>
        {(chosen.size > 0 || bundle) && <SelectionBar selection={selection} onNext={onNext} />}
      </div>
      {opened && (
        <Scroller isShown={isShown}>
          <StudioResource
            key={opened.key} cwd={cwd} resource={opened} names={names} binding={bindings.find(({ target }) => keyOf(target) === opened.key)}
            onNewVersion={onNewVersion} onOpen={onOpenPart} onBack={onCloseOpened} onChanged={onChanged} onLearn={onLearn} onAnnounce={onAnnounce} onDrafts={onDrafts}
          />
        </Scroller>
      )}
    </>
  );
}

function LibraryRow({ cwd, resource, isBound, isForBundle, isChosen, neededBy, onToggle, onOpen, onChanged, onAnnounce }: Pick<Props, "cwd" | "onOpen" | "onChanged" | "onAnnounce"> & {
  resource: FoundResource; isBound: boolean; isForBundle: boolean; isChosen: boolean; /** By name, for one that comes along with what is chosen. */ neededBy: readonly string[] | undefined; onToggle: () => void;
}) {
  const { t } = useI18n();
  const dir = useTextDirection();
  const key = keyOf(resource);
  const { version, kind, slug } = resource;
  const [name, description] = [seenName(resource.name), seen(resource.description)];
  // A project takes drafts from it, on its own page, and does not have it. A bundle can hold it.
  const isOnlyOpened = kind === "workflow" && !isForBundle;
  const lead = (
    <>
      {isOnlyOpened ? <span className="studio-tick" aria-hidden="true" /> : <Tick label={name} state={isChosen || (neededBy !== undefined && "mixed")} onChange={onToggle} />}
      <button type="button" className="studio-row-main" data-studio-focus={`row:${key}`} onClick={() => onOpen({ key, version })}>
        <KindIcon kind={kind} />
        <span className="studio-row-text">
          <span className="studio-title-line">
            <span className="studio-name" dir="auto">{name}</span>
            <span className="studio-meta"><span dir="ltr">{version}</span></span>
          </span>
          {/* In the place of the description, so that no row grows under the pointer. */}
          {!isChosen && neededBy && neededBy.length > 0 ? <span className="studio-description" dir={dir}>{neededText(neededBy, t)}</span> : description && <span className="studio-description" dir="auto">{description}</span>}
        </span>
      </button>
    </>
  );
  return (
    <li>
      {isForBundle || isOnlyOpened ? <div className="studio-row">{lead}</div> : (
        <AddResource cwd={cwd} resourceKey={key} name={name} kind={kind} slug={slug} isBound={isBound} isCompact onChanged={onChanged} onAnnounce={onAnnounce} lead={lead} />
      )}
    </li>
  );
}

/**
 * The button that adds a resource, the mark of one that is there already, and
 * the folder that an asset needs first, and a template can have. `lead` is the row it stands in.
 */
export function AddResource({ cwd, resourceKey, name, kind, slug, isBound, isCompact = false, lead, onChanged, onAnnounce }: {
  cwd: string; resourceKey: string; name: string; kind: string; slug: string; isBound: boolean; isCompact?: boolean; lead?: React.ReactNode; onChanged: () => Promise<void>; onAnnounce: (text: string) => void;
}) {
  const { t } = useI18n();
  const [isAsking, setAsking] = useState(false);
  const [isBusy, setBusy] = useState(false);
  const [error, setError] = useState<ClientError | null>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const label = `${t("studio.add")}: ${name}`;
  const isInProject = isBound && !isBusy;
  const isPlaced = kind === "asset" || kind === "template";

  const add = async (mountPath?: string) => {
    if (isBusy) return;
    setBusy(true);
    setError(null);
    try {
      await studioApi.bind({ cwd, resource: resourceKey, ...(mountPath ? { mountPath: typedFolder(mountPath) } : {}) });
      if (isAsking) buttonRef.current?.focus();
      setAsking(false);
      onAnnounce(t("studio.addedAnnounce", { name }));
      await onChanged();
    } catch (cause) {
      setError(asClientError(cause));
    } finally {
      setBusy(false);
    }
  };
  const press = () => {
    if (isInProject || isBusy) return;
    if (isPlaced) setAsking(!isAsking);
    else void add();
  };
  const formId = `studio-add-${resourceKey.replace("/", "-")}${isCompact ? "" : "-detail"}`;
  return (
    <>
      <div className={isCompact ? "studio-row" : "studio-add"}>
        {lead}
        {/* One button that stays, so that focus stays with it when it has become a mark. */}
        {isCompact ? (
          <button ref={buttonRef} type="button" className={`studio-icon-button${isInProject ? " is-done" : ""}`} aria-disabled={isInProject || isBusy} aria-busy={isBusy || undefined} aria-expanded={isPlaced && !isInProject ? isAsking : undefined} title={t(isInProject ? "studio.inProject" : "studio.add")} aria-label={isInProject ? `${t("studio.inProject")}: ${name}` : label} onClick={press}>
            {isInProject ? <CheckIcon size={15} /> : <PlusIcon size={15} />}
          </button>
        ) : (
          <ConfigButton ref={buttonRef} data-studio-focus="add" variant={isInProject ? "ghost" : isAsking ? "secondary" : "primary"} aria-disabled={isInProject || isBusy} aria-busy={isBusy || undefined} aria-expanded={isPlaced && !isInProject ? isAsking : undefined} onClick={press}>
            {isInProject ? <CheckIcon /> : <PlusIcon />}{t(isInProject ? "studio.inProject" : "studio.add")}
          </ConfigButton>
        )}
      </div>
      {isAsking && !isInProject ? (
        <>
          <LineForm id={formId} label={t("studio.folderLabel")} submitLabel={t("studio.add")} initial={kind === "asset" ? suggestedFolder(slug) : ""} empty={kind === "template" ? t("studio.projectFolder") : undefined} isBusy={isBusy} error={error && <ErrorText error={error} />} onSubmit={(value) => void add(value)} onCancel={() => { setAsking(false); setError(null); buttonRef.current?.focus(); }} />
          {kind === "template" && <TemplateOnce className="studio-under-row" />}
        </>
      ) : error && <div role="alert" className="studio-error studio-under-row"><ErrorText error={error} /></div>}
    </>
  );
}
