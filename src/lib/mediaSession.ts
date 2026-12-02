// Integrates macOS Control Center / hardware media keys with Web MediaSession API.
import { showName } from "./picks";
import { useStore } from "../store";
import { playNextInQueue } from "./library";

let started = false;

/** Subscribes `navigator.mediaSession` to playback state, metadata, position, and hardware keys. */
export function startMediaSession() {
  if (started || typeof navigator === "undefined" || !("mediaSession" in navigator)) return;
  started = true;
  const ms = navigator.mediaSession;

  const safeAction = (action: MediaSessionAction, handler: MediaSessionActionHandler) => {
    try { ms.setActionHandler(action, handler); } catch { /* Unsupported in some WebViews */ }
  };

  safeAction("play", () => {
    const s = useStore.getState();
    if (!s.playing) s.player?.play?.();
  });
  safeAction("pause", () => {
    const s = useStore.getState();
    if (s.player?.pause) s.player.pause();
    else if (s.playing) s.player?.toggle();
  });
  safeAction("seekbackward", (d) => {
    const s = useStore.getState();
    const step = d.seekOffset ?? s.settings.skipBack ?? 15;
    s.player?.seek(Math.max(0, s.time - step));
  });
  safeAction("seekforward", (d) => {
    const s = useStore.getState();
    const step = d.seekOffset ?? s.settings.skipForward ?? 30;
    s.player?.seek(Math.max(0, s.time + step));
  });
  safeAction("seekto", (d) => {
    if (typeof d.seekTime === "number") useStore.getState().player?.seek(d.seekTime);
  });
  safeAction("nexttrack", () => {
    void playNextInQueue();
  });
  safeAction("previoustrack", () => {
    const s = useStore.getState();
    if (s.time > 5) {
      s.player?.seek(0);
    } else {
      const step = s.settings.skipBack ?? 15;
      s.player?.seek(Math.max(0, s.time - step));
    }
  });
  safeAction("stop", () => {
    const s = useStore.getState();
    if (s.player?.pause) s.player.pause();
    else if (s.playing) s.player?.toggle();
  });

  let lastMetaId = "";
  let lastId = "";
  let lastPlaying = false;
  let lastRate = 1;
  let lastSec = -1;
  let lastLen = -1;
  let lastPosTime = -1;
  let lastPosUpdate = 0;

  const sync = () => {
    const { current, playing, time, length, settings } = useStore.getState();
    const id = current?.id ?? "";
    const rate = settings.playbackRate || 1;
    const sec = Math.floor(time);
    const len = Math.floor(length);
    if (id === lastId && playing === lastPlaying && rate === lastRate && sec === lastSec && len === lastLen) {
      return;
    }

    const stateChanged = id !== lastId || playing !== lastPlaying || rate !== lastRate;
    const jumped = Math.abs(time - lastPosTime) > 3;
    lastId = id;
    lastPlaying = playing;
    lastRate = rate;
    lastSec = sec;
    lastLen = len;

    ms.playbackState = !current ? "none" : playing ? "playing" : "paused";

    if (current && current.id !== lastMetaId && typeof MediaMetadata !== "undefined") {
      lastMetaId = current.id;
      ms.metadata = new MediaMetadata({
        title: current.title,
        artist: current.showTitle ? showName(current.showTitle) : "SubCast",
        artwork: current.cover ? [{ src: current.cover }] : [],
      });
    } else if (!current && lastMetaId) {
      lastMetaId = "";
      ms.metadata = null;
    }

    const now = Date.now();
    if (
      current
      && length > 0
      && typeof ms.setPositionState === "function"
      && (stateChanged || jumped || now - lastPosUpdate > 1000)
    ) {
      lastPosUpdate = now;
      lastPosTime = time;
      try {
        ms.setPositionState({
          duration: length,
          playbackRate: rate,
          position: Math.min(Math.max(0, time), length),
        });
      } catch {
        // Ignore invalid transient durations.
      }
    }
  };

  sync();
  useStore.subscribe(sync);
}
