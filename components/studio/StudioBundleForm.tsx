import { useId, useRef, useState } from "react";
import { useI18n } from "@/hooks/useI18n";
import { TrashIcon } from "../SidebarIcons";
import { bundleOrder, bundleStateOf } from "./bundle-form";
import { draftName, type KeepDraft, type KeepWords, type Missing } from "./keep-form";
import { MISSING, Naming, PutFooter } from "./StudioKeepForm";
import type { OpenedResource } from "./StudioPanel";
import { BackRow, ErrorText, Scroller } from "./StudioParts";
import { ChosenTogether, SelectionNotices } from "./StudioSelection";
import type { BundleOrder, ClientError } from "./studio-client";
import type { useBundle } from "./useBundle";

// One page before several resources go into the library as one (M6-ADR-0078):
// what it is called, its parts in the versions that go together, and at the end
// the version beside the button that publishes it, as for files.

export function StudioBundleForm({ draft, bundle, isShown, error: refused, onChange, onBack, onDiscard, onPublish, onOpen, onFocus, onOpenSettings }: {
  draft: KeepDraft; bundle: NonNullable<ReturnType<typeof useBundle>>; isShown: boolean; /** Why the last try to publish it did not work. */ error: ClientError | null;
  onChange: (draft: KeepDraft) => void; onBack: () => void; onDiscard: () => void; onPublish: (draft: KeepDraft, order: BundleOrder) => void;
  onOpen: (resource: OpenedResource) => void; onFocus: (name: string) => void; onOpenSettings: () => void;
}) {
  const { t } = useI18n();
  const id = useId();
  const root = useRef<HTMLDivElement>(null);
  const [wasTried, setTried] = useState(false);
  const { trial, isPending, canAdd } = bundle;
  const state = trial && bundleStateOf(trial, draft);
  const last = trial?.bundle.last ?? null;
  const isBusy = draft.sent !== null;
  const say = (words: Partial<KeepWords>) => onChange({ ...draft, said: { ...draft.said, ...words } });
  const needs = (name: Missing) => wasTried && state?.missing.includes(name) === true;
  const wrong = (name: Missing) => needs(name) && <p id={`${id}-${name}`} role="alert" className="studio-error">{t(MISSING[name], { version: last?.words.version ?? "" })}</p>;
  const field = (name: Missing) => ({ "data-put": name, "aria-invalid": needs(name) || undefined, "aria-describedby": needs(name) ? `${id}-${name}` : undefined });
  const publish = () => {
    if (!trial || !state || !canAdd || state.isSame) return;
    if (state.missing.length === 0) return onPublish(draft, bundleOrder(draft, trial, state));
    setTried(true);
    const [first] = state.missing;
    requestAnimationFrame(() => root.current?.querySelector<HTMLElement>(`[data-put=${JSON.stringify(first === "higher" ? "version" : first)}]`)?.focus());
  };

  return (
    <div className="studio-fill" ref={root} hidden={!isShown}>
      <Scroller isShown={isShown}>
        <BackRow title={draftName(draft) || t("studio.kind.bundle")} onBack={onBack}>
          <button type="button" className="studio-icon-button studio-back-end" title={t("studio.put.discard")} aria-label={t("studio.put.discard")} aria-disabled={isBusy} onClick={() => { if (!isBusy) onDiscard(); }}><TrashIcon size={14} /></button>
        </BackRow>
        <SelectionNotices selection={bundle} onOpenSettings={onOpenSettings} />
        <div className="studio-form" inert={isBusy}>
          <Naming id={id} name={state?.words.name ?? draft.said.name ?? draft.name} description={state?.words.description ?? draft.said.description ?? ""} field={field} wrong={wrong} onSay={say} />
          <ChosenTogether selection={bundle} changes={state ?? undefined} onOpen={onOpen} onFocus={onFocus}><h4 className="studio-bundle-head">{t("studio.bundle.parts")}</h4></ChosenTogether>
        </div>
      </Scroller>
      <PutFooter
        status={refused ? <span className="studio-error"><ErrorText error={refused} /></span> : isBusy ? t("studio.goesOn") : state?.isSame ? t("studio.put.same", { version: last!.words.version }) : wrong("version") || wrong("higher") || null}
        version={state?.words.version ?? draft.said.version ?? ""} last={last?.words.version ?? null} isSame={state?.isSame === true} isBusy={isBusy} isWaiting={isPending} canPublish={canAdd} field={field(needs("higher") ? "higher" : "version")}
        onVersion={(version) => say({ version })} onPublish={publish}
      />
    </div>
  );
}
