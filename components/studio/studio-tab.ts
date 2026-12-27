import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { refreshProjects } from "./studio-projects";
import { forgetTasks } from "./studio-watch";
import { studioApi, type StudioSettingsChange, type StudioSettingsView } from "./studio-client";

export { useNewElsewhere } from "./studio-projects";
export { useHasTasks, useWaitingTasks } from "./studio-watch";
export { askStudio } from "./studio-ask";

// Whether there is a Studio at all, for the top bar, the tab and the settings.
// This is the only part of the tab that a page with Studio off loads, and
// reading the settings is the only thing it asks.

export const STUDIO_TAB_ID = "studio:project";
const STUDIO_TAB_KEY = "pi-web:studio-tab";

let settings: StudioSettingsView | null = null;
const listeners = new Set<() => void>();
function publish(next: StudioSettingsView): StudioSettingsView {
  settings = next;
  for (const listener of listeners) listener();
  return next;
}
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export const readStudioSettings = () => studioApi.settings().then(publish);
export const changeStudioSettings = async (change: StudioSettingsChange) => {
  const before = settings?.studioRoot;
  const next = publish(await studioApi.changeSettings(change));
  // What waits in the projects of the Studio before is nothing to this one.
  if (before && next.studioRoot !== before) {
    forgetTasks();
    if (next.enabled) void refreshProjects();
  }
  return next;
};
/** Null until they were read, and when they cannot be. */
export const useStudioSettings = (): StudioSettingsView | null => useSyncExternalStore(subscribe, () => settings, () => null);

interface SavedTab { active?: boolean; panelOpen?: boolean }

/**
 * The tab in the right panel: open or not, and back after a reload, in front if
 * it was. `ready` is when the panel's own tabs were restored; before that they
 * would take the front again.
 */
export function useStudioTab({ ready, active, panelOpen, onRestore, onOff }: { ready: boolean; active: boolean; panelOpen: boolean; onRestore: (saved: SavedTab) => void; onOff: () => void }) {
  const isOn = useStudioSettings()?.enabled === true;
  const [isOpen, setOpen] = useState(false);
  const restoredRef = useRef(false);
  const handlers = useRef({ onRestore, onOff });
  useEffect(() => { handlers.current = { onRestore, onOff }; });

  // Without an answer the tab stays away; Settings says why.
  useEffect(() => { void readStudioSettings().catch(() => {}); }, []);

  useEffect(() => {
    if (!ready || !isOn || restoredRef.current) return;
    restoredRef.current = true;
    try {
      const saved = JSON.parse(window.sessionStorage.getItem(STUDIO_TAB_KEY) ?? "null") as SavedTab | null;
      if (!saved) return;
      setOpen(true);
      if (saved.active) handlers.current.onRestore(saved);
    } catch { /* storage is optional */ }
  }, [ready, isOn]);

  useEffect(() => {
    if (!restoredRef.current) return;
    try {
      if (isOpen) window.sessionStorage.setItem(STUDIO_TAB_KEY, JSON.stringify({ active, panelOpen }));
      else window.sessionStorage.removeItem(STUDIO_TAB_KEY);
    } catch { /* storage is optional */ }
    // Also when it was opened before the page had a folder.
  }, [isOpen, active, panelOpen, ready]);

  // Switched off while the tab is there.
  useEffect(() => {
    if (!isOn && isOpen) handlers.current.onOff();
  }, [isOn, isOpen]);

  return { isOn, isOpen: isOn && isOpen, setOpen: useCallback((open: boolean) => setOpen(open), []) };
}
