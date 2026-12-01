// Sleep timer for audio/video playback: supports N-minute countdowns and "stop after this episode".
import { create } from "zustand";
import { useStore } from "../store";

export type SleepPreset = 15 | 30 | 45 | 60 | "episode";

interface SleepTimerState {
  mode: "off" | "countdown" | "episode";
  /** Timestamp (ms) when countdown stops playback. */
  endAt: number | null;
  /** Remaining whole seconds for UI display. */
  remainingSec: number;
}

export const useSleepTimer = create<SleepTimerState>(() => ({
  mode: "off",
  endAt: null,
  remainingSec: 0,
}));

let timerId = 0;

function stopPlayback() {
  const s = useStore.getState();
  if (s.player?.pause) s.player.pause();
  else if (s.playing) s.player?.toggle();
  s.set({ playWhenReady: null });
}

function clearTicker() {
  if (timerId) {
    window.clearInterval(timerId);
    timerId = 0;
  }
}

export function clearSleepTimer() {
  clearTicker();
  useSleepTimer.setState({ mode: "off", endAt: null, remainingSec: 0 });
}

export function setSleepTimer(preset: SleepPreset) {
  clearTicker();
  if (preset === "episode") {
    useSleepTimer.setState({ mode: "episode", endAt: null, remainingSec: 0 });
    return;
  }
  const endAt = Date.now() + preset * 60_000;
  useSleepTimer.setState({ mode: "countdown", endAt, remainingSec: preset * 60 });
  timerId = window.setInterval(() => {
    const left = Math.max(0, Math.ceil((endAt - Date.now()) / 1000));
    if (left <= 0) {
      clearSleepTimer();
      stopPlayback();
    } else {
      useSleepTimer.setState({ remainingSec: left });
    }
  }, 1000);
}

/** Called right when an episode finishes playing. Returns true if sleep timer consumed playback (caller must not playNext). */
export function consumeEndOfEpisodeSleepTimer(): boolean {
  if (useSleepTimer.getState().mode !== "episode") return false;
  clearSleepTimer();
  useStore.getState().set({ playWhenReady: null, playing: false });
  return true;
}

export function formatSleepRemaining(sec: number): string {
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
}
