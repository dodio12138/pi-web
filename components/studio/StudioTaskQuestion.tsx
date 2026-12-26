import { useEffect, useRef, useState } from "react";
import { useI18n } from "@/hooks/useI18n";
import { formatRelativeTime } from "@/lib/i18n/format";
import { ConfigButton } from "../SettingsUi";
import { ErrorText } from "./StudioParts";
import { CommandText, Marks, OrderButton, type Orders } from "./StudioTaskParts";
import type { TaskQuestion } from "./studio-client";
import { keepWritten, writtenFor } from "./task-form";
import { timeText } from "./task-view";

/** So long nothing can be pressed: the finger may still be meant for the question that stood here before. */
const SETTLE_MS = 600;

/**
 * One command that Pi wants to run (M4-ADR-0056). The answers come after all of
 * it, and each is for just what is on the screen: another question is another
 * one of these, with a number of its own.
 */
export function StudioQuestion({ question, orders, cwd, onAnswered }: { question: TaskQuestion; orders: Orders; cwd: string; onAnswered: () => void }) {
  const { t, locale } = useI18n();
  const { id, digest, number, askedAt, text, directory, seconds, marks, mayRepeat } = question;
  const [isSettled, setSettled] = useState(false);
  const [note, setNote] = useState<string | null>(() => writtenFor<string>("note", cwd).get(id) ?? null);
  const field = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    const timer = setTimeout(() => setSettled(true), SETTLE_MS);
    return () => clearTimeout(timer);
  }, []);
  const write = (words: string | null) => {
    setNote(words);
    keepWritten("note", cwd, id, words || null);
  };
  const answer = async (given: "once" | "run" | "no") => {
    const words = given === "no" ? note?.trim() : undefined;
    if (!await orders.give(given, { action: "answer", question: id, digest, answer: given, ...(words ? { note: words } : {}) })) return;
    keepWritten("note", cwd, id, null);
    onAnswered();
  };
  return (
    <section className="studio-question" aria-label={t("studio.task.is.asking")}>
      <CommandText text={text} />
      <p className="studio-meta">
        <span>{t("studio.task.turn", { number })}</span>
        <span dir="ltr">{directory.lines[0] ? `${directory.lines.join("")}/` : t("studio.projectFolder")}</span>
        <span>{t("studio.task.upTo", { time: timeText(seconds / 60, locale) })}</span>
        <time dateTime={askedAt} title={new Date(askedAt).toLocaleString(locale)}>{formatRelativeTime(askedAt, locale)}</time>
        {text.unusual + directory.unusual > 0 && <strong>{t("studio.task.unusual", { count: text.unusual + directory.unusual })}</strong>}
      </p>
      <Marks marks={marks} />
      {note !== null && (
        <textarea
          ref={field} className="studio-input is-wide" dir="auto" rows={2} maxLength={2000} autoFocus value={note} readOnly={orders.busy !== null} placeholder={t("studio.task.denyNote")} aria-label={t("studio.task.denyNote")}
          onChange={(event) => write(event.target.value)}
          onKeyDown={(event) => { if (event.key !== "Escape" || event.nativeEvent.isComposing) return; event.preventDefault(); event.stopPropagation(); write(null); }}
        />
      )}
      {orders.error && <p role="alert" className="studio-error"><ErrorText error={orders.error} /></p>}
      <div className="studio-answers">
        {note === null ? <ConfigButton data-studio-focus="deny" aria-disabled={!isSettled} onClick={() => { if (isSettled) write(""); }}><bdi>{t("studio.task.deny")}…</bdi></ConfigButton> : (
          <><ConfigButton variant="ghost" onClick={() => write(null)}>{t("sidebar.cancel")}</ConfigButton><OrderButton orders={orders} name="no" variant="primary" onPress={() => void answer("no")}>{t("studio.task.deny")}</OrderButton></>
        )}
        {note === null && mayRepeat && <OrderButton orders={orders} name="run" isDisabled={!isSettled} onPress={() => void answer("run")}>{t("studio.task.allowRun")}</OrderButton>}
        {/* What reaches further than the project is not made easier than a no. */}
        {note === null && <OrderButton orders={orders} name="once" isDisabled={!isSettled} variant={marks.length === 0 ? "primary" : "secondary"} onPress={() => void answer("once")}>{t("studio.task.allowOnce")}</OrderButton>}
      </div>
    </section>
  );
}
