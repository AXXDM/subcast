import { useShallow } from "zustand/react/shallow";
import { useEffect, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { openUrl } from "@tauri-apps/plugin-opener";
import { Check, ExternalLink, HardDriveDownload, ListMusic, Loader2, Maximize2, Minimize2, Pause, Play, RotateCcw, RotateCw, Scissors, SlidersHorizontal, Volume1, Volume2, VolumeX } from "lucide-react";
import { followVolume, gainOf, setLevel, toggleMute, useVolume } from "../lib/volume";
import { switchToOriginalAudio, toggleTheater, wantsOriginalAudio } from "../lib/playerActions";
import { api, browserLocked, errorText, isBotCheck, needsBrowserAccess, signInExpired, type Episode } from "../lib/api";
import { chapterAt, type Chapter } from "../lib/chapters";
import { useClipMark } from "../lib/clipMark";
import { useYouTubeSignIn } from "./YouTubeAccount";
import { BrowserAccess } from "./BrowserAccess";
import { SleepTimerPopover } from "./SleepTimerPopover";
import { SubtitleTune } from "./SubtitleTune";
import { DubButton } from "./DubButton";
import { useLab } from "../lib/labs";
import { Popover } from "./Popover";
import { Tooltip } from "./Tooltip";
import { clock } from "../lib/format";
import { hasProxyChangedSinceLaunch, isYouTubeEmbedUnreachable, loadYouTube, markYouTubeEmbedUnreachable } from "../lib/youtube";
import { offerPlayer, saveLocalCheckpoint, useStore, withdrawPlayer, type PlayerHandle } from "../store";
import { useClipTools } from "../lib/clipTools";
import { subtitleModeFor, subtitleModePatch } from "../lib/settings";
import { IS_MAC, t, tr } from "../lib/i18n";
import { audioSrc, noteCached, triggerVideoCache, useOffline } from "../lib/offline";
import { alignCurrent, toContent, toPlay } from "../lib/timemap";
import { useJobs } from "../lib/jobs";
import { convertFileSrc } from "@tauri-apps/api/core";
import { playNext, toggleQueueDrawer, useLibrary } from "../lib/library";
import { consumeEndOfEpisodeSleepTimer } from "../lib/sleepTimer";
import { markEnded, notePlaybackProgress } from "../lib/watched";
import { useZh } from "../lib/zh";
import { SeekHighlights } from "./HighlightViews";
import { audioRoute, plog } from "../lib/playbackLog";

const SAVE_EVERY = 10;
/** Starts an episode as soon as its player exists: right away when it does, or when it appears (a YouTube
 *  player takes a moment to load). Replaces "wait 400 ms and hope". */
export function playSoon(id: string) {
  const s = useStore.getState();
  waiting(true);
  if (s.current?.id === id && s.player) { s.player.play(); return; }
  s.set({ playWhenReady: id });
}
useStore.subscribe((s, prev) => {
  if (!s.player || s.player === prev.player) return;
  const p = s.player;
  // A seek asked for before the player existed (a chapter link in the notes) starts playback from there.
  if (s.seekWhenReady && s.seekWhenReady.id === s.current?.id) {
    const { at } = s.seekWhenReady;
    const play = s.playWhenReady === s.current?.id;
    useStore.setState({ seekWhenReady: null, playWhenReady: null });
    window.setTimeout(() => { p.seek(at); if (play) p.play(); }, 0);
  } else if (s.playWhenReady && s.current?.id === s.playWhenReady) {
    useStore.setState({ playWhenReady: null });
    window.setTimeout(() => p.play(), 0);
  }
});

// Videos whose owners forbid embedding, remembered so they go straight to the direct stream next time
// instead of waiting for the embedded player to load and refuse.
const BLOCKED_KEY = "subcast-yt-blocked-v2";
const sessionBlocked = new Set<string>();
function blockedIds(): string[] { try { return JSON.parse(localStorage.getItem(BLOCKED_KEY) ?? "[]"); } catch { return []; } }
export const wasBlocked = (videoId?: string) => !!videoId && (sessionBlocked.has(videoId) || blockedIds().includes(videoId));
function markBlocked(videoId?: string) {
  if (!videoId || blockedIds().includes(videoId)) return;
  try { localStorage.setItem(BLOCKED_KEY, JSON.stringify([...blockedIds(), videoId].slice(-500))); } catch { /* storage unavailable */ }
}

export { switchToOriginalAudio, toggleTheater, wantsOriginalAudio };

/** Playback asked for, sound not there yet: the controls show it, and say more if it takes long. */
export const waiting = (on: boolean) => {
  const s = useStore.getState();
  if (on) plog.wantPlay();
  if (on ? !s.loadingSince : s.loadingSince) s.set({ loadingSince: on ? Date.now() : null });
};
/** The play/pause button: while playback is still loading it cancels the request (it shows a pause on hover),
 *  even before a player exists (the direct stream is still being fetched). */
export function pressPlay() {
  const s = useStore.getState();
  if (s.loadingSince && !s.player) { s.set({ loadingSince: null, playWhenReady: null, playing: false }); return; }
  s.player?.toggle();
}
/** The current episode is loading and has been for at least `after` ms (re-renders when that moment comes). */
/** A click on a video (its poster or picture): this episode's player toggles; before it exists (still loading, or
 *  another episode holds the controls) the episode is loaded and plays as soon as its player is ready. */
function toggleVideo(ep: Episode) {
  const s = useStore.getState();
  if (s.player && s.player.episodeId === ep.id) { s.player.toggle(); return; }
  s.load(ep);
  playSoon(ep.id);
}
export function useLoadingFor(id: string | undefined, after = 0): boolean {
  const since = useStore((s) => (id && s.current?.id === id ? s.loadingSince ?? null : null));
  const [, tick] = useState(0);
  useEffect(() => {
    if (!since || !after) return;
    const left = since + after - Date.now();
    if (left <= 0) return;
    const timer = window.setTimeout(() => tick((n) => n + 1), left + 50);
    return () => window.clearTimeout(timer);
  }, [since, after]);
  return !!since && Date.now() - since >= after;
}
/** Spinner that turns into a pause sign on hover: loading, and a click cancels it. */
export function LoadingIcon({ size }: { size: number }) {
  return <span className="loading-icon"><Loader2 size={size} className="spin" /><Pause size={size} fill="currentColor" className="loading-cancel" /></span>;
}
let lastSaved = 0;
// Listening time: wall-clock time while playing, at most 2 s per tick (a seek or a sleeping laptop adds
// nothing), flushed every 20 s and on pause.
let heard = { id: "", show: "", secs: 0, at: 0, translated: false };
function flushHeard() {
  if (heard.secs >= 1) void api.logListen(heard.id, heard.show, heard.secs, heard.translated).catch(() => {});
  heard.secs = 0;
}
export function noteListening(ep: Episode, playing: boolean) {
  const now = performance.now();
  if (heard.id !== ep.id) { flushHeard(); heard = { id: ep.id, show: ep.showId, secs: 0, at: now, translated: false }; }
  if (playing && heard.at) heard.secs += Math.min(2, (now - heard.at) / 1000);
  heard.at = playing ? now : 0;
  const subMode = subtitleModeFor(useStore.getState().settings, ep);
  heard.translated ||= subMode !== "original" && subMode !== "off";
  if (heard.secs >= 20 || (!playing && heard.secs > 0)) flushHeard();
}

/** The current episode's time map, when its subtitles were made from another cut of the audio. */
const mapOf = (id: string) => { const a = useStore.getState().align; return a?.id === id ? a.map : null; };

/** Cumulative active playback seconds per episode so seeking to a late timestamp doesn't trigger immediate 1 GB caching. */
const watchedSecs = new Map<string, { secs: number; at: number }>();

/** `raw` is the audio element's clock; the store keeps subtitle time (src/lib/timemap.ts). Returns where the stretch
 *  only this audio has ends, while inside one. */
function track(ep: Episode, raw: number, length?: number, owner?: PlayerHandle | null): number | undefined {
  if (!Number.isFinite(raw) || raw < 0) return;
  const s = useStore.getState();
  if (s.current?.id !== ep.id) return;
  if (owner !== undefined && s.player !== owner) return;
  noteListening(ep, s.playing);
  const nowPerf = performance.now();
  const prevWatch = watchedSecs.get(ep.id) ?? { secs: 0, at: 0 };
  if (s.playing) {
    if (prevWatch.at > 0) prevWatch.secs += Math.min(2, (nowPerf - prevWatch.at) / 1000);
    prevWatch.at = nowPerf;
  } else {
    prevWatch.at = 0;
  }
  watchedSecs.set(ep.id, prevWatch);
  const { at: time, gapEnd } = toContent(mapOf(ep.id), raw);
  s.set({ time, rawTime: raw, gapEnd: gapEnd ?? null, ...(length ? { length } : {}) });
  if (ep.videoId && prevWatch.secs >= 600) triggerVideoCache(ep.videoId);
  if (Math.abs(time - lastSaved) > SAVE_EVERY) {
    lastSaved = time;
    saveLocalCheckpoint(ep.id, time);
    void api.setProgress(ep.id, time);
    notePlaybackProgress(ep, time, length || ep.duration);
  }
  return gapEnd;
}

/** Local copies that failed to play (deleted from the cache, or not readable): the original address is used. */
const brokenLocal = new Set<string>();
/** Where to play an episode from, skipping a local copy that already failed. */
function playable(ep: Episode): string | undefined {
  const s = audioSrc(ep);
  return s && brokenLocal.has(s) ? ep.audioUrl : s;
}
/** What failed, for the note the listener sees (MediaError codes). */
function mediaProblem(code?: number): string {
  if (code === 2) return t("网络中断");
  if (code === 3) return t("音频无法解码");
  return t("地址打不开或格式不支持");
}

interface AudioGraph {
  ctx: AudioContext;
  highpass: BiquadFilterNode;
  peaking: BiquadFilterNode;
  compressor: DynamicsCompressorNode;
  gain: GainNode;
}

const isLoopbackOrLocal = (url?: string) =>
  !url
  || url.startsWith("http://127.0.0.1:")
  || url.startsWith("http://localhost:")
  || url.startsWith("http://asset.localhost/")
  || url.startsWith("https://asset.localhost/")
  || url.startsWith("asset:")
  || url.startsWith("tauri:")
  || url.startsWith("blob:");

const isValidDuration = (d: number) => Number.isFinite(d) && d > 0;

/** The audio element lives at the app root so playback continues while browsing. */
export function AudioEngine() {
  const current = useStore((s) => s.current);
  const { rate, voiceBoost, showSkips, proxy } = useStore(
    useShallow((s) => ({
      rate: s.settings.playbackRate,
      voiceBoost: !!s.settings.voiceBoost,
      showSkips: s.settings.showSkips,
      proxy: s.settings.proxy,
    })),
  );
  const ref = useRef<HTMLAudioElement>(null);
  const handleRef = useRef<PlayerHandle | null>(null);
  const graphRef = useRef<AudioGraph | null>(null);
  const outroDone = useRef("");
  const retryTimer = useRef<number | undefined>(undefined);
  const pendingSeek = useRef<number | null>(null);
  const stallAttempts = useRef(0);
  const lastProgress = useRef<{ t: number; at: number }>({ t: 0, at: 0 });
  const [audioGen, setAudioGen] = useState(0);
  const audio = current && !current.videoId ? current : null;
  const saved = useOffline((s) => (audio ? (s.saved[audio.id] ?? s.cached[audio.id])?.path : undefined));
  // The address is fixed per episode so a download finishing mid-episode does not cut in; it takes over at the next pause.
  const [chosen, setChosen] = useState<{ id: string; src?: string } | null>(null);
  const rawSrc = audio ? (chosen?.id === audio.id ? chosen.src : playable(audio)) : undefined;
  const needsWebAudio = voiceBoost;
  const needsProxy = !!rawSrc && !isLoopbackOrLocal(rawSrc) && (needsWebAudio || rawSrc.startsWith("http://") || hasProxyChangedSinceLaunch());
  const [corsProxy, setCorsProxy] = useState<{ orig: string; proxy: string } | null>(null);
  const src = rawSrc && needsProxy && corsProxy?.orig === rawSrc ? corsProxy.proxy : rawSrc;
  const setSrc = (s?: string) => audio && setChosen({ id: audio.id, src: s });
  const resume = useRef(false);
  /** Subtitle time to carry over to the new file (its first time updates say 0 before it has loaded). */
  const carry = useRef<number | null>(null);
  /** Subtitle time of what plays now, read from the element: the store's copy lags by up to one time update, so a
   *  reload carried from it plays the last words again. */
  const playingAt = () => {
    const el = ref.current;
    return audio && el && el.readyState > 0 ? toContent(mapOf(audio.id), el.currentTime).at : useStore.getState().time;
  };
  /** What a failed load has tried for this episode: one retry of the address, then SubCast's own route to it. */
  const tries = useRef({ id: "", retried: false, routed: false, renewed: false });

  const safePlay = (el: HTMLAudioElement) => {
    void el.play().catch((err: any) => {
      if (err?.name !== "AbortError") waiting(false);
    });
  };

  // Save outgoing episode progress and reset per-episode state before switching to a new episode.
  const prevAudioRef = useRef<Episode | null>(null);
  useEffect(() => {
    const prev = prevAudioRef.current;
    const prevEl = ref.current;
    if (prev && prev.id !== audio?.id && prevEl && prevEl.readyState > 0 && prevEl.currentTime > 0) {
      const at = toContent(mapOf(prev.id), prevEl.currentTime).at;
      saveLocalCheckpoint(prev.id, at);
      void api.setProgress(prev.id, at);
      notePlaybackProgress(prev, at, isValidDuration(prevEl.duration) ? prevEl.duration : prev.duration);
    }
    prevAudioRef.current = audio;
    if (prev?.id !== audio?.id) {
      window.clearTimeout(retryTimer.current);
      retryTimer.current = undefined;
      tries.current = { id: audio?.id ?? "", retried: false, routed: false, renewed: false };
      carry.current = null;
      resume.current = false;
      outroDone.current = "";
      pendingSeek.current = null;
      stallAttempts.current = 0;
      lastProgress.current = { t: 0, at: performance.now() };
    }
  }, [audio?.id]);

  useEffect(() => { if (audio) plog.start("audio", audio.id, audio.title); }, [audio?.id]);
  useEffect(() => { if (audio && src) plog.route("audio", audio.id, audioRoute(src)); }, [audio?.id, src]);
  useEffect(() => {
    if (!audio) return;
    const next = playable(audio);
    if (chosen?.id !== audio.id || (!chosen.src && next)) setSrc(next);
  }, [audio?.id, audio?.audioUrl]);
  useEffect(() => {
    if (!audio || !saved || ref.current?.paused === false) return;
    const next = playable(audio);
    if (next === src) return;
    carry.current = playingAt();
    setSrc(next);
  }, [saved]);

  // Route remote audio through loopback proxy proactively for Web Audio DSP or plain http:// URLs.
  useEffect(() => {
    if (!needsProxy || !rawSrc || isLoopbackOrLocal(rawSrc)) return;
    if (corsProxy?.orig === rawSrc) return;
    let dead = false;
    void api.audioStream(rawSrc).then((proxy) => {
      if (dead) return;
      const el = ref.current;
      const st = useStore.getState();
      if (el && audio && st.current?.id === audio.id) {
        // The swap reloads the element, which resets it to paused: carry the play intent over even when the
        // direct address had not loaded anything yet (play pressed while it was still loading), or it spins forever.
        if (el.readyState > 0) carry.current = playingAt();
        resume.current = !el.paused || st.playing || !!st.loadingSince || resume.current;
      }
      setCorsProxy({ orig: rawSrc, proxy });
    }).catch(() => {});
    return () => { dead = true; };
  }, [needsProxy, rawSrc, audio?.id, proxy]);

  // Once a MediaElementAudioSourceNode attaches, <audio> routes through AudioContext permanently;
  // when turning off all Web Audio effects, cleanly remount <audio> carrying position & play state.
  const prevWebAudio = useRef(needsWebAudio);
  useEffect(() => {
    const was = prevWebAudio.current;
    prevWebAudio.current = needsWebAudio;
    if (was && !needsWebAudio && graphRef.current && audio) {
      const el = ref.current;
      if (el && el.readyState > 0) {
        carry.current = playingAt();
        resume.current = !el.paused || useStore.getState().playing;
      }
      void graphRef.current.ctx.close().catch(() => {});
      graphRef.current = null;
      setAudioGen((g) => g + 1);
    }
  }, [needsWebAudio, audio?.id]);

  // Close the AudioContext whenever <audio> unmounts or remounts. The element's key carries the episode id, so a
  // new episode is a new element: a graph left from the last one would hold the volume (the new element is left at full volume).
  useEffect(() => {
    return () => {
      if (graphRef.current) {
        void graphRef.current.ctx.close().catch(() => {});
        graphRef.current = null;
      }
    };
  }, [!audio || !src, audio?.id, audioGen]);

  const applyVolumeToGraph = () => {
    const el = ref.current;
    const g = graphRef.current;
    const v = useVolume.getState();
    if (g) {
      if (el) { el.volume = 1; el.muted = false; }
      g.gain.gain.value = v.muted ? 0 : gainOf(v);
    } else if (el) {
      el.volume = gainOf(v);
      el.muted = v.muted;
    }
  };

  const ensureGraph = () => {
    const el = ref.current;
    if (!el || graphRef.current || typeof AudioContext === "undefined") return;
    try {
      const ctx = new AudioContext();
      const source = ctx.createMediaElementSource(el);
      const highpass = ctx.createBiquadFilter();
      highpass.type = "highpass";
      highpass.frequency.value = voiceBoost ? 95 : 10;
      const peaking = ctx.createBiquadFilter();
      peaking.type = "peaking";
      peaking.frequency.value = 2800;
      peaking.Q.value = 1.0;
      peaking.gain.value = voiceBoost ? 3.8 : 0;
      const compressor = ctx.createDynamicsCompressor();
      compressor.threshold.value = voiceBoost ? -22 : 0;
      compressor.ratio.value = voiceBoost ? 3.5 : 1;
      const gain = ctx.createGain();
      const v = useVolume.getState();
      gain.gain.value = v.muted ? 0 : gainOf(v);
      el.volume = 1;
      el.muted = false;
      source.connect(highpass);
      highpass.connect(peaking);
      peaking.connect(compressor);
      compressor.connect(gain);
      gain.connect(ctx.destination);
      graphRef.current = {
        ctx,
        highpass,
        peaking,
        compressor,
        gain,
      };
    } catch {
      // Ignore if MediaElementSource cannot attach cleanly.
    }
  };

  // Sync voice boost EQ/compressor curves cleanly whenever toggled or active.
  useEffect(() => {
    const g = graphRef.current;
    if (!g) return;
    g.highpass.frequency.value = voiceBoost ? 95 : 10;
    g.peaking.gain.value = voiceBoost ? 3.8 : 0;
    g.compressor.threshold.value = voiceBoost ? -22 : 0;
    g.compressor.ratio.value = voiceBoost ? 3.5 : 1;
  }, [voiceBoost, audio?.id]);

  // Auto fallback through loopback proxy if direct audio load stalls > 20s.
  useEffect(() => {
    const el = ref.current;
    if (!audio || !src || !el || !audio.audioUrl || src !== audio.audioUrl || isLoopbackOrLocal(src) || tries.current.routed) return;
    const timer = window.setTimeout(() => {
      if (el.readyState === 0 && !el.paused && useStore.getState().current?.id === audio.id && !tries.current.routed) {
        tries.current.routed = true;
        void api.audioStream(audio.audioUrl!).then((via) => {
          if (useStore.getState().current?.id === audio.id) {
            carry.current = useStore.getState().time;
            resume.current = true;
            setSrc(via);
          }
        }).catch(() => {});
      }
    }, 20_000);
    return () => window.clearTimeout(timer);
  }, [audio?.id, src, audioGen]);

  // Mid-stream stall watchdog + sleep/wake & network-return recovery.
  useEffect(() => {
    if (!audio || !src) return;
    const recover = (reason: "stall" | "wake") => {
      const el = ref.current;
      const st = useStore.getState();
      if (!el || st.current?.id !== audio.id) return;
      if (graphRef.current && graphRef.current.ctx.state !== "running") {
        void graphRef.current.ctx.resume().catch(() => {});
      }
      if (el.paused && !st.playing && !st.loadingSince) return;
      if (reason === "stall") {
        if (stallAttempts.current >= 3) {
          plog.fail("audio", audio.id, "stalled");
          // Out of ways to recover: stop the spinner and say so; play starts over (the handle reloads on error).
          stallAttempts.current = 0;
          el.pause();
          waiting(false);
          st.notify(t("音频加载失败：{why}。可以在 设置 › 高级功能 › 网络诊断 检查网络或代理", { why: t("网络中断") }));
          return;
        }
        stallAttempts.current += 1;
      }
      plog.step("audio", audio.id, reason);
      const at = el.readyState > 0 ? el.currentTime : toPlay(mapOf(audio.id), st.time);
      if (audio.audioUrl && !tries.current.routed && !isLoopbackOrLocal(src)) {
        tries.current.routed = true;
        void api.audioStream(audio.audioUrl).then((via) => {
          if (useStore.getState().current?.id === audio.id) {
            carry.current = toContent(mapOf(audio.id), at).at;
            resume.current = true;
            setSrc(via);
          }
        }).catch(() => {});
        return;
      }
      carry.current = toContent(mapOf(audio.id), at).at;
      resume.current = true;
      el.load();
    };

    const id = window.setInterval(() => {
      const el = ref.current;
      const st = useStore.getState();
      // Play is wanted but nothing has loaded: a reload leaves the element paused until its metadata arrives,
      // so "paused" alone doesn't mean the listener paused it.
      const loadingWanted = !!el && el.paused && el.readyState < 1 && (st.playing || !!st.loadingSince);
      if (!el || st.current?.id !== audio.id || (el.paused && !loadingWanted) || !(st.playing || loadingWanted)) {
        lastProgress.current = { t: el?.currentTime ?? 0, at: performance.now() };
        return;
      }
      if (Math.abs(el.currentTime - lastProgress.current.t) > 0.25) {
        if (Math.abs(el.currentTime - lastProgress.current.t) > 1.0) stallAttempts.current = 0;
        lastProgress.current = { t: el.currentTime, at: performance.now() };
        return;
      }
      if (performance.now() - lastProgress.current.at > 10_000) {
        lastProgress.current.at = performance.now();
        recover("stall");
      }
    }, 2000);

    // Back from sleep, a hidden window or a lost network: recover only if it really is stuck. A healthy stream
    // reloaded here would cut out every time the window shows again.
    let wakeCheck: number | undefined;
    const onWake = () => {
      const el = ref.current;
      if (graphRef.current && graphRef.current.ctx.state !== "running") void graphRef.current.ctx.resume().catch(() => {});
      if (!el || el.paused) return;
      const from = el.currentTime;
      window.clearTimeout(wakeCheck);
      wakeCheck = window.setTimeout(() => {
        const now = ref.current;
        if (now && !now.paused && Math.abs(now.currentTime - from) < 0.25) recover("wake");
      }, 3000);
    };
    const onOnline = () => onWake();
    const onVis = () => { if (!document.hidden) onWake(); };
    window.addEventListener("online", onOnline);
    document.addEventListener("visibilitychange", onVis);
    return () => {
      window.clearInterval(id);
      window.clearTimeout(wakeCheck);
      window.removeEventListener("online", onOnline);
      document.removeEventListener("visibilitychange", onVis);
    };
  }, [audio?.id, src, audioGen]);

  // Subtitles made from another cut of the episode (other ads, a re-edit): line them up with what plays.
  const hasSubtitles = useJobs((s) => !!(audio && s.transcripts[audio.id]?.segments.length));
  useEffect(() => {
    if (!audio || !hasSubtitles) return;
    const timer = window.setTimeout(() => void alignCurrent(), useStore.getState().playing ? 0 : 1500);
    return () => window.clearTimeout(timer);
  }, [audio?.id, hasSubtitles]);
  // The map fits a downloaded copy: register it as the cache. Like any download it takes over at the next pause
  // (the [saved] effect, onPause), never mid-play: a reload there is a hiccup and replays the last words.
  const alignPath = useStore((s) => (audio && s.align?.id === audio.id ? s.align.path : null));
  useEffect(() => {
    if (!audio || !alignPath || brokenLocal.has(convertFileSrc(alignPath))) return;
    if (!useOffline.getState().saved[audio.id]) noteCached(audio.id, alignPath, useStore.getState().align?.localBytes ?? 0);
  }, [alignPath]);

  useEffect(() => {
    const el = ref.current;
    if (!el || !audio) return;
    outroDone.current = "";
    const clampRaw = (raw: number) => {
      const clamped = Math.max(0, raw);
      return isValidDuration(el.duration) ? Math.min(clamped, Math.max(0, el.duration - 0.1)) : clamped;
    };
    const seekEl = (raw: number) => {
      const target = clampRaw(raw);
      if (el.readyState === 0) pendingSeek.current = target;
      else el.currentTime = target;
      safePlay(el);
    };
    const handle = {
      seek: (t: number) => seekEl(toPlay(mapOf(audio.id), t)),
      seekRaw: (t: number) => seekEl(t),
      // A load that failed leaves the element dead until it loads again.
      toggle: () => { if (!el.paused) { el.pause(); return; } if (el.error) el.load(); safePlay(el); },
      play: () => { if (el.error) el.load(); safePlay(el); },
      pause: () => { el.pause(); },
      setRate: (r: number) => { el.playbackRate = r; },
      episodeId: audio.id,
    };
    handleRef.current = handle;
    offerPlayer(handle);
    applyVolumeToGraph();
    const offVolume = useVolume.subscribe(applyVolumeToGraph);
    return () => {
      if (handleRef.current === handle) handleRef.current = null;
      offVolume();
      withdrawPlayer(handle);
    };
  }, [audio?.id, !!src, audioGen]);

  useEffect(() => { if (ref.current) ref.current.playbackRate = rate; }, [rate, audio?.id, audioGen]);

  if (!audio || !src) return null;
  const skipCfg = showSkips?.[audio.showId];
  const allowCors = needsWebAudio && isLoopbackOrLocal(src);
  return (
    <audio
      key={`${audio.id}:${audioGen}`}
      ref={ref}
      src={src}
      crossOrigin={allowCors ? "anonymous" : undefined}
      // Fetch metadata up front without racing the page's subtitle/detail requests for full-file bandwidth.
      preload="metadata"
      onLoadedMetadata={(e) => {
        const el = e.currentTarget;
        el.playbackRate = rate;
        // It loaded: a later drop (the network mid-episode) gets its own quick retry.
        tries.current.retried = false;
        const s = useStore.getState();
        const dur = isValidDuration(el.duration) ? el.duration : undefined;
        let start = pendingSeek.current ?? toPlay(mapOf(audio.id), carry.current ?? (s.current?.id === audio.id ? s.time : audio.progress));
        pendingSeek.current = null;
        const intro = skipCfg?.intro ?? 0;
        if (intro > 0 && start < intro && (!dur || dur > intro + 15)) start = intro;
        carry.current = null;
        if (start > 2 && (!dur || start < dur - 2)) el.currentTime = start;
        track(audio, el.currentTime, dur, handleRef.current);
        if (resume.current) { resume.current = false; safePlay(el); }
      }}
      onCanPlay={(e) => {
        const el = e.currentTarget;
        if (pendingSeek.current != null && el.readyState >= 1) {
          const target = pendingSeek.current;
          pendingSeek.current = null;
          el.currentTime = target;
        }
      }}
      onTimeUpdate={(e) => {
        const el = e.currentTarget;
        // A new address has nothing loaded yet: its 0 is not where we are.
        if (el.readyState === 0 || carry.current != null) return;
        const dur = isValidDuration(el.duration) ? el.duration : undefined;
        const outro = skipCfg?.outro ?? 0;
        if (outro > 0 && !el.paused && dur && dur > outro + 20 && el.currentTime >= dur - outro && outroDone.current !== audio.id) {
          outroDone.current = audio.id;
          el.pause();
          markEnded(audio, toContent(mapOf(audio.id), dur).at);
          if (!consumeEndOfEpisodeSleepTimer()) void playNext();
          return;
        }
        const gapEnd = track(audio, el.currentTime, dur, handleRef.current);
        // Only a finished map may move the audio: maps sent while aligning are provisional and can show false gaps.
        const st = useStore.getState();
        if (gapEnd && st.settings.skipAds && !el.paused && st.align?.status !== "working") el.currentTime = gapEnd;
      }}
      onPlay={() => {
        if (!handleRef.current || useStore.getState().player !== handleRef.current) return;
        // Cross-origin audio without CORS plays silent through Web Audio: attach only on the loopback/local address.
        if (allowCors) {
          ensureGraph();
          applyVolumeToGraph();
        }
        if (graphRef.current) {
          void graphRef.current.ctx.resume().catch(() => {});
        }
        lastProgress.current = { t: ref.current?.currentTime ?? 0, at: performance.now() };
        useStore.getState().set({ playing: true });
        if (ref.current && ref.current.readyState < 3) waiting(true);
      }}
      onWaiting={() => { if (handleRef.current && useStore.getState().player === handleRef.current) waiting(true); }}
      onPlaying={() => {
        if (!handleRef.current || useStore.getState().player !== handleRef.current) return;
        waiting(false); stallAttempts.current = 0; tries.current.renewed = false; plog.sound("audio", audio.id);
      }}
      onPause={(e) => {
        if (!handleRef.current || useStore.getState().player !== handleRef.current) return;
        waiting(false);
        useStore.getState().set({ playing: false });
        // Progress is kept in subtitle time, like everything outside the player.
        const at = toContent(mapOf(audio.id), e.currentTarget.currentTime).at;
        saveLocalCheckpoint(audio.id, at);
        void api.setProgress(audio.id, at);
        const dur = isValidDuration(e.currentTarget.duration) ? e.currentTarget.duration : audio.duration;
        notePlaybackProgress(audio, at, dur);
        if (saved && src !== playable(audio) && !tries.current.routed) { carry.current = at; setSrc(playable(audio)); }
      }}
      onEnded={(e) => {
        if (!handleRef.current || useStore.getState().player !== handleRef.current) return;
        const dur = isValidDuration(e.currentTarget.duration) ? e.currentTarget.duration : e.currentTarget.currentTime;
        markEnded(audio, toContent(mapOf(audio.id), dur).at);
        if (!consumeEndOfEpisodeSleepTimer()) void playNext();
      }}
      onError={(e) => {
        const el = e.currentTarget;
        const remote = audio.audioUrl;
        if (tries.current.id !== audio.id) tries.current = { id: audio.id, retried: false, routed: false, renewed: false };
        const st = useStore.getState();
        /** Carries on from where it was, playing again if it was. */
        const again = (next?: string) => {
          const cur = useStore.getState();
          carry.current = cur.current?.id === audio.id ? cur.time : audio.progress;
          resume.current = cur.playing || !!cur.loadingSince;
          if (next === src) el.load(); else setSrc(next);
        };
        console.warn("SubCast audio failed", el.error?.code, el.error?.message, src);
        plog.error("audio", audio.id, `${audioRoute(src ?? "")}:${el.error?.code ?? "?"}`);
        // A local copy that won't open (trimmed from the cache, or not allowed): the original has the same bytes.
        if (src && remote && src !== remote && !src.startsWith("http://127.0.0.1:")) {
          brokenLocal.add(src);
          again(remote);
          return;
        }
        if (!remote) { waiting(false); st.notify(t("音频加载失败：{why}", { why: mediaProblem(el.error?.code) })); return; }
        // Hosts sometimes refuse one request (busy, rate-limited): once more after a moment.
        // Plain http:// or format/source rejection (code 4) goes straight through SubCast's own audio proxy.
        if (!tries.current.retried && !remote.startsWith("http://") && el.error?.code !== 4) {
          tries.current.retried = true;
          window.clearTimeout(retryTimer.current);
          retryTimer.current = window.setTimeout(() => { if (useStore.getState().current?.id === audio.id) again(src); }, 1200);
          return;
        }
        // The web view can't load it (a proxy the host refuses, plain http, odd answers): SubCast fetches it.
        if (!tries.current.routed && !isLoopbackOrLocal(remote)) {
          tries.current.routed = true;
          api.audioStream(remote).then(
            (via) => { if (useStore.getState().current?.id === audio.id) again(via); },
            () => { waiting(false); st.notify(t("音频加载失败：{why}", { why: mediaProblem(el.error?.code) })); },
          );
          return;
        }
        /** Nothing worked: stop, and say where to look. */
        const giveUp = () => {
          if (useStore.getState().current?.id !== audio.id) return;
          waiting(false);
          useStore.getState().set({ playing: false });
          // Pressing play again starts over (the element reloads: see the handle).
          tries.current = { id: "", retried: false, routed: false, renewed: false };
          plog.fail("audio", audio.id, `error ${el.error?.code ?? "?"}`);
          useStore.getState().notify(t("音频加载失败：{why}。可以在 设置 › 高级功能 › 网络诊断 检查网络或代理", { why: mediaProblem(el.error?.code) }));
        };
        // Signed audio addresses expire (a paused episode resumed the next day answers 403/410): renew once and
        // carry on from the same place. YouTube audio-only streams re-resolve via youtubeAudioStream(fresh=true);
        // podcast episodes refresh their feed.
        if (!tries.current.renewed && audio.sourceVideoId) {
          tries.current.renewed = true;
          plog.step("audio", audio.id, "renew");
          if (st.playing || !!st.loadingSince) waiting(true);
          void api.youtubeAudioStream(audio.sourceVideoId, true).then((freshUrl) => {
            const now = useStore.getState();
            if (now.current?.id !== audio.id) return;
            if (!freshUrl || freshUrl === remote) { giveUp(); return; }
            tries.current = { id: audio.id, retried: true, routed: false, renewed: true };
            now.set({ current: { ...now.current, audioUrl: freshUrl } });
            again(freshUrl);
          }, giveUp);
          return;
        }
        if (!tries.current.renewed && audio.showId && audio.showId !== "single") {
          tries.current.renewed = true;
          plog.step("audio", audio.id, "renew");
          void api.refreshShow(audio.showId).then(() => api.getEpisode(audio.id)).then((fresh) => {
            const now = useStore.getState();
            if (now.current?.id !== audio.id) return;
            if (!fresh?.audioUrl || fresh.audioUrl === remote) { giveUp(); return; }
            tries.current = { id: audio.id, retried: true, routed: false, renewed: true };
            now.set({ current: { ...now.current, audioUrl: fresh.audioUrl } });
            again(fresh.audioUrl);
          }, giveUp);
          return;
        }
        giveUp();
      }}
    />
  );
}

type StreamMode = "native-hls" | "proxy-hls" | "mp4";
const nativeHls = () => document.createElement("video").canPlayType("application/vnd.apple.mpegurl") !== "";
/** How long to wait for a video address (yt-dlp, its bot-check retries, the proxy) before trying something else.
 *  The backend has its own, longer limit; this keeps the player from spinning for minutes. */
const STREAM_WAIT = 40_000;
/** How long a direct stream may take to show its first frame's details (its length) before it counts as stuck. */
const STALL_WAIT = 20_000;
/** Play loading this long gets a "loading slowly" note with the ways out (audio, YouTube). */
const SLOW_AFTER = 8_000;
/** An embedded player asked to play that hasn't started after this long counts as not working here. */
const EMBED_START_WAIT = 20_000;
/** An embedded player asked to play that hasn't started after this long gets its direct stream resolved in advance. */
const PREWARM_AFTER = 6_000;
/** A direct-stream lookup the player stops waiting for after STREAM_WAIT: the backend lookup is cancelled too
 *  (job `yt-stream:<id>`), so its yt-dlp dies and the next try isn't queued behind it. */
function streamLookup(videoId: string, mode: StreamMode, fresh = false) {
  return withTimeout(api.youtubeStream(videoId, mode, fresh), STREAM_WAIT).catch((e) => {
    void api.cancelJob(`yt-stream:${videoId}`).catch(() => {});
    throw e;
  });
}
function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = window.setTimeout(() => reject(new Error(t("获取视频地址超时，请检查网络或代理"))), ms);
    p.then((v) => { window.clearTimeout(timer); resolve(v); }, (e) => { window.clearTimeout(timer); reject(e); });
  });
}

