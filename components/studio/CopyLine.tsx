import { useEffect, useState } from "react";
import { useI18n } from "@/hooks/useI18n";
import { copyText } from "@/lib/clipboard";
import { CheckIcon, CopyIcon } from "../SidebarIcons";

/** A line for the person's own shell, whole, with a button that takes it along. */
export function CopyLine({ text }: { text: string }) {
  const { t } = useI18n();
  const [isCopied, setCopied] = useState(false);
  useEffect(() => {
    if (!isCopied) return;
    const timer = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(timer);
  }, [isCopied]);
  const label = t(isCopied ? "i18n.copied" : "i18n.copy");
  return (
    <div className="studio-copy">
      <code dir="ltr">{text}</code>
      <button type="button" className={isCopied ? "studio-icon-button is-done" : "studio-icon-button"} title={label} aria-label={`${label}: ${text}`} onClick={() => { copyText(text).then(() => setCopied(true), () => {}); }}>{isCopied ? <CheckIcon size={14} /> : <CopyIcon size={14} />}</button>
      <span role="status" className="sr-only">{isCopied ? label : ""}</span>
    </div>
  );
}
