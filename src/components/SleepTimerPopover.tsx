// Desktop sleep timer popover button for playback controls and mini player.
import { useEffect, useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { Moon } from "lucide-react";
import { t } from "../lib/i18n";
import { clearSleepTimer, formatSleepRemaining, setSleepTimer, useSleepTimer, type SleepPreset } from "../lib/sleepTimer";
import { Tooltip } from "./Tooltip";

const PRESETS: { id: SleepPreset; label: string }[] = [
  { id: 15, label: "15 分钟" }, // i18n-ignore: translated below via minutes helper
  { id: 30, label: "30 分钟" }, // i18n-ignore
  { id: 45, label: "45 分钟" }, // i18n-ignore
  { id: 60, label: "60 分钟" }, // i18n-ignore
];

export function SleepTimerPopover({ compact = false, onOpenChange }: { compact?: boolean; onOpenChange?: (open: boolean) => void }) {
  const { mode, remainingSec } = useSleepTimer(useShallow((s) => ({ mode: s.mode, remainingSec: s.remainingSec })));
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);

  useEffect(() => {
    onOpenChange?.(open);
  }, [open, onOpenChange]);

  useEffect(() => () => onOpenChange?.(false), [onOpenChange]);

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

  const badge = mode === "countdown" ? formatSleepRemaining(remainingSec) : mode === "episode" ? t("本集") : null;

  return (
    <div className="pop-wrap" ref={box}>
      <Tooltip label={mode === "off" ? t("睡眠定时") : t("睡眠定时：{v}", { v: badge ?? "" })} disabled={open}>
        <button
          type="button"
          className={`icon-btn ${compact ? "sm" : ""} sleep-btn ${mode !== "off" ? "on" : ""}`}
          aria-haspopup="menu"
          aria-expanded={open}
          aria-label={t("睡眠定时")}
          onClick={() => setOpen((v) => !v)}
        >
          <Moon size={compact ? 14 : 15} />
          {badge && <span className="sleep-badge">{badge}</span>}
        </button>
      </Tooltip>
      {open && (
        <div className="pop-card sleep-pop" role="menu">
          <p className="pop-title">{t("睡眠定时")}</p>
          {PRESETS.map((p) => (
            <button
              key={p.id}
              type="button"
              role="menuitem"
              className="menu-item"
              onClick={() => { setSleepTimer(p.id); setOpen(false); }}
            >
              {t("{n} 分钟后停止", { n: p.id as number })}
            </button>
          ))}
          <button
            type="button"
            role="menuitem"
            className={`menu-item ${mode === "episode" ? "on" : ""}`}
            onClick={() => { setSleepTimer("episode"); setOpen(false); }}
          >
            {t("播完本集后停止")}
          </button>
          {mode !== "off" && (
            <button
              type="button"
              role="menuitem"
              className="menu-item danger"
              onClick={() => { clearSleepTimer(); setOpen(false); }}
            >
              {t("取消定时")}
            </button>
          )}
        </div>
      )}
    </div>
  );
}