/** Our subtitles replace YouTube's: turning the caption module off alone is not enough when the viewer has captions on. */
function hideYouTubeCaptions(player: any) {
  try { player.setOption?.("captions", "track", {}); } catch { /* module not loaded yet */ }
  try { player.unloadModule?.("captions"); player.unloadModule?.("cc"); } catch { /* not loaded */ }
}

export const RATES = [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2, 2.5, 3];

/** YouTube without YouTube's chrome: the embed runs with its controls off, cropped so the title bar and logo fall
 *  outside the frame, under a shield that keeps hover UI from appearing. Our own controls and subtitles drive it.
 *  Videos whose owners forbid embedding fall back to the HLS stream yt-dlp finds, played in a plain <video>. */
export function YouTubePlayer({ ep, overlay, onUnplayable }: { ep: Episode; overlay?: React.ReactNode; onUnplayable?: () => void }) {
  const [native, setNativeState] = useState<{ url: string; kind: "hls" | "mp4"; expiresAt?: number | null } | null>(null);
  /** The direct stream to play. Its length, when yt-dlp gave one, fills a bar that has none yet (feeds without
   *  a length showed "--:--" and couldn't seek until the video loaded). */
  const setNative = (stream: { url: string; kind: "hls" | "mp4"; duration?: number | null; expiresAt?: number | null } | null) => {
    setNativeState(stream && { url: stream.url, kind: stream.kind, expiresAt: stream.expiresAt });
    const s = useStore.getState();
    if (stream?.duration && s.current?.id === ep.id && !s.length) s.set({ length: stream.duration });
  };
  const [error, setError] = useState<string | null>(null);
  /** What the switch to the direct stream is waiting for; null when not switching. */
  const [fallingBack, setFallingBack] = useState<string | null>(null);
  const box = useRef<HTMLDivElement>(null);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      // Leaving the episode: a lookup still running for it is no longer wanted.
      if (ep.videoId) void api.cancelJob(`yt-stream:${ep.videoId}`).catch(() => {});
    };
  }, []);
  /** The WebView itself can't reach YouTube (the embed's script never loaded): the stream then has to come
   *  through the app's loopback proxy, which uses SubCast's own network settings. */
  const viaApp = useRef(false);
  /** Streams still to try when the one on screen fails: through the proxy, then the MP4. */
  const plan = useRef<StreamMode[]>([]);
  /** The stream on screen, and whether it ever loaded (then a failure is more likely an expired address). */
  const playingMode = useRef<StreamMode | null>(null);
  const loadedOnce = useRef(false);
  /** Cooldown timestamp so a flapping network can't spin on refreshes, while allowing multi-hour renewal. */
  const lastRefreshAt = useRef(0);
  /** Going straight to the direct stream: the owner forbids embedding, the original audio was asked for, or
   *  nothing could play and the poster waits for a retry. */
  const [direct, setDirect] = useState(() => wasBlocked(ep.videoId) || wantsOriginalAudio(ep.videoId) || isYouTubeEmbedUnreachable());
  /** The fallback running now; a second request (the embed can report the same failure twice) waits for it. */
  const resolving = useRef(false);
  const mine = () => useStore.getState().current?.id === ep.id;
  /** Nothing plays the video: hand over to the audio when there is one, else say what to do. */
  const giveUp = (why: string, detail: string) => {
    if (!mounted.current) return;
    plog.fail("video", ep.id, `${why} ${detail}`.slice(0, 200));
    // The audio takes over with the "play was pressed" state left as it is: it reads it, and starts by itself.
    if (onUnplayable) { onUnplayable(); return; }
    // No audio to fall back on: the poster comes back (its play button tries again) under a clear error.
    if (mine()) { waiting(false); useStore.getState().set({ playing: false }); }
    setNative(null); setDirect(true);
    setError(t("{reason}。{detail}", { reason: why, detail }));
  };
  const fallback = async (why: string, noRoute = false) => {
    if (resolving.current || !mounted.current) return;
    resolving.current = true;
    if (noRoute) markYouTubeEmbedUnreachable(why === t("无法加载 YouTube 播放器，请检查网络或代理"));
    viaApp.current ||= noRoute;
    lastRefreshAt.current = 0;
    setError(null);
    setFallingBack(t("{reason}，正在改用直连播放…", { reason: why }));
    const off = listen<{ videoId: string; stage: string; progress: number }>("yt-stream", ({ payload: p }) => {
      if (p.videoId !== ep.videoId || !mounted.current) return;
      setFallingBack(p.stage === "tool"
        ? t("首次使用，正在下载 YouTube 播放组件 {pct}%", { pct: Math.round(p.progress * 100) })
        : t("{reason}，正在获取视频地址…", { reason: why }));
    });
    // HLS where the WebView plays it (macOS); elsewhere, or when the WebView has no route to YouTube, HLS through
    // the app's loopback proxy (hls.js where needed), for HD.
    const mode: StreamMode = viaApp.current || !nativeHls() ? "proxy-hls" : "native-hls";
    // Play was pressed (or it was playing): the direct stream picks up where the embed left off.
    const wanted = () => { const s = useStore.getState(); return s.current?.id === ep.id && (!!s.loadingSince || s.playWhenReady === ep.id || s.playing); };
    try {
      const stream = await streamLookup(ep.videoId!, mode);
      if (!mounted.current) return;
      plan.current = mode === "native-hls" ? ["proxy-hls", "mp4"] : mode === "proxy-hls" ? ["mp4"] : [];
      playingMode.current = mode; loadedOnce.current = false;
      if (wanted()) useStore.getState().set({ playWhenReady: ep.id });
      setNative(stream); setError(null);
    }
    catch (e) {
      if (!mounted.current) return;
      const msg = typeof e === "string" ? e : String((e as any)?.message ?? e);
      // YouTube wants a signed-in browser: ask once, here, instead of failing or silently falling back to audio.
      if (isBotCheck(msg)) { if (mine()) waiting(false); setBotCheck(why); setBotWhy(browserLocked(msg) ? "locked" : signInExpired(msg) ? "expired" : "ask"); return; }
      if (needsBrowserAccess(msg)) { if (mine()) waiting(false); setDenied(why); return; }
      giveUp(why, tr(msg));
    }
    finally { resolving.current = false; if (mounted.current) setFallingBack(null); void off.then((f) => f()); }
  };
  const retry = () => { setError(null); void fallback(t("重新获取视频")); };
  // The stream on screen failed or never started (expired address, no route from the WebView, HLS unsupported):
  // everything through the app's proxy, then the MP4; then the audio, or a clear error.
  const fetching = useRef(false);
  const failed = () => {
    // hls.js, the <video> element and the stall check can all report the same failure.
    if (fetching.current || !mounted.current) return;
    // It played and then failed: the address has probably expired, so refresh the same mode once per cooldown window.
    const canRefreshSame = loadedOnce.current && playingMode.current && Date.now() - lastRefreshAt.current > 60_000;
    const refreshingSame = !!canRefreshSame;
    plog.step("video", ep.id, refreshingSame ? "refresh" : "failover");
    if (canRefreshSame && playingMode.current) {
      plan.current.unshift(playingMode.current);
      lastRefreshAt.current = Date.now();
    }
    loadedOnce.current = false;
    const mode = plan.current.shift();
    if (!mode) return giveUp(t("视频无法播放"), t("可能是网络或代理不通，检查代理设置后重试，或在 YouTube 打开"));
    fetching.current = true;
    // It was playing or about to: the new address carries on by itself.
    const s = useStore.getState();
    const resume = mine() && (s.playing || !!s.loadingSince || s.playWhenReady === ep.id);
    if (mine()) waiting(true);
    setFallingBack(t("视频没能播放，正在换一种方式…"));
    void streamLookup(ep.videoId!, mode, refreshingSame).then(
      (stream) => {
        fetching.current = false;
        if (!mounted.current) return;
        setFallingBack(null);
        playingMode.current = mode;
        if (resume) useStore.getState().set({ playWhenReady: ep.id });
        setNative(stream);
      },
      // This kind can't be had either: on to the next one (or the audio, or the error).
      () => {
        fetching.current = false;
        if (!mounted.current) return;
        setFallingBack(null);
        failed();
      });
  };
  // Proactively refresh signed stream URL 15 minutes before expiry while playing.
  useEffect(() => {
    const exp = native?.expiresAt;
    const mode = playingMode.current;
    if (!exp || !ep.videoId || !mode) return;
    const delay = exp * 1000 - Date.now() - 15 * 60_000;
    if (delay <= 5_000) return;
    const timer = window.setTimeout(() => {
      if (!mounted.current || !mine()) return;
      void api.youtubeStream(ep.videoId!, mode, true).then((freshStream) => {
        if (!mounted.current || !mine()) return;
        const st = useStore.getState();
        if (!st.playing) setNative(freshStream);
      }).catch(() => {});
    }, Math.min(delay, 2_000_000_000));
    return () => window.clearTimeout(timer);
  }, [native?.url, native?.expiresAt, ep.id]);
  const [botCheck, setBotCheck] = useState<string | null>(null);
  /** Why the check is being shown: never signed in, the browser's sign-in is unreadable, or SubCast's expired. */
  const [botWhy, setBotWhy] = useState<"ask" | "locked" | "expired">("ask");
  const signIn = useYouTubeSignIn(() => {
    const why = botCheck ?? "";
    setBotCheck(null);
    if (mine()) {
      waiting(true);
      useStore.getState().set({ playWhenReady: ep.id });
    }
    void fallback(why);
  });
  /** macOS refused access to the browser's data; holds the reason to retry with. */
  const [denied, setDenied] = useState<string | null>(null);
  const [browser, setBrowser] = useState(useStore.getState().settings.ytCookiesBrowser || (IS_MAC ? "chrome" : "firefox"));
  const retryWithBrowser = async () => {
    const why = botCheck ?? "";
    setBotCheck(null);
    await useStore.getState().saveSettings({ ytCookiesBrowser: browser });
    void fallback(why);
  };
  useEffect(() => { setNative(null); setError(null); setDenied(null); plan.current = []; plog.start("video", ep.id, ep.title); }, [ep.id]);
  // Known to refuse embedding: skip the embedded player and fetch the direct stream right away.
  // A saved video plays from disk: no YouTube player to load, and it works offline.
  const [localBroken, setLocalBroken] = useState(false);
  useEffect(() => setLocalBroken(false), [ep.id]);
  const saved = useOffline((s) => s.saved[ep.id]?.path ?? (ep.videoId ? s.videoCached[ep.videoId]?.path : undefined));
  const cachingVideo = useOffline((s) => (ep.videoId ? !!s.videoCaching[ep.videoId] : false));
  const candidateLocal = !localBroken && saved && /\.(mp4|m4v|mov|webm)$/i.test(saved) ? saved : undefined;
  const [localVideo, setLocalVideo] = useState<string | undefined>(() => candidateLocal);
  const playingNow = useStore((s) => s.current?.id === ep.id && s.playing);
  // A cached video plays over SubCast's loopback HTTP server: through asset:// WKWebView shows the pictures
  // with no sound. asset:// stays as the fallback if the server can't hand out an address.
  const [localUrl, setLocalUrl] = useState<{ path: string; url: string } | null>(null);
  useEffect(() => {
    if (!localVideo) { setLocalUrl(null); return; }
    let dead = false;
    api.localMediaUrl(localVideo).then(
      (url) => { if (!dead) setLocalUrl({ path: localVideo, url }); },
      () => { if (!dead) setLocalUrl({ path: localVideo, url: convertFileSrc(localVideo) }); },
    );
    return () => { dead = true; };
  }, [localVideo]);
  useEffect(() => {
    if (!candidateLocal) { setLocalVideo(undefined); return; }
    if (localVideo === candidateLocal) return;
    // Defer switching to a newly finished background video cache until paused so playback never flashes black.
    if (!playingNow) setLocalVideo(candidateLocal);
  }, [candidateLocal, playingNow, ep.id]);
  const [quality, setQuality] = useState<VideoQualityInfo | null>(null);
  const [qMenu, setQMenu] = useState(false);
  const qBoxRef = useRef<HTMLDivElement>(null);
  useEffect(() => { setQuality(null); setQMenu(false); }, [ep.id]);
  useEffect(() => {
    if (!qMenu) return;
    const onDown = (e: PointerEvent) => { if (!qBoxRef.current?.contains(e.target as Node)) setQMenu(false); };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setQMenu(false); };
    document.addEventListener("pointerdown", onDown);
    window.addEventListener("keydown", onKey);
    return () => { document.removeEventListener("pointerdown", onDown); window.removeEventListener("keydown", onKey); };
  }, [qMenu]);
  useEffect(() => {
    if (direct && !localVideo) {
      const reason = wasBlocked(ep.videoId)
        ? t("作者限制了嵌入播放")
        : wantsOriginalAudio(ep.videoId)
          ? t("使用原声")
          : t("YouTube 播放器没有响应");
      void fallback(reason, isYouTubeEmbedUnreachable());
    }
  }, []);
  useEffect(() => {
    const on = (e: Event) => {
      if ((e as CustomEvent<string>).detail !== ep.videoId || native || localVideo) return;
      setDirect(true);
      void fallback(t("切换到原声"));
    };
    window.addEventListener("subcast-original-audio", on);
    return () => window.removeEventListener("subcast-original-audio", on);
  }, [ep.videoId, native, localVideo]);
  // Subtitles made from the podcast audio, played against its YouTube video: line them up with the video.
  const hasSubtitles = useJobs((s) => !!s.transcripts[ep.id]?.segments.length);
  const isCurrent = useStore((s) => s.current?.id === ep.id && !!s.current.videoId);
  useEffect(() => {
    if (!hasSubtitles || !isCurrent) return;
    const timer = window.setTimeout(() => void alignCurrent(), 1500);
    return () => window.clearTimeout(timer);
  }, [ep.id, hasSubtitles, isCurrent]);
  // Have yt-dlp ready before it is needed: a first fallback would otherwise start with a 35 MB download.
  useEffect(() => { void api.prepareYoutube().catch(() => {}); }, []);
  const watchOnYouTube = () => {
    const s = Math.floor(useStore.getState().current?.id === ep.id ? useStore.getState().time : ep.progress ?? 0);
    void openUrl(`https://www.youtube.com/watch?v=${ep.videoId}${s > 5 ? `&t=${s}s` : ""}`);
  };
  const openBtn = <button className="link-btn video-open" onClick={watchOnYouTube}><ExternalLink size={13} /> {t("在 YouTube 打开")}</button>;
  // Play has been loading a while (and nothing else explains it yet): say so, with the ways out.
  const slow = useLoadingFor(ep.id, SLOW_AFTER);
  // Waiting on the direct stream need not be the only way out when the episode has its audio.
  const audioBtn = onUnplayable ? <button className="link-btn video-open" onClick={onUnplayable}>{t("改听音频")}</button> : null;
  const fullscreen = () => toggleTheater();
  const theater = useStore((s) => s.theater);
  // Leaving the episode leaves full screen too.
  useEffect(() => () => { if (useStore.getState().theater) toggleTheater(false); }, []);
  // In full screen the controls show while the mouse moves or keys are pressed and fade after 2.5 s of stillness.
  const [idle, setIdle] = useState(false);
  const titleZh = useZh(ep.title);
  useEffect(() => {
    if (!theater) return;
    let timer = window.setTimeout(() => setIdle(true), 2500);
    const wake = () => { setIdle(false); window.clearTimeout(timer); timer = window.setTimeout(() => setIdle(true), 2500); };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") { e.preventDefault(); toggleTheater(false); return; }
      wake();
    };
    window.addEventListener("mousemove", wake);
    window.addEventListener("keydown", onKey);
    return () => { window.clearTimeout(timer); window.removeEventListener("mousemove", wake); window.removeEventListener("keydown", onKey); };
  }, [theater]);
  // A drive video: the address is a loopback proxy, so the signed Cookie and Range live in Rust.
  if (ep.cloud?.startsWith("quark:")) return <CloudVideo ep={ep} onFullscreen={fullscreen} />;
  const directBtn = !direct && !native && !localVideo
    ? <button className="link-btn video-open" onClick={() => { setDirect(true); void fallback(t("切换直连播放"), false); }}>{t("切换直连播放")}</button>
    : null;
  return (
    <div className={`video ${theater ? "theater" : ""} ${theater && idle && !qMenu ? "idle" : ""} ${qMenu ? "q-open" : ""}`} ref={box}>
      {localVideo ? localUrl?.path !== localVideo ? null : <NativeVideo ep={ep} src={localUrl.url} kind="mp4" isLocal onFullscreen={fullscreen} onFail={() => { waiting(false); setLocalBroken(true); }} onQuality={setQuality} />
        : native ? <NativeVideo ep={ep} src={native.url} kind={native.kind} onFullscreen={fullscreen} onFail={failed} onLoaded={() => { loadedOnce.current = true; lastRefreshAt.current = 0; }} onQuality={setQuality} />
        : (direct || fallingBack) ? <PlayHint ep={ep} show onClick={() => { useStore.getState().load(ep); playSoon(ep.id); if (error) retry(); }} />
        : <EmbedVideo ep={ep} onFullscreen={fullscreen} onBlocked={(why, noRoute) => void fallback(why, noRoute)} onError={setError} onQuality={setQuality} />}
      {fallingBack ? <div className="video-note"><span className="spin-dot" /> {fallingBack} {audioBtn} {openBtn}</div>
        : slow && !error && !botCheck && denied == null && <div className="video-note"><span className="spin-dot" /> {t("视频加载较慢…")} {directBtn} {audioBtn} {openBtn}</div>}
      {botCheck && (
        <div className="video-error bot-check">
          <p>{t("YouTube 要求验证「不是机器人」才能播放这个视频。")}</p>
          <p className="small">{botWhy === "locked" ? t("{name} 把登录信息加密了，SubCast 读不到。在 SubCast 里登录一次 YouTube 就行，以后不用再借用浏览器。", { name: browser[0].toUpperCase() + browser.slice(1) })
            : botWhy === "expired" ? t("之前在 SubCast 里登录的 YouTube 已失效，重新登录一次再试。")
            : t("在 SubCast 里登录一次 YouTube，以后遇到验证会自动用这个登录。")}</p>
          <div className="row-actions">
            <button className="btn primary sm" disabled={signIn.waiting} onClick={() => void signIn.start()}>{signIn.waiting ? t("在弹出的窗口里登录…") : t("登录 YouTube")}</button>
            {openBtn}
          </div>
          {botWhy !== "locked" && (
            <div className="row-actions small">
              <span>{t("或者借用浏览器的登录：")}</span>
              <select value={browser} onChange={(e) => setBrowser(e.target.value)} aria-label={t("浏览器")}>
                {(IS_MAC ? ["chrome", "safari", "edge", "firefox", "brave"] : ["firefox", "chrome", "edge", "brave"]).map((b) => <option key={b} value={b}>{b[0].toUpperCase() + b.slice(1)}</option>)}
              </select>
              <button className="btn ghost sm" onClick={() => void retryWithBrowser()}>{t("借用登录再试")}</button>
            </div>
          )}
        </div>
      )}
      {denied != null && (
        <div className="video-error bot-check">
          <BrowserAccess browser={browser} onRetry={() => { const why = denied; setDenied(null); void fallback(why); }} />
        </div>
      )}
      {error && (
        <div className="video-error">
          <p>{error}</p>
          <div className="row-actions">
            <button className="btn primary sm" onClick={retry}>{t("重试")}</button>
            <button className="link-btn video-open" onClick={() => useStore.getState().openSettings("network")}>{t("网络诊断")}</button>
            {openBtn}
          </div>
        </div>
      )}
      {overlay}
      {(quality || ep.videoId) && (
        <div className={`video-quality-wrap${theater ? " in-theater" : ""}`} ref={qBoxRef} onClick={(e) => e.stopPropagation()}>
          <Tooltip label={t("画质与分辨率")} disabled={qMenu}>
            <button
              type="button"
              className={`video-quality${qMenu ? " on" : ""}`}
              aria-label={t("画质与分辨率")}
              aria-haspopup="menu"
              aria-expanded={qMenu}
              onClick={() => setQMenu((v) => !v)}
            >
              <SlidersHorizontal size={13} />
              <span>{quality?.current || (localVideo ? t("本地") : "HD")}</span>
            </button>
          </Tooltip>
          {qMenu && (
            <div className="video-quality-pop" role="menu">
              <div className="video-quality-head">
                <span>{quality?.source === "local" || localVideo ? t("本地高清缓存") : quality?.source === "hls" ? t("直连流播放") : quality?.source === "mp4" ? t("直连 MP4") : t("YouTube 播放")}</span>
                {quality?.current && <span className="video-quality-badge">{quality.current}</span>}
              </div>
              {quality?.options.length ? (
                quality.options.map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    role="menuitemradio"
                    aria-checked={quality.selected === opt.id}
                    className={quality.selected === opt.id ? "on" : ""}
                    onClick={() => { quality.select?.(opt.id); setQMenu(false); }}
                  >
                    <Check size={12} className="vq-check" />
                    <span>{opt.label}</span>
                  </button>
                ))
              ) : (
                <div className="video-quality-note">
                  {localVideo ? t("已使用本地高清文件播放") : t("当前播放器由系统自适应码率")}
                </div>
              )}
              {!localVideo && ep.videoId && (
                <>
                  <div className="video-quality-sep" />
                  <button
                    type="button"
                    role="menuitem"
                    disabled={cachingVideo}
                    onClick={() => { triggerVideoCache(ep.videoId, true); setQMenu(false); }}
                  >
                    {cachingVideo ? <Loader2 size={13} className="spin" /> : <HardDriveDownload size={13} />}
                    <span>{cachingVideo ? t("正在缓存 1080p…") : t("缓存 1080p 本地播放")}</span>
                  </button>
                </>
              )}
            </div>
          )}
        </div>
      )}
      {!theater && <button className="video-fs" title={t("全屏（F）")} aria-label={t("全屏")} onClick={(e) => { e.stopPropagation(); fullscreen(); }}><Maximize2 size={16} /></button>}
      {theater && (
        <div className="theater-bar" onClick={(e) => e.stopPropagation()}>
          <p className="theater-title clamp1">{titleZh ?? ep.title}</p>
          <Controls compact video />
          <button className="icon-btn theater-exit" title={t("退出全屏（Esc）")} aria-label={t("退出全屏")} onClick={() => toggleTheater(false)}><Minimize2 size={16} /></button>
        </div>
      )}
    </div>
  );
}

