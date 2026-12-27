import { useEffect, useRef, useState } from "react";
import { useI18n } from "@/hooks/useI18n";
import { ConfigButton } from "../SettingsUi";
import { CheckIcon, ChevronIcon, SpinnerIcon } from "../SidebarIcons";
import { Busy, ErrorText, Notice, Scroller, StateMessage } from "./StudioParts";
import { askStudio } from "./studio-ask";
import { asClientError, projectsApi, type ClientError, type NamedProject, type ProjectCount } from "./studio-client";
import { countedNow, inOrder, refreshProjects, useListedProjects } from "./studio-projects";
import { momentText, toneOf } from "./task-view";

// The projects of the Studio (M5-ADR-0075): the head of the tab names the open
// one, and opens the list of all of them in the place of the views.

export function ProjectSwitch({ name, hasNews, isOpen, onToggle }: { /** Null when the open folder is none. */ name: string | null; hasNews: boolean; isOpen: boolean; onToggle: () => void }) {
  const { t } = useI18n();
  const label = [name === null ? t("studio.projects") : `${t("studio.projects")}: ${name}`, ...(hasNews ? [t("studio.projects.news")] : [])].join(". ");
  return (
    <button type="button" className="studio-row-main studio-switch" data-studio-focus="projects" aria-expanded={isOpen} aria-label={label} title={hasNews ? t("studio.projects.news") : t("studio.projects")} onClick={onToggle}>
      <span className="studio-name" dir="auto">{name ?? t("studio.projects")}</span>
      <ChevronIcon size={12} className="studio-chevron" />
      {hasNews && <span className="studio-news" aria-hidden="true" />}
    </button>
  );
}

/** Goes to the folder of a project by Pi Web's own ways. */
export type OpenProject = (cwd: string) => Promise<void>;

/** To another project, and to what is asked for there. */
async function goToProject(id: string, place: { task: string | null } | { head: true }, onOpenProject: OpenProject): Promise<void> {
  const { cwd } = await projectsApi.open(id);
  await onOpenProject(cwd);
  // After the frame in which a new chat takes the caret.
  requestAnimationFrame(() => askStudio({ cwd, ...place }));
}

/** In a work tree the project has no tasks: they are in the folder where it is registered. */
export function TasksElsewhere({ project, error, onOpenProject }: { project: string; error: ClientError; onOpenProject: OpenProject }) {
  const { t } = useI18n();
  const [isBusy, setBusy] = useState(false);
  const [failure, setFailure] = useState<ClientError | null>(null);
  const go = () => {
    if (isBusy) return;
    setBusy(true);
    setFailure(null);
    goToProject(project, { task: null }, onOpenProject).catch((cause: unknown) => setFailure(asClientError(cause))).finally(() => setBusy(false));
  };
  return <StateMessage action={<><ConfigButton variant="primary" aria-disabled={isBusy} aria-busy={isBusy || undefined} onClick={go}>{t("studio.context.note.open")}</ConfigButton>{failure && <p role="alert" className="studio-error"><ErrorText error={failure} /></p>}</>}><ErrorText error={error} /></StateMessage>;
}

export function StudioProjects({ here, isHome, cwd, isShown, onOpenProject, onClose, onFocus }: {
  /** The open project. `isHome`: from this very folder its tasks can be reached. */
  here: string | null; isHome: boolean; cwd: string | null; isShown: boolean; onOpenProject: OpenProject; onClose: () => void; onFocus: (name: string) => void;
}) {
  const { t, locale } = useI18n();
  const { projects, error } = useListedProjects();
  const [named, setNamed] = useState<NamedProject[] | null>(null);
  const [failure, setFailure] = useState<ClientError | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  // Put in order once: a row must not move away under the finger.
  const start = useRef({ locale, onFocus });
  useEffect(() => {
    let isOver = false;
    Promise.all([projectsApi.list(), refreshProjects()]).then(([found]) => {
      if (isOver) return;
      const ordered = inOrder(found, countedNow().projects, start.current.locale);
      setNamed(ordered);
      if (ordered[0]) start.current.onFocus(`project:${ordered[0].id}`);
    }, (cause: unknown) => { if (!isOver) setFailure(asClientError(cause)); });
    return () => { isOver = true; };
  }, []);

  const counts = new Map(projects?.map((one) => [one.id, one]));
  const go = async ({ id }: NamedProject) => {
    if (busy) return;
    const count = counts.get(id);
    // Whatever waits is where one arrives: the one task, or the list with several.
    const place = count?.waiting?.length ? { task: count.only?.id ?? null } : { head: true as const };
    if (id === here && isHome && cwd) {
      onClose();
      askStudio({ cwd, ...place });
      return;
    }
    setBusy(id);
    setFailure(null);
    try {
      await goToProject(id, place, onOpenProject);
      onClose();
    } catch (cause) {
      setFailure(asClientError(cause));
      setBusy(null);
    }
  };

  const wrong = failure ?? error;
  return (
    <Scroller isShown={isShown}>
      {wrong && <Notice tone="error"><ErrorText error={wrong} /></Notice>}
      {named ? <ul className="studio-list" aria-label={t("studio.projects")}>{named.map((one) => <ProjectRow key={one.id} project={one} count={counts.get(one.id)} isHere={one.id === here} isBusy={one.id === busy} onGo={() => void go(one)} />)}</ul> : !failure && <Busy label={t("studio.loading")} />}
    </Scroller>
  );
}

export function ProjectRow({ project: { id, name, state }, count, isHere, isBusy, onGo }: { project: NamedProject; count: ProjectCount | undefined; isHere: boolean; isBusy: boolean; onGo: () => void }) {
  const { t } = useI18n();
  const only = count?.only ?? null;
  const waits = count?.waiting?.length ?? 0;
  const atWork = count?.atWork ?? 0;
  const isGone = state === "gone";
  const about = isGone ? t("studio.projects.gone") : state === "unreadable" || count?.waiting === null ? t("studio.projects.unreadable") : state === "new" ? t("studio.projects.new") : null;
  return (
    <li>
      <button type="button" className={`studio-row-main studio-task is-${only ? toneOf(only) : "quiet"}`} data-studio-focus={`project:${id}`} aria-current={isHere || undefined} aria-disabled={isGone || undefined} aria-busy={isBusy || undefined} onClick={isGone ? undefined : onGo}>
        <span className="studio-here">{isBusy ? <SpinnerIcon size={15} /> : isHere && <CheckIcon size={15} />}</span>
        <span className="studio-row-text">
          <span className="studio-name" dir="auto">{name}</span>
          {(only || about) && <span className="studio-meta">{only && <bdi>{momentText(only, t)}</bdi>}{about && <span className="studio-dim">{about}</span>}</span>}
        </span>
        {atWork > 0 && <span className="studio-at-work"><span aria-hidden="true"><SpinnerIcon size={12} />{atWork}</span><span className="sr-only">{t("studio.projects.atWork", { count: atWork })}</span></span>}
        {waits > 0 && <span className="studio-count is-loud"><span aria-hidden="true">{waits}</span><span className="sr-only">{t("studio.projects.waiting", { count: waits })}</span></span>}
      </button>
    </li>
  );
}
