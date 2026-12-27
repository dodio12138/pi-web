import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { useI18n } from "@/hooks/useI18n";
import type { MessageKey } from "@/lib/i18n/types";
import { parseUnifiedPatch } from "@/lib/patch";
import { seenName } from "@/lib/studio-seen";
import { PatchDiffFiles } from "../MessageView";
import { ConfigButton } from "../SettingsUi";
import { formatBytes } from "../debug-panel-state";
import { ChevronIcon, FolderIcon, PlusIcon, SpinnerIcon, TrashIcon } from "../SidebarIcons";
import { Tick } from "./StudioKeepPick";
import { BackRow, Batches, Busy, ErrorText, KindIcon, kindLabel, Notice, Scroller, TemplateOnce, useTextDirection, WarningIcon } from "./StudioParts";
import { Disclosure } from "./StudioTaskParts";
import { asClientError, keepApi, type ClientError, type KeepFile, type KeepLook } from "./studio-client";
import { FOUND, OWN, byFile, draftName, orderOf, ruleKey, stateOf, toggleFiles, type KeepDraft, type KeepState, type KeepWords, type Missing, type Said } from "./keep-form";
import { MAX_OPEN_FILES, nameOf, keyOf, treeOf, type TreeNode } from "./studio-view";

// One page before something goes into the library: what is in the way, what it
// is, which files, and at the end the version beside the one button that
// publishes it (M5-ADR-0072).

/** What Studio reads of the files. The look before stays on the page while another one is on its way, and is never published. */
function useLook(cwd: string, { from, paths, also, resource, sent }: KeepDraft, isShown: boolean, refused: ClientError | null) {
  const key = JSON.stringify([from?.attempt ?? null, paths, also, resource]);
  const [answer, setAnswer] = useState<{ key: string; look: KeepLook | null; error: ClientError | null } | null>(null);
  const [turn, setTurn] = useState(0);
  const again = useCallback(() => setTurn((before) => before + 1), []);
  const isSent = sent !== null;
  useEffect(() => {
    if (!isShown || isSent) return;
    const own = new AbortController();
    const [attempt, picked, ignored, wanted] = JSON.parse(key) as [string | null, string[], string[], string];
    setAnswer((before) => before && { ...before, key: "" });
    keepApi.look(cwd, { ...(attempt === null ? {} : { attempt }), paths: picked, also: ignored, ...(wanted === FOUND ? {} : { resource: wanted === OWN ? null : wanted }) }, own.signal).then(
      (look) => setAnswer({ key, look, error: null }),
      (cause: unknown) => { if (!own.signal.aborted) setAnswer((before) => ({ key, look: before?.look ?? null, error: asClientError(cause) })); },
    );
    return () => own.abort();
    // `refused`: what did not work is looked at again by itself, because something may be otherwise by now.
  }, [cwd, key, isShown, isSent, turn, refused]);
  return { look: answer?.look ?? null, error: answer?.error ?? null, isCurrent: answer !== null && answer.key === key && answer.error === null, again };
}

export const MISSING: Record<Missing, MessageKey> = {
  files: "studio.put.needs.files", kind: "studio.put.needs.kind", name: "studio.put.needs.name", description: "studio.put.needs.description", entry: "studio.put.needs.entry", slug: "studio.put.needs.slug", version: "studio.put.needs.version", higher: "studio.put.needs.higher",
};
const KINDS = ["skill", "knowledge", "asset", "template"] as const;

