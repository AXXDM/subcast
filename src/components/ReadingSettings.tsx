/**
 * [INPUT]: depends on useStore, useLayout, reading chatScaleOf, SubtitleStyleEditor, Seg.
 * [OUTPUT]: exports ReadingSettings and re-exports Seg for Settings › 阅读与字幕 and sibling settings panels.
 * [POS]: settings page view sharing the exact live interactive SubtitleStyleEditor with the in-player popover.
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { useShallow } from "zustand/react/shallow";
import { useStore } from "../store";
import { t, useLang } from "../lib/i18n";
import { CHAT_MAX, CHAT_MIN, chatScaleOf } from "../lib/reading";
import type { Settings } from "../lib/settings";
import { useLayout } from "../lib/layout";
import { Seg, SubtitleStyleEditor } from "./SubtitleStyleEditor";

export { Seg };

export function ReadingSettings() {
  const { settings, saveSettings, current } = useStore(useShallow((s) => ({
    settings: s.settings,
    saveSettings: s.saveSettings,
    current: s.current,
  })));
  useLang((s) => s.lang);
  const below = useLayout((l) => l.transcriptBelow);
  const save = (p: Partial<Settings>) => void saveSettings(p);

  return (
    <div className="reading">
      <section className="setup-block">
        <p className="setup-title">{t("字幕")}</p>
        <SubtitleStyleEditor ep={current ?? undefined} video surface="settings" />
        <div className="reading-sub-extra">
          <div className="reading-row"><span>{t("字幕列表")}</span>
            <Seg value={below ? "below" : "side"} options={[["side", t("右侧栏")], ["below", t("播放器下方")]]} onChange={(v) => useLayout.getState().put({ transcriptBelow: v === "below" })} />
          </div>
          <label className="check"><input type="checkbox" checked={settings.audioNextLine === true} onChange={(e) => save({ audioNextLine: e.target.checked })} /> {t("音频节目提前显示下一句")}</label>
        </div>
      </section>

      <section className="setup-block">
        <p className="setup-title">{t("AI 问答与导读")}</p>
        {/* The same bubbles the chat uses, so the preview is what the answers will look like. */}
        <div className="chat-preview" aria-hidden>
          <div className="msg user"><p>{t("这期节目最重要的观点是什么？")}</p></div>
          <div className="msg assistant"><p>{t("嘉宾认为，学习的速度要比世界变化的速度更快：先抓住底层原理，再用小项目反复练习。")}</p></div>
        </div>
        <div className="reading-row"><span>{t("字号")}</span>
          <div className="reading-sizes">
            <div className="size-row">
              <input type="range" min={CHAT_MIN * 100} max={CHAT_MAX * 100} step={5} value={Math.round(chatScaleOf(settings) * 100)} aria-label={t("AI 问答与导读字号")}
                onChange={(e) => void saveSettings({ chatScale: Number(e.target.value) / 100 }, true)} />
              <span className="num size-val">{Math.round(chatScaleOf(settings) * 100)}%</span>
            </div>
          </div>
        </div>
        <label className="check">
          <input
            type="checkbox"
            checked={(settings.readStamps ?? "show") !== "hide"}
            onChange={(e) => save({ readStamps: e.target.checked ? "show" : "hide" })}
          />{" "}
          {t("显示正文中的时间戳（按 T 快速切换）")}
        </label>
      </section>

      <section className="setup-block">
        <p className="setup-title">{t("播放")}</p>
        <label className="check"><input type="checkbox" checked={!!settings.autoNext} onChange={(e) => save({ autoNext: e.target.checked })} /> {t("播完一集，自动接着播同一节目的下一集")}</label>
        <label className="check"><input type="checkbox" checked={!!settings.voiceBoost} onChange={(e) => save({ voiceBoost: e.target.checked })} /> {t("人声增强与音量均衡（突出清晰人声）")}</label>
        <label className="check"><input type="checkbox" checked={!!settings.autoCacheClean} onChange={(e) => save({ autoCacheClean: e.target.checked })} /> {t("播完单集后自动清理该集离线下载/缓存")}</label>
      </section>
    </div>
  );
}
