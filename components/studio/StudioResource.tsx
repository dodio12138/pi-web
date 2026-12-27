import { useCallback, useEffect, useMemo, useState } from "react";
import { useI18n } from "@/hooks/useI18n";
import { isAudioPath, isImagePath } from "@/lib/file-types";
import { ConfigButton } from "../SettingsUi";
import { formatBytes } from "../debug-panel-state";
import { SpinnerIcon } from "../SidebarIcons";
import { AddResource } from "./StudioLibrary";
import type { OpenedResource } from "./StudioPanel";
import { BackRow, Batches, Busy, ErrorText, Fold, KindIcon, kindLabel, StateMessage, WarningIcon } from "./StudioParts";
import { asClientError, studioApi, type BindingOverview, type ClientError, type StudioRelease } from "./studio-client";
import { keyOf, MAX_OPEN_FILES, MAX_SHOWN_BYTES, nameOf, treeOf, type TreeNode } from "./studio-view";

// One release: what it is for, what is in it, and what it asks of the project.

interface Props {
  cwd: string;
  resource: OpenedResource;
  names: ReadonlyMap<string, string>;
  /** What the project has of it. */
  binding: BindingOverview | undefined;
  onNewVersion: (key: string, release: StudioRelease) => void;
  onBack: () => void;
  onChanged: () => Promise<void>;
  onLearn: (names: Iterable<readonly [string, string]>) => void;
  onAnnounce: (text: string) => void;
}

export function StudioResource({ cwd, resource: { key, version }, names, binding, onNewVersion, onBack, onChanged, onLearn, onAnnounce }: Props) {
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

  // A dependency is only an ID here. The list of all there is has the names.
  const isNameMissing = release?.manifest.dependencies.some(({ target }) => !names.has(keyOf(target))) === true;
  useEffect(() => {
    if (!isNameMissing) return;
    void studioApi.resources(cwd, "").then(({ resources }) => onLearn(resources.map((found) => [keyOf(found), found.name] as const)), () => {});
  }, [cwd, isNameMissing, onLearn]);

  const title = release?.manifest.metadata.name ?? nameOf(key, names);
  return (
    <>
      <BackRow title={title} onBack={onBack} />
      {error && <StateMessage action={<ConfigButton onClick={() => void load()}>{t("studio.retry")}</ConfigButton>}><ErrorText error={error} /></StateMessage>}
      {!release && !error && <Busy label={t("studio.loading")} />}
      {release && <Release cwd={cwd} resourceKey={key} release={release} names={names} binding={binding} onNewVersion={onNewVersion} onChanged={onChanged} onAnnounce={onAnnounce} />}
    </>
  );
}