export function StudioKeepForm({ cwd, project, draft, names, isShown, error: refused, onChange, onBack, onDiscard, onPublish }: {
  cwd: string; project: string; draft: KeepDraft; names: ReadonlyMap<string, string>; isShown: boolean; /** Why the last try to publish it did not work. */ error: ClientError | null;
  onChange: (draft: KeepDraft) => void; onBack: () => void; onDiscard: () => void; onPublish: (draft: KeepDraft, order: ReturnType<typeof orderOf>) => void;
}) {
  const { t } = useI18n();
  const id = useId();
  const root = useRef<HTMLDivElement>(null);
  const { look, error, isCurrent, again } = useLook(cwd, draft, isShown, refused);
  const state = useMemo(() => look && stateOf(look, draft), [look, draft]);
  /** What is missing is said once the person wants to go on, and goes as soon as it is there. */
  const [wasTried, setTried] = useState(false);
  const isBusy = draft.sent !== null;
  const problems = state ? byFile(state.problems) : [];
  const isStopped = problems.length > 0;
  // A file is mended in another window, and then it is seen here.
  useEffect(() => {
    if (!isShown || !isStopped) return;
    window.addEventListener("focus", again);
    return () => window.removeEventListener("focus", again);
  }, [isShown, isStopped, again]);

  const say = (words: Partial<KeepWords>) => onChange({ ...draft, said: { ...draft.said, ...words } });
  const toggle = (files: string[]) => onChange({ ...draft, without: toggleFiles(draft.without, files) });
  const title = state?.words.name || draftName(draft);
  const needs = (name: Missing) => wasTried && state?.missing.includes(name) === true;
  const publish = () => {
    if (!look || !state || !isCurrent || isBusy || isStopped || state.isSame) return;
    if (state.missing.length === 0) return onPublish(draft, orderOf(draft, look, state));
    setTried(true);
    const [first] = state.missing;
    requestAnimationFrame(() => root.current?.querySelector<HTMLElement>(`[data-put=${JSON.stringify(first === "higher" ? "version" : first)}]`)?.focus());
  };
  const wrong = (name: Missing) => needs(name) && <p id={`${id}-${name}`} role="alert" className="studio-error">{t(MISSING[name], { version: look?.last?.words.version ?? "" })}</p>;
  const field = (name: Missing) => ({ "data-put": name, "aria-invalid": needs(name) || undefined, "aria-describedby": needs(name) ? `${id}-${name}` : undefined });

  return (
    <div className="studio-fill" ref={root} hidden={!isShown}>
      <Scroller isShown={isShown}>
        <BackRow title={title} onBack={onBack}>
          <button type="button" className="studio-icon-button studio-back-end" title={t("studio.put.discard")} aria-label={t("studio.put.discard")} aria-disabled={isBusy} onClick={() => { if (!isBusy) onDiscard(); }}><TrashIcon size={14} /></button>
        </BackRow>
        {error && <Notice tone="error" action={<ConfigButton size="small" onClick={again}>{t("studio.retry")}</ConfigButton>}><ErrorText error={error} /></Notice>}
        {!look && !error && <Busy label={t("studio.put.reading")} />}
        {look && state && (
          <div className="studio-form" inert={isBusy}>
            {problems.length > 0 && <InTheWay problems={problems} onLeaveOut={toggle} files={look.entries.map(({ path }) => path)} />}
            {(look.last?.isFound || draft.resource === OWN) && (
              <div role="group" aria-label={t("studio.put.becomes")} className="studio-choices is-start is-wrapping">
                <button type="button" aria-pressed={look.last !== null} onClick={() => onChange({ ...draft, resource: FOUND, said: {} })}>{look.last ? t("studio.put.newVersionOf", { name: look.last.words.name }) : t("studio.put.newVersion")}</button>
                <button type="button" aria-pressed={look.last === null} onClick={() => onChange({ ...draft, resource: OWN, said: {} })}>{t("studio.put.separate")}</button>
              </div>
            )}
            <Words look={look} state={state} id={id} field={field} wrong={wrong} onSay={say} />
            <Files cwd={cwd} draft={draft} look={look} state={state} onToggle={toggle} onTake={(path) => onChange({ ...draft, also: [...draft.also, look.base === "" ? path : `${look.base}/${path}`] })} onWithin={(within) => onChange({ ...draft, within })}>{wrong("files")}</Files>
            <Facts project={project} draft={draft} look={look} state={state} names={names} />
          </div>
        )}
      </Scroller>
      {look && state && (
        <PutFooter
          status={refused ? <span className="studio-error"><ErrorText error={refused} /></span> : isBusy ? t("studio.goesOn") : state.isSame ? t("studio.put.same", { version: look.last!.words.version }) : wrong("version") || wrong("higher") || null}
          version={state.words.version ?? ""} last={look.last?.words.version ?? null} isSame={state.isSame} isBusy={isBusy} isWaiting={!isCurrent && !error} canPublish={isCurrent && !isStopped} field={field(needs("higher") ? "higher" : "version")}
          onVersion={(version) => say({ version })} onPublish={publish}
        />
      )}
    </div>
  );
}

