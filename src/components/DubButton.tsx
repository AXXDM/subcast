/**
 * [INPUT]: depends on useDub, startDub, stopDub, retryFailedDub, isDubFatal, estimateDub, formatDubYuan from
 *          ../lib/dub; hasApiKey from ../lib/api; useJobs from ../lib/jobs; the store for the current episode and
 *          openSettings; Popover and Tooltip.
 * [OUTPUT]: exports DubButton, the player bar's AI 配音 switch.
 * [POS]: the one place a listener turns AI 配音 on or off. Before starting, the popover shows the episode's
 *        estimated duration and cost so nothing is generated until the user clicks; while active, it shows full
 *        episode progress and retry for failed lines. Anything to configure is one click away in 设置 › AI 配音.
 * [PROTOCOL]: Update this header on change, then check CLAUDE.md
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { Languages, Loader2 } from "lucide-react";
import { api } from "../lib/api";
import { estimateDub, formatDubYuan, isDubFatal, retryFailedDub, startDub, stopDub, useDub } from "../lib/dub";
import { useJobs } from "../lib/jobs";
import { useStore } from "../store";
import { t, tr } from "../lib/i18n";
import { Popover } from "./Popover";
import { Tooltip } from "./Tooltip";

/** Whether a key AI 配音 can use is saved: its own, or the one for 豆包（火山方舟）. */
export async function hasDubKey(): Promise<boolean> {
  const [own, shared] = await Promise.all([api.hasApiKey("dub.ark"), api.hasApiKey("doubao")]);
  return own || shared;
}

function dubDurationText(seconds: number): string {
  const s = Math.max(1, Math.round(seconds));
  if (s < 60) return t("{s} 秒", { s });
  const m = Math.round(s / 60);
  return m >= 60 ? t("{h} 小时 {m} 分", { h: Math.floor(m / 60), m: m % 60 }) : t("{m} 分钟", { m });
}

export function DubButton() {
  const { epId, epDuration, playerLength, fit, openSettings } = useStore(useShallow((s) => ({
    epId: s.current?.id ?? null,
    epDuration: s.current?.duration ?? 0,
    playerLength: s.length || 0,
    fit: s.settings.dub.fit,
    openSettings: s.openSettings,
  })));
  const { phase, busy, waiting, error, readyCount, failedCount, total, mine } = useDub(useShallow((d) => ({
    phase: d.phase, busy: d.busy, waiting: d.waiting, error: d.error,
    readyCount: Object.keys(d.ready).length,
    failedCount: Object.keys(d.failed).length,
    total: d.lines.filter((l) => l.zh).length,
    mine: d.episodeId === epId,
  })));
  const [open, setOpen] = useState(false);
  const [hasKey, setHasKey] = useState<boolean | null>(null);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => { if (open) void hasDubKey().then(setHasKey); }, [open]);
  // An error that needs the user (key, model) opens the popover, so it is seen.
  useEffect(() => { if (phase === "error" && error && isDubFatal(error)) setOpen(true); }, [phase, error]);

  const on = mine && (phase === "on" || phase === "preparing");
  const loading = on && (phase === "preparing" || waiting || busy > 0);
  const transcript = useJobs((j) => (open && !on && epId ? j.transcripts[epId] : undefined));
  const translation = useJobs((j) => (open && !on && epId ? j.translations[epId] : undefined));
  const estimate = useMemo(
    () => (open && !on ? estimateDub(transcript?.segments, translation?.items, playerLength || epDuration, fit) : null),
    [open, on, transcript, translation, playerLength, epDuration, fit],
  );
  const goSettings = () => { setOpen(false); openSettings("dub"); };
  const tipLabel = on
    ? (busy > 0 && total > 0 ? t("AI 配音：已配好 {n}/{total} 句", { n: readyCount, total }) : t("AI 配音：开"))
    : t("AI 中文配音");

  return (
    <div className="pop-wrap" ref={box}>
      <Tooltip label={tipLabel} disabled={open}>
        <button
          type="button"
          className={`icon-btn dub-btn ${on ? "on" : ""}`}
          aria-haspopup="dialog"
          aria-expanded={open}
          aria-label={t("AI 中文配音")}
          onClick={() => setOpen((v) => !v)}
        >
          {loading ? <Loader2 size={15} className="spin" /> : <Languages size={15} />}
        </button>
      </Tooltip>
      <Popover open={open} onClose={() => setOpen(false)} anchorRef={box} align="right" side="top" gap={8} className="pop-card dub-pop" role="dialog">
        <p className="pop-title">{t("AI 中文配音")}</p>
        <p className="dub-lede">{t("用原主播的声音和语气，把这一集说成中文。")}</p>
        {mine && phase === "error" && error && <p className="dub-error">{tr(error)}</p>}
        {!on && estimate && (
          <div className="dub-est">
            <span>
              {estimate.lines > 0
                ? t("整集约 {dur}（{n} 句）", { dur: dubDurationText(estimate.seconds), n: estimate.lines })
                : t("整集约 {dur}", { dur: dubDurationText(estimate.seconds) })}
            </span>
            <strong>{t("预计约 ¥{yuan}", { yuan: formatDubYuan(estimate.yuan) })}</strong>
          </div>
        )}
        {on && (
          <div className="dub-status-row">
            <p className="dub-status">
              {waiting || phase === "preparing"
                ? t("正在生成配音，稍等…")
                : readyCount >= total && total > 0
                  ? t("整集已配好（{n}/{total} 句）", { n: readyCount, total })
                  : t("已配好 {n}/{total} 句", { n: readyCount, total })}
              {busy > 0 && !waiting && phase !== "preparing" ? ` · ${t("正在生成 {n} 句", { n: busy })}` : ""}
              {failedCount > 0 && !waiting && phase !== "preparing" ? ` · ${t("{n} 句失败", { n: failedCount })}` : ""}
            </p>
            {failedCount > 0 && busy === 0 && !waiting && phase !== "preparing" && (
              <button type="button" className="link-btn small" onClick={() => retryFailedDub()}>{t("重试失败")}</button>
            )}
          </div>
        )}
        {hasKey === false && !on ? (
          <>
            <p className="dub-status">{t("还没有火山方舟 API Key。")}</p>
            <button type="button" className="btn primary sm" onClick={goSettings}>{t("去设置")}</button>
          </>
        ) : on ? (
          <button type="button" className="btn sm" onClick={() => stopDub()}>{t("关闭配音，听原声")}</button>
        ) : (
          <button type="button" className="btn primary sm" disabled={hasKey == null} onClick={() => { void startDub(); }}>{t("生成整集配音")}</button>
        )}
        <p className="dub-note">{t("按生成音频时长计费（参考价 ¥1/分钟）；配好的句子存在本机，重听不再收费，关闭即停止继续生成。")}</p>
        <button type="button" className="link-btn small" onClick={goSettings}>{t("配音设置")}</button>
      </Popover>
    </div>
  );
}
