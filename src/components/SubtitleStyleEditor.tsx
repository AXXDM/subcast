/**
 * [INPUT]: depends on useStore, useJobs, pieces/pieceAt/segmentProgress, subtitleModeFor/Patch, reading scale helpers, subtitleColors presets, Seg, Tooltip.
 * [OUTPUT]: exports SubtitleStyleEditor, the unified direct-manipulation live subtitle stage shared by the playback popover and Settings › 阅读与字幕.
 * [POS]: single source of truth for subtitle display mode, line order, backing look, per-line color/size, viewing scenes, and font.
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { useEffect, useMemo, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { ArrowUpDown, Check, ChevronDown, Layers, Palette } from "lucide-react";
import { useStore } from "../store";
import type { Episode } from "../lib/api";
import { useJobs } from "../lib/jobs";
import { t, useLang } from "../lib/i18n";
import { pieceAt, segmentProgress } from "../lib/pieces";
import { SCALE_MAX, SCALE_MIN, origScale, setOrigScale, setZhOnlyScale, subScale } from "../lib/reading";
import { subtitleModeFor, subtitleModePatch, type SubtitleMode } from "../lib/settings";
import {
  SUB_COLOR_SWATCHES,
  SUB_SCENE_PRESETS,
  isDarkHex,
  isSwatchColor,
  matchSubScenePreset,
  normalizeSubColor,
  type SubColorId,
  type SubScenePresetId,
} from "../lib/subtitleColors";
import { Tooltip } from "./Tooltip";

type LineKey = "zh" | "orig";
type FontId = "system" | "sans" | "serif" | "kai";

export function Seg<T extends string | number>({
  value,
  options,
  onChange,
}: {
  value: T;
  options: [T, string][];
  onChange: (v: T) => void;
}) {
  return (
    <div className="seg-control" role="radiogroup">
      {options.map(([k, label]) => (
        <button key={String(k)} type="button" role="radio" aria-checked={value === k} className={value === k ? "on" : ""} onClick={() => onChange(k)}>
          {label}
        </button>
      ))}
    </div>
  );
}

function colorName(id: SubColorId): string {
  switch (id) {
    case "white": return t("纯白");
    case "yellow": return t("暖黄");
    case "cyan": return t("天青");
    case "mint": return t("薄荷绿");
    case "coral": return t("浅珊瑚");
    case "lavender": return t("淡紫");
  }
}

function fontShortName(id: FontId): string {
  switch (id) {
    case "system": return t("系统");
    case "sans": return t("黑体");
    case "serif": return t("宋体");
    case "kai": return t("文楷");
  }
}

function sceneName(id: SubScenePresetId): string {
  switch (id) {
    case "classic": return t("经典白");
    case "learn": return t("学英语");
    case "cinema": return t("影院黄");
  }
}

/** Snapshots one concise subtitle chunk near the playhead so the live preview stays crisp and steady while editing. */
function sampleSubtitle(epId?: string): { orig: string; zh: string } {
  const fallback = {
    orig: "Keep learning faster than the world changes.",
    zh: t("学习的速度要比世界变化更快。"),
  };
  if (!epId) return fallback;
  const jobs = useJobs.getState();
  const segs = jobs.transcripts[epId]?.segments;
  const items = jobs.translations[epId]?.items;
  if (!segs?.length) return fallback;
  const st = useStore.getState();
  const at = st.current?.id === epId ? st.time : 0;
  let pick = -1;
  if (at > 0) {
    for (let i = segs.length - 1; i >= 0; i--) {
      if (segs[i].start <= at + 0.5) { pick = i; break; }
    }
  }
  if (pick < 0 || (items && !items[pick])) {
    const firstBoth = segs.findIndex((_, i) => Boolean(items?.[i]?.trim()));
    if (firstBoth >= 0) pick = firstBoth;
    else if (pick < 0) pick = 0;
  }
  const seg = segs[pick];
  if (!seg?.text?.trim()) return fallback;
  const progress = at > 0 && at >= seg.start && at <= seg.end ? segmentProgress(seg, at) : 0;
  const isCjk = /[\u4e00-\u9fff]/.test(seg.text);
  const origChunk = pieceAt(seg.text.trim(), isCjk, progress).trim();
  const zhRaw = items?.[pick]?.trim();
  const zhChunk = zhRaw ? pieceAt(zhRaw, true, progress).trim() : fallback.zh;
  return {
    orig: origChunk || fallback.orig,
    zh: zhChunk || fallback.zh,
  };
}

export interface SubtitleStyleEditorProps {
  ep?: Episode;
  video: boolean;
  surface: "popover" | "settings";
  snapshotKey?: number | string;
  onOpenSettings?: () => void;
}

