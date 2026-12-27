import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { useI18n } from "@/hooks/useI18n";
import { ConfigButton } from "../SettingsUi";
import { CloseIcon, FolderIcon, PlusIcon, RestoreIcon, TerminalIcon } from "../SidebarIcons";
import { BackRow, ErrorText, Notice, Scroller, useTextDirection } from "./StudioParts";
import { Disclosure, EyeMark, OrderButton, type Orders } from "./StudioTaskParts";
import { AddFirst, FirstTasks } from "./StudioTaskLinks";
import { TaskWords } from "./StudioTaskWords";
import type { TaskContent, TaskDetail, TaskRow } from "./studio-client";
import { addCheck, circleIn, contentOf, isComplete, isDirty, numberOf, titleOf, withFirst, withLine, withoutFirst, type CheckRow, type FormProblem, type TaskDraft, type TaskForm } from "./task-form";
import { amountsText } from "./task-view";

// Writing down a task: what shall be done, where, and how that is known. The
// limits have good values already, and show them without being opened.

const isComposing = (event: KeyboardEvent) => event.nativeEvent.isComposing || event.keyCode === 229;

export function StudioTaskForm({ draft, rows, theirs, orders, isShown, onChange, onBack, onDiscard, onKeepMine, onSave, onFocus }: {
  draft: TaskDraft;
  /** The project's tasks. */
  rows: readonly TaskRow[];
  /** What the task says by now, when that is not what this began from. */
  theirs: Pick<TaskDetail, "words" | "commands"> | null;
  orders: Orders;
  isShown: boolean;
  onChange: (form: TaskForm) => void;
  onBack: () => void;
  onDiscard: () => void;
  onKeepMine: () => void;
  onSave: (content: TaskContent, begin: boolean) => void;
  onFocus: (name: string) => void;
}) {
  const { t, locale } = useI18n();
  const dir = useTextDirection();
  const { form } = draft;
  const id = useId();
  const said = contentOf(form);
  const root = useRef<HTMLDivElement>(null);
  /** What is wrong is said once the person wants to save, and goes as soon as it is right. */
  const [wasTried, setTried] = useState(false);
  const problems = wasTried ? said.problems : [];
  const has = (field: FormProblem["field"], of?: string) => problems.some((problem) => problem.field === field && (of === undefined || ("id" in problem && problem.id === of)));
  const change = (next: Partial<TaskForm>) => onChange({ ...form, ...next });
  const changeCheck = (row: CheckRow) => change({ checks: form.checks.map((one) => (one.id === row.id ? row : one)) });

  const [added, setAdded] = useState<string | null>(null);
  useEffect(() => {
    if (added === null) return;
    root.current?.querySelector<HTMLElement>(`[data-check=${JSON.stringify(added)}]`)?.focus();
    setAdded(null);
  }, [added]);
  const add = (kind: "command" | "manual") => {
    const checks = addCheck(form.checks, kind);
    change({ checks });
    setAdded(checks.at(-1)!.id);
  };
  const save = (begin: boolean) => {
    if (said.problems.length === 0) return onSave(said.content, begin);
    setTried(true);
    const [{ field, ...more }] = said.problems;
    const name = field === "check" && "id" in more ? `[data-check=${JSON.stringify(more.id)}]` : `[data-field=${JSON.stringify(field)}]`;
    requestAnimationFrame(() => root.current?.querySelector<HTMLElement>(name)?.focus());
  };
  const { dependencies } = form.rest;
  const others = rows.some(({ id: one }) => one !== draft.id);
  // What waits for another task cannot begin, so nothing here says that it can.
  const canBegin = isComplete(said) && dependencies.every(({ taskId }) => rows.find(({ id: one }) => one === taskId)?.moment === "accepted" && !rows.find(({ id: one }) => one === draft.id)?.waitsFor.some(({ id: one }) => one === taskId));
  const circle = orders.error && circleIn(orders.error, dependencies);
  const limits = [numberOf(form.limits.attempts), numberOf(form.limits.minutes), numberOf(form.limits.tokens)];
  const isLimitWrong = has("attempts") || has("minutes") || has("tokens");
  const wrong = (text: string, of: string) => <p id={of} role="alert" className="studio-error">{text}</p>;

  return (
    <div className="studio-fill" ref={root} hidden={!isShown}>
      <Scroller isShown={isShown}>
        <BackRow title={form.title ?? (titleOf(form.objective) || t("studio.task.new"))} onBack={onBack}>
          {isDirty(draft) && draft.base !== null && <button type="button" className="studio-icon-button studio-back-end" title={t("studio.context.note.discard")} aria-label={t("studio.context.note.discard")} onClick={onDiscard}><RestoreIcon size={14} /></button>}
        </BackRow>
        {theirs && (
          <Notice tone="warning">
            <p>{t("studio.task.changedElsewhere")}</p>
            <TaskWords content={theirs.words} commands={theirs.commands} />
            <div className="studio-note-line">
              <ConfigButton size="small" onClick={onKeepMine}>{t("studio.keep")}</ConfigButton>
              <ConfigButton size="small" onClick={onDiscard}>{t("studio.task.takeTheirs")}</ConfigButton>
            </div>
          </Notice>
        )}
        {/* What is typed now would not be a part of what is being saved. */}
        <div className="studio-form" inert={orders.busy !== null}>
          {form.title !== null && (
            <Field label={t("studio.task.title")} htmlFor={`${id}-title`}><input id={`${id}-title`} className="studio-input is-wide" dir="auto" maxLength={256} value={form.title} onChange={(event) => change({ title: event.target.value })} /></Field>
          )}
          <Field label={t("studio.task.what")} htmlFor={`${id}-what`}>
            <textarea id={`${id}-what`} data-field="objective" data-studio-focus="write" className="studio-input is-wide is-tall" dir="auto" rows={4} value={form.objective} aria-invalid={has("objective") || undefined} aria-describedby={has("objective") ? `${id}-what-wrong` : undefined} onChange={(event) => change({ objective: event.target.value })} />
            {has("objective") && wrong(t("studio.task.whatWrong"), `${id}-what-wrong`)}
          </Field>
          <Field label={t("studio.task.where")}>
            <div role="group" aria-label={t("studio.task.where")} className="studio-choices is-start">
              <button type="button" aria-pressed={form.scope === null} onClick={() => change({ scope: null })}>{t("studio.task.whole")}</button>
              <button type="button" aria-pressed={form.scope !== null} onClick={() => { if (form.scope === null) change({ scope: "" }); }}>{t("studio.task.some")}</button>
            </div>
            {form.scope !== null && <textarea data-field="scope" className="studio-input is-wide is-mono" dir="ltr" rows={2} spellCheck={false} autoCapitalize="off" autoCorrect="off" value={form.scope} placeholder={"src/\nREADME.md"} aria-label={t("studio.task.paths")} aria-invalid={has("scope") || undefined} aria-describedby={has("scope") ? `${id}-scope-wrong` : undefined} onChange={(event) => change({ scope: event.target.value })} />}
            {has("scope") && wrong(t("studio.task.pathWrong"), `${id}-scope-wrong`)}
          </Field>
          <Field label={t("studio.task.how")}>
            {form.checks.length > 0 && (
              <ul className="studio-check-rows">
                {form.checks.map((row) => (
                  <CheckField key={row.id} row={row} problem={has("check", row.id) ? wrong(t("studio.task.noShell"), `${id}-${row.id}-wrong`) : null} problemId={`${id}-${row.id}-wrong`} onChange={changeCheck} onRemove={() => change({ checks: form.checks.filter((one) => one.id !== row.id) })} />
                ))}
              </ul>
            )}
            <div className="studio-note-line">
              <ConfigButton size="small" variant="ghost" onClick={() => add("command")}><PlusIcon />{t("studio.task.addCommand")}</ConfigButton>
              <ConfigButton size="small" variant="ghost" onClick={() => add("manual")}><PlusIcon />{t("studio.task.addLook")}</ConfigButton>
            </div>
          </Field>
          {(others || dependencies.length > 0) && (
            <Field label={t("studio.task.first")}>
              {dependencies.length > 0 && <FirstTasks dependencies={dependencies} rows={rows} onRemove={(one) => { onChange(withoutFirst(form, one)); onFocus("add-first"); }} />}
              <AddFirst task={draft.id} dependencies={dependencies} rows={rows} onAdd={(one) => onChange(withFirst(form, one))} />
            </Field>
          )}
          <Disclosure key={isLimitWrong ? "wrong" : "right"} defaultOpen={isLimitWrong} label={t("studio.task.limits")} note={<bdi>{limits.every((one) => one !== null) ? amountsText({ attempts: limits[0]!, minutes: limits[1]!, tokens: limits[2]! }, t, locale) : t("studio.task.numberWrong")}</bdi>}>
            <div className="studio-limits">
              {(["attempts", "minutes", "tokens"] as const).map((field) => (
                <label key={field}><span>{t(`studio.task.${field}`)}</span>
                  <input data-field={field} className="studio-input" inputMode="numeric" dir="ltr" value={form.limits[field]} aria-invalid={has(field) || undefined} onChange={(event) => change({ limits: { ...form.limits, [field]: event.target.value } })} />
                </label>
              ))}
            </div>
            {isLimitWrong && wrong(t("studio.task.numberWrong"), `${id}-limits-wrong`)}
          </Disclosure>
        </div>
      </Scroller>
      <footer className="studio-footer">
        <div className="studio-width">
          <div className="studio-footer-status" role="status" dir={dir}>{orders.error && !theirs ? <span className="studio-error">{circle ? t("studio.task.circle", { title: rows.find(({ id: one }) => one === circle)?.title ?? "?" }) : <ErrorText error={orders.error} />}</span> : null}</div>
          <div className="studio-footer-buttons">
            <OrderButton orders={orders} name="save" isDisabled={theirs !== null} variant={canBegin ? "secondary" : "primary"} onPress={() => save(false)}>{t("studio.save")}</OrderButton>
            {canBegin && <OrderButton orders={orders} name="saveAndBegin" isDisabled={theirs !== null} variant="primary" onPress={() => save(true)}>{t("studio.task.begin")}</OrderButton>}
          </div>
        </div>
      </footer>
    </div>
  );
}

