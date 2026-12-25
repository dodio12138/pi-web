import { useCallback, useEffect, useRef, useState } from "react";
import { asClientError, studioApi, StudioCallError, type ClientError, type ReadyProject, type StudioPreview, type StudioProject } from "./studio-client";

export const isReady = (project: StudioProject | null): project is ReadyProject => project?.state === "ready" || project?.state === "elsewhere";

export interface StudioProjectState {
  project: StudioProject | null;
  /** The project could not be read just now. What was read before is still there. */
  error: ClientError | null;
  /** What applying would do now; with a failure also what stands in the way. Null while that is not known, or nothing asks for it. */
  preview: StudioPreview | null;
  previewError: ClientError | null;
}
const NOTHING: StudioProjectState = { project: null, error: null, preview: null, previewError: null };

/**
 * One project folder, and what waits to be applied there. Whether anything
 * waits is only known from a preview (a file can be gone, or a binding), so
 * each reading asks for one. The caller gives each folder a component of its
 * own, so an answer for the folder before has nowhere to go.
 */
export function useStudioProject(cwd: string | null, { active, isApplying }: { active: boolean; isApplying: boolean }) {
  const [state, setState] = useState(NOTHING);
  const [isLoading, setLoading] = useState(true);
  const latest = useRef(0);

  /** Ends when the project was read. What waits there is known later. */
  const reload = useCallback(async () => {
    if (!cwd) return;
    const turn = ++latest.current;
    const show = (change: (before: StudioProjectState) => StudioProjectState, isLast = true) => {
      if (turn !== latest.current) return;
      setState(change);
      if (isLast) setLoading(false);
    };
    setLoading(true);
    let project: StudioProject;
    try {
      project = await studioApi.project(cwd);
    } catch (cause) {
      show((before) => ({ ...before, error: asClientError(cause) }));
      return;
    }
    if (!isReady(project) || project.isInterrupted || (project.bindings.length === 0 && !project.hasLock)) {
      show(() => ({ ...NOTHING, project }));
      return;
    }
    show((before) => ({ ...before, project, error: null }), false);
    void studioApi.preview({ cwd, mode: "install" }).then(
      (preview) => show(() => ({ project, error: null, preview, previewError: null })),
      (cause: unknown) => {
        const body = cause instanceof StudioCallError ? cause.body as Partial<StudioPreview> | null : null;
        show(() => ({ project, error: null, preview: body?.result ? body as StudioPreview : null, previewError: asClientError(cause) }));
      },
    );
  }, [cwd]);

  // On opening, on coming back to the tab or the window, and when an apply has ended. Not while one
  // runs: the project is between two states then, and says so as an interrupted change.
  useEffect(() => {
    if (!active || isApplying) return;
    void reload();
    const onReturn = () => { if (document.visibilityState === "visible") void reload(); };
    window.addEventListener("focus", onReturn);
    document.addEventListener("visibilitychange", onReturn);
    return () => {
      window.removeEventListener("focus", onReturn);
      document.removeEventListener("visibilitychange", onReturn);
    };
  }, [active, isApplying, reload]);

  return { ...state, isLoading: isLoading && cwd !== null, reload };
}
