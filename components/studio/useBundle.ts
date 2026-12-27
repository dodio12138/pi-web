import { useCallback, useMemo } from "react";
import { askedParts, bundleOf, changePart, togglePart } from "./bundle-form";
import type { KeepDraft } from "./keep-form";
import { NOTHING_CHOSEN } from "./selection";
import { studioApi, type BundleAnswer } from "./studio-client";
import { useTrial, type SelectionState } from "./useSelection";

const NO_FOLDERS: ReadonlyMap<string, string> = new Map();

/** The parts of a bundle that is being made, as a choice like that for the project. Null while none is. */
export function useBundle(cwd: string, draft: KeepDraft | null, isShown: boolean, onChange: (draft: KeepDraft) => void): (SelectionState & { trial: BundleAnswer | null }) | null {
  const parts = draft?.parts ?? null;
  const chosen = useMemo(() => (parts ? new Map(parts) : NOTHING_CHOSEN), [parts]);
  const isSent = draft !== null && draft.sent !== null;
  const selected = draft && parts ? askedParts(draft) : [];
  const bundle = draft && bundleOf(draft);
  const id = selected.length === 0 ? null : JSON.stringify([bundle, selected]);
  const { trial, isPending, error, retry } = useTrial(id, isShown && !isSent, (signal) => studioApi.tryBundle({ cwd, bundle, selected }, signal));
  const write = useCallback((next: (draft: KeepDraft) => KeepDraft) => { if (draft && !draft.sent) onChange(next(draft)); }, [draft, onChange]);
  if (!draft || !parts) return null;
  return {
    chosen, folders: NO_FOLDERS, trial, isPending, error, retry, isAdding: isSent, addFailure: null, hasChanged: false, canAdd: trial !== null && !isPending && !isSent && trial.digest !== null,
    toggle: (key, resource) => write((before) => togglePart(before, key, resource)), change: (key, change) => write((before) => changePart(before, key, change)), clear: () => {}, add: async () => false,
  };
}
