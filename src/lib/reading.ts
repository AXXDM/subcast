// Settings › 阅读与字幕 take effect as CSS variables on the root, so every subtitle (video, audio, full screen)
// and the Q&A follow one set of values. Web fonts load only when chosen.
import { useEffect } from "react";
import { useShallow } from "zustand/react/shallow";
import { useStore } from "../store";
import { POSTER_FONTS, loadCss } from "./poster";
import { t } from "./i18n";
import type { Settings } from "./settings";
import { normalizeSubColor } from "./subtitleColors";

export const SUB_SCALE = { s: 0.86, m: 1, l: 1.18, xl: 1.38 } as const;
/** Subtitle fonts: the system's, or the poster's open-source ones (loaded from a CDN when picked). */
export const SUB_FONTS = { system: "", serif: "serif", kai: "kai", sans: "sans" } as const;

export const SCALE_MIN = 0.7, SCALE_MAX = 2;

/** The subtitle size multiplier in use: the one picked on the video, else the size picked in settings. */
export function subScale(s: Pick<Settings, "subtitleScale" | "subtitleSize">): number {
  return s.subtitleScale ?? SUB_SCALE[s.subtitleSize ?? "m"];
}

/** The original-language line's multiplier: its own when set, else the same as the Chinese line. */
export function origScale(s: Pick<Settings, "subtitleScale" | "subtitleSize" | "subtitleOrigScale">): number {
  return s.subtitleOrigScale ?? subScale(s);
}

export const CHAT_MIN = 0.85, CHAT_MAX = 1.5;

/** AI answers' text size multiplier: the slider's, else the old "标准 / 大". */
export function chatScaleOf(s: Pick<Settings, "chatScale" | "chatSize">): number {
  return s.chatScale ?? (s.chatSize === "l" ? 1.12 : 1);
}

const clampScale = (v: number) => Math.round(Math.min(SCALE_MAX, Math.max(SCALE_MIN, v)) * 20) / 20;

/** Chinese line size. Until the original line has its own size, it moves along. */
export function setSubScale(v: number) {
  const scale = clampScale(v);
  void useStore.getState().saveSettings({ subtitleScale: scale }, true);
  return scale;
}

/** Chinese line size set independently (pins original line scale if not yet split, for direct-manipulation editing). */
export function setZhOnlyScale(v: number) {
  const s = useStore.getState().settings;
  const scale = clampScale(v);
  const patch: Partial<Settings> = { subtitleScale: scale };
  if (s.subtitleOrigScale == null) patch.subtitleOrigScale = origScale(s);
  void useStore.getState().saveSettings(patch, true);
  return scale;
}

/** Original-language line size, set on its own. */
export function setOrigScale(v: number) {
  const scale = clampScale(v);
  void useStore.getState().saveSettings({ subtitleOrigScale: scale }, true);
  return scale;
}

/** ⌘= / ⌘-: both lines one step bigger or smaller, said in a toast. */
export function stepSubScale(dir: 1 | -1) {
  const s = useStore.getState().settings;
  const zh = clampScale(subScale(s) + dir * 0.1);
  const patch: Partial<Settings> = { subtitleScale: zh };
  if (s.subtitleOrigScale != null) patch.subtitleOrigScale = clampScale(s.subtitleOrigScale + dir * 0.1);
  void useStore.getState().saveSettings(patch, true);
  useStore.getState().notify(t("字幕大小 {n}%", { n: Math.round(zh * 100) }));
}

/** Where dragging left the video subtitles, kept within the picture. */
export function setSubLift(v: number) {
  void useStore.getState().saveSettings({ subtitleLift: Math.round(Math.min(70, Math.max(-4, v)) * 10) / 10 }, true);
}

export const READ_SIZE = { sm: "14.5px", md: "16px", lg: "18px" } as const;
export const READ_LEADING = { tight: "1.65", normal: "1.85", loose: "2.05" } as const;