/** The poster over a video that hasn't started. While play is loading its button spins (a pause on hover: a click
 *  cancels), so it doesn't invite pressing play again. */
function PlayHint({ ep, show, onClick }: { ep: Episode; show: boolean; onClick: () => void }) {
  const loading = useLoadingFor(ep.id);
  return (
    <div className={`video-poster ${show ? "on" : ""}`} onClick={loading ? pressPlay : onClick} title={loading ? t("正在加载…（点击取消）") : undefined}>
      <img
        src={`https://i.ytimg.com/vi/${ep.videoId}/maxresdefault.jpg`}
        onLoad={(e) => {
          const i = e.currentTarget;
          if (i.naturalWidth <= 120 && !i.dataset.f) {
            i.dataset.f = "1";
            i.src = `https://i.ytimg.com/vi/${ep.videoId}/hqdefault.jpg`;
          }
        }}
        onError={(e) => { const i = e.currentTarget; if (!i.dataset.f) { i.dataset.f = "1"; i.src = `https://i.ytimg.com/vi/${ep.videoId}/hqdefault.jpg`; } }}
        alt=""
      />
      <span className={`big-play ${loading ? "loading" : ""}`}>{loading ? <LoadingIcon size={28} /> : <Play size={28} fill="currentColor" />}</span>
    </div>
  );
}