function Field({ label, htmlFor, children }: { label: string; htmlFor?: string; children: ReactNode }) {
  return <section className="studio-field">{htmlFor ? <label htmlFor={htmlFor}>{label}</label> : <h4>{label}</h4>}{children}</section>;
}

function CheckField({ row, problem, problemId, onChange, onRemove }: { row: CheckRow; problem: ReactNode; problemId: string; onChange: (row: CheckRow) => void; onRemove: () => void }) {
  const { t } = useI18n();
  const [isInFolder, setInFolder] = useState(row.kind === "command" && row.directory !== "");
  const name = row.kind === "command" ? row.line : row.kind === "manual" ? row.text : row.path;
  return (
    <li>
      <div className="studio-check-row">
        <span className="studio-kind">{row.kind === "command" ? <TerminalIcon size={14} /> : <EyeMark />}</span>
        {row.kind === "file" ? <span className="studio-path" dir="ltr" title={t("studio.task.fileThere")}>{row.path}</span> : (
          <textarea
            data-check={row.id} rows={1} className={`studio-input is-wide${row.kind === "command" ? " is-mono" : ""}`} dir={row.kind === "command" ? "ltr" : "auto"} spellCheck={row.kind === "manual"} autoCapitalize={row.kind === "command" ? "off" : undefined} autoCorrect={row.kind === "command" ? "off" : undefined}
            value={name} placeholder={row.kind === "command" ? "npm test" : t("studio.task.look")} aria-label={t(row.kind === "command" ? "studio.task.command" : "studio.task.look")} aria-invalid={problem ? true : undefined} aria-describedby={problem ? problemId : undefined}
            onChange={(event) => onChange(row.kind === "command" ? withLine(row, event.target.value) : { ...row, text: event.target.value })}
            // One line each: a line break would become a part of the command.
            onKeyDown={(event) => { if (event.key === "Enter" && !isComposing(event)) event.preventDefault(); }}
          />
        )}
        {row.kind === "command" && <button type="button" className="studio-icon-button" aria-pressed={isInFolder} title={t("studio.task.inFolder")} aria-label={`${t("studio.task.inFolder")}: ${name}`} onClick={() => { if (isInFolder) onChange({ ...row, directory: "" }); setInFolder(!isInFolder); }}><FolderIcon size={14} /></button>}
        <button type="button" className="studio-icon-button" title={t("studio.remove")} aria-label={`${t("studio.remove")}: ${name}`} onClick={onRemove}><CloseIcon size={12} /></button>
      </div>
      {row.kind === "command" && isInFolder && <input className="studio-input is-mono studio-check-folder" dir="ltr" spellCheck={false} autoCapitalize="off" autoCorrect="off" autoFocus={row.directory === ""} value={row.directory} placeholder="web" aria-label={`${t("studio.task.inFolder")}: ${name}`} onChange={(event) => onChange({ ...row, directory: event.target.value })} />}
      {problem}
    </li>
  );
}
