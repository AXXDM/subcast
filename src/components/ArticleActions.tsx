/**
 * [INPUT]: depends on react, lucide-react, @tauri-apps/plugin-opener; depends on errorText from ../lib/api;
 *          depends on t from ../lib/i18n; depends on useStore from ../store; depends on Popover, Tooltip
 * [OUTPUT]: provides ExportPdfButton and ArticleMoreMenu shared reading-header controls
 * [POS]: compact header action controls for AI 精读, 乔木精读, and AI 导读; folds secondary actions into `···` on narrow panes
 * [PROTOCOL]: Update this header on change, then check GEMINI.md
 */
import { useRef, useState, type ReactNode } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { Download, ExternalLink, FileDown, Loader2, MoreHorizontal, RefreshCw } from "lucide-react";
import { errorText } from "../lib/api";
import { t } from "../lib/i18n";
import { useStore } from "../store";
import { Popover } from "./Popover";
import { Tooltip } from "./Tooltip";

/** Compact PDF export icon button with busy spinner and localized failure toast. */
export function ExportPdfButton({
  onExport,
  disabled = false,
}: {
  onExport: () => Promise<void>;
  disabled?: boolean;
}) {
  const [busy, setBusy] = useState(false);

  const run = async () => {
    if (busy || disabled) return;
    setBusy(true);
    try {
      await onExport();
    } catch (err) {
      useStore.getState().notify(t("导出 PDF 失败：{error}", { error: errorText(err) }));
    } finally {
      setBusy(false);
    }
  };

  const label = t("导出 PDF");
  return (
    <Tooltip label={label}>
      <button
        type="button"
        className="icon-btn sm"
        aria-label={label}
        aria-busy={busy}
        disabled={busy || disabled}
        onClick={() => void run()}
      >
        {busy ? <Loader2 size={14} className="spin" /> : <FileDown size={14} />}
      </button>
    </Tooltip>
  );
}

/** Overflow `···` menu for reading surfaces (PDF/Markdown export, external webpage, and rewrite/regenerate). */
export function ArticleMoreMenu({
  onExportPdf,
  onExportMd,
  onRewrite,
  rewriteLabel,
  rewriteHint,
  externalUrl,
  extraItems,
}: {
  onExportPdf?: () => Promise<void>;
  onExportMd?: () => void;
  onRewrite?: () => void;
  rewriteLabel?: string;
  rewriteHint?: string;
  externalUrl?: string;
  extraItems?: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const [pdfBusy, setPdfBusy] = useState(false);
  const box = useRef<HTMLDivElement>(null);

  if (!onExportPdf && !onExportMd && !onRewrite && !externalUrl && !extraItems) return null;

  const runPdf = async () => {
    if (!onExportPdf || pdfBusy) return;
    setOpen(false);
    setPdfBusy(true);
    try {
      await onExportPdf();
    } catch (err) {
      useStore.getState().notify(t("导出 PDF 失败：{error}", { error: errorText(err) }));
    } finally {
      setPdfBusy(false);
    }
  };

  const hasTop = Boolean(onExportPdf || onExportMd || externalUrl || extraItems);
  return (
    <div className="menu-wrap" ref={box}>
      <Tooltip label={pdfBusy ? t("导出 PDF") : t("更多")} disabled={open}>
        <button
          type="button"
          className="icon-btn sm"
          aria-label={t("更多")}
          aria-haspopup="menu"
          aria-expanded={open}
          aria-busy={pdfBusy}
          onClick={() => setOpen((v) => !v)}
        >
          {pdfBusy ? <Loader2 size={14} className="spin" /> : <MoreHorizontal size={15} />}
        </button>
      </Tooltip>
      <Popover
        open={open}
        onClose={() => setOpen(false)}
        anchorRef={box}
        align="right"
        side="bottom"
        gap={4}
        className="menu right article-more-menu"
        role="menu"
      >
        {onExportPdf && (
          <button type="button" role="menuitem" disabled={pdfBusy} onClick={() => void runPdf()}>
            <FileDown size={14} />
            <span>{t("导出 PDF")}</span>
          </button>
        )}
        {onExportMd && (
          <button type="button" role="menuitem" onClick={() => { setOpen(false); onExportMd(); }}>
            <Download size={14} />
            <span>{t("导出 Markdown…")}</span>
          </button>
        )}
        {externalUrl && (
          <button type="button" role="menuitem" onClick={() => { setOpen(false); void openUrl(externalUrl); }}>
            <ExternalLink size={14} />
            <span>{t("在网页中打开")}</span>
          </button>
        )}
        {extraItems}
        {onRewrite && hasTop && <div className="menu-sep" role="separator" />}
        {onRewrite && (
          <button type="button" role="menuitem" onClick={() => { setOpen(false); onRewrite(); }}>
            <RefreshCw size={14} />
            <span className="menu-stack">
              <span>{rewriteLabel ?? t("重写")}</span>
              {rewriteHint && <span className="menu-sub">{rewriteHint}</span>}
            </span>
          </button>
        )}
      </Popover>
    </div>
  );
}