const VIDEO_QUALITY_KEY = "subcast:video-quality";
const YT_QUALITY_ORDER = ["hd2160", "hd1440", "hd1080", "hd720", "large", "medium", "small", "tiny"] as const;
const YT_QUALITY_LABELS: Record<string, string> = {
  hd2160: "4K",
  hd1440: "1440P",
  hd1080: "1080P",
  hd720: "720P",
  large: "480P",
  medium: "360P",
  small: "240P",
  tiny: "144P",
};

interface VideoQualityOption { id: string; label: string }
interface VideoQualityInfo {
  current: string;
  selected: string;
  options: VideoQualityOption[];
  source: "embed" | "hls" | "local" | "mp4";
  select?: (id: string) => void;
}

function getPreferredQuality(): string {
  try { return localStorage.getItem(VIDEO_QUALITY_KEY) || "auto"; } catch { return "auto"; }
}
function setPreferredQuality(q: string) {
  try { localStorage.setItem(VIDEO_QUALITY_KEY, q); } catch { /* ignore */ }
}
function formatQualityLabel(q?: string | null): string {
  if (!q || q === "auto" || q === "default") return t("自动");
  return YT_QUALITY_LABELS[q] ?? q.toUpperCase();
}
function pickTargetYoutubeQuality(avail: string[], pref: string): string | undefined {
  if (!avail.length || pref === "auto") return undefined;
  const prefIdx = YT_QUALITY_ORDER.indexOf(pref as (typeof YT_QUALITY_ORDER)[number]);
  if (prefIdx < 0) return avail[0];
  for (let i = prefIdx; i < YT_QUALITY_ORDER.length; i++) {
    if (avail.includes(YT_QUALITY_ORDER[i])) return YT_QUALITY_ORDER[i];
  }
  return avail[0];
}

