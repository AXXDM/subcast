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

  let lastMetaId = "";
  let lastPosUpdate = 0;

  const sync = () => {
    const { current, playing, time, length, settings } = useStore.getState();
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
    if (current && length > 0 && now - lastPosUpdate > 1000 && typeof ms.setPositionState === "function") {
      lastPosUpdate = now;
      try {
        ms.setPositionState({
          duration: length,
          playbackRate: settings.playbackRate || 1,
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
