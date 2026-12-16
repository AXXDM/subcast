import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useShallow } from "zustand/react/shallow";
import { Play, Scissors, Sparkles, X, ZoomIn, ZoomOut } from "lucide-react";
import type { Episode, Segment } from "../lib/api";
import { useClipMark, type TimelineClip } from "../lib/clipMark";
import { clock } from "../lib/format";
import { createTimelineClip, previewEpisodeRange } from "../lib/highlights";
import { t } from "../lib/i18n";
import { useJobs } from "../lib/jobs";
import { useStore } from "../store";
import { toggleTheater } from "./Players";
import { Tooltip } from "./Tooltip";
import { openVideoClipDialog, useClipModal } from "./VideoClipDialog";

const MAX_ZOOM_IN = 6;
const SNAP_PX = 8;
const RULER_STEPS = [0.5, 1, 2.5, 5, 10, 30, 60, 120, 300, 600];

function clockDec(sec: number): string {
  const s = Math.max(0, sec);
  const tenths = Math.floor((s % 1) * 10);
  return `${clock(Math.floor(s))}.${tenths}`;
}

function fmtDur(sec: number): string {
  const s = Math.max(0, sec);
  return s >= 60 ? clock(Math.round(s)) : `${s.toFixed(1)}s`;
}

function chooseRulerStep(visibleSecs: number): number {
  for (const step of RULER_STEPS) {
    if (visibleSecs / step <= 14) return step;
  }
  return 600;
}

type DragState =
  | { kind: "scrub" }
  | { kind: "pending"; time: number }
  | { kind: "trim"; clipId: string; edge: "start" | "end"; time: number }
  | { kind: "minimap"; offsetSecs: number };

interface HoveredSub {
  idx: number;
  seg: Segment;
  text: string;
  orig: string;
  anchorRect: DOMRect;
}

/** Portal-rendered subtitle cue popover: Chinese by default, original expands on demand without overflow clipping. */
function SubTrackTooltip({
  item,
  showOrig,
  onToggleOrig,
  onMouseEnter,
  onMouseLeave,
}: {
  item: HoveredSub;
  showOrig: boolean;
  onToggleOrig: () => void;
  onMouseEnter: () => void;
  onMouseLeave: () => void;
}) {
  const tipRef = useRef<HTMLDivElement>(null);
  const hasOrig = Boolean(item.orig && item.orig !== item.text);
  const [coords, setCoords] = useState<{ left: number; top: number; below: boolean }>(() => ({
    left: Math.max(24, Math.min(item.anchorRect.left + item.anchorRect.width / 2, window.innerWidth - 24)),
    top: item.anchorRect.top - 8,
    below: false,
  }));

  useLayoutEffect(() => {
    const r = item.anchorRect;
    const rawCenter = r.left + r.width / 2;
    const tipRect = tipRef.current?.getBoundingClientRect();
    const pad = 12;
    const w = tipRect?.width ?? 240;
    const h = tipRect?.height ?? 64;
    const half = w / 2;
    const left = w + pad * 2 >= window.innerWidth
      ? window.innerWidth / 2
      : Math.max(pad + half, Math.min(rawCenter, window.innerWidth - pad - half));
    const below = r.top - 8 - h < pad;
    const top = below ? r.bottom + 8 : r.top - 8;
    setCoords((prev) =>
      Math.abs(prev.left - left) < 0.5 && Math.abs(prev.top - top) < 0.5 && prev.below === below
        ? prev
        : { left, top, below },
    );
  }, [item.idx, item.anchorRect, showOrig]);

  return createPortal(
    <div
      ref={tipRef}
      className={`clip-tl-subtip${coords.below ? " below" : ""}`}
      role="tooltip"
      style={{ left: coords.left, top: coords.top }}
      onMouseEnter={onMouseEnter}
      onMouseLeave={onMouseLeave}
      onPointerDown={(e) => e.stopPropagation()}
      onClick={(e) => e.stopPropagation()}
    >
      <div className="clip-tl-subtip-head">
        <span className="clip-tl-subtip-time num">
          {clockDec(item.seg.start)} – {clockDec(item.seg.end)}
        </span>
        {hasOrig && (
          <button
            type="button"
            className={`clip-tl-subtip-toggle${showOrig ? " active" : ""}`}
            aria-expanded={showOrig}
            onClick={onToggleOrig}
          >
            {showOrig ? t("收起原文") : t("原文")}
          </button>
        )}
      </div>
      <div className="clip-tl-subtip-zh">{item.text}</div>
      {hasOrig && showOrig && <div className="clip-tl-subtip-orig">{item.orig}</div>}
    </div>,
    document.body,
  );
}