function EmbedVideo({ ep, onFullscreen, onBlocked, onError, onQuality }: { ep: Episode; onFullscreen: () => void; onBlocked: (why: string, noRoute?: boolean) => void; onError: (m: string) => void; onQuality?: (info: VideoQualityInfo) => void }) {
  const host = useRef<HTMLDivElement>(null);
  const rate = useStore((s) => s.settings.playbackRate);
  const playerRef = useRef<any>(null);
  const [state, setState] = useState(-1);

  useEffect(() => {
    let player: any, timer: number | undefined, disposed = false, readyOnce = false, handle: any, offVolume: (() => void) | undefined;
    let mount: HTMLDivElement | null = null;
    /** Set while a play request waits for the player to start; it gives up and falls back if it never does. */
    let startCheck: number | undefined;
    /** Play pressed and still nothing after a few seconds: resolve the direct stream now, so a fallback finds it
     *  cached (the address is shared by both HLS modes) instead of starting a 40 s lookup after the 20 s wait. */
    let warmCheck: number | undefined;
    let readyTimeout: number | undefined;
    let bufferWatch: number | undefined;
    /** The video has started at least once: before that its clock says 0, which is not where the listener is. */
    let started = false;
    const mine = () => useStore.getState().current?.id === ep.id;
    const applyVolume = () => {
      if (!player) return;
      const v = useVolume.getState();
      player.setVolume?.(Math.round(gainOf(v) * 100));
      if (v.muted) player.mute?.(); else player.unMute?.();
    };
    const requestPlay = () => {
      waiting(true);
      player.playVideo();
      window.clearTimeout(startCheck);
      window.clearTimeout(warmCheck);
      warmCheck = window.setTimeout(() => {
        const st = player.getPlayerState?.();
        if (disposed || st === 1 || st === 2 || !mine() || !useStore.getState().loadingSince || !ep.videoId) return;
        void api.youtubeStream(ep.videoId, nativeHls() ? "native-hls" : "proxy-hls").catch(() => {});
      }, PREWARM_AFTER);
      // Some setups load the embed but never play it (no route to YouTube's video servers, a blocked iframe):
      // a play button that only spins is worse than the direct stream.
      startCheck = window.setTimeout(() => {
        const st = player.getPlayerState?.();
        if (disposed || st === 1 || st === 2 || !mine() || !useStore.getState().loadingSince) return;
        // It loaded but can't play: YouTube's video servers are out of the WebView's reach, so the direct stream
        // should come through the app too.
        onBlocked(t("YouTube 播放器没有响应"), true);
      }, EMBED_START_WAIT);
    };
    plog.route("video", ep.id, "embed");
    loadYouTube().then((YT) => {
      if (disposed || !host.current) return;
      mount = document.createElement("div");
      host.current.appendChild(mount);
      let appliedQuality = false;
      const pushQuality = (forceApply = false) => {
        if (!player || disposed || !onQuality) return;
        const availRaw = (player.getAvailableQualityLevels?.() as string[] | undefined) ?? [];
        const avail = availRaw.filter((q) => q && q !== "auto");
        const pref = getPreferredQuality();
        if ((forceApply || !appliedQuality) && avail.length && pref !== "auto") {
          const target = pickTargetYoutubeQuality(avail, pref);
          if (target) {
            appliedQuality = true;
            try {
              player.setPlaybackQualityRange?.(target, "hd2160");
              player.setPlaybackQuality?.(target);
            } catch { /* ignore */ }
          }
        }
        const actual = player.getPlaybackQuality?.() as string | undefined;
        const opts: VideoQualityOption[] = avail.length
          ? [{ id: "auto", label: t("自动") }, ...avail.map((q) => ({ id: q, label: formatQualityLabel(q) }))]
          : [
              { id: "auto", label: t("自动") },
              { id: "hd1080", label: "1080P" },
              { id: "hd720", label: "720P" },
              { id: "large", label: "480P" },
              { id: "medium", label: "360P" },
            ];
        onQuality({
          current: actual && actual !== "unknown" ? formatQualityLabel(actual) : formatQualityLabel(pref),
          selected: pref,
          options: opts,
          source: "embed",
          select: (id: string) => {
            setPreferredQuality(id);
            appliedQuality = false;
            try {
              if (id === "auto") {
                player.setPlaybackQualityRange?.("small", "hd2160");
              } else {
                const target = pickTargetYoutubeQuality(avail.length ? avail : [...YT_QUALITY_ORDER], id) ?? id;
                player.setPlaybackQualityRange?.(target, "hd2160");
                player.setPlaybackQuality?.(target);
              }
            } catch { /* ignore */ }
            window.setTimeout(() => pushQuality(true), 120);
          },
        });
      };

      const s0 = useStore.getState();
      const startAt = toPlay(mapOf(ep.id), s0.current?.id === ep.id ? s0.time : ep.progress);
      // Guard against hung iframe initialization where YT.Player never calls onReady.
      readyTimeout = window.setTimeout(() => {
        if (!disposed && !playerRef.current) {
          onBlocked(t("YouTube 播放器没有响应"), true);
        }
      }, 12_000);

      player = new YT.Player(mount, {
        videoId: ep.videoId,
        width: "100%",
        height: "100%",
        host: "https://www.youtube.com",
        playerVars: { controls: 0, disablekb: 1, fs: 0, playsinline: 1, rel: 0, modestbranding: 1, cc_load_policy: 0, iv_load_policy: 3, start: Math.floor(startAt > 5 ? startAt : 0), origin: window.location.origin },
        events: {
          onReady: () => {
            window.clearTimeout(readyTimeout);
            if (disposed || readyOnce) return;
            readyOnce = true;
            playerRef.current = player;
            hideYouTubeCaptions(player);
            player.setPlaybackRate?.(Math.min(2, useStore.getState().settings.playbackRate));
            pushQuality(true);
            handle = {
              episodeId: ep.id,
              // Subtitle time in, the video's own time out (a twin video may have another cut: timemap.ts).
              seek: (t: number) => { player.seekTo(toPlay(mapOf(ep.id), t), true); if (player.getPlayerState?.() !== 1) requestPlay(); },
              seekRaw: (t: number) => { player.seekTo(Math.max(0, t), true); if (player.getPlayerState?.() !== 1) requestPlay(); },
              // Buffering or still starting counts as playing: pressing the button then must pause, not ask
              // to play again (which made pause look dead while the video loaded or an ad ran).
              toggle: () => {
                const st = player.getPlayerState?.();
                if (st === 1 || st === 3 || useStore.getState().loadingSince) {
                  window.clearTimeout(startCheck);
                  window.clearTimeout(bufferWatch);
                  player.pauseVideo();
                  waiting(false);
                  useStore.getState().set({ playing: false });
                } else requestPlay();
              },
              play: () => requestPlay(),
              pause: () => {
                window.clearTimeout(startCheck);
                window.clearTimeout(bufferWatch);
                player.pauseVideo();
                waiting(false);
                useStore.getState().set({ playing: false });
              },
              setRate: (r: number) => player.setPlaybackRate(Math.min(2, r)),
              // YouTube's embedded player goes no faster than 2×.
              maxRate: 2,
            };
            offerPlayer(handle, { length: player.getDuration?.() || ep.duration || 0 });
            applyVolume();
            offVolume?.();
            offVolume = useVolume.subscribe(applyVolume);
            window.clearInterval(timer);
            timer = window.setInterval(() => {
              if (disposed) { window.clearInterval(timer); return; }
              if (useStore.getState().player !== handle) return;
              const t = player.getCurrentTime?.();
              if (typeof t === "number" && started) track(ep, t, player.getDuration?.(), handle);
            }, 250);
          },
          onStateChange: (e: any) => {
            if (disposed) return;
            setState(e.data);
            if (e.data === 1 || e.data === 3) pushQuality(!appliedQuality);
            if (e.data === 1 || e.data === 2 || e.data === 3) started = true;
            if (e.data === 1 || e.data === 2) { window.clearTimeout(startCheck); window.clearTimeout(warmCheck); }
            if (e.data === 1 && mine()) plog.sound("video", ep.id);
            window.clearTimeout(bufferWatch);
            if (e.data === 3 && mine()) {
              bufferWatch = window.setTimeout(() => {
                if (!disposed && mine() && player.getPlayerState?.() === 3) {
                  onBlocked(t("视频缓冲超时"), true);
                }
              }, 20_000);
            }
            // Another episode or a newer player took over: leave global playback state alone.
            if (!mine() || (handle && useStore.getState().player !== handle)) return;
            // 3 = buffering; -1/5 after a play request = still starting. 1 = playing.
            if (e.data === 3) waiting(true); else if (e.data === 1 || e.data === 2 || e.data === 0) waiting(false);
            useStore.getState().set({ playing: e.data === 1 });
            if (e.data === 1) {
              hideYouTubeCaptions(player);
              player.setPlaybackRate?.(Math.min(2, useStore.getState().settings.playbackRate));
              applyVolume();
            }
            if (e.data === 2) { const t = toContent(mapOf(ep.id), player.getCurrentTime()).at; void api.setProgress(ep.id, t); notePlaybackProgress(ep, t, player.getDuration?.() ?? ep.duration); }
            if (e.data === 0) { markEnded(ep, toContent(mapOf(ep.id), player.getDuration?.() ?? player.getCurrentTime()).at); if (!consumeEndOfEpisodeSleepTimer()) void playNext(); }
          },
          onPlaybackQualityChange: () => pushQuality(false),
          onError: (e: any) => {
            plog.error("video", ep.id, `embed:${e.data}`);
            window.clearTimeout(readyTimeout);
            window.clearTimeout(bufferWatch);
            // 101: owner disallows embedding. 150/153 also happen on bot-checks / region limits / referer errors.
            console.warn("YouTube player error", e.data, ep.videoId);
            if (e.data === 101) markBlocked(ep.videoId);
            else if ((e.data === 150 || e.data === 153) && ep.videoId) sessionBlocked.add(ep.videoId);
            const fallbackCodes = [5, 100, 101, 150, 152, 153];
            if (!fallbackCodes.includes(e.data) && mine()) waiting(false);
            if (fallbackCodes.includes(e.data)) onBlocked(e.data === 100 ? t("视频不存在或已设为私享")
              : e.data === 101 ? t("作者限制了嵌入播放")
              : e.data === 150 ? t("YouTube 嵌入播放受限（错误 150）")
              : t("YouTube 播放器加载失败（错误 {code}）", { code: e.data }));
            else onError(t("视频无法播放（错误 {code}）", { code: e.data }));
          },
        },
      });
    // The embedded player can't load (often no route to youtube.com): the direct stream may still work.
    }).catch((e) => { if (!disposed) onBlocked(tr(String(e.message ?? e)), true); });
    return () => {
      disposed = true;
      window.clearTimeout(startCheck);
      window.clearTimeout(warmCheck);
      window.clearTimeout(readyTimeout);
      window.clearTimeout(bufferWatch);
      offVolume?.();
      window.clearInterval(timer);
      playerRef.current = null;
      try { if (started) void api.setProgress(ep.id, toContent(mapOf(ep.id), player?.getCurrentTime?.() ?? 0).at); player?.destroy?.(); } catch { /* already gone */ }
      mount?.remove();
      if (handle) withdrawPlayer(handle);
    };
  }, [ep.id]);

  useEffect(() => { playerRef.current?.setPlaybackRate?.(Math.min(2, rate)); }, [rate]);
  const toggle = () => toggleVideo(ep);
  return (
    <>
      <div className="video-host crop" ref={host} />
      <div className="video-shield" onClick={toggle} onDoubleClick={onFullscreen} />
      <PlayHint ep={ep} show={state === -1 || state === 5 || state === 0} onClick={toggle} />
      {state === 2 && <span className="paused-mark" onClick={toggle}><Play size={22} fill="currentColor" /></span>}
    </>
  );
}