function Release({ cwd, resourceKey, release, names, binding, onNewVersion, onChanged, onAnnounce }: Pick<Props, "cwd" | "names" | "binding" | "onNewVersion" | "onChanged" | "onAnnounce"> & { resourceKey: string; release: StudioRelease }) {
  const { t } = useI18n();
  const { manifest, tree } = release;
  const { kind, version, license, permissionsRequested, dependencies, metadata: { name, description }, identity: { slug } } = manifest;
  const nodes = useMemo(() => treeOf(tree), [tree]);
  const count = tree.entries.filter(({ type }) => type === "file").length;
  const needs = dependencies.filter(({ type }) => type !== "conflict");
  return (
    <div className="studio-release">
      <div className="studio-release-head">
        <span className="studio-meta"><KindIcon kind={kind} /><span aria-hidden="true">{t(kindLabel(kind))}</span><span dir="ltr">{version}</span></span>
        {["skill", "knowledge", "asset"].includes(kind) && <ConfigButton variant="ghost" className="studio-back-end" onClick={() => onNewVersion(resourceKey, release)}>{t("studio.put.newVersion")}</ConfigButton>}
        <AddResource cwd={cwd} resourceKey={resourceKey} name={name} kind={kind} slug={slug} isBound={binding !== undefined} onChanged={onChanged} onAnnounce={onAnnounce} />
      </div>
      {description && <p className="studio-text" dir="auto">{description}</p>}
      <section className="studio-section">
        <h4>{t("studio.files", { count })}</h4>
        <Tree cwd={cwd} resourceKey={resourceKey} version={version} nodes={nodes} isOpen={count <= MAX_OPEN_FILES} />
      </section>
      <section className="studio-section">
        <h4>{t("studio.license")}</h4>
        <p className="studio-text">{license.status === "unknown" ? <span className="studio-tag is-warning"><WarningIcon />{t("studio.licenseUnknown")}</span> : <span dir="auto">{license.expression ?? license.file ?? t("studio.licenseDeclared")}</span>}</p>
      </section>
      {permissionsRequested.length > 0 && (
        <section className="studio-section">
          <h4>{t("studio.asksFor")}</h4>
          <ul className="studio-changes">{permissionsRequested.map((permission) => <li key={permission}><code className="studio-inline-code" dir="ltr">{permission}</code></li>)}</ul>
        </section>
      )}
      {needs.length > 0 && (
        <section className="studio-section">
          <h4>{t("studio.needs")}</h4>
          <ul className="studio-changes">
            {needs.map(({ target, range, type }) => <li key={`${keyOf(target)} ${range} ${type}`}><span className="studio-name" dir="auto">{nameOf(keyOf(target), names)}</span><span className="studio-meta"><span dir="ltr">{range}</span>{type === "optional" && <span>{t("studio.optional")}</span>}</span></li>)}
          </ul>
        </section>
      )}
    </div>
  );
}

function Tree({ cwd, resourceKey, version, nodes, isOpen }: { cwd: string; resourceKey: string; version: string; nodes: readonly TreeNode[]; isOpen: boolean }) {
  return (
    <ul className="studio-files">
      <Batches items={nodes}>{(node) => (node.children ? (
        <Fold key={node.path} label={node.name} note={node.files} defaultOpen={isOpen}><Tree cwd={cwd} resourceKey={resourceKey} version={version} nodes={node.children} isOpen={isOpen} /></Fold>
      ) : <TreeFile key={node.path} cwd={cwd} resourceKey={resourceKey} version={version} node={node} />)}</Batches>
    </ul>
  );
}

/** A file that may be text opens where it stands; the others are names only. */
function TreeFile({ cwd, resourceKey, version, node: { name, path, sizeBytes = 0 } }: { cwd: string; resourceKey: string; version: string; node: TreeNode }) {
  const { t } = useI18n();
  const [isOpen, setOpen] = useState(false);
  const [text, setText] = useState<string | null>(null);
  const [error, setError] = useState<ClientError | null>(null);
  const size = <span className="studio-fold-note" dir="ltr">{formatBytes(sizeBytes)}</span>;
  if (sizeBytes > MAX_SHOWN_BYTES || isImagePath(path) || isAudioPath(path)) return <li className="studio-file"><span className="studio-path" dir="ltr">{name}</span>{size}</li>;

  const toggle = () => {
    setOpen(!isOpen);
    if (isOpen || text !== null) return;
    setError(null);
    studioApi.releaseFile(cwd, resourceKey, version, path).then(({ file }) => setText(file.text), (cause: unknown) => setError(asClientError(cause)));
  };
  return (
    <li>
      <button type="button" className="studio-file is-button" aria-expanded={isOpen} onClick={toggle}><span className="studio-path" dir="ltr">{name}</span>{size}</button>
      {isOpen && (error ? <p role="alert" className="studio-problem"><ErrorText error={error} /></p>
        : text === null ? <div className="studio-file" role="status"><SpinnerIcon className="sidebar-spin" /><span className="sr-only">{t("studio.loading")}</span></div>
        : <pre className="studio-code" dir="ltr" tabIndex={0} aria-label={path}>{text || " "}</pre>)}
    </li>
  );
}