/** The end of a page that puts something into the library: the version, and the one button that does it. */
export function PutFooter({ status, version, last, isSame, isBusy, isWaiting, canPublish, field, onVersion, onPublish }: {
  status: ReactNode; version: string; /** The version before. */ last: string | null; isSame: boolean; isBusy: boolean; isWaiting: boolean; canPublish: boolean; field: object; onVersion: (version: string) => void; onPublish: () => void;
}) {
  const { t } = useI18n();
  return (
    <footer className="studio-footer studio-put-footer">
      <div className="studio-width">
        <div className="studio-footer-status" role="status" dir={useTextDirection()}>{status}</div>
        <div className="studio-put-go">
          {!isSame && (
            <label className="studio-put-version">
              <span>{t("studio.put.version")}{last !== null && <span className="studio-dim" dir="ltr"> {last} →</span>}</span>
              <input className="studio-input is-mono" dir="ltr" readOnly={isBusy} spellCheck={false} autoCapitalize="off" autoCorrect="off" value={version} {...field} data-put="version" onChange={(event) => onVersion(event.target.value)} />
              <span>{t("studio.put.stays")}</span>
            </label>
          )}
          <ConfigButton variant="primary" className={isBusy ? "studio-order is-busy" : "studio-order"} data-studio-focus="put-publish" aria-disabled={!canPublish || isBusy || isSame} aria-busy={isBusy || isWaiting || undefined} onClick={onPublish}>
            {(isBusy || isWaiting) && <SpinnerIcon className="sidebar-spin" />}<bdi>{t("studio.put.publish")}</bdi>
          </ConfigButton>
        </div>
      </div>
    </footer>
  );
}

const Where = ({ path, lines }: Pick<Said, "path" | "lines">) => <span className="studio-path" dir="ltr">{seenName(path)}{lines.length > 0 && <span className="studio-dim">:{lines.join(", ")}</span>}</span>;

/** The first thing on the page, as long as there is any. Each can go without the others. */
function InTheWay({ problems, files, onLeaveOut }: { problems: readonly Said[]; files: readonly string[]; onLeaveOut: (files: string[]) => void }) {
  const { t } = useI18n();
  // Of a folder that cannot be read there is nothing to leave out but itself.
  const below = (path: string) => [path, ...files.filter((file) => file.startsWith(`${path}/`))];
  return (
    <section className="studio-section studio-put-stops">
      <h4><WarningIcon />{t("studio.put.inTheWay")}</h4>
      <ul className="studio-changes">
        <Batches items={problems}>{(one) => (
          <li key={`${one.path} ${one.rule}`}>
            <span className="studio-put-stop"><Where {...one} /><span className="studio-put-why">{t(ruleKey(one))}</span></span>
            {one.path !== "" && one.path !== "resource.yaml" && <ConfigButton size="small" onClick={() => onLeaveOut(below(one.path))} aria-label={`${t("studio.put.leaveOut")}: ${seenName(one.path)}`}>{t("studio.put.leaveOut")}</ConfigButton>}
          </li>
        )}</Batches>
      </ul>
    </section>
  );
}

/** What it is called, and what it is for. */
export function Naming({ id, name, description, field, wrong, onSay }: { id: string; name: string; description: string; field: (name: Missing) => object; wrong: (name: Missing) => ReactNode; onSay: (words: Partial<KeepWords>) => void }) {
  const { t } = useI18n();
  return (
    <>
      <section className="studio-field">
        <label htmlFor={`${id}-name-field`}>{t("studio.put.name")}</label>
        <input id={`${id}-name-field`} className="studio-input is-wide" dir="auto" maxLength={256} value={name} {...field("name")} onChange={(event) => onSay({ name: event.target.value })} />
        {wrong("name")}
      </section>
      <section className="studio-field">
        <label htmlFor={`${id}-description-field`}>{t("studio.put.description")}</label>
        <textarea id={`${id}-description-field`} className="studio-input is-wide" dir="auto" rows={2} maxLength={4096} value={description} {...field("description")} onChange={(event) => onSay({ description: event.target.value })} />
        {wrong("description")}
      </section>
    </>
  );
}