/** A video that stays in the cloud: fetch a loopback address, then play it like any MP4. */
function CloudVideo({ ep, onFullscreen }: { ep: Episode; onFullscreen: () => void }) {
  const fid = ep.cloud!.slice("quark:".length);
  const [src, setSrc] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [nonce, setNonce] = useState(0);
  const tries = useRef(0);
  const retry = () => {
    // A phone .mov keeps its index (moov) at the end, so the first frames can take a while on a slow link.
    // Two fresh addresses are worth trying; after that say so instead of restarting the buffer forever.
    if (tries.current >= 2) { setError(t("视频缓冲失败，请检查网络后重试")); return; }
    tries.current += 1;
    setSrc(null);
    setError(null);
    setNonce((n) => n + 1);
  };
  useEffect(() => {
    let dead = false;
    setError(null);
    api.quarkStream(fid)
      .then((u) => { if (!dead) setSrc(nonce ? `${u}?r=${nonce}` : u); })
      .catch((e) => { if (!dead) setError(errorText(e)); });
    return () => { dead = true; };
  }, [fid, nonce]);
  if (error) {
    return (
      <div className="video-error">
        <p>{error}</p>
        <div className="row-actions">
          <button className="btn primary sm" onClick={retry}>{t("重试")}</button>
        </div>
      </div>
    );
  }
  if (!src) return <div className="video-note"><span className="spin-dot" /> {t("正在获取播放地址…")}</div>;
  return <NativeVideo ep={ep} src={src} kind="mp4" stallMs={90_000} onFullscreen={onFullscreen} onFail={retry} />;
}

