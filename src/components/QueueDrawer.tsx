// Desktop right slide-over drawer showing Now Playing and reorderable Up Next playback queue.
import { useEffect } from "react";
import { useShallow } from "zustand/react/shallow";
import { ArrowDown, ArrowUp, ListMusic, Play, Trash2, X } from "lucide-react";
import { duration } from "../lib/format";
import { t } from "../lib/i18n";
import { clearQueue, moveInQueue, playFromQueue, removeFromQueue, setQueueOpen, useLibrary } from "../lib/library";
import { showName } from "../lib/picks";
import { EmptyState, TrayArt } from "./Illustrations";
import { Tooltip } from "./Tooltip";
import { useStore } from "../store";

export function QueueDrawer() {
  const { queue, queueOpen } = useLibrary(useShallow((s) => ({ queue: s.queue, queueOpen: s.queueOpen })));
  const { current, playing, autoNext, saveSettings } = useStore(
    useShallow((s) => ({
      current: s.current,
      playing: s.playing,
      autoNext: !!s.settings.autoNext,
      saveSettings: s.saveSettings,
    })),
  );

  useEffect(() => {
    if (!queueOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") { e.stopPropagation(); setQueueOpen(false); }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [queueOpen]);

  if (!queueOpen) return null;

  return (
    <div className="drawer-backdrop" onClick={() => setQueueOpen(false)}>
      <aside
        className="queue-drawer"
        role="dialog"
        aria-label={t("播放列表")}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="qd-head">
          <div className="qd-title-row">
            <ListMusic size={16} />
            <h3>{t("播放列表")}</h3>
            <span className="muted small">({queue.length})</span>
          </div>
          <Tooltip label={t("关闭")} shortcut="Esc">
            <button type="button" className="icon-btn sm" aria-label={t("关闭")} onClick={() => setQueueOpen(false)}>
              <X size={16} />
            </button>
          </Tooltip>
        </div>

        <div className="qd-options">
          <div className="qd-auto-row">
            <div>
              <p className="qd-opt-title">{t("播完自动接着听")}</p>
              <p className="muted small">{t("队列空时自动接续同节目下一集未听内容")}</p>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={autoNext}
              className={`switch-btn ${autoNext ? "on" : ""}`}
              onClick={() => void saveSettings({ autoNext: !autoNext })}
            >
              <span className="switch-knob" />
            </button>
          </div>
        </div>

        <div className="qd-body">
          {current && (
            <div className="qd-section">
              <p className="qd-sec-label">{playing ? t("正在播放") : t("当前单集")}</p>
              <div className="qd-now">
                {current.cover ? <img src={current.cover} alt="" /> : <div className="cover-fallback" />}
                <div className="qd-meta">
                  <p className="qd-ep-title clamp2">{current.title}</p>
                  <p className="muted small clamp1">{showName(current.showTitle || "")}{current.duration ? ` · ${duration(current.duration)}` : ""}</p>
                </div>
              </div>
            </div>
          )}

          <div className="qd-section">
            <div className="qd-sec-head">
              <p className="qd-sec-label">{t("接下来播放")}</p>
              {queue.length > 0 && (
                <button type="button" className="link-btn small" onClick={clearQueue}>
                  <Trash2 size={12} /> {t("清空队列")}
                </button>
              )}
            </div>
            {queue.length === 0 ? (
              <EmptyState
                art={<TrayArt />}
                title={t("队列还是空的")}
                note={t("在任意单集的更多菜单里可以加入「下一首播放」或「加入播放列表」。")}
                className="qd-empty-box"
              />
            ) : (
              <div className="qd-list">
                {queue.map((ep, idx) => (
                  <div key={ep.id} className="qd-item">
                    {ep.cover ? <img src={ep.cover} alt="" /> : <div className="cover-fallback" />}
                    <div className="qd-meta">
                      <p className="qd-ep-title clamp2">{ep.title}</p>
                      <p className="muted small clamp1">{showName(ep.showTitle || "")}{ep.duration ? ` · ${duration(ep.duration)}` : ""}</p>
                    </div>
                    <div className="qd-acts">
                      <Tooltip label={t("立即播放")}>
                        <button type="button" className="icon-btn sm" aria-label={t("立即播放")} onClick={() => playFromQueue(ep)}><Play size={12} fill="currentColor" /></button>
                      </Tooltip>
                      <Tooltip label={t("上移")} disabled={idx === 0}>
                        <button type="button" className="icon-btn sm" aria-label={t("上移")} disabled={idx === 0} onClick={() => moveInQueue(idx, -1)}><ArrowUp size={12} /></button>
                      </Tooltip>
                      <Tooltip label={t("下移")} disabled={idx === queue.length - 1}>
                        <button type="button" className="icon-btn sm" aria-label={t("下移")} disabled={idx === queue.length - 1} onClick={() => moveInQueue(idx, 1)}><ArrowDown size={12} /></button>
                      </Tooltip>
                      <Tooltip label={t("移出队列")}>
                        <button type="button" className="icon-btn sm" aria-label={t("移出队列")} onClick={() => removeFromQueue(ep.id)}><X size={12} /></button>
                      </Tooltip>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      </aside>
    </div>
  );
}
