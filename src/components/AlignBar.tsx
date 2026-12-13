// 对齐字幕: compact card over the subtitle list for lining subtitles up with the audio.
// While it is open, clicking a line means "this is what I hear now" instead of "play from here".
import { useEffect, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { listen } from "@tauri-apps/api/event";
import { Loader2, RotateCcw, SlidersHorizontal, Sparkles, X } from "lucide-react";
import { useStore } from "../store";
import { t } from "../lib/i18n";
import { alignCurrent, anchorAt, gaps, setManualMap, toPlay } from "../lib/timemap";
import { Tooltip } from "./Tooltip";

/** Clicking a line takes a moment; by then the line has been playing for about this long. */
const REACTION = 0.8;

/** Lines the subtitles up so that subtitle time `at` plays now. */
export function anchorHere(at: number) {
  const s = useStore.getState();
  if (!s.current || s.rawTime == null) return;
  const a = s.align?.id === s.current.id ? s.align : null;
  void setManualMap(anchorAt(a?.map, at, Math.max(0, s.rawTime - REACTION), a?.localBytes ?? 0));
  s.notify(t("从这一句起，字幕已对上你听到的声音"));
}

/** Moves the subtitles from the current line on by `secs` (negative: they show earlier). */
function nudge(secs: number) {
  const s = useStore.getState();
  if (!s.current) return;
  const a = s.align?.id === s.current.id ? s.align : null;
  void setManualMap(anchorAt(a?.map, s.time, toPlay(a?.map, s.time) + secs, a?.localBytes ?? 0));
}

export function AlignBar({ onClose }: { onClose: () => void }) {
  const { align, current, time, skipAds, saveSettings } = useStore(useShallow((s) => ({
    align: s.current && s.align?.id === s.current.id ? s.align : null,
    current: s.current,
    time: Math.floor(s.time),
    skipAds: !!s.settings.skipAds,
    saveSettings: s.saveSettings,
  })));
  const [progress, setProgress] = useState<number | null>(null);
  const [stage, setStage] = useState<string | null>(null);
  useEffect(() => {
    setProgress(null);
    setStage(null);
    const off = listen<{ episodeId: string; progress: number | null; stage?: string | null }>("align", (e) => {
      if (e.payload.episodeId !== current?.id) return;
      setProgress(e.payload.progress);
      setStage(e.payload.stage ?? null);
    });
    return () => void off.then((f) => f());
  }, [current?.id]);

  const working = align?.status === "working";
  const ads = gaps(align?.map).length;
  const hasAdjust = !!(align?.map && align.map.pieces.length > 0);
  const rawOffset = hasAdjust ? Math.round((toPlay(align!.map, time) - time) * 10) / 10 : 0;
  const hasOffset = Math.abs(rawOffset) >= 0.1;
  const offsetText = hasOffset ? `${rawOffset > 0 ? "+" : ""}${rawOffset.toFixed(1)}s` : "0.0s";

  const pill: { text: string; tone: "ok" | "warn" | "accent" } | null = working
    ? {
        text: stage === "quick"
          ? t("快速校准中…")
          : stage === "refine"
            ? t("后台精校中…")
            : progress != null
              ? t("比对音频 {pct}%", { pct: Math.round(progress * 100) })
              : t("自动对齐中…"),
        tone: "accent",
      }
    : align?.status === "failed" ? { text: t("自动对齐失败"), tone: "warn" }
    : align?.status === "aligned" && align.map?.method === "manual" ? { text: t("已手动校准"), tone: "ok" }
    : align?.status === "aligned" ? { text: t("已自动对齐"), tone: "ok" }
    : align?.status === "same" ? { text: t("时间已一致"), tone: "ok" }
    : null;

  return (
    <div className="align-bar">
      <div className="align-head">
        <div className="align-title-wrap">
          {working ? <Loader2 size={14} className="spin align-ico" /> : <SlidersHorizontal size={14} className="align-ico" />}
          <span className="align-title">{t("校准字幕时间")}</span>
          {pill && <span className={`align-pill ${pill.tone}`}>{pill.text}</span>}
        </div>
        <Tooltip label={t("退出校准")} side="bottom">
          <button type="button" className="icon-btn sm" onClick={onClose} aria-label={t("关闭")}>
            <X size={14} />
          </button>
        </Tooltip>
      </div>

      <p className="align-guide">
        <span className="align-dot" aria-hidden="true" />
        <span>
          {working
            ? t("正在比对音频，也可直接点下方正听到的句子")
            : t("边听边点下方正听到的字幕，立刻对齐")}
        </span>
      </p>

      {working && progress != null && (
        <div className="align-progress" aria-hidden="true">
          <div style={{ width: `${Math.max(4, Math.min(100, Math.round(progress * 100)))}%` }} />
        </div>
      )}

      <div className="align-controls">
        <div className="align-nudge" role="group" aria-label={t("微调字幕时间")}>
          <Tooltip label={t("字幕提前 1 秒")} side="top">
            <button type="button" className="align-step" onClick={() => nudge(-1)}>-1s</button>
          </Tooltip>
          <Tooltip label={t("当前字幕时间偏移")} side="top">
            <span className={`align-offset num${hasOffset ? " active" : ""}`}>{offsetText}</span>
          </Tooltip>
          <Tooltip label={t("字幕推后 1 秒")} side="top">
            <button type="button" className="align-step" onClick={() => nudge(1)}>+1s</button>
          </Tooltip>
        </div>

        <div className="align-actions">
          {hasAdjust && (
            <Tooltip label={t("恢复原始时间")} side="top">
              <button
                type="button"
                className="btn ghost sm"
                onClick={() => void setManualMap({ playBytes: align!.localBytes, method: "manual", pieces: [] })}
              >
                <RotateCcw size={12} /> {t("重置")}
              </button>
            </Tooltip>
          )}
          <Tooltip label={t("比对当前音频，自动校准整集字幕")} side="top">
            <button
              type="button"
              className="btn primary sm"
              disabled={working}
              onClick={() => void alignCurrent(true)}
            >
              {working ? <Loader2 size={12} className="spin" /> : <Sparkles size={12} />}
              {working ? t("对齐中…") : t("自动对齐")}
            </button>
          </Tooltip>
        </div>
      </div>

      {ads > 0 && (
        <label className="align-check">
          <input type="checkbox" checked={skipAds} onChange={(e) => saveSettings({ skipAds: e.target.checked })} />
          <span>{t("跳过音频中多出的片段（{n} 处）", { n: ads })}</span>
        </label>
      )}
    </div>
  );
}