/** `onFail`: the stream can't be played (stale address, or HLS unsupported here); the caller gets another. */
function NativeVideo({ ep, src, kind, isLocal, stallMs, onFullscreen, onFail, onLoaded, onQuality }: { ep: Episode; src: string; kind: "hls" | "mp4"; isLocal?: boolean; stallMs?: number; onFullscreen: () => void; onFail?: () => void; onLoaded?: () => void; onQuality?: (info: VideoQualityInfo) => void }) {
  const ref = useRef<HTMLVideoElement>(null);
  const handleRef = useRef<PlayerHandle | null>(null);
  const hlsRef = useRef<any>(null);
  const pendingSeek = useRef<number | null>(null);
  const wantPlayRef = useRef(false);
  const tryPlayRef = useRef<() => void>(() => {});
  const rate = useStore((s) => s.settings.playbackRate);
  const [started, setStarted] = useState(false);
  const [paused, setPaused] = useState(false);
  useEffect(() => {
    plog.route("video", ep.id, isLocal ? (src.startsWith("http://127.0.0.1:") ? "local-http" : "local-asset") : kind === "mp4" ? "mp4" : src.includes("/p?u=") ? "proxy-hls" : "native-hls");
    const el = ref.current;
    if (!el) return;
    let hls: any, dead = false;
    pendingSeek.current = null;
    setStarted(false);
    const sInit = useStore.getState();
    wantPlayRef.current = sInit.current?.id === ep.id && (sInit.playing || sInit.playWhenReady === ep.id || !!sInit.loadingSince);
    const preferHlsJs = kind === "hls" && (src.includes("/p?u=") || !el.canPlayType("application/vnd.apple.mpegurl"));
    let hlsAttached = !preferHlsJs;
    const tryPlay = () => {
      wantPlayRef.current = true;
      if (useStore.getState().current?.id === ep.id) waiting(true);
      if (!hlsAttached) return;
      void el.play().catch((err: any) => {
        if (dead) return;
        if (err?.name === "NotAllowedError") {
          wantPlayRef.current = false;
          if (useStore.getState().current?.id === ep.id) waiting(false);
        }
      });
    };
    tryPlayRef.current = tryPlay;
    const reportElementQuality = () => {
      if (dead || !onQuality || hls) return;
      const h = el.videoHeight;
      onQuality({
        current: h > 0 ? `${h}P` : (kind === "mp4" && !isLocal ? "360P" : t("高清")),
        selected: "auto",
        options: [],
        source: isLocal ? "local" : kind === "hls" ? "hls" : "mp4",
      });
    };
    const updateHlsQuality = () => {
      if (dead || !hls || !onQuality) return;
      const levels: { idx: number; height: number }[] = [];
      const seenH = new Set<number>();
      (hls.levels as Array<{ height?: number }>).forEach((lv, idx) => {
        const h = lv.height ?? 0;
        if (h > 0 && !seenH.has(h)) {
          seenH.add(h);
          levels.push({ idx, height: h });
        }
      });
      levels.sort((a, b) => b.height - a.height);
      const curIdx = hls.currentLevel >= 0 ? hls.currentLevel : hls.loadLevel;
      const curH = hls.levels?.[curIdx]?.height ?? 0;
      const selected = hls.autoLevelEnabled ? "auto" : String(hls.currentLevel);
      onQuality({
        current: curH > 0 ? `${curH}P` : t("自动"),
        selected,
        options: levels.length
          ? [{ id: "auto", label: t("自动") }, ...levels.map((l) => ({ id: String(l.idx), label: `${l.height}P` }))]
          : [],
        source: "hls",
        select: (id: string) => {
          if (!hls) return;
          hls.currentLevel = id === "auto" ? -1 : Number(id);
          updateHlsQuality();
        },
      });
    };
    el.addEventListener("loadedmetadata", reportElementQuality);
    el.addEventListener("resize", reportElementQuality);
    if (kind === "mp4" || !preferHlsJs) {
      el.src = src;
    } else {
      void import("hls.js").then(({ default: Hls }) => {
        if (dead) return;
        if (!Hls.isSupported()) {
          if (el.canPlayType("application/vnd.apple.mpegurl")) { hlsAttached = true; el.src = src; return; }
          onFail?.();
          return;
        }
        const s0 = useStore.getState();
        const initialAt = s0.current?.id === ep.id ? s0.time : ep.progress;
        hls = new Hls({
          maxBufferLength: 20,
          maxMaxBufferLength: 40,
          backBufferLength: 90,
          startPosition: initialAt > 5 ? initialAt : -1,
        });
        hlsRef.current = hls;
        let netRetries = 0;
        let mediaRetries = 0;
        hls.on(Hls.Events.MANIFEST_PARSED, () => {
          const pref = getPreferredQuality();
          const wantMaxH = pref === "hd2160" ? 2160 : pref === "hd1440" ? 1440 : pref === "hd1080" ? 1080 : pref === "hd720" ? 720 : pref === "large" ? 480 : pref === "medium" ? 360 : 0;
          if (wantMaxH > 0 && Array.isArray(hls.levels) && hls.levels.length) {
            let bestIdx = -1;
            let bestH = 0;
            hls.levels.forEach((lv: { height?: number }, idx: number) => {
              const h = lv.height ?? 0;
              if (h <= wantMaxH && h > bestH) { bestH = h; bestIdx = idx; }
            });
            if (bestIdx >= 0) hls.startLevel = bestIdx;
          }
          updateHlsQuality();
          const sNow = useStore.getState();
          if (el.paused && (wantPlayRef.current || (sNow.current?.id === ep.id && (sNow.playing || sNow.playWhenReady === ep.id || !!sNow.loadingSince)))) {
            tryPlay();
          }
        });
        hls.on(Hls.Events.LEVEL_SWITCHED, updateHlsQuality);
        hls.on(Hls.Events.FRAG_LOADED, () => { netRetries = 0; mediaRetries = 0; });
        hls.on(Hls.Events.ERROR, (_: unknown, d: { fatal?: boolean; type?: string; response?: { code?: number } }) => {
          if (!d.fatal) return;
          const httpCode = d.response?.code;
          if (httpCode === 403 || httpCode === 410) {
            hls.destroy();
            hls = null;
            hlsRef.current = null;
            onFail?.();
            return;
          }
          if (d.type === Hls.ErrorTypes.NETWORK_ERROR && netRetries < 2) {
            netRetries++;
            hls.startLoad();
            return;
          }
          if (d.type === Hls.ErrorTypes.MEDIA_ERROR && mediaRetries < 1) {
            mediaRetries++;
            hls.recoverMediaError();
            return;
          }
          hls.destroy();
          hls = null;
          hlsRef.current = null;
          onFail?.();
        });
        hls.loadSource(src);
        hls.attachMedia(el);
        hlsAttached = true;
      });
    }
    const handle = {
      seek: (t: number) => {
        const clamped = Math.max(0, toPlay(mapOf(ep.id), t));
        if (el.readyState === 0) pendingSeek.current = clamped;
        else el.currentTime = clamped;
        tryPlay();
      },
      seekRaw: (t: number) => {
        const clamped = Math.max(0, t);
        if (el.readyState === 0) pendingSeek.current = clamped;
        else el.currentTime = clamped;
        tryPlay();
      },
      toggle: () => {
        const sNow = useStore.getState();
        const loadingHere = sNow.current?.id === ep.id && !!sNow.loadingSince;
        if (el.paused && !wantPlayRef.current && !loadingHere) {
          tryPlay();
        } else {
          wantPlayRef.current = false;
          if (loadingHere) waiting(false);
          el.pause();
        }
      },
      play: () => tryPlay(),
      pause: () => {
        wantPlayRef.current = false;
        if (useStore.getState().current?.id === ep.id) waiting(false);
        el.pause();
      },
      setRate: (r: number) => { el.playbackRate = r; },
      episodeId: ep.id,
    };
    handleRef.current = handle;
    offerPlayer(handle);
    const offVolume = followVolume(el);
    // A stream the WebView can't reach doesn't always fail: it can just never load (length stays "--:--").
    const stall = window.setTimeout(() => {
      if (dead) return;
      const sNow = useStore.getState();
      const wantedHere = wantPlayRef.current || (sNow.current?.id === ep.id && (!!sNow.loadingSince || sNow.playing || sNow.playWhenReady === ep.id));
      if (el.readyState === 0 || (wantedHere && el.readyState < 3)) onFail?.();
    }, stallMs ?? STALL_WAIT);
    // Silent-picture check: WebKit counts the bytes it decodes per track. After a few seconds of real playback,
    // pictures decoded with no audio bytes means no sound reaches the speakers even though the file has a track.
    // The counts go to the playback log; a local copy that plays silent hands over to the stream (and is marked
    // broken for this run), since the stream has sound.
    let audioChecked = false;
    const audioCheck = window.setInterval(() => {
      if (dead || audioChecked || el.paused || el.currentTime < 1) return;
      const played = el.played.length ? el.played.end(el.played.length - 1) - el.played.start(0) : 0;
      if (played < 4) return;
      audioChecked = true;
      window.clearInterval(audioCheck);
      const a = (el as any).webkitAudioDecodedByteCount as number | undefined;
      const v = (el as any).webkitVideoDecodedByteCount as number | undefined;
      const tracks = (el as any).audioTracks?.length as number | undefined;
      plog.step("video", ep.id, `audio-bytes:${a ?? "?"}/video-bytes:${v ?? "?"}/tracks:${tracks ?? "?"}`);
      // WKWebView exposes no decoded-byte counts, but its audioTracks list: empty means no sound will play
      // (seen with cached MP4s through asset://, 0.3.20).
      if ((a === 0 && (v ?? 0) > 0) || tracks === 0) {
        plog.error("video", ep.id, "silent-picture");
        if (isLocal) onFail?.();
      }
    }, 1000);
    // Mid-stream stall watchdog: recover or fail over if video freezes in buffering state.
    let stuckAt = 0;
    let lastT = el.currentTime;
    let nudged = false;
    const watch = window.setInterval(() => {
      if (dead || el.readyState === 0) { stuckAt = 0; nudged = false; lastT = el.currentTime; return; }
      const sNow = useStore.getState();
      const wantedHere = wantPlayRef.current || (sNow.current?.id === ep.id && (!!sNow.loadingSince || sNow.playing || sNow.playWhenReady === ep.id));
      if (el.paused && !wantedHere) { stuckAt = 0; nudged = false; lastT = el.currentTime; return; }
      if (el.paused && wantedHere) tryPlay();
      if (Math.abs(el.currentTime - lastT) > 0.2 && !el.paused) {
        lastT = el.currentTime;
        stuckAt = 0;
        nudged = false;
        return;
      }
      if (!stuckAt) { stuckAt = performance.now(); return; }
      const elapsed = performance.now() - stuckAt;
      if (elapsed > 25_000) {
        stuckAt = performance.now();
        onFail?.();
      } else if (elapsed > 15_000 && !nudged) {
        nudged = true;
        if (hlsRef.current) hlsRef.current.startLoad();
        else el.currentTime = el.currentTime + 0.05;
      }
    }, 2000);
    return () => {
      dead = true;
      if (handleRef.current === handle) handleRef.current = null;
      window.clearTimeout(stall);
      window.clearInterval(watch);
      window.clearInterval(audioCheck);
      el.removeEventListener("loadedmetadata", reportElementQuality);
      el.removeEventListener("resize", reportElementQuality);
      offVolume();
      hls?.destroy?.();
      hlsRef.current = null;
      if (el.currentTime > 0) void api.setProgress(ep.id, toContent(mapOf(ep.id), el.currentTime).at);
      el.pause();
      el.removeAttribute("src");
      el.load();
      withdrawPlayer(handle);
    };
  }, [src, ep.id]);
  useEffect(() => { if (ref.current) ref.current.playbackRate = rate; }, [rate]);
  return (
    <>
      <video ref={ref} className="video-native" playsInline preload="auto"
        // A stale or blocked address, before or during playback: the caller fetches a fresh one (once).
        onError={() => onFail?.()}
        onLoadedMetadata={(e) => {
          const el = e.currentTarget, s = useStore.getState();
          el.playbackRate = rate;
          const dur = Number.isFinite(el.duration) && el.duration > 0 ? el.duration : undefined;
          // Where it actually is now (after the embed played a while, or mid-play on a fresh address), not where the page opened.
          const at = pendingSeek.current ?? toPlay(mapOf(ep.id), s.current?.id === ep.id ? s.time : ep.progress);
          pendingSeek.current = null;
          if (at > 2 && (!dur || at < dur - 2)) el.currentTime = at;
          if (wantPlayRef.current || (s.current?.id === ep.id && (s.playing || s.playWhenReady === ep.id || !!s.loadingSince))) tryPlayRef.current();
          track(ep, el.currentTime, dur, handleRef.current);
          onLoaded?.();
        }}
        onCanPlay={(e) => {
          const el = e.currentTarget, s = useStore.getState();
          if (el.paused && (wantPlayRef.current || (s.current?.id === ep.id && (s.playing || s.playWhenReady === ep.id || !!s.loadingSince)))) {
            tryPlayRef.current();
          }
        }}
        onTimeUpdate={(e) => {
          if (e.currentTarget.readyState === 0) return;
          track(ep, e.currentTarget.currentTime, undefined, handleRef.current);
        }}
        onPlay={(e) => {
          if (!handleRef.current || useStore.getState().player !== handleRef.current) return;
          setStarted(true); setPaused(false); useStore.getState().set({ playing: true }); if (e.currentTarget.readyState < 3) waiting(true);
        }}
        onWaiting={() => { if (handleRef.current && useStore.getState().player === handleRef.current) waiting(true); }}
        onPlaying={() => {
          if (!handleRef.current || useStore.getState().player !== handleRef.current) return;
          wantPlayRef.current = false; setPaused(false); waiting(false); plog.sound("video", ep.id);
        }}
        onPause={(e) => {
          if (!handleRef.current || useStore.getState().player !== handleRef.current) return;
          setPaused(true); waiting(false); useStore.getState().set({ playing: false }); const at = toContent(mapOf(ep.id), e.currentTarget.currentTime).at; void api.setProgress(ep.id, at); notePlaybackProgress(ep, at, (Number.isFinite(e.currentTarget.duration) ? e.currentTarget.duration : 0) || ep.duration);
        }}
        onEnded={(e) => {
          if (!handleRef.current || useStore.getState().player !== handleRef.current) return;
          setPaused(false); markEnded(ep, toContent(mapOf(ep.id), Number.isFinite(e.currentTarget.duration) ? e.currentTarget.duration : e.currentTarget.currentTime).at); if (!consumeEndOfEpisodeSleepTimer()) void playNext();
        }} />
      <div className="video-shield" onClick={() => toggleVideo(ep)} onDoubleClick={onFullscreen} />
      <PlayHint ep={ep} show={!started} onClick={() => toggleVideo(ep)} />
      {started && paused && <span className="paused-mark" onClick={() => toggleVideo(ep)}><Play size={22} fill="currentColor" /></span>}
    </>
  );
}

