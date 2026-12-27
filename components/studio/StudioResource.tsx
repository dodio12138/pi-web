import { useCallback, useEffect, useMemo, useState } from "react";
import { useI18n } from "@/hooks/useI18n";
import { seen, seenName } from "@/lib/studio-seen";
import { isAudioPath, isImagePath } from "@/lib/file-types";
import { ConfigButton } from "../SettingsUi";
import { formatBytes } from "../debug-panel-state";
import { SpinnerIcon } from "../SidebarIcons";
import { AddResource } from "./StudioLibrary";
import type { OpenedResource } from "./StudioPanel";
import { BackRow, Batches, Busy, ErrorText, Fold, KindIcon, kindLabel, StateMessage, WarningIcon } from "./StudioParts";
import { StudioWorkflow } from "./StudioWorkflow";
import { asClientError, studioApi, type BindingOverview, type ClientError, type NeededResource, type StudioRelease } from "./studio-client";
import { keyOf, MAX_OPEN_FILES, MAX_SHOWN_BYTES, nameOf, treeOf, type TreeNode } from "./studio-view";

// One release: what it is for, what is in it, and what it asks of the project.

interface Props {
  cwd: string;
  resource: OpenedResource;
  names: ReadonlyMap<string, string>;
  /** What the project has of it. */
  binding: BindingOverview | undefined;
  /** Of a bundle: another choice of its parts. */
  onNewVersion: (key: string, release: StudioRelease) => void;
  /** A part, whose page leads back to this one. */
  onOpen: (resource: OpenedResource) => void;
  onBack: () => void;
  onChanged: () => Promise<void>;
  onLearn: (names: Iterable<readonly [string, string]>) => void;
  onAnnounce: (text: string) => void;
  /** Drafts were made of a workflow. */
  onDrafts: (tasks: string[] | null) => void;
}

export function StudioResource({ cwd, resource: { key, version }, names, binding, onNewVersion, onOpen, onBack, onChanged, onLearn, onAnnounce, onDrafts }: Props) {
  const { t } = useI18n();
  const [release, setRelease] = useState<StudioRelease | null>(null);
  const [error, setError] = useState<ClientError | null>(null);

  const load = useCallback(async () => {
    setError(null);
    try {
      setRelease(await studioApi.release(cwd, key, version));
    } catch (cause) {
      setError(asClientError(cause));
    }
  }, [cwd, key, version]);
  useEffect(() => { void load(); }, [load]);

  useEffect(() => { if (release) onLearn(release.needs.flatMap(({ resource, name }) => (name === null ? [] : [[keyOf(resource), name] as const]))); }, [release, onLearn]);

  const title = release ? seenName(release.manifest.metadata.name) : nameOf(key, names);
  return (
    <>
      <BackRow title={title} onBack={onBack} />
      {error && <StateMessage action={<ConfigButton onClick={() => void load()}>{t("studio.retry")}</ConfigButton>}><ErrorText error={error} /></StateMessage>}
      {!release && !error && <Busy label={t("studio.loading")} />}
      {release && <Release cwd={cwd} resourceKey={key} release={release} names={names} binding={binding} onNewVersion={onNewVersion} onOpen={onOpen} onChanged={onChanged} onAnnounce={onAnnounce} onDrafts={onDrafts} />}
    </>
  );
}

function Release({ cwd, resourceKey, release, names, binding, onNewVersion, onOpen, onChanged, onAnnounce, onDrafts }: Pick<Props, "cwd" | "names" | "binding" | "onNewVersion" | "onOpen" | "onChanged" | "onAnnounce" | "onDrafts"> & { resourceKey: string; release: StudioRelease }) {
  const { t } = useI18n();
  const { manifest, tree } = release;
  const { kind, version, license, permissionsRequested, dependencies, metadata: { name, description }, identity: { slug } } = manifest;
  const isBundle = kind === "bundle";
  // Its files are the tasks, which are shown as such. A project takes drafts from it and does not have it (M6-ADR-0079).
  const isWorkflow = kind === "workflow";
  const hasFiles = !isBundle && !isWorkflow;
  // As they will be in a project. What a template or a bundle begins with says nothing to a person.
  const within = kind === "template" ? "files/" : "";
  const shown = useMemo(() => ({ ...tree, entries: tree.entries.flatMap((entry) => (entry.path.startsWith(within) ? [{ ...entry, path: entry.path.slice(within.length) }] : [])) }), [tree, within]);
  const nodes = useMemo(() => treeOf(shown), [shown]);
  const count = shown.entries.filter(({ type }) => type === "file").length;
  const needs = dependencies.filter(({ type }) => type !== "conflict");
  // The version that this project has of each, or else the one that it would get.
  const versions = new Map([...release.needs, ...(binding?.lockedVersion === version ? binding.parts ?? [] : [])].map((need) => [keyOf(need.resource), need]));
  return (
    <div className="studio-release">
      <div className="studio-release-head">
        <span className="studio-meta"><KindIcon kind={kind} /><span aria-hidden="true">{t(kindLabel(kind))}</span><span dir="ltr">{version}</span></span>
        {!isWorkflow && <ConfigButton variant="ghost" className="studio-back-end" onClick={() => onNewVersion(resourceKey, release)}>{t(isBundle ? "studio.bundle.change" : "studio.put.newVersion")}</ConfigButton>}
        {!isWorkflow && <AddResource cwd={cwd} resourceKey={resourceKey} name={name} kind={kind} slug={slug} isBound={binding !== undefined} onChanged={onChanged} onAnnounce={onAnnounce} />}
      </div>
      {description && <p className="studio-text" dir="auto">{seen(description)}</p>}
      {isWorkflow && <StudioWorkflow cwd={cwd} resource={resourceKey} version={version} onDrafts={onDrafts} />}
      {hasFiles && (
        <section className="studio-section">
          <h4>{t("studio.files", { count })}</h4>
          <Tree cwd={cwd} resourceKey={resourceKey} version={version} nodes={nodes} within={within} isOpen={count <= MAX_OPEN_FILES} />
        </section>
      )}
      {(hasFiles || (isWorkflow && license.status !== "unknown")) && (
        <section className="studio-section">
          <h4>{t("studio.license")}</h4>
          <p className="studio-text">{license.status === "unknown" ? <span className="studio-tag is-warning"><WarningIcon />{t("studio.licenseUnknown")}</span> : <span dir="auto">{seenName(license.expression ?? license.file ?? t("studio.licenseDeclared"))}</span>}</p>
        </section>
      )}
      {permissionsRequested.length > 0 && (
        <section className="studio-section">
          <h4>{t("studio.asksFor")}</h4>
          <ul className="studio-changes">{permissionsRequested.map((permission) => <li key={permission}><code className="studio-inline-code" dir="ltr">{seenName(permission)}</code></li>)}</ul>
        </section>
      )}
      {needs.length > 0 && (
        <section className="studio-section">
          <h4>{t(isBundle ? "studio.bundle.parts" : "studio.needs")}</h4>
          <Parts items={needs.map(({ target, type }) => ({ ...versions.get(keyOf(target)) ?? { resource: target, name: null, kind: null, version: null }, isOptional: type === "optional" }))} names={names} onOpen={onOpen} />
        </section>
      )}
    </div>
  );
}