function Words({ look, state: { words, files }, id, field, wrong, onSay }: { look: KeepLook; state: KeepState; id: string; field: (name: Missing) => object; wrong: (name: Missing) => ReactNode; onSay: (words: Partial<KeepWords>) => void }) {
  const { t } = useI18n();
  const canBeSkill = look.entries.some(({ path }) => path === "SKILL.md");
  const kinds = KINDS.filter((kind) => kind !== "skill" || canBeSkill);
  return (
    <>
      {look.last ? null : (
        <section className="studio-field">
          <h4 id={`${id}-kind-label`}>{t("studio.kinds")}</h4>
          <div role="group" aria-labelledby={`${id}-kind-label`} className="studio-choices is-start is-wrapping">
            {kinds.map((kind, index) => <button key={kind} type="button" aria-pressed={words.kind === kind} {...(index === 0 ? field("kind") : {})} aria-invalid={undefined} onClick={() => onSay({ kind })}><KindIcon kind={kind} /><span aria-hidden="true">{t(kindLabel(kind))}</span></button>)}
          </div>
          {wrong("kind")}
          {words.kind === "template" && <TemplateOnce />}
        </section>
      )}
      <Naming id={id} name={words.name ?? ""} description={words.description ?? ""} field={field} wrong={wrong} onSay={onSay} />
      {words.kind === "knowledge" && files.length > 1 && (
        <section className="studio-field">
          <label htmlFor={`${id}-entry-field`}>{t("studio.put.entry")}</label>
          <select id={`${id}-entry-field`} className="studio-input is-wide is-mono" dir="ltr" value={words.entry ?? ""} {...field("entry")} onChange={(event) => onSay({ entry: event.target.value })}>
            <option value="" disabled hidden />
            {files.map((path) => <option key={path} value={path}>{seenName(path)}</option>)}
          </select>
          {wrong("entry")}
        </section>
      )}
      {look.words.slug === null && (
        <section className="studio-field">
          <label htmlFor={`${id}-slug-field`}>{t("studio.put.slug")}</label>
          <input id={`${id}-slug-field`} className="studio-input is-mono" dir="ltr" maxLength={64} spellCheck={false} autoCapitalize="off" autoCorrect="off" value={words.slug ?? ""} {...field("slug")} onChange={(event) => onSay({ slug: event.target.value })} />
          {wrong("slug")}
        </section>
      )}
      <section className="studio-field">
        <label htmlFor={`${id}-license-field`}>{t("studio.license")}</label>
        <input id={`${id}-license-field`} className="studio-input" dir="auto" maxLength={256} value={words.license ?? ""} placeholder={words.licenseFile ?? t("studio.licenseUnknown")} onChange={(event) => onSay({ license: event.target.value })} />
      </section>
    </>
  );
}

