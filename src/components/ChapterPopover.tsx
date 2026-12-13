// Desktop chapter dropdown popover with current-chapter highlight, jump-to-chapter, and AI chapter generation.
import { useRef, useState } from "react";
import { ChevronDown, ListTree, Loader2, Sparkles } from "lucide-react";
import { chapterAt, type Chapter } from "../lib/chapters";
import { clock } from "../lib/format";
import { t } from "../lib/i18n";
import { Popover } from "./Popover";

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

  if (!chapters.length && !hasAiContext) return null;

  if (!chapters.length) {
    return (
      <button
        type="button"
        className="btn ghost sm chapter-gen-btn"
        disabled={busy}
        onClick={() => onGenerate?.()}
      >
        {busy ? <Loader2 size={13} className="spin" /> : <Sparkles size={13} />}
        <span>{busy ? t("划分章节中…") : t("AI 生成章节")}</span>
      </button>
    );
  }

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
        <span className="chapter-trigger-title">{hit ? hit.current.title : t("章节目录")}</span>
        <span className="chapter-count">{hit ? `${hit.index + 1}/${chapters.length}` : chapters.length}</span>
        <ChevronDown size={12} className={open ? "flip" : ""} />
      </button>
      <Popover
        open={open}
        onClose={() => setOpen(false)}
        anchorRef={box}
        align="left"
        side="bottom"
        className="pop-card chapter-pop"
        role="menu"
      >
        <div className="chapter-pop-head">
          <span>{t("章节")} ({chapters.length})</span>
          {onGenerate && hasAiContext && (
            <button
              type="button"
              className="link-btn small"
              disabled={busy}
              onClick={() => { setOpen(false); onGenerate(); }}
            >
              <Sparkles size={12} /> {t("AI 重新划分")}
            </button>
          )}
        </div>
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
      </Popover>
    </div>
  );
}