export function SubtitleStyleEditor({
  ep,
  video,
  surface,
  snapshotKey = 0,
  onOpenSettings,
}: SubtitleStyleEditorProps) {
  useLang((s) => s.lang);
  const isSettings = surface === "settings";
  const [fontOpen, setFontOpen] = useState(false);

  const s = useStore(useShallow((x) => {
    const target = ep ?? x.current;
    return {
      target,
      subtitleSize: x.settings.subtitleSize,
      subtitleScale: x.settings.subtitleScale,
      subtitleOrigScale: x.settings.subtitleOrigScale,
      subtitleLift: x.settings.subtitleLift,
      subtitleMode: isSettings ? x.settings.subtitleMode : subtitleModeFor(x.settings, target),
      subtitleOrder: x.settings.subtitleOrder ?? "zh-first",
      subtitleFont: (x.settings.subtitleFont ?? "sans") as FontId,
      subtitleLook: x.settings.subtitleLook ?? "outline",
      subtitleZhColor: x.settings.subtitleZhColor,
      subtitleOrigColor: x.settings.subtitleOrigColor,
    };
  }));
  const save = useStore((x) => x.saveSettings);
  const origFirst = s.subtitleOrder === "orig-first";
  const bilingual = s.subtitleMode === "bilingual";

  const [selectedLine, setSelectedLine] = useState<LineKey>(() => (origFirst ? "orig" : "zh"));
  const activeLine: LineKey = s.subtitleMode === "translation"
    ? "zh"
    : s.subtitleMode === "original"
      ? "orig"
      : selectedLine;

  const [sample, setSample] = useState<{ orig: string; zh: string }>(() => sampleSubtitle(s.target?.id));
  useEffect(() => {
    setSample(sampleSubtitle(s.target?.id));
    setFontOpen(false);
    if (s.subtitleMode === "bilingual") setSelectedLine(origFirst ? "orig" : "zh");
  }, [snapshotKey, s.target?.id]);

  const saveMode = (v: SubtitleMode) => {
    if (isSettings) {
      void save({ subtitleMode: v });
    } else {
      const st = useStore.getState();
      void save(subtitleModePatch(st.settings, ep ?? st.current, v));
    }
    if (v === "translation") setSelectedLine("zh");
    else if (v === "original") setSelectedLine("orig");
  };

  const zhColor = normalizeSubColor(s.subtitleZhColor);
  const origColor = normalizeSubColor(s.subtitleOrigColor);
  const activeColor = activeLine === "zh" ? zhColor : origColor;
  const activeScale = activeLine === "zh" ? subScale(s) : origScale(s);
  const setActiveScale = (v: number) => (activeLine === "zh" ? setZhOnlyScale(v) : setOrigScale(v));
  const setActiveColor = (hex: string | undefined, lazy?: boolean) => {
    if (activeLine === "zh") void save({ subtitleZhColor: hex }, lazy);
    else void save({ subtitleOrigColor: hex }, lazy);
  };
  const isCustomColor = !!activeColor && !isSwatchColor(activeColor);
  const activeScene = useMemo(() => matchSubScenePreset({
    zh: zhColor,
    orig: origColor,
    order: s.subtitleOrder,
    look: s.subtitleLook,
  }), [zhColor, origColor, s.subtitleOrder, s.subtitleLook]);

  const changed = Boolean(
    s.subtitleLift
    || s.subtitleScale != null
    || s.subtitleOrigScale != null
    || zhColor
    || origColor
    || s.subtitleFont !== "sans"
    || s.subtitleLook !== "outline"
    || s.subtitleOrder !== "zh-first",
  );

  const resetAll = () => void save({
    subtitleScale: undefined,
    subtitleOrigScale: undefined,
    subtitleLift: undefined,
    subtitleZhColor: undefined,
    subtitleOrigColor: undefined,
    subtitleFont: undefined,
    subtitleLook: undefined,
    subtitleOrder: "zh-first",
  });

  const activeLineLabel = activeLine === "zh" ? t("中文") : t("原文");
  const lineSwitchOrder: [LineKey, string][] = origFirst
    ? [["orig", t("原文")], ["zh", t("中文")]]
    : [["zh", t("中文")], ["orig", t("原文")]];

  const renderStageLine = (key: LineKey) => {
    const isZh = key === "zh";
    if (isZh && s.subtitleMode === "original") return null;
    if (!isZh && s.subtitleMode === "translation") return null;
    const isSelected = activeLine === key;
    const text = isZh ? sample.zh : sample.orig;
    const label = isZh ? t("中文") : t("原文");
    return (
      <Tooltip key={key} label={bilingual && !isSelected ? t("点此调整{line}", { line: label }) : ""} disabled={!bilingual || isSelected}>
        <button
          type="button"
          className={`sub-stage-line ${isZh ? "is-zh" : "is-orig"}${isSelected && bilingual ? " selected" : ""}${!bilingual ? " solo" : ""}`}
          aria-pressed={isSelected}
          aria-label={t("编辑{line}字幕", { line: label })}
          onClick={() => setSelectedLine(key)}
        >
          <span>{text}</span>
        </button>
      </Tooltip>
    );
  };

  return (
    <div className={`sub-editor${isSettings ? " in-settings" : ""}`}>
      <div className="sub-tune-mode">
        <Seg
          value={s.subtitleMode}
          options={[["bilingual", t("双语")], ["translation", t("中文")], ["original", t("原文")], ["off", t("无字幕")]]}
          onChange={saveMode}
        />
      </div>

      {s.subtitleMode === "off" ? (
        <div className="sub-stage-off">
          <p className="muted small">{t("画面字幕已关闭")}</p>
          <button type="button" className="btn ghost sm" onClick={() => saveMode("bilingual")}>{t("开启双语字幕")}</button>
        </div>
      ) : (
        <>
          <div className={`sub-stage${video ? ` is-video look-${s.subtitleLook}` : " is-audio"}`}>
            <div className="sub-stage-bar">
              {bilingual ? (
                <div className="sub-stage-switch" role="tablist" aria-label={t("选择要调整的字幕行")}>
                  {lineSwitchOrder.map(([key, label]) => (
                    <button
                      key={key}
                      type="button"
                      role="tab"
                      aria-selected={activeLine === key}
                      className={activeLine === key ? "on" : ""}
                      onClick={() => setSelectedLine(key)}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              ) : (
                <span className="sub-stage-tag">{activeLineLabel}</span>
              )}

              <div className="sub-stage-tools">
                {bilingual && (
                  <Tooltip label={t("切换中英文上下顺序")}>
                    <button
                      type="button"
                      className="sub-stage-pill"
                      aria-label={t("切换中英文上下顺序")}
                      onClick={() => void save({ subtitleOrder: origFirst ? "zh-first" : "orig-first" })}
                    >
                      <ArrowUpDown size={11} />
                      <span>{t("换序")}</span>
                    </button>
                  </Tooltip>
                )}
                {video && (
                  <Tooltip label={t("切换字幕黑底背景显示")}>
                    <button
                      type="button"
                      className={`sub-stage-pill${s.subtitleLook === "box" ? " on" : ""}`}
                      aria-pressed={s.subtitleLook === "box"}
                      aria-label={t("切换字幕黑底背景显示")}
                      onClick={() => void save({ subtitleLook: s.subtitleLook === "box" ? "outline" : "box" })}
                    >
                      <Layers size={11} />
                      <span>{s.subtitleLook === "box" ? t("有背景") : t("无背景")}</span>
                    </button>
                  </Tooltip>
                )}
              </div>
            </div>

            <div className="sub-stage-canvas">
              <div className="sub-box">
                {origFirst ? [renderStageLine("orig"), renderStageLine("zh")] : [renderStageLine("zh"), renderStageLine("orig")]}
              </div>
            </div>
          </div>

          <div className="sub-tune-direct">
            {video && (
              <div className="sub-tune-row">
                <span className="sub-tune-key">{activeLineLabel}</span>
                <div className="sub-swatch-list" role="radiogroup" aria-label={t("{line}字幕颜色", { line: activeLineLabel })}>
                  {SUB_COLOR_SWATCHES.map((sw) => {
                    const on = activeColor === sw.hex || (!activeColor && sw.id === "white");
                    const name = colorName(sw.id);
                    return (
                      <Tooltip key={sw.id} label={name}>
                        <button
                          type="button"
                          role="radio"
                          aria-checked={on}
                          aria-label={t("{line}字幕颜色：{color}", { line: activeLineLabel, color: name })}
                          className={`sub-swatch${on ? " on" : ""}`}
                          style={{ "--swatch": sw.hex } as React.CSSProperties}
                          onClick={() => setActiveColor(sw.id === "white" && !activeColor ? undefined : sw.hex)}
                        >
                          {on && <Check size={11} strokeWidth={2.8} />}
                        </button>
                      </Tooltip>
                    );
                  })}
                  <Tooltip label={isCustomColor ? `${t("自定义颜色")} (${activeColor})` : t("自定义颜色")}>
                    <label
                      className={`sub-swatch sub-swatch-custom${isCustomColor ? " on" : ""}${isCustomColor && isDarkHex(activeColor) ? " is-dark" : ""}`}
                      style={isCustomColor ? ({ "--swatch": activeColor } as React.CSSProperties) : undefined}
                    >
                      <input
                        type="color"
                        value={activeColor ?? "#ffd54f"}
                        aria-label={t("{line}自定义颜色", { line: activeLineLabel })}
                        onChange={(e) => setActiveColor(normalizeSubColor(e.target.value), true)}
                      />
                      {isCustomColor ? <Check size={11} strokeWidth={2.8} /> : <Palette size={11} strokeWidth={2} />}
                    </label>
                  </Tooltip>
                </div>
              </div>
            )}

            <div className="sub-tune-row">
              <span className="sub-tune-key">{t("字号")}</span>
              <div className="sub-size-stepper">
                <button
                  type="button"
                  className="sub-step-btn"
                  aria-label={t("减小{line}字幕", { line: activeLineLabel })}
                  disabled={activeScale <= SCALE_MIN + 0.001}
                  onClick={() => setActiveScale(activeScale - 0.1)}
                >
                  A-
                </button>
                <input
                  type="range"
                  min={SCALE_MIN * 100}
                  max={SCALE_MAX * 100}
                  step={5}
                  value={Math.round(activeScale * 100)}
                  aria-label={t("{line}字幕大小", { line: activeLineLabel })}
                  onChange={(e) => setActiveScale(Number(e.target.value) / 100)}
                />
                <button
                  type="button"
                  className="sub-step-btn"
                  aria-label={t("增大{line}字幕", { line: activeLineLabel })}
                  disabled={activeScale >= SCALE_MAX - 0.001}
                  onClick={() => setActiveScale(activeScale + 0.1)}
                >
                  A+
                </button>
                <span className="num sub-size-num">{Math.round(activeScale * 100)}%</span>
              </div>
            </div>
          </div>

          {video && (
            <div className="sub-scene-row" role="radiogroup" aria-label={t("字幕场景风格")}>
              {SUB_SCENE_PRESETS.map((sc) => {
                const on = activeScene === sc.id;
                const firstDot = sc.order === "orig-first" ? sc.previewOrig : sc.previewZh;
                const secondDot = sc.order === "orig-first" ? sc.previewZh : sc.previewOrig;
                return (
                  <button
                    key={sc.id}
                    type="button"
                    role="radio"
                    aria-checked={on}
                    className={`sub-scene-chip${on ? " on" : ""}`}
                    onClick={() => {
                      void save({
                        subtitleZhColor: sc.zh,
                        subtitleOrigColor: sc.orig,
                        subtitleOrder: sc.order,
                        subtitleLook: sc.look,
                      });
                      if (bilingual) setSelectedLine(sc.order === "orig-first" ? "orig" : "zh");
                    }}
                  >
                    <span className="sub-scene-dots" aria-hidden>
                      <i style={{ background: firstDot }} />
                      <i style={{ background: secondDot }} />
                    </span>
                    <span>{sceneName(sc.id)}</span>
                  </button>
                );
              })}
            </div>
          )}

          {isSettings && (
            <div className="sub-tune-row sub-settings-font-row">
              <span className="sub-tune-key">{t("字体")}</span>
              <Seg<FontId>
                value={s.subtitleFont}
                options={[
                  ["system", t("系统")],
                  ["sans", t("黑体")],
                  ["serif", t("宋体")],
                  ["kai", t("文楷")],
                ]}
                onChange={(v) => void save({ subtitleFont: v })}
              />
              <button type="button" className="link-btn sub-settings-reset" disabled={!changed} onClick={resetAll}>
                {t("恢复默认")}
              </button>
            </div>
          )}

          {!isSettings && fontOpen && (
            <div className="sub-font-drawer">
              <Seg<FontId>
                value={s.subtitleFont}
                options={[
                  ["system", t("系统")],
                  ["sans", t("黑体")],
                  ["serif", t("宋体")],
                  ["kai", t("文楷")],
                ]}
                onChange={(v) => void save({ subtitleFont: v })}
              />
            </div>
          )}
        </>
      )}

      {!isSettings && (
        <div className="sub-tune-foot">
          <button
            type="button"
            className={`sub-font-trigger${fontOpen ? " on" : ""}`}
            aria-expanded={fontOpen}
            disabled={s.subtitleMode === "off"}
            onClick={() => setFontOpen((v) => !v)}
          >
            <span>{t("字体：{name}", { name: fontShortName(s.subtitleFont) })}</span>
            <ChevronDown size={12} className={fontOpen ? "rot" : ""} />
          </button>
          <div className="sub-foot-right">
            <button type="button" className="link-btn" disabled={!changed} onClick={resetAll}>
              {t("恢复默认")}
            </button>
            {onOpenSettings && (
              <button type="button" className="link-btn" onClick={onOpenSettings}>
                {t("全部设置 ›")}
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
