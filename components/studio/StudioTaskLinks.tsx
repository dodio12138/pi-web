import { useState, type MouseEvent } from "react";
import { useI18n } from "@/hooks/useI18n";
import { useIsMobile } from "@/hooks/useIsMobile";
import { isPlainActivation, sessionDeepLink } from "@/lib/session-links";
import { ConfigButton } from "../SettingsUi";
import { CloseIcon, PlusIcon } from "../SidebarIcons";
import { SidebarMenu, type SidebarMenuAnchor } from "../SidebarMenu";
import { Icon } from "./StudioParts";
import { MomentIcon } from "./StudioTaskParts";
import type { Passage, TaskContent, TaskDetail, TaskRow } from "./studio-client";
import { groupsOf, momentText } from "./task-view";

// What a task is connected with (M5-ADR-0074): the chats in which Pi worked on
// it, the passage that it was written from, and the tasks that come first. The
// first two do not look alike: one is what was done, the other is why.

/** Shows a chat of this page, at an entry if there is one. False when the page does not have it in its list. */
export type OpenChat = (session: string, entry: string | null) => boolean;

/** Shows a release of the library. */
export type OpenResource = (resource: string, version: string) => void;

/** A link to a chat, so that it can also be opened in another tab. */
function ChatLink({ session, entry = null, onOpen, children }: { session: string; entry?: string | null; onOpen: OpenChat; children: string }) {
  return <a className="studio-link" href={sessionDeepLink(session)} onClick={(event) => { if (isPlainActivation(event) && onOpen(session, entry)) event.preventDefault(); }}><bdi>{children}</bdi></a>;
}

/** The chat of each attempt. The one that is just beginning is not there yet, and that is no loss to speak of. */
export function RunChats({ detail: { chats, gone = [] }, row, onOpen }: { detail: Pick<TaskDetail, "chats" | "gone">; row: TaskRow; onOpen: OpenChat }) {
  const { t } = useI18n();
  const isGone = (session: string) => gone.includes(session);
  const shown = chats.filter(({ attempt, session }) => !(isGone(session) && isBeginning(row, attempt)));
  if (shown.length === 0) return null;
  const only = shown.length === 1;
  return (
    <nav className="studio-chats" aria-label={t("studio.task.chat")}>
      <Icon size={14}><rect x="4" y="8" width="16" height="12" rx="3" /><path d="M12 8V4M9 13v2M15 13v2" /></Icon>
      {!only && <span>{t("studio.task.chat")}</span>}
      {shown.map(({ attempt, number, session }) => {
        const name = only ? t("studio.task.chat") : t("studio.task.nth", { number });
        return isGone(session) ? <span key={attempt} className="studio-dim"><bdi>{t("studio.task.chatGone", { name })}</bdi></span> : <ChatLink key={attempt} session={session} onOpen={onOpen}>{name}</ChatLink>;
      })}
    </nav>
  );
}
const isBeginning = ({ moment, attempt }: TaskRow, id: string) => attempt?.id === id && attempt.end === null && ["working", "asking"].includes(moment);
/** Pi writes the file of a chat with its first message, so for a moment there is none. */
export const lacksChat = (row: TaskRow, { chats, gone = [] }: Pick<TaskDetail, "chats" | "gone">): boolean =>
  row.attempt !== null && isBeginning(row, row.attempt.id) && !chats.some(({ attempt, session }) => attempt === row.attempt!.id && !gone.includes(session));

export function FromPassage({ origin: { session, entry }, isGone, onOpen }: { origin: Passage; isGone: boolean; onOpen: OpenChat }) {
  const { t } = useI18n();
  return isGone ? <span className="studio-dim">{t("studio.task.chatGone", { name: t("studio.task.passage") })}</span> : <ChatLink session={session} entry={entry} onOpen={onOpen}>{t("studio.task.passage")}</ChatLink>;
}

/** The workflow that a draft was made from, as it was called then. */
export function FromWorkflow({ source: { resource, version, name }, onOpen }: { source: NonNullable<TaskDetail["source"]>; onOpen: OpenResource }) {
  return <button type="button" className="studio-link" onClick={() => onOpen(resource, version)}><bdi>{name}</bdi>&nbsp;<span dir="ltr">{version}</span></button>;
}

type Dependencies = TaskContent["dependencies"];
const idsOf = (dependencies: Dependencies) => [...new Set(dependencies.map(({ taskId }) => taskId as string))];

/** The tasks that come first, each with how it stands. With `onGo` they lead there, with `onRemove` they can be taken out. */
export function FirstTasks({ dependencies, rows, onGo, onRemove }: { dependencies: Dependencies; rows: readonly TaskRow[]; onGo?: (task: string) => void; onRemove?: (task: string) => void }) {
  const { t } = useI18n();
  return (
    <ul className="studio-first">
      {idsOf(dependencies).map((id) => {
        const row = rows.find((one) => one.id === id);
        const title = row?.title ?? t("studio.task.deleted");
        return (
          <li key={id}>
            {row ? <MomentIcon moment={row.moment} size={14} /> : <MomentIcon moment="givenUp" size={14} />}
            <span className="studio-first-text">
              {row && onGo ? <button type="button" className="studio-link" dir="auto" onClick={() => onGo(id)}>{title}</button> : <span dir="auto">{title}</span>}
              {row && <span className="studio-dim"><bdi>{momentText(row, t)}</bdi></span>}
            </span>
            {onRemove && <button type="button" className="studio-icon-button" title={t("studio.remove")} aria-label={`${t("studio.remove")}: ${title}`} onClick={() => onRemove(id)}><CloseIcon size={12} /></button>}
          </li>
        );
      })}
    </ul>
  );
}

/** Chooses one more. Nothing when there is no other task to choose. */
export function AddFirst({ task, dependencies, rows, onAdd }: { task: string; dependencies: Dependencies; rows: readonly TaskRow[]; onAdd: (task: string) => void }) {
  const { t } = useI18n();
  const isMobile = useIsMobile();
  const [menu, setMenu] = useState<{ anchor: SidebarMenuAnchor; opener: HTMLElement } | null>(null);
  const known = new Set([task, ...idsOf(dependencies)]);
  // One that was given up never comes.
  const { open, over } = groupsOf(rows.filter(({ id, moment }) => !known.has(id) && moment !== "givenUp"));
  const choice = [...open.flat(), ...over];
  if (choice.length === 0) return null;
  const openMenu = (event: MouseEvent<HTMLButtonElement>) => setMenu({ anchor: { kind: "rect", rect: event.currentTarget.getBoundingClientRect(), align: "start" }, opener: event.currentTarget });
  return (
    <div className="studio-note-line">
      <ConfigButton size="small" variant="ghost" data-studio-focus="add-first" aria-haspopup="menu" aria-expanded={menu !== null} onClick={openMenu}><PlusIcon />{t("studio.task.addFirst")}</ConfigButton>
      <SidebarMenu
        open={menu !== null} anchor={menu?.anchor ?? null} sheet={isMobile} ariaLabel={t("studio.task.addFirst")} title={t("studio.task.addFirst")} cancelLabel={t("sidebar.cancel")} onClose={() => setMenu(null)} returnFocusTo={menu?.opener ?? null} width={280}
        items={choice.map((row) => ({ type: "item" as const, id: row.id, label: row.title, title: row.title, icon: <MomentIcon moment={row.moment} size={13} />, onSelect: () => onAdd(row.id) }))}
      />
    </div>
  );
}