/** What a release is made of, or needs: each by its name and version, and a press away. */
export function Parts({ items, names, onOpen }: { items: readonly (NeededResource & { isOptional?: boolean })[]; names: ReadonlyMap<string, string>; onOpen: (resource: OpenedResource) => void }) {
  const { t } = useI18n();
  return (
    <ul className="studio-files">
      <Batches items={items}>{({ resource, name, kind, version, isOptional = false }) => {
        const key = keyOf(resource);
        const content = (
          <>
            <KindIcon kind={kind} />
            <span className="studio-name" dir="auto">{name === null ? nameOf(key, names) : seenName(name)}</span>
            <span className="studio-meta">{version ? <span dir="ltr">{version}</span> : <span className="studio-tag is-warning"><WarningIcon />{t("studio.unreadable")}</span>}{isOptional && <span>{t("studio.optional")}</span>}</span>
          </>
        );
        return <li key={`${key} ${isOptional}`}>{version ? <button type="button" className="studio-part-row" data-studio-focus={`row:${key}`} onClick={() => onOpen({ key, version })}>{content}</button> : <div className="studio-part-row">{content}</div>}</li>;
      }}</Batches>
    </ul>
  );
}

/** `within`: the folder of the release that these are in, which nobody sees. */
function Tree({ cwd, resourceKey, version, nodes, within, isOpen }: { cwd: string; resourceKey: string; version: string; nodes: readonly TreeNode[]; within: string; isOpen: boolean }) {
  return (
    <ul className="studio-files">
      <Batches items={nodes}>{(node) => (node.children ? (
        <Fold key={node.path} label={node.name} note={node.files} defaultOpen={isOpen}><Tree cwd={cwd} resourceKey={resourceKey} version={version} nodes={node.children} within={within} isOpen={isOpen} /></Fold>
      ) : <TreeFile key={node.path} cwd={cwd} resourceKey={resourceKey} version={version} node={node} within={within} />)}</Batches>
    </ul>
  );
}

/** A file that may be text opens where it stands; the others are names only. */
function TreeFile({ cwd, resourceKey, version, within, node: { name, path, sizeBytes = 0 } }: { cwd: string; resourceKey: string; version: string; within: string; node: TreeNode }) {
  const { t } = useI18n();
  const [isOpen, setOpen] = useState(false);
  const [text, setText] = useState<string | null>(null);
  const [error, setError] = useState<ClientError | null>(null);
  const size = <span className="studio-fold-note" dir="ltr">{formatBytes(sizeBytes)}</span>;
  if (sizeBytes > MAX_SHOWN_BYTES || isImagePath(path) || isAudioPath(path)) return <li className="studio-file"><span className="studio-path" dir="ltr">{seenName(name)}</span>{size}</li>;

  const toggle = () => {
    setOpen(!isOpen);
    if (isOpen || text !== null) return;
    setError(null);
    studioApi.releaseFile(cwd, resourceKey, version, `${within}${path}`).then(({ file }) => setText(seen(file.text)), (cause: unknown) => setError(asClientError(cause)));
  };
  return (
    <li>
      <button type="button" className="studio-file is-button" aria-expanded={isOpen} onClick={toggle}><span className="studio-path" dir="ltr">{seenName(name)}</span>{size}</button>
      {isOpen && (error ? <p role="alert" className="studio-problem"><ErrorText error={error} /></p>
        : text === null ? <div className="studio-file" role="status"><SpinnerIcon className="sidebar-spin" /><span className="sr-only">{t("studio.loading")}</span></div>
        : <pre className="studio-code" dir="ltr" tabIndex={0} aria-label={path}>{text || " "}</pre>)}
    </li>
  );
}
