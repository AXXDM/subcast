// Desktop chapter dropdown popover with current-chapter highlight, jump-to-chapter, and AI chapter generation.
import { useEffect, useRef, useState } from "react";
import { ChevronDown, ListTree, Loader2, Sparkles } from "lucide-react";
import { chapterAt, type Chapter } from "../lib/chapters";
import { clock } from "../lib/format";
import { t } from "../lib/i18n";

export function ChapterPopover({
  chapters,
  currentTime,
  busy,
  hasAiContext,
  onSeek,
  onGenerate,
}: {
  chapters: Chapter[];
  currentTime: number;
  busy?: boolean;
  hasAiContext?: boolean;
  onSeek: (sec: number) => void;
  onGenerate?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const hit = chapterAt(chapters, currentTime);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (!box.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") { e.stopPropagation(); setOpen(false); }
    };
    document.addEventListener("pointerdown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  if (!chapters.length && !hasAiContext) return null;

  return (
    <div className="pop-wrap" ref={box}>
      <button
        type="button"
        className={`btn ghost sm chapter-trigger ${open ? "on" : ""}`}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        {busy ? <Loader2 size={13} className="spin" /> : <ListTree size={13} />}
        <span className="clamp1">{hit ? hit.current.title : t("章节目录")}</span>
        {chapters.length > 0 && <span className="chapter-count">{hit ? `${hit.index + 1}/${chapters.length}` : chapters.length}</span>}
        <ChevronDown size={12} className={open ? "flip" : ""} />
      </button>
      {open && (
        <div className="pop-card chapter-pop" role="menu">
          <div className="chapter-pop-head">
            <span>{t("章节")} ({chapters.length})</span>
            {onGenerate && hasAiContext && (
              <button
                type="button"
                className="link-btn small"
                disabled={busy}
                onClick={() => { setOpen(false); onGenerate(); }}
              >
                <Sparkles size={12} /> {chapters.length ? t("AI 重新划分") : t("AI 生成章节")}
              </button>
            )}
          </div>
          {chapters.length === 0 ? (
            <p className="muted small chapter-empty">{t("节目简介里没有时间轴，点上方按钮可让 AI 按文稿划分章节。")}</p>
          ) : (
            <div className="chapter-list">
              {chapters.map((ch, idx) => {
                const active = hit?.index === idx;
                return (
                  <button
                    key={`${ch.start}-${idx}`}
                    type="button"
                    role="menuitem"
                    className={`chapter-row ${active ? "on" : ""}`}
                    onClick={() => { onSeek(ch.start); setOpen(false); }}
                  >
                    <span className="chapter-ts">{clock(ch.start)}</span>
                    <span className="chapter-title clamp2">{ch.title}</span>
                  </button>
                );
              })}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
