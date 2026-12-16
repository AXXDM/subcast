/**
 * [INPUT]: depends on @tauri-apps/api/window (getCurrentWindow) and ../store (useStore).
 * [OUTPUT]: exports wantsOriginalAudio, switchToOriginalAudio, toggleTheater.
 * [POS]: shared playback action helpers decoupled from Players.tsx to avoid circular imports with playback popovers.
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { getCurrentWindow } from "@tauri-apps/api/window";
import { useStore } from "../store";

const ORIGINAL_KEY = "subcast-yt-original";
function originalIds(): string[] {
  try { return JSON.parse(localStorage.getItem(ORIGINAL_KEY) ?? "[]"); }
  catch { return []; }
}

/** True when the listener opted this YouTube video into the direct stream to avoid AI-dubbed audio. */
export const wantsOriginalAudio = (videoId?: string) => !!videoId && originalIds().includes(videoId);

/** Asks the video on screen to switch to its original audio (SubtitleTune's "换成原声"). */
export function switchToOriginalAudio(videoId?: string) {
  if (!videoId) return;
  if (!wantsOriginalAudio(videoId)) {
    try { localStorage.setItem(ORIGINAL_KEY, JSON.stringify([...originalIds(), videoId].slice(-500))); }
    catch { /* storage unavailable */ }
  }
  window.dispatchEvent(new CustomEvent("subcast-original-audio", { detail: videoId }));
}

/** Full screen for the video: the window goes full screen and the video fills it, with its subtitles. A layout
 *  mode rather than the element Fullscreen API, which the macOS WebView doesn't enable. */
export function toggleTheater(on?: boolean) {
  const s = useStore.getState();
  const next = on ?? !s.theater;
  if (next && !document.querySelector(".video")) return false;
  s.set({ theater: next });
  void getCurrentWindow().setFullscreen(next).catch(() => {});
}