/** Paired-slicing multi-track NLE timeline drawer docked underneath playback controls. */
export function ClipTimelineDrawer({ ep }: { ep: Episode }) {
  const { open, episodeId, clips, pendingStart, selectedId } = useClipMark(
    useShallow((s) => ({
      open: s.open,
      episodeId: s.episodeId,
      clips: s.clips,
      pendingStart: s.pendingStart,
      selectedId: s.selectedId,
    })),
  );
  const { time, duration, playing, player, theater } = useStore(
    useShallow((s) => ({
      time: s.time,
      duration: s.length,
      playing: s.playing,
      player: s.player,
      theater: s.theater,
    })),
  );
  const transcript = useJobs((s) => s.transcripts[ep.id]);
  const translation = useJobs((s) => s.translations[ep.id]);
  const segments = transcript?.segments ?? [];
  const zhItems = translation?.items;

  const isVisible = open && episodeId === ep.id;
  const totalDur = Math.max(duration || ep.duration || 0, clips[clips.length - 1]?.end ?? 0, pendingStart ?? 0, 30);
  const totalClipDur = useMemo(() => clips.reduce((acc, c) => acc + (c.end - c.start), 0), [clips]);
  const selectedClip = clips.find((c) => c.id === selectedId) ?? clips[0] ?? null;

  const drawerRef = useRef<HTMLElement>(null);
  const lanesRef = useRef<HTMLDivElement>(null);
  const miniRef = useRef<HTMLDivElement>(null);
  const [laneWidth, setLaneWidth] = useState(640);
  const [view, setView] = useState<{ pos: number; zoom: number }>(() => ({
    pos: 0,
    zoom: Math.min(totalDur, 120),
  }));
  const [hoverTime, setHoverTime] = useState<number | null>(null);
  const [hoveredSub, setHoveredSub] = useState<HoveredSub | null>(null);
  const [showSubOrig, setShowSubOrig] = useState(false);
  const [drag, setDrag] = useState<DragState | null>(null);
  const subHideTimerRef = useRef<number | undefined>(undefined);

  const cancelHideSub = useCallback(() => {
    if (subHideTimerRef.current !== undefined) {
      window.clearTimeout(subHideTimerRef.current);
      subHideTimerRef.current = undefined;
    }
  }, []);

  const clearSubTip = useCallback(() => {
    cancelHideSub();
    setHoveredSub(null);
    setShowSubOrig(false);
  }, [cancelHideSub]);

  const scheduleHideSub = useCallback(
    (ms = 180) => {
      cancelHideSub();
      subHideTimerRef.current = window.setTimeout(() => {
        subHideTimerRef.current = undefined;
        setHoveredSub(null);
        setShowSubOrig(false);
      }, ms);
    },
    [cancelHideSub],
  );

  useEffect(() => {
    if (!isVisible || drag) clearSubTip();
  }, [isVisible, drag, view.pos, view.zoom, clearSubTip]);

  useEffect(() => () => cancelHideSub(), [cancelHideSub]);

  const followRef = useRef<{ resumeAt: number }>({ resumeAt: 0 });
  const markManualNav = useCallback(() => {
    followRef.current.resumeAt = performance.now() + 1000;
  }, []);

  useEffect(() => {
    if (!isVisible) return;
    const el = lanesRef.current;
    if (!el) return;
    setLaneWidth(el.clientWidth || 640);
    const ro = new ResizeObserver((entries) => {
      const w = entries[0]?.contentRect.width;
      if (w && w > 0) setLaneWidth(w);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [isVisible]);

  // Center viewport around selected clip or playhead on open.
  const prevOpenRef = useRef(false);
  useEffect(() => {
    const justOpened = isVisible && !prevOpenRef.current;
    prevOpenRef.current = isVisible;
    if (!justOpened) return;
    const focusStart = selectedClip?.start ?? Math.max(0, time - 30);
    const focusEnd = selectedClip?.end ?? Math.min(totalDur, focusStart + 90);
    const z = Math.min(totalDur, Math.max(MAX_ZOOM_IN, Math.min(180, (focusEnd - focusStart) * 2)));
    const center = selectedClip ? (focusStart + focusEnd) / 2 : time;
    const pos = Math.max(0, Math.min(Math.max(0, totalDur - z), center - z * 0.45));
    setView({ pos, zoom: z });
    followRef.current.resumeAt = performance.now() + 1000;
  }, [isVisible, ep.id]); // eslint-disable-line react-hooks/exhaustive-deps

  const zoomOutLimit = totalDur;
  const clampPos = useCallback(
    (p: number, z: number) => Math.max(0, Math.min(Math.max(0, zoomOutLimit - z), p)),
    [zoomOutLimit],
  );

  const updateZoom = useCallback(
    (nextZoomRaw: number, originSec: number) => {
      markManualNav();
      setView((cur) => {
        const z = Math.max(Math.min(MAX_ZOOM_IN, zoomOutLimit), Math.min(zoomOutLimit, nextZoomRaw));
        const frac = cur.zoom > 0 ? Math.min(1, Math.max(0, (originSec - cur.pos) / cur.zoom)) : 0.5;
        const pos = z >= zoomOutLimit ? 0 : Math.max(0, Math.min(Math.max(0, zoomOutLimit - z), originSec - z * frac));
        return { pos, zoom: z };
      });
    },
    [zoomOutLimit, markManualNav],
  );

  // Smooth PlaybackFollow while playing & not dragging.
  useEffect(() => {
    if (!isVisible || !playing || drag) return;
    if (performance.now() < followRef.current.resumeAt) return;
    setView((cur) => {
      if (cur.zoom >= zoomOutLimit - 0.1) return cur;
      const rightEdge = cur.pos + cur.zoom * 0.8;
      if (time < cur.pos) {
        return { ...cur, pos: clampPos(time - cur.zoom * 0.2, cur.zoom) };
      }
      if (time > rightEdge) {
        return { ...cur, pos: clampPos(time - cur.zoom * 0.8, cur.zoom) };
      }
      return cur;
    });
  }, [isVisible, playing, time, drag, zoomOutLimit, clampPos]);

  const secsPerPx = view.zoom / Math.max(1, laneWidth);
  const clientXToTime = useCallback(
    (clientX: number) => {
      const rect = lanesRef.current?.getBoundingClientRect();
      if (!rect || rect.width <= 0) return view.pos;
      const ratio = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
      return Math.max(0, Math.min(totalDur, view.pos + ratio * view.zoom));
    },
    [view.pos, view.zoom, totalDur],
  );

  const snapTime = useCallback(
    (rawTime: number, disableSnap: boolean): number => {
      if (disableSnap) return Number(rawTime.toFixed(2));
      const thresh = SNAP_PX * secsPerPx;
      let best = rawTime;
      let bestD = thresh;
      if (Math.abs(time - rawTime) < bestD) {
        best = time;
        bestD = Math.abs(time - rawTime);
      }
      for (let i = 0; i < segments.length; i++) {
        const s = segments[i];
        if (s.end < view.pos - 5) continue;
        if (s.start > view.pos + view.zoom + 5) break;
        const dStart = Math.abs(s.start - rawTime);
        if (dStart < bestD) { best = s.start; bestD = dStart; }
        const dEnd = Math.abs(s.end - rawTime);
        if (dEnd < bestD) { best = s.end; bestD = dEnd; }
      }
      return Number(best.toFixed(2));
    },
    [secsPerPx, time, segments, view.pos, view.zoom],
  );

  const exportClips = useCallback(
    (list: TimelineClip[]) => {
      if (!list.length) return;
      const clip = createTimelineClip(segments, zhItems, list, ep);
      if (theater) toggleTheater(false);
      openVideoClipDialog({
        ep,
        segments,
        zh: zhItems,
        clip,
        autoPolish: segments.length > 0,
      });
    },
    [segments, zhItems, ep, theater],
  );

  const triggerCut = useCallback(
    (at: number) => {
      const res = useClipMark.getState().pressCut(at, totalDur);
      if (res === "too-short") {
        useStore.getState().notify(t("起止间隔太短，请移动播放头后再按 S"));
      }
    },
    [totalDur],
  );

  // Scoped NLE keyboard shortcuts while drawer is open and no modal/input has focus.
  useEffect(() => {
    if (!isVisible) return;
    const onKey = (ev: KeyboardEvent) => {
      if (useClipModal.getState().target) return;
      const el = document.activeElement as HTMLElement | null;
      if (el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT" || el.isContentEditable)) {
        return;
      }
      const st = useClipMark.getState();
      const nowTime = useStore.getState().time;

      if (ev.code === "Escape") {
        ev.preventDefault();
        ev.stopPropagation();
        clearSubTip();
        if (st.pendingStart != null) st.cancelPending();
        else st.close();
        return;
      }
      if (ev.code === "ArrowLeft" || ev.code === "ArrowRight") {
        const delta = (ev.code === "ArrowLeft" ? -1 : 1) * (ev.shiftKey ? 0.2 : 1);
        player?.seek(Math.max(0, Math.min(totalDur, nowTime + delta)));
        ev.preventDefault();
        ev.stopPropagation();
        return;
      }
      if (ev.code === "KeyS" || ((ev.metaKey || ev.ctrlKey) && ev.code === "KeyB")) {
        ev.preventDefault();
        ev.stopPropagation();
        triggerCut(nowTime);
        return;
      }
      if (ev.code === "KeyI") {
        ev.preventDefault();
        ev.stopPropagation();
        st.setIn(ep.id, nowTime, totalDur);
        return;
      }
      if (ev.code === "KeyO") {
        ev.preventDefault();
        ev.stopPropagation();
        st.setOut(ep.id, nowTime, totalDur);
        return;
      }
      if (ev.code === "Backspace" || ev.code === "Delete") {
        ev.preventDefault();
        ev.stopPropagation();
        if (st.pendingStart != null) st.cancelPending();
        else if (st.selectedId) st.removeClip(st.selectedId);
        return;
      }
      if (ev.code === "Equal" || ev.code === "NumpadAdd") {
        ev.preventDefault();
        ev.stopPropagation();
        updateZoom(view.zoom / 1.4, nowTime);
        return;
      }
      if (ev.code === "Minus" || ev.code === "NumpadSubtract") {
        ev.preventDefault();
        ev.stopPropagation();
        updateZoom(view.zoom * 1.4, nowTime);
        return;
      }
      if (ev.code === "KeyP" && selectedClip) {
        ev.preventDefault();
        ev.stopPropagation();
        previewEpisodeRange(ep, selectedClip.start, selectedClip.end);
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [isVisible, ep, player, totalDur, triggerCut, updateZoom, view.zoom, selectedClip, clearSubTip]);

  // Unified drag loop (ruler/track scrub, pending anchor drag, clip edge trim, minimap viewport drag).
  useEffect(() => {
    if (!drag) return;
    const onMove = (ev: PointerEvent) => {
      if (drag.kind === "minimap") {
        const mr = miniRef.current?.getBoundingClientRect();
        if (!mr || mr.width <= 0) return;
        const clickTime = ((ev.clientX - mr.left) / mr.width) * totalDur;
        markManualNav();
        setView((v) => ({ ...v, pos: clampPos(clickTime - drag.offsetSecs, v.zoom) }));
        return;
      }
      const raw = clientXToTime(ev.clientX);
      if (drag.kind === "scrub") {
        player?.seek(raw);
        return;
      }
      const snapped = snapTime(raw, ev.altKey);
      if (drag.kind === "pending") {
        useClipMark.getState().movePending(snapped, totalDur);
        player?.seek(snapped);
        setDrag({ kind: "pending", time: snapped });
      } else {
        useClipMark.getState().trimClip(drag.clipId, drag.edge, snapped, totalDur);
        player?.seek(snapped);
        setDrag({ ...drag, time: snapped });
      }
    };
    const onUp = () => setDrag(null);
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
    return () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
    };
  }, [drag, clientXToTime, snapTime, totalDur, player, clampPos, markManualNav]);

  const wheelStateRef = useRef({ view, secsPerPx, updateZoom, clientXToTime, clampPos, markManualNav });
  wheelStateRef.current = { view, secsPerPx, updateZoom, clientXToTime, clampPos, markManualNav };

  useEffect(() => {
    if (!isVisible) return;
    const el = drawerRef.current;
    if (!el) return;
    const onWheel = (ev: WheelEvent) => {
      const s = wheelStateRef.current;
      if (ev.ctrlKey || ev.metaKey) {
        ev.preventDefault();
        const factor = Math.exp(ev.deltaY * 0.008);
        s.updateZoom(s.view.zoom * factor, s.clientXToTime(ev.clientX));
        return;
      }
      const deltaPx = Math.abs(ev.deltaX) > Math.abs(ev.deltaY) ? ev.deltaX : ev.shiftKey ? ev.deltaY : 0;
      if (deltaPx !== 0) {
        ev.preventDefault();
        s.markManualNav();
        setView((cur) => ({ ...cur, pos: s.clampPos(cur.pos + deltaPx * s.secsPerPx, cur.zoom) }));
      }
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [isVisible]);

  // Visible ruler ticks & subtitle blocks for the active viewport.
  const rulerStep = chooseRulerStep(view.zoom);
  const rulerTicks = useMemo(() => {
    const out: { sec: number; major: boolean; label: string }[] = [];
    const first = Math.floor(view.pos / rulerStep) * rulerStep;
    const end = view.pos + view.zoom + rulerStep;
    const half = rulerStep / 2;
    for (let s = first; s <= end; s += half) {
      if (s < -0.001 || s > totalDur + 0.001) continue;
      const major = Math.abs((s / rulerStep) - Math.round(s / rulerStep)) < 0.01;
      const sec = Math.max(0, s);
      const label = rulerStep < 1 ? clockDec(sec) : clock(Math.round(sec));
      out.push({ sec, major, label });
    }
    return out;
  }, [view.pos, view.zoom, rulerStep, totalDur]);

  const visibleSubs = useMemo(() => {
    if (!segments.length) return [];
    const lo = view.pos - 2;
    const hi = view.pos + view.zoom + 2;
    const list: { idx: number; seg: Segment; text: string; orig: string }[] = [];
    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i];
      if (seg.end < lo) continue;
      if (seg.start > hi) break;
      const zh = zhItems?.[i]?.trim() || "";
      const orig = seg.text.trim();
      list.push({ idx: i, seg, text: zh || orig, orig });
    }
    return list;
  }, [segments, zhItems, view.pos, view.zoom]);

  const dragPreviewCue = useMemo(() => {
    if (!drag || drag.kind === "scrub" || drag.kind === "minimap") return null;
    const idx = segments.findIndex((s) => drag.time >= s.start && drag.time <= s.end);
    if (idx < 0) return null;
    return zhItems?.[idx]?.trim() || segments[idx].text.trim();
  }, [drag, segments, zhItems]);

  if (!isVisible) return null;

  const pctInView = (sec: number) => ((sec - view.pos) / Math.max(0.01, view.zoom)) * 100;
  const sliderVal = zoomOutLimit > MAX_ZOOM_IN
    ? Math.max(0, Math.min(1, 1 - (view.zoom - MAX_ZOOM_IN) / (zoomOutLimit - MAX_ZOOM_IN)))
    : 0;
  const playheadPct = pctInView(time);
  const pendingLo = pendingStart != null ? Math.min(pendingStart, time) : 0;
  const pendingHi = pendingStart != null ? Math.max(pendingStart, time) : 0;

  const startScrub = (ev: React.PointerEvent) => {
    ev.preventDefault();
    markManualNav();
    player?.seek(clientXToTime(ev.clientX));
    setDrag({ kind: "scrub" });
  };

  return (
    <section ref={drawerRef} className="clip-tl" aria-label={t("剪辑时间轴")}>
      <div className="clip-tl-head">
        <div className="clip-tl-readout">
          <span className="clip-tl-clock num">{clockDec(time)}</span>
          <span className="clip-tl-range num">
            {pendingStart != null
              ? t("起点 {time}，再按 S", { time: clockDec(pendingStart) })
              : clips.length > 1
                ? t("{n} 段 · {dur}", { n: clips.length, dur: fmtDur(totalClipDur) })
                : clips.length === 1
                  ? `${clockDec(clips[0].start)}–${clockDec(clips[0].end)} · ${fmtDur(totalClipDur)}`
                  : t("按 S 选段")}
          </span>
        </div>

        <div className="clip-tl-tools">
          <Tooltip label={pendingStart != null ? t("落下第二刀生成切片") : t("在播放头处按 S 切分")} shortcut="S">
            <button
              type="button"
              className={`btn ghost sm${pendingStart != null ? " pending" : ""}`}
              onClick={() => triggerCut(time)}
            >
              <Scissors size={13} /> {t("分割")}
            </button>
          </Tooltip>
          <Tooltip label={t("试看选中片段")} shortcut="P">
            <button
              type="button"
              className="btn ghost sm"
              disabled={!selectedClip}
              onClick={() => selectedClip && previewEpisodeRange(ep, selectedClip.start, selectedClip.end)}
            >
              <Play size={12} /> {t("试看")}
            </button>
          </Tooltip>
        </div>

        <div className="clip-tl-zoom">
          <Tooltip label={t("缩小时间轴")} shortcut="-">
            <button type="button" className="icon-btn sm" aria-label={t("缩小时间轴")} onClick={() => updateZoom(view.zoom * 1.45, time)}>
              <ZoomOut size={13} />
            </button>
          </Tooltip>
          <input
            type="range"
            min={0}
            max={1}
            step={0.01}
            value={sliderVal}
            aria-label={t("时间轴缩放")}
            onChange={(e) => {
              const frac = Number(e.target.value);
              updateZoom(MAX_ZOOM_IN + (1 - frac) * (zoomOutLimit - MAX_ZOOM_IN), time);
            }}
          />
          <Tooltip label={t("放大时间轴")} shortcut="+">
            <button type="button" className="icon-btn sm" aria-label={t("放大时间轴")} onClick={() => updateZoom(view.zoom / 1.45, time)}>
              <ZoomIn size={13} />
            </button>
          </Tooltip>
        </div>

        <div className="clip-tl-export">
          <button
            type="button"
            className="btn primary sm"
            disabled={!clips.length}
            onClick={() => exportClips(clips)}
          >
            <Sparkles size={13} />
            {clips.length > 1 ? t("合并 {n} 段高光加工", { n: clips.length }) : t("进入高光加工")}
          </button>
          <Tooltip label={t("收起时间轴")} shortcut="Esc">
            <button type="button" className="icon-btn sm" aria-label={t("收起时间轴")} onClick={() => useClipMark.getState().close()}>
              <X size={14} />
            </button>
          </Tooltip>
        </div>
      </div>

      <div className="clip-tl-body">
        <div className="clip-tl-gutters" aria-hidden>
          <div className="clip-tl-ruler-corner" />
          <div className="clip-tl-gutter">
            <span className="clip-tl-dot clip" />
            <span>{t("剪辑轨")}</span>
          </div>
          <div className="clip-tl-gutter">
            <span className="clip-tl-dot sub" />
            <span>{t("字幕轨")}</span>
          </div>
        </div>

        <div
          className="clip-tl-lanes"
          ref={lanesRef}
          onPointerMove={(ev) => {
            if (!drag) setHoverTime(clientXToTime(ev.clientX));
          }}
          onPointerLeave={() => {
            setHoverTime(null);
            scheduleHideSub(180);
          }}
        >
          {/* Ruler strip */}
          <div className="clip-tl-ruler" onPointerDown={startScrub}>
            {rulerTicks.map((tick) => {
              const left = pctInView(tick.sec);
              if (left < -4 || left > 104) return null;
              return (
                <div key={`${tick.sec}-${tick.major}`} className={`clip-tl-tick ${tick.major ? "major" : "minor"}`} style={{ left: `${left}%` }}>
                  <i />
                  {tick.major && <span className="num">{tick.label}</span>}
                </div>
              );
            })}
            {hoverTime != null && !drag && (
              <span className="clip-tl-hover-time num" style={{ left: `${pctInView(hoverTime)}%` }}>
                {clockDec(hoverTime)}
              </span>
            )}
          </div>

          {/* Track 1: Gray track by default; paired S cuts form blue clip blocks */}
          <div className="clip-tl-lane clip" onPointerDown={startScrub}>
            {pendingStart != null && pendingHi > pendingLo && (
              <div
                className="clip-tl-preview-band"
                style={{
                  left: `${pctInView(pendingLo)}%`,
                  width: `${Math.max(0.4, pctInView(pendingHi) - pctInView(pendingLo))}%`,
                }}
                aria-hidden
              />
            )}

            {clips.map((c, idx) => {
              if (c.end < view.pos - 1 || c.start > view.pos + view.zoom + 1) return null;
              const leftPct = pctInView(c.start);
              const rightPct = pctInView(c.end);
              const widthPct = Math.max(0.8, rightPct - leftPct);
              const isSel = selectedId === c.id;
              const labelOffset = leftPct < 0 ? Math.min(Math.max(0, (-leftPct / widthPct) * 100), 80) : 0;
              return (
                <div
                  key={c.id}
                  className={`clip-tl-seg${isSel ? " selected" : ""}`}
                  style={{ left: `${leftPct}%`, width: `${widthPct}%` }}
                  onPointerDown={(ev) => {
                    if ((ev.target as HTMLElement).closest(".clip-tl-handle, .clip-tl-seg-del")) return;
                    useClipMark.getState().select(c.id);
                    startScrub(ev);
                  }}
                >
                  <button
                    type="button"
                    className="clip-tl-handle left"
                    aria-label={t("拖动调整片段起点")}
                    onPointerDown={(ev) => {
                      ev.preventDefault();
                      ev.stopPropagation();
                      useClipMark.getState().select(c.id);
                      markManualNav();
                      setDrag({ kind: "trim", clipId: c.id, edge: "start", time: c.start });
                    }}
                  />
                  <span className="clip-tl-seg-label num" style={{ paddingLeft: `calc(8px + ${labelOffset}%)` }}>
                    #{idx + 1} · {fmtDur(c.end - c.start)}
                  </span>
                  <Tooltip label={t("删除此片段")} side="top">
                    <button
                      type="button"
                      className="clip-tl-seg-del"
                      aria-label={t("删除此片段")}
                      onPointerDown={(ev) => ev.stopPropagation()}
                      onClick={(ev) => {
                        ev.stopPropagation();
                        useClipMark.getState().removeClip(c.id);
                      }}
                    >
                      <X size={10} />
                    </button>
                  </Tooltip>
                  <button
                    type="button"
                    className="clip-tl-handle right"
                    aria-label={t("拖动调整片段终点")}
                    onPointerDown={(ev) => {
                      ev.preventDefault();
                      ev.stopPropagation();
                      useClipMark.getState().select(c.id);
                      markManualNav();
                      setDrag({ kind: "trim", clipId: c.id, edge: "end", time: c.end });
                    }}
                  />
                </div>
              );
            })}

            {/* Unpaired 1st cut anchor marker */}
            {pendingStart != null && pendingStart >= view.pos - 1 && pendingStart <= view.pos + view.zoom + 1 && (
              <div
                className={`clip-tl-pending${drag?.kind === "pending" ? " drag" : ""}`}
                style={{ left: `${pctInView(pendingStart)}%` }}
                onPointerDown={(ev) => {
                  ev.preventDefault();
                  ev.stopPropagation();
                  markManualNav();
                  setDrag({ kind: "pending", time: pendingStart });
                }}
              >
                <i className="clip-tl-pending-line" />
                <Tooltip label={t("取消起点")} side="top">
                  <button
                    type="button"
                    className="clip-tl-cut-del"
                    aria-label={t("取消起点")}
                    onPointerDown={(ev) => ev.stopPropagation()}
                    onClick={(ev) => {
                      ev.stopPropagation();
                      useClipMark.getState().cancelPending();
                    }}
                  >
                    <X size={9} />
                  </button>
                </Tooltip>
              </div>
            )}
          </div>

          {/* Track 2: Subtitles (clicking/dragging seeks playhead; hovering shows portaled cue popover) */}
          <div className="clip-tl-lane sub" onPointerDown={startScrub}>
            {segments.length === 0 ? (
              <span className="clip-tl-empty-sub">{t("暂无字幕 · 可直接用 S 成对选段，进高光加工后支持本机/云端模型识别字幕")}</span>
            ) : (
              visibleSubs.map(({ idx, seg, text, orig }) => {
                const leftPct = pctInView(seg.start);
                const widthPct = Math.max(0.3, pctInView(seg.end) - leftPct);
                const inClip = clips.some((k) => seg.end > k.start + 0.05 && seg.start < k.end - 0.05);
                return (
                  <div
                    key={idx}
                    className={`clip-tl-sub${inClip ? " in" : ""}${hoveredSub?.idx === idx ? " hover" : ""}`}
                    style={{ left: `${leftPct}%`, width: `${widthPct}%` }}
                    onMouseEnter={(e) => {
                      cancelHideSub();
                      const rect = e.currentTarget.getBoundingClientRect();
                      setHoveredSub((prev) => {
                        if (prev?.idx !== idx) setShowSubOrig(false);
                        return { idx, seg, text, orig, anchorRect: rect };
                      });
                    }}
                    onMouseLeave={() => scheduleHideSub(180)}
                  >
                    <span className="clamp1">{text}</span>
                  </div>
                );
              })
            )}
          </div>

          {hoveredSub && !drag && (
            <SubTrackTooltip
              item={hoveredSub}
              showOrig={showSubOrig}
              onToggleOrig={() => setShowSubOrig((v) => !v)}
              onMouseEnter={cancelHideSub}
              onMouseLeave={() => scheduleHideSub(120)}
            />
          )}

          {/* Hover ghost playhead */}
          {hoverTime != null && !drag && (
            <div className="clip-tl-ghost" style={{ left: `${pctInView(hoverTime)}%` }} aria-hidden />
          )}

          {/* Active handle drag badge */}
          {(drag?.kind === "trim" || drag?.kind === "pending") && (
            <div className="clip-tl-drag-badge" style={{ left: `clamp(48px, ${pctInView(drag.time)}%, calc(100% - 48px))` }}>
              <span className="num">{clockDec(drag.time)}</span>
              {dragPreviewCue && <span className="clamp1 clip-tl-drag-cue">{dragPreviewCue}</span>}
            </div>
          )}

          {/* Live playhead */}
          {playheadPct >= -1 && playheadPct <= 101 && (
            <div className="clip-tl-playhead" style={{ left: `${playheadPct}%` }} aria-hidden>
              <i />
            </div>
          )}
        </div>
      </div>

      <div className="clip-tl-foot">
        <span className="clip-tl-hints small muted">
          {t("点击轨道定位 · S 设起止点")}
        </span>
        <div
          className="clip-tl-minimap"
          ref={miniRef}
          aria-label={t("时间轴缩略图")}
          onPointerDown={(ev) => {
            ev.preventDefault();
            const mr = miniRef.current?.getBoundingClientRect();
            if (!mr || mr.width <= 0) return;
            const clickT = ((ev.clientX - mr.left) / mr.width) * totalDur;
            markManualNav();
            const inThumb = clickT >= view.pos && clickT <= view.pos + view.zoom;
            const offset = inThumb ? clickT - view.pos : view.zoom / 2;
            if (!inThumb) setView((v) => ({ ...v, pos: clampPos(clickT - v.zoom / 2, v.zoom) }));
            setDrag({ kind: "minimap", offsetSecs: offset });
          }}
        >
          {clips.map((c) => (
            <span
              key={c.id}
              className={`clip-tl-mini-seg${selectedId === c.id ? " on" : ""}`}
              style={{
                left: `${(c.start / totalDur) * 100}%`,
                width: `${Math.max(1.5, ((c.end - c.start) / totalDur) * 100)}%`,
              }}
            />
          ))}
          <span
            className="clip-tl-mini-view"
            style={{
              left: `${(view.pos / totalDur) * 100}%`,
              width: `${Math.max(4, (view.zoom / totalDur) * 100)}%`,
            }}
          />
          <span className="clip-tl-mini-head" style={{ left: `${(time / totalDur) * 100}%` }} />
        </div>
      </div>
    </section>
  );
}
