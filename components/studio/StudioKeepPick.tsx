import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { useI18n } from "@/hooks/useI18n";
import { seenName } from "@/lib/studio-seen";
import { ConfigButton } from "../SettingsUi";
import { formatBytes } from "../debug-panel-state";
import { ChevronIcon, FileIcon, FolderIcon, FolderOpenIcon, SpinnerIcon } from "../SidebarIcons";
import { BackRow, Batches, Busy, ErrorText, Notice, Scroller } from "./StudioParts";
import { asClientError, keepApi, type ClientError, type KeepFolder } from "./studio-client";
import { foldersAbove, pickOf, pickOfIgnored, togglePick, type KeepDraft } from "./keep-form";

// Choosing what goes into the library: the files of the project, or of a result
// that was accepted, as a tree with a box before each name (M5-ADR-0072).

/** A box that a finger can hit, whose name stands beside it. */
export function Tick({ label, state, isDisabled = false, focus, onChange }: { label: string; state: boolean | "mixed"; isDisabled?: boolean; focus?: string; onChange: () => void }) {
  const box = useRef<HTMLInputElement>(null);
  useEffect(() => { if (box.current) box.current.indeterminate = state === "mixed"; }, [state]);
  return <label className="studio-tick"><input ref={box} type="checkbox" data-studio-focus={focus} checked={state === true} aria-disabled={isDisabled || undefined} aria-label={label} onChange={() => { if (!isDisabled) onChange(); }} /></label>;
}

interface TreeProps { cwd: string; draft: KeepDraft; onChange: (draft: KeepDraft) => void }

export function StudioKeepPick({ cwd, draft, isShown, onChange, onBack, onNext }: TreeProps & { isShown: boolean; onBack: () => void; onNext: () => void }) {
  const { t } = useI18n();
  const count = draft.paths.length;
  return (
    <div className="studio-fill" hidden={!isShown}>
      <Scroller isShown={isShown}>
        <BackRow title={draft.from?.title ?? t("studio.put.choose")} dir="auto" onBack={onBack} />
        <Folder cwd={cwd} draft={draft} folder="" onChange={onChange} />
      </Scroller>
      <footer className="studio-footer">
        <div className="studio-width">
          <div className="studio-footer-status" role="status">{t("studio.put.chosen", { count })}</div>
          <div className="studio-footer-buttons"><ConfigButton variant="primary" data-studio-focus="put-next" aria-disabled={count === 0} onClick={() => { if (count > 0) onNext(); }}>{t("studio.put.next")}</ConfigButton></div>
        </div>
      </footer>
    </div>
  );
}

/** What stands in one folder. It is asked for when it is opened. */
function Folder({ cwd, draft, folder, onChange }: TreeProps & { folder: string }) {
  const { t } = useI18n();
  const [found, setFound] = useState<KeepFolder | null>(null);
  const [error, setError] = useState<ClientError | null>(null);
  const [turn, setTurn] = useState(0);
  const attempt = draft.from?.attempt;
  useEffect(() => {
    const own = new AbortController();
    keepApi.folder(cwd, attempt, folder, own.signal).then((answer) => { setFound(answer); setError(null); }, (cause: unknown) => { if (!own.signal.aborted) setError(asClientError(cause)); });
    return () => own.abort();
  }, [cwd, attempt, folder, turn]);
  // Something may have been put there meanwhile.
  useEffect(() => {
    const onReturn = () => setTurn((before) => before + 1);
    window.addEventListener("focus", onReturn);
    return () => window.removeEventListener("focus", onReturn);
  }, []);
  // What the result has made is what one most likely came for.
  const changed = folder === "" && draft.first === null ? found?.changed : null;
  useEffect(() => { if (changed) onChange({ ...draft, first: changed, paths: changed }); });
  if (error) return <Notice tone="error" action={<ConfigButton size="small" onClick={() => setTurn(turn + 1)}>{t("studio.retry")}</ConfigButton>}><ErrorText error={error} /></Notice>;
  if (!found) return folder === "" ? <Busy label={t("studio.loading")} /> : <p className="studio-aside studio-tree-wait"><SpinnerIcon className="sidebar-spin" /><span className="sr-only">{t("studio.loading")}</span></p>;
  if (changed) return null;
  if (found.entries.length === 0) return <p className="studio-aside studio-tree-wait">{t("studio.put.empty")}</p>;
  return (
    <ul className="studio-files studio-tree">
      <Batches items={found.entries}>{(entry) => <Entry key={entry.name} cwd={cwd} draft={draft} path={folder === "" ? entry.name : `${folder}/${entry.name}`} entry={entry} onChange={onChange} />}</Batches>
    </ul>
  );
}

function Entry({ cwd, draft, path, entry: { name, kind, sizeBytes, isIgnored, isChanged }, onChange }: TreeProps & { path: string; entry: KeepFolder["entries"][number] }) {
  const { t } = useI18n();
  const id = useId();
  const picked = isIgnored ? pickOfIgnored(draft, path) : pickOf(draft.paths, path);
  const [isOpen, setOpen] = useState(picked === "partly" && foldersAbove(path).length < 8);
  const shown = seenName(name);
  const isFolder = kind === "folder";
  const label = kind === "other" ? `${shown}: ${t("studio.put.rule.other")}` : shown;
  const toggle = () => onChange(togglePick(draft, path, isIgnored));
  const note: ReactNode = isIgnored ? t("studio.put.ignored") : sizeBytes === null ? null : <span dir="ltr">{formatBytes(sizeBytes)}</span>;
  const isOff = kind === "other" || picked === "above";
  return (
    <li>
      <div className={isIgnored ? "studio-tree-row is-dim" : "studio-tree-row"}>
        <Tick label={label} state={picked === "partly" ? "mixed" : picked !== "out"} isDisabled={isOff} onChange={toggle} />
        <button type="button" className="studio-file" aria-expanded={isFolder ? isOpen : undefined} aria-controls={isFolder ? id : undefined} tabIndex={isFolder ? undefined : -1} aria-hidden={isFolder ? undefined : true} onClick={() => { if (isFolder) setOpen(!isOpen); else if (!isOff) toggle(); }}>
          {isFolder ? <ChevronIcon size={12} className="studio-chevron" /> : <span className="studio-tree-space" />}
          <span className="studio-kind">{!isFolder ? <FileIcon size={14} /> : isOpen ? <FolderOpenIcon size={14} /> : <FolderIcon size={14} />}</span>
          <span className="studio-path" dir="ltr">{shown}</span>
          {isChanged && !isFolder && <span className="studio-sign is-added" aria-hidden="true">±</span>}
          {note && <span className="studio-fold-note">{note}</span>}
        </button>
      </div>
      {isFolder && <div id={id} className="studio-tree-inside">{isOpen && <Folder cwd={cwd} draft={draft} folder={path} onChange={onChange} />}</div>}
    </li>
  );
}