export function useReadingSettings() {
  // Only these fields: subscribing to all settings re-rendered the whole app on any change.
  const s = useStore(useShallow((x) => ({
    subtitleSize: x.settings.subtitleSize,
    subtitleScale: x.settings.subtitleScale,
    subtitleOrigScale: x.settings.subtitleOrigScale,
    subtitleLift: x.settings.subtitleLift,
    subtitleFont: x.settings.subtitleFont,
    subtitleLook: x.settings.subtitleLook,
    subtitleOrder: x.settings.subtitleOrder,
    subtitleZhColor: x.settings.subtitleZhColor,
    subtitleOrigColor: x.settings.subtitleOrigColor,
    chatSize: x.settings.chatSize,
    chatScale: x.settings.chatScale,
    audioNextLine: x.settings.audioNextLine,
    readFont: x.settings.readFont,
    readSize: x.settings.readSize,
    readLeading: x.settings.readLeading,
    readPaper: x.settings.readPaper,
    readStamps: x.settings.readStamps,
  })));
  useEffect(() => {
    const root = document.documentElement.style;
    root.setProperty("--sub-scale", String(subScale(s)));
    root.setProperty("--sub-orig-scale", String(origScale(s)));
    root.setProperty("--sub-lift", `${s.subtitleLift ?? 0}cqh`);
    root.setProperty("--chat-scale", String(chatScaleOf(s)));
    const f = POSTER_FONTS.find((x) => x.id === SUB_FONTS[s.subtitleFont ?? "sans"]);
    if (f?.css) void loadCss(f.css).catch(() => {});
    root.setProperty("--sub-font", f ? `${f.family}, var(--font, system-ui)` : "inherit");
    document.documentElement.dataset.subLook = s.subtitleLook ?? "outline";
    document.documentElement.dataset.subOrder = s.subtitleOrder ?? "zh-first";
    document.documentElement.dataset.nextLine = s.audioNextLine ? "on" : "off";
    const zhColor = normalizeSubColor(s.subtitleZhColor);
    const origColor = normalizeSubColor(s.subtitleOrigColor);
    if (zhColor) root.setProperty("--sub-zh-color", zhColor);
    else root.removeProperty("--sub-zh-color");
    if (origColor) root.setProperty("--sub-orig-color", origColor);
    else root.removeProperty("--sub-orig-color");

    const rf = s.readFont && s.readFont !== "sans" ? POSTER_FONTS.find((x) => x.id === s.readFont) : null;
    if (rf?.css) void loadCss(rf.css).catch(() => {});
    root.setProperty("--read-font", rf ? `${rf.family}, var(--font, system-ui)` : "var(--font, system-ui)");
    root.setProperty("--read-size", READ_SIZE[s.readSize ?? "md"]);
    root.setProperty("--read-leading", READ_LEADING[s.readLeading ?? "normal"]);
    document.documentElement.dataset.readPaper = s.readPaper ?? "default";
    document.documentElement.dataset.readStamps = s.readStamps ?? "show";
  }, [s.subtitleSize, s.subtitleScale, s.subtitleOrigScale, s.subtitleLift, s.subtitleFont, s.subtitleLook, s.subtitleOrder, s.subtitleZhColor, s.subtitleOrigColor, s.chatSize, s.chatScale, s.audioNextLine, s.readFont, s.readSize, s.readLeading, s.readPaper, s.readStamps]);

  useEffect(() => {
    if (s.readStamps !== "hide") {
      delete document.documentElement.dataset.readStampsPeek;
      return;
    }
    const onDown = (e: KeyboardEvent) => {
      if (e.key === "Alt" && !e.metaKey && !e.ctrlKey) document.documentElement.dataset.readStampsPeek = "on";
    };
    const onClear = (e?: KeyboardEvent) => {
      if (!e || e.key === "Alt") delete document.documentElement.dataset.readStampsPeek;
    };
    const onBlur = () => { delete document.documentElement.dataset.readStampsPeek; };
    window.addEventListener("keydown", onDown);
    window.addEventListener("keyup", onClear);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("keydown", onDown);
      window.removeEventListener("keyup", onClear);
      window.removeEventListener("blur", onBlur);
      delete document.documentElement.dataset.readStampsPeek;
    };
  }, [s.readStamps]);
}