function Files({ cwd, draft, look, state, onToggle, onTake, onWithin, children }: { cwd: string; draft: KeepDraft; look: KeepLook; state: KeepState; onToggle: (files: string[]) => void; onTake: (path: string) => void; onWithin: (within: string) => void; children: ReactNode }) {
  const { t } = useI18n();
  const nodes = useMemo(() => treeOf({ schemaVersion: 1, entries: [...look.entries] }), [look.entries]);
  const remarks = useMemo(() => {
    const found = new Map<string, Said[]>();
    for (const one of byFile(look.remarks)) found.set(one.path, [...found.get(one.path) ?? [], one]);
    return found;
  }, [look.remarks]);
  const size = state.entries.reduce((sum, entry) => sum + (entry.type === "file" ? entry.sizeBytes : 0), 0);
  const ignored = look.leftOut.filter(({ rule }) => rule === "exclude.gitIgnored");
  const shared = { cwd, draft, look, remarks, out: new Set([...draft.without, ...state.neverIn]), never: new Set(state.neverIn), isOpen: look.entries.length <= MAX_OPEN_FILES, onToggle };
  return (
    <section className="studio-section">
      <h4 tabIndex={-1} data-put="files">{t("studio.files", { count: state.files.length })}<span className="studio-fold-note" dir="ltr">{formatBytes(size)}</span></h4>
      {children}
      {state.within === null || look.base === "" ? <Nodes nodes={nodes} {...shared} /> : (
        // Where they stand in a project: in this folder, or without it.
        <ul className="studio-files studio-tree"><li>
          <div className={state.within === "" ? "studio-tree-row is-out" : "studio-tree-row"}>
            <Tick label={t("studio.template.keepFolder", { folder: seenName(look.base) })} state={state.within !== ""} isDisabled={look.last !== null} onChange={() => onWithin(state.within === "" ? look.base : "")} />
            <span className="studio-file"><span className="studio-kind"><FolderIcon size={14} /></span><span className="studio-path" dir="ltr">{seenName(look.base)}/</span></span>
          </div>
          <div className={state.within === "" ? undefined : "studio-tree-inside"}><Nodes nodes={nodes} {...shared} /></div>
        </li></ul>
      )}
      {look.gone.length > 0 && <ul className="studio-files studio-tree">{look.gone.map((path) => <li key={path}><div className="studio-tree-row is-gone"><span className="studio-sign is-deleted" role="img" aria-label={t("studio.removed")}>−</span><span className="studio-path" dir="ltr">{seenName(path)}</span></div></li>)}</ul>}
      {ignored.length > 0 && (
        <Disclosure label={t("studio.put.ignoredFiles", { count: ignored.length })}>
          <ul className="studio-files studio-tree">{ignored.map(({ path }) => (
            <li key={path}><div className="studio-tree-row"><span className="studio-path" dir="ltr">{seenName(path)}</span><button type="button" className="studio-icon-button studio-back-end" title={t("studio.put.take")} aria-label={`${t("studio.put.take")}: ${seenName(path)}`} onClick={() => onTake(path)}><PlusIcon size={13} /></button></div></li>
          ))}</ul>
        </Disclosure>
      )}
    </section>
  );
}

interface NodesProps { cwd: string; draft: KeepDraft; look: KeepLook; remarks: ReadonlyMap<string, Said[]>; out: ReadonlySet<string>; /** Those that stay out whatever is pressed. */ never: ReadonlySet<string>; isOpen: boolean; onToggle: (files: string[]) => void }
const Nodes = ({ nodes, ...shared }: NodesProps & { nodes: readonly TreeNode[] }) => <ul className="studio-files studio-tree"><Batches items={nodes}>{(node) => (node.children ? <FolderNode key={node.path} node={node} {...shared} /> : <FileNode key={node.path} node={node} {...shared} />)}</Batches></ul>;
const below = (node: TreeNode): string[] => (node.children ? node.children.length === 0 ? [node.path] : node.children.flatMap(below) : [node.path]);

function FolderNode({ node, ...shared }: NodesProps & { node: TreeNode }) {
  const files = useMemo(() => below(node), [node]);
  // What has to be looked at is not hidden in a closed folder.
  const [isOpen, setOpen] = useState(shared.isOpen || files.some((file) => shared.remarks.has(file)));
  const count = files.filter((file) => shared.out.has(file)).length;
  return (
    <li>
      <div className="studio-tree-row">
        <Tick label={`${seenName(node.name)}/`} state={count === 0 ? true : count === files.length ? false : "mixed"} onChange={() => shared.onToggle(files)} />
        <button type="button" className="studio-file" aria-expanded={isOpen} onClick={() => setOpen(!isOpen)}><ChevronIcon size={12} className="studio-chevron" /><span className="studio-path" dir="ltr">{seenName(node.name)}/</span>{node.files > 0 && <span className="studio-fold-note">{node.files}</span>}</button>
      </div>
      {isOpen && node.children!.length > 0 && <div className="studio-tree-inside"><Nodes nodes={node.children!} {...shared} /></div>}
    </li>
  );
}