export function Controls({ compact = false, video = false, chapters }: { compact?: boolean; video?: boolean; chapters?: Chapter[] }) {
  const clipTools = useClipTools();
  const dubLab = useLab("dub");
  const queueLen = useLibrary((s) => s.queue.length);
  // Whole seconds: the clock and bar move once a second instead of re-rendering on every time update.
  // The bar and clock follow the player's own clock (`rawTime`), which can differ from subtitle time.
  const { current, currentId, time, length, playing, player, playbackRate, skipBack, skipForward, loadingSince } = useStore(useShallow((s) => ({
    current: s.current,
    currentId: s.current?.id,
    time: Math.floor(s.rawTime ?? s.time),
    length: s.length,
    playing: s.playing,
    player: s.player,
    playbackRate: s.settings.playbackRate,
    skipBack: s.settings.skipBack ?? 15,
    skipForward: s.settings.skipForward ?? 30,
    loadingSince: s.loadingSince,
  })));
  const { markOpen, markEpId, markClips } = useClipMark(useShallow((s) => ({
    markOpen: s.open,
    markEpId: s.episodeId,
    markClips: s.clips,
  })));
  const sub = () => useStore.getState().time;
  const seekBar = (at: number) => (player?.seekRaw ? player.seekRaw(at) : player?.seek(at));
  const [drag, setDrag] = useState<number | null>(null);
  const [hover, setHover] = useState<{ time: number; pct: number } | null>(null);
  const seekWrap = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (markEpId && currentId && markEpId !== currentId) {
      useClipMark.getState().clear();
    }
  }, [currentId, markEpId]);

  const marking = !compact && video && clipTools && !!currentId && markOpen && markEpId === currentId;

  const shown = drag ?? time;
  const tip = drag != null
    ? { time: drag, pct: length ? (drag / length) * 100 : 0 }
    : hover;
  const tipChapter = tip && chapters?.length ? chapterAt(chapters, tip.time)?.current : undefined;
  const timeFromClientX = (clientX: number) => {
    const el = seekWrap.current;
    if (!el || !length) return 0;
    const rect = el.getBoundingClientRect();
    const ratio = Math.min(1, Math.max(0, (clientX - rect.left) / Math.max(1, rect.width)));
    return ratio * length;
  };
  const updateHover = (clientX: number) => {
    if (!seekWrap.current || !length) return;
    const at = timeFromClientX(clientX);
    setHover({ time: at, pct: (at / length) * 100 });
  };

  // Pointer capture during a drag swallows the wrap's mouseleave, and WebKit does not send it after release.
  // So when capture ends, hide the tip unless the pointer is still over the bar.
  const endCapture = (e: React.PointerEvent) => {
    const r = seekWrap.current?.getBoundingClientRect();
    const inside = r && e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom;
    if (!inside) setHover(null);
  };

  const commitSeekDrag = () => {
    if (drag == null) return;
    seekBar(drag);
    setDrag(null);
  };

  const toggleMark = () => {
    if (!currentId) return;
    const store = useClipMark.getState();
    if (marking) store.close();
    else store.openFor(currentId);
  };

  return (
    <div className={`controls ${compact ? "compact" : ""}`}>
      <Tooltip label={t("后退 {n} 秒", { n: skipBack })} shortcut="←">
        <button className="icon-btn skip-btn" aria-label={t("后退 {n} 秒", { n: skipBack })} onClick={() => player?.seek(Math.max(0, sub() - skipBack))} disabled={!player}>
          <RotateCcw size={18} />
          <span className="skip-num">{skipBack}</span>
        </button>
      </Tooltip>
      <Tooltip label={loadingSince ? t("正在加载…（点击取消）") : playing ? t("暂停") : t("播放")} shortcut={loadingSince ? undefined : "Space"}>
        <button className={`play-btn ${loadingSince ? "loading" : ""}`} aria-label={loadingSince ? t("正在加载…（点击取消）") : playing ? t("暂停") : t("播放")} onClick={pressPlay} disabled={!player && !loadingSince} aria-busy={!!loadingSince}>
          {loadingSince ? <LoadingIcon size={20} /> : playing ? <Pause size={20} fill="currentColor" /> : <Play size={20} fill="currentColor" />}
        </button>
      </Tooltip>
      <Tooltip label={t("前进 {n} 秒", { n: skipForward })} shortcut="→">
        <button className="icon-btn skip-btn" aria-label={t("前进 {n} 秒", { n: skipForward })} onClick={() => player?.seek(sub() + skipForward)} disabled={!player}>
          <RotateCw size={18} />
          <span className="skip-num">{skipForward}</span>
        </button>
      </Tooltip>
      <span className="time">{clock(shown)}</span>
      <div
        className="seek-wrap"
        ref={seekWrap}
        onMouseMove={(e) => updateHover(e.clientX)}
        onMouseLeave={() => setHover(null)}
      >
        {!compact && clipTools && <SeekHighlights episodeId={currentId} length={length} onSeek={(sec) => player?.seek(sec)} />}
        {marking && length > 0 && markClips.length > 0 && (
          <div className="clip-range-overlay" aria-hidden>
            {markClips.map((c) => (
              <div
                key={c.id}
                className="clip-range-band"
                style={{
                  left: `${(c.start / length) * 100}%`,
                  width: `${Math.max(0.4, ((c.end - c.start) / length) * 100)}%`,
                }}
              />
            ))}
          </div>
        )}
        {!compact && chapters && chapters.length > 0 && length > 0 && (
          <div className="seek-ticks" aria-hidden>
            {chapters.filter((c) => c.start > 0 && c.start < length).map((c, idx) => (
              <span key={`${c.start}-${idx}`} className="seek-tick" style={{ left: `${(c.start / length) * 100}%` }} />
            ))}
          </div>
        )}
        {tip && length > 0 && (
          <span className="seek-tip" style={{ left: `clamp(24px, ${tip.pct}%, calc(100% - 24px))` }} aria-hidden>
            {clock(tip.time)}{tipChapter ? ` · ${tipChapter.title}` : ""}
          </span>
        )}
        <input
          className="seek"
          type="range"
          min={0}
          max={Math.max(length, 1)}
          step={1}
          value={Math.min(shown, length || shown)}
          onPointerDown={(e) => e.currentTarget.setPointerCapture(e.pointerId)}
          onChange={(e) => setDrag(Number(e.target.value))}
          onPointerUp={commitSeekDrag}
          onPointerCancel={() => setDrag(null)}
          onLostPointerCapture={endCapture}
          onBlur={() => setDrag(null)}
          onKeyUp={commitSeekDrag}
          style={{ "--fill": `${length ? (shown / length) * 100 : 0}%` } as React.CSSProperties}
          aria-label={t("播放进度")}
        />
      </div>
      <span className="time">{length ? clock(length) : "--:--"}</span>
      <VolumeControl />
      <RateMenu rate={playbackRate} max={player?.maxRate} />
      <SubtitleTune ep={current ?? undefined} variant="bar" video={video} />
      {!compact && dubLab && <DubButton />}
      <SleepTimerPopover compact={compact} />
      <Tooltip label={t("播放列表")} shortcut="Q">
        <button type="button" className={`icon-btn queue-toggle ${queueLen ? "has" : ""}`} aria-label={t("播放列表")} onClick={toggleQueueDrawer}>
          <ListMusic size={compact ? 15 : 16} />
          {queueLen > 0 && <span className="queue-badge">{queueLen}</span>}
        </button>
      </Tooltip>
      {!compact && video && clipTools && (
        <Tooltip label={marking ? t("收起剪辑时间轴") : t("展开剪辑时间轴")} shortcut="I">
          <button
            type="button"
            className={`icon-btn clip-mark-btn ${marking ? "on" : ""}`}
            aria-label={marking ? t("收起剪辑时间轴") : t("展开剪辑时间轴")}
            aria-pressed={marking}
            onClick={toggleMark}
            disabled={!currentId}
          >
            <Scissors size={16} />
          </button>
        </Tooltip>
      )}
      {!compact && video && (
        <Tooltip label={t("全屏")} shortcut="F">
          <button className="icon-btn fs-btn" aria-label={t("全屏")} onClick={() => toggleTheater(true)}><Maximize2 size={17} /></button>
        </Tooltip>
      )}
    </div>
  );
}

/** The speed, picked from a list that opens upwards (the controls sit at the bottom). */
function RateMenu({ rate, max }: { rate: number; max?: number }) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const shown = max && rate > max ? max : rate;
  return (
    <div className="rate-menu" ref={box}>
      <Tooltip label={t("播放速度")} disabled={open}>
        <button className={`rate-btn${shown >= 2 ? " fast" : ""}`} onClick={() => setOpen(!open)} aria-label={t("播放速度")} aria-haspopup="menu" aria-expanded={open}>{shown >= 2 && <span className="rate-bars" aria-hidden><i /><i /><i /></span>}{shown}×</button>
      </Tooltip>
      <Popover
        open={open}
        onClose={() => setOpen(false)}
        anchorRef={box}
        align="right"
        side="top"
        gap={6}
        className="rate-pop"
        role="menu"
        ariaLabel={t("播放速度")}
      >
        {[...RATES].reverse().map((r) => {
          const off = !!max && r > max;
          return (
            <button key={r} role="menuitemradio" aria-checked={r === shown} disabled={off} title={off ? t("YouTube 视频最快 2 倍速，切到「仅音频」可以更快") : undefined}
              className={r === shown ? "on" : ""} onClick={() => { setRate(r); setOpen(false); }}>
              <Check size={13} className="rate-check" />{r === 1 ? t("正常") : `${r}×`}
            </button>
          );
        })}
      </Popover>
    </div>
  );
}

function setRate(r: number) {
  const { settings, saveSettings, player, current } = useStore.getState();
  player?.setRate(r);
  const showRates = current?.showId && current.showId !== "single"
    ? { ...(settings.showRates ?? {}), [current.showId]: r }
    : undefined;
  void saveSettings({ playbackRate: r, ...(showRates ? { showRates } : {}) });
}

/** Speaker button (click mutes) with a floating slider above it on hover or keyboard focus so the seek bar never shifts. */
function VolumeControl() {
  const { level, muted } = useVolume(useShallow((s) => ({ level: s.level, muted: s.muted })));
  const shown = muted ? 0 : level;
  const Icon = shown === 0 ? VolumeX : shown < 0.5 ? Volume1 : Volume2;
  const pct = Math.round(shown * 100);
  return (
    <div className="volume" onWheel={(e) => { if (e.deltaY) setLevel(shown - Math.sign(e.deltaY) * 0.05); }}>
      <Tooltip label={muted ? t("取消静音") : t("静音")} shortcut="M" side="bottom">
        <button className="icon-btn" onClick={() => toggleMute()} aria-label={muted ? t("取消静音") : t("静音")}><Icon size={17} /></button>
      </Tooltip>
      <div className="volume-pop">
        <input className="seek volume-slider" type="range" min={0} max={1} step={0.01} value={shown}
          onChange={(e) => setLevel(Number(e.target.value))}
          style={{ "--fill": `${pct}%` } as React.CSSProperties}
          aria-label={t("音量")} aria-valuetext={`${pct}%`} />
        <span className="num small muted volume-pct">{pct}%</span>
      </div>
    </div>
  );
}

export function cycleMode() {
  const { settings, saveSettings, current, notify } = useStore.getState();
  const order = ["bilingual", "translation", "original", "off"] as const;
  const cur = subtitleModeFor(settings, current);
  const next = order[(order.indexOf(cur) + 1) % order.length];
  void saveSettings(subtitleModePatch(settings, current, next));
  const label = next === "bilingual" ? t("双语") : next === "translation" ? t("中文") : next === "original" ? t("原文") : t("已关闭");
  notify(t("字幕：{mode}", { mode: label }));
}

/** Steps the speed up or down one notch (for shortcuts). */
export function stepRate(dir: 1 | -1) {
  const { settings, saveSettings, player, notify, current } = useStore.getState();
  const cur = settings.playbackRate;
  const max = player?.maxRate ?? RATES[RATES.length - 1];
  const r = Math.min(max, dir > 0 ? (RATES.find((x) => x > cur + 0.001) ?? cur) : ([...RATES].reverse().find((x) => x < cur - 0.001) ?? cur));
  player?.setRate(r);
  const showRates = current?.showId && current.showId !== "single"
    ? { ...(settings.showRates ?? {}), [current.showId]: r }
    : undefined;
  void saveSettings({ playbackRate: r, ...(showRates ? { showRates } : {}) });
  notify(`${r}×`);
}