/** A file opens where it stands: what is new in it, or all of it. */
function FileNode({ node: { name, path, sizeBytes = 0 }, cwd, draft, look, remarks, out, never, onToggle }: NodesProps & { node: TreeNode }) {
  const { t } = useI18n();
  const [isOpen, setOpen] = useState(false);
  const [file, setFile] = useState<KeepFile | null>(null);
  const [error, setError] = useState<ClientError | null>(null);
  const change = look.changes[path];
  const isIn = !out.has(path);
  const { last, base } = look;
  const attempt = draft.from?.attempt;
  const digest = look.entries.find((entry) => entry.path === path && entry.type === "file");
  const wanted = digest?.type === "file" ? digest.blobDigest : null;
  useEffect(() => {
    if (!isOpen) return;
    let isOver = false;
    setError(null);
    keepApi.file(cwd, { ...(attempt ? { attempt } : {}), path: base === "" ? path : `${base}/${path}`, ...(last && change === "changed" ? { last: { resource: last.resource, version: last.words.version, path } } : {}) })
      .then((found) => { if (!isOver) setFile(found); }, (cause: unknown) => { if (!isOver) setError(asClientError(cause)); });
    return () => { isOver = true; };
    // Again when it is another file by now.
  }, [isOpen, wanted, cwd, attempt, base, path, last, change]);
  const patch = useMemo(() => (file?.patch ? parseUnifiedPatch(file.patch) : null), [file]);
  return (
    <li>
      <div className={isIn ? "studio-tree-row" : "studio-tree-row is-out"}>
        <Tick label={seenName(name)} state={isIn} isDisabled={never.has(path)} onChange={() => onToggle([path])} />
        <button type="button" className="studio-file" aria-expanded={isOpen} onClick={() => setOpen(!isOpen)}>
          <ChevronIcon size={12} className="studio-chevron" />
          {last && <span className={`studio-sign is-${change ?? "same"}`} role={change && "img"} aria-label={change && t(change === "added" ? "studio.added" : "studio.changed")}>{change === "added" ? "+" : change ? "~" : ""}</span>}
          <span className="studio-path" dir="ltr">{seenName(name)}</span>
          {never.has(path) ? <span className="studio-fold-note">{t("studio.template.ownFile")}</span> : <span className="studio-fold-note" dir="ltr">{formatBytes(sizeBytes)}</span>}
        </button>
      </div>
      {isIn && remarks.get(path)?.map((one) => <p key={one.rule} className="studio-put-remark"><WarningIcon /><span>{t(ruleKey(one))}{one.lines.length > 0 && <span className="studio-dim" dir="ltr"> :{one.lines.join(", ")}</span>}</span></p>)}
      {isOpen && (
        <div className="studio-patch">
          {error ? <p role="alert" className="studio-error"><ErrorText error={error} /></p>
            : !file ? <p className="studio-aside"><SpinnerIcon className="sidebar-spin" /><span className="sr-only">{t("studio.loading")}</span></p>
              : file.missing ? <p className="studio-aside">{t(file.missing === "binary" ? "studio.error.notText" : "studio.error.tooLarge")}</p>
                : patch ? <PatchDiffFiles files={patch} layout="stacked" />
                  : <pre className="studio-code" dir="ltr" tabIndex={0} aria-label={seenName(path)}>{file.text || " "}</pre>}
        </div>
      )}
    </li>
  );
}

/** Where it comes from, and what comes along that nobody has chosen here. */
function Facts({ project, draft, look, state, names }: { project: string; draft: KeepDraft; look: KeepLook; state: KeepState; names: ReadonlyMap<string, string> }) {
  const { t } = useI18n();
  const { permissionsRequested, dependencies } = look.carried;
  const needs = dependencies.filter(({ type }) => type !== "conflict");
  return (
    <div className="studio-words">
      <dl>
        <dt>{t("studio.put.from")}</dt>
        <dd>
          <span className="studio-meta studio-put-from">
            <bdi>{project}</bdi>
            {look.base !== "" && <code className="studio-inline-code" dir="ltr">{seenName(look.base)}</code>}
            {draft.from && <bdi>{draft.from.title}</bdi>}
            {look.commit !== null && (state.isCommitted ? <code className="studio-inline-code" dir="ltr">{look.commit.slice(0, 8)}</code> : <span>{t("studio.put.uncommitted")}</span>)}
          </span>
        </dd>
        {permissionsRequested.length > 0 && <><dt>{t("studio.asksFor")}</dt><dd>{permissionsRequested.map((permission) => <code key={permission} className="studio-inline-code" dir="ltr">{permission}</code>)}</dd></>}
        {needs.length > 0 && <><dt>{t("studio.needs")}</dt><dd>{needs.map(({ target, range }) => <span key={`${keyOf(target)} ${range}`}><bdi>{nameOf(keyOf(target), names)}</bdi> <span className="studio-dim" dir="ltr">{range}</span></span>)}</dd></>}
      </dl>
    </div>
  );
}
