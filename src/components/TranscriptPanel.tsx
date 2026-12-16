import { useShallow } from "zustand/react/shallow";
import { SkeletonLines } from "./Skeleton";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { listen } from "@tauri-apps/api/event";
import { ArrowLeftRight, AudioLines, BookA, Bookmark, BookmarkCheck, Check, ChevronDown, ChevronRight, ChevronUp, Copy, Crosshair, Image as ImageIcon, MessageSquareText, Pause, Play, RotateCcw, Scissors, SlidersHorizontal, Sparkles, Square, Volume2, Wand2, Download, Ellipsis, Languages, ListChecks, Loader2, Mic, RefreshCw, Search, X } from "lucide-react";
import { AlignBar, anchorHere } from "./AlignBar";
import { Modal } from "./Chrome";
import { ReadAloudSettings } from "./ReadAloud";
import { RatePicker } from "./RatePicker";
import { isKeyError } from "../lib/tts";
import { startZhRead, stopZhRead, useZhRead } from "../lib/zhRead";
import { buildBlocks, onClock, render, type SubContent } from "../lib/subexport";
import { SubtitleExport } from "./SubtitleExport";
import type { EpisodeContext } from "../lib/ai";
import { recordShowGlossary } from "../lib/showGlossary";
import { CassetteArt, FlatLineArt, NightNote, TrayArt, WaveToTextArt } from "./Illustrations";
import { bytes } from "../lib/offline";
import { api, browserLocked, errorText, isBotCheck, needsBrowserAccess, rawErrorText, signInExpired, type Episode, type ModelInfo, type Segment } from "../lib/api";
import { clock, sizeMb } from "../lib/format";
import { generateTranscript, llmReady, loadTranscript, loadTranslation, needsTranslation, polishTranscript, restoreYoutubeTranscript, retranslateLine, stopPolish, stopTranslation, switchYoutubeTrack, translateEpisode, useJobs, type AsrJob } from "../lib/jobs";
import { untranslatedIndices } from "../lib/translationCheck";
import { useLive } from "../lib/liveTranslate";
import { machineFor, usePlaceholders } from "../lib/machinePlaceholder";
import { providerFor, useStore } from "../store";
import { useClipTools } from "../lib/clipTools";
import { ASR_SERVICES, CLOUD_ASR_MAIN, subtitleModeFor, subtitleModePatch, type Settings } from "../lib/settings";
import { IS_MAC, lang, t, tk, tr, useLang } from "../lib/i18n";
import { BrowserAccess, browserName } from "./BrowserAccess";
import { useYouTubeSignIn } from "./YouTubeAccount";
import { looksEnglish } from "../lib/dict";
import { EpisodeWords, LearnText, LearnTip, WordCard, useLearnMarks, type CardTarget, type LearnMarks } from "./Learn";
import { ShadowBar, useShadowing } from "./Shadowing";
import { loadHighlights, previewEpisodeRange, useHighlights, type HighlightClip } from "../lib/highlights";
import { HighlightsPanel, useClipWarm } from "./HighlightViews";
import { addNote, removeNote, restoreNote, useNotes } from "../lib/notes";
import { Tooltip } from "./Tooltip";
import { Popover } from "./Popover";
import { pauseRefine, resumeRefine, useRefine } from "../lib/refineJob";
import { openVideoClipDialog } from "./VideoClipDialog";
import { recordFeatureUsed } from "../lib/launchTips";
import { useDubSays } from "../lib/dub";

/** How a transcript was made, in words. A shared one ("shared:<how>") says so and how its uploader made it. */
function sourceLabel(src: string): string {
  if (SOURCE_LABEL[src]) return t(SOURCE_LABEL[src]);
  const how = src.startsWith("shared:") ? src.slice(7) : null;
  if (how == null) return src;
  const made = SHARED_HOW[how] ? t(SHARED_HOW[how]) : how;
  return t("共享字幕 · {how}", { how: made });
}
const SHARED_HOW: Record<string, string> = { whisper: tk("本机识别"), qwen3: tk("本机识别"), cloud: tk("云端识别"), polished: tk("YouTube 字幕 · AI 补标点") };
const SOURCE_LABEL: Record<string, string> = { youtube: tk("YouTube 字幕"), "youtube-auto": tk("YouTube 自动字幕"), "youtube-auto-polished": tk("YouTube 字幕 · 已补标点"), rss: tk("节目方文字稿"), whisper: tk("本机识别"), cloud: tk("云端识别"), qiaomu: tk("精读站原文 · 时间为估算"), "qiaomu-timed": tk("乔木精读时间轴"), podscribe: tk("Podscribe 文字稿") };

export function activeIndex(segments: Segment[], time: number): number {
  let lo = 0, hi = segments.length - 1, found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (segments[mid].start <= time + 0.15) { found = mid; lo = mid + 1; } else hi = mid - 1;
  }
  return found;
}

function highlight(text: string, query: string) {
  if (!query) return text;
  const i = text.toLowerCase().indexOf(query.toLowerCase());
  return i < 0 ? text : <>{text.slice(0, i)}<mark>{text.slice(i, i + query.length)}</mark>{text.slice(i + query.length)}</>;
}

const NO_SEGMENTS: Segment[] = [];
const VIRTUAL_THRESHOLD = 250;
const OVERSCAN = 24;

function computeWindow(heights: Float32Array, scrollTop: number, viewH: number) {
  const n = heights.length;
  if (!n) return { start: 0, end: 0, topPad: 0, bottomPad: 0 };
  let y = 0;
  let i = 0;
  while (i < n && y + heights[i] < scrollTop) {
    y += heights[i];
    i++;
  }
  const start = Math.max(0, i - OVERSCAN);
  let topPad = 0;
  for (let p = 0; p < start; p++) topPad += heights[p];

  let j = i;
  let visibleBottom = y;
  while (j < n && visibleBottom < scrollTop + viewH) {
    visibleBottom += heights[j];
    j++;
  }
  const end = Math.min(n, j + OVERSCAN);
  let bottomPad = 0;
  for (let p = end; p < n; p++) bottomPad += heights[p];
  return { start, end, topPad, bottomPad };
}

function rowBounds(heights: Float32Array, pos: number) {
  let top = 0;
  for (let i = 0; i < pos && i < heights.length; i++) top += heights[i];
  const h = heights[pos] ?? 60;
  return { top, bottom: top + h, height: h };
}

// A click on a line plays from it, but selecting text never touches playback: the jump waits out a possible
// double-click (which selects a word) and is dropped when the click ended a drag-selection.
let lineClick: number | undefined;
let downAt: { x: number; y: number } | null = null;
function onLinePointerDown(e: React.PointerEvent) { downAt = { x: e.clientX, y: e.clientY }; }
function onLineClick(e: React.MouseEvent, seek: () => void) {
  window.clearTimeout(lineClick);
  const dragged = downAt && Math.hypot(e.clientX - downAt.x, e.clientY - downAt.y) > 4;
  if (e.detail > 1 || dragged || window.getSelection()?.toString().trim()) return;
  lineClick = window.setTimeout(() => { if (!window.getSelection()?.toString().trim()) seek(); }, 260);
}

const Row = memo(function Row({ seg, voice, i, k, zh, machine, active, playingActive, firstGlow, mode, origFirst, bad, retrying, onRetry, pending, onSeek, query, current, marks, reading, noted, onToggleNote, onCopyLine, onPosterLine, onAskLine, hlClass, hl, isVideo, onHlPreview, onHlClip, registerRow }: {
  seg: Segment; /** The speaker's name, on the first line of each turn only. */ voice?: string; i: number; k: number; zh?: string | null;
  /** A machine placeholder (machinePlaceholder.ts), shown greyed while the model's translation is on its way. */ machine?: string; active: boolean; playingActive: boolean; firstGlow?: boolean; mode: string; origFirst?: boolean; bad?: boolean; retrying?: boolean; onRetry?: (i: number) => void; pending: boolean;
  onSeek: (t: number, i: number) => void; query: string; current: boolean; marks: LearnMarks | null; reading?: boolean; noted?: boolean;
  onToggleNote?: (i: number) => void; onCopyLine?: (i: number) => void; onPosterLine?: (i: number) => void; onAskLine?: (i: number) => void;
  /** Highlight span styling, and the clip that starts at this line (its heading is drawn above it). */
  hlClass?: string; hl?: HighlightClip; isVideo?: boolean; onHlPreview?: (c: HighlightClip) => void; onHlClip?: (c: HighlightClip) => void;
  registerRow?: (k: number, el: HTMLDivElement | null) => void;
}) {
  const showZh = mode !== "original";
  // "中文" means Chinese only, learning mode or not; a line not translated yet shows its original meanwhile.
  const validZh = zh && !bad ? zh : null;
  const showOrig = mode !== "translation" || (!validZh && !pending);
  const zhEl = showZh
    ? validZh ? <p key="zh" className="zh">{highlight(validZh, query)}</p>
      : machine ? <p key="zh" className="zh machine">{highlight(machine, query)}</p>
      : pending ? <span key="skel" className="skeleton" /> : null
    : null;
  const origEl = showOrig ? <p key="orig" className="orig">{marks && !query ? <LearnText text={seg.text} marks={marks} /> : highlight(seg.text, query)}</p> : null;
  const setRef = useCallback((el: HTMLDivElement | null) => { registerRow?.(k, el); }, [registerRow, k]);
  const line = (
    <div
      ref={registerRow && !hl ? setRef : undefined}
      className={`line ${active ? "active" : ""} ${playingActive ? "playing" : ""} ${firstGlow ? "tx-first-glow" : ""} ${current ? "hit" : ""} ${reading ? "zh-reading" : ""} ${noted ? "noted" : ""} ${hlClass ?? ""}`}
      data-i={i}
      data-active={active || undefined}
      data-reading={reading || undefined}
      data-hit={current || undefined}
      role="button"
      tabIndex={0}
      onPointerDown={onLinePointerDown}
      onClick={(e) => onLineClick(e, () => onSeek(seg.start, i))}
      onKeyDown={(e) => e.key === "Enter" && onSeek(seg.start, i)}
    >
      <Tooltip label={t("跳到这里播放")}>
        <span
          className="line-time"
          onPointerDown={(e) => e.stopPropagation()}
          onClick={(e) => { e.stopPropagation(); onSeek(seg.start, i); }}
        >
          {clock(seg.start)}
        </span>
      </Tooltip>
      <div className="line-text">
        {voice && <span className="line-speaker">{voice}</span>}
        {origFirst ? [origEl, zhEl] : [zhEl, origEl]}
      </div>
      <div className="line-hover-acts" onPointerDown={(e) => e.stopPropagation()} onClick={(e) => e.stopPropagation()}>
        {onToggleNote && (
          <Tooltip label={noted ? t("取消收藏这句") : t("收藏这句到笔记")}>
            <button type="button" className={`icon-btn sm ${noted ? "on" : ""}`} aria-label={t("收藏")} onClick={() => onToggleNote(i)}>
              {noted ? <BookmarkCheck size={12} /> : <Bookmark size={12} />}
            </button>
          </Tooltip>
        )}
        {onCopyLine && (
          <Tooltip label={t("复制这句")}>
            <button type="button" className="icon-btn sm" aria-label={t("复制")} onClick={() => onCopyLine(i)}>
              <Copy size={12} />
            </button>
          </Tooltip>
        )}
        {onPosterLine && (
          <Tooltip label={t("生成海报卡片")}>
            <button type="button" className="icon-btn sm" aria-label={t("生成海报")} onClick={() => onPosterLine(i)}>
              <ImageIcon size={12} />
            </button>
          </Tooltip>
        )}
        {onAskLine && (
          <Tooltip label={t("问 AI")}>
            <button type="button" className="icon-btn sm" aria-label={t("问问")} onClick={() => onAskLine(i)}>
              <MessageSquareText size={12} />
            </button>
          </Tooltip>
        )}
      </div>
      {retrying ? (
        <span className="line-retry busy" aria-label={t("正在重新翻译")}><Loader2 size={12} className="spin" /></span>
      ) : onRetry && bad ? (
        <Tooltip label={t("重新翻译这句")}>
          <button
            type="button"
            className="line-retry bad"
            aria-label={t("重新翻译这句")}
            onPointerDown={(e) => e.stopPropagation()}
            onClick={(e) => { e.stopPropagation(); onRetry(i); }}
          >
            <RefreshCw size={11} />
            <span>{t("重译")}</span>
          </button>
        </Tooltip>
      ) : onRetry ? (
        <Tooltip label={t("重新翻译这句")}>
          <button
            type="button"
            className="line-retry"
            aria-label={t("重新翻译这句")}
            onPointerDown={(e) => e.stopPropagation()}
            onClick={(e) => { e.stopPropagation(); onRetry(i); }}
          >
            <RefreshCw size={12} />
          </button>
        </Tooltip>
      ) : null}
    </div>
  );
  if (!hl) return line;
  // The heading lives inside the measured element, so the virtual list counts its height.
  return (
    <div ref={registerRow ? setRef : undefined} className="hl-group">
      <div className="hl-head">
        <span className="hl-score">✦ {hl.score}</span>
        <span className="hl-head-title clamp1">{hl.title}</span>
        <span className="num small muted">{Math.round(hl.end - hl.start)}s</span>
        <span className="spacer" />
        <button type="button" className="link-btn" onClick={() => onHlPreview?.(hl)}>
          <Play size={11} fill="currentColor" /> {isVideo ? t("试看") : t("试听")}
        </button>
        {onHlClip && (
          <button type="button" className="link-btn hl-clip-btn" onClick={() => onHlClip(hl)}>
            <Scissors size={11} /> {t("剪视频")}
          </button>
        )}
      </div>
      {line}
    </div>
  );
});

function useModels() {
  const [models, setModels] = useState<ModelInfo[]>([]);
  const refresh = () => api.asrModels().then(setModels);
  useEffect(() => { void refresh(); }, []);
  return { models, refresh };
}

export function useModelDownload(onDone: () => void) {
  const [downloading, setDownloading] = useState<{ id: string; received: number; total?: number } | null>(null);
  useEffect(() => {
    const un = listen<{ id: string; received: number; total?: number }>("model-download", (e) => setDownloading(e.payload));
    return () => { void un.then((f) => f()); };
  }, []);
  /** Tries the China mirror first, then the original source if that fails: no setting needed. */
  const start = async (id: string, _legacy?: boolean) => {
    setDownloading({ id, received: 0 });
    try {
      try { await api.downloadModel(id, true); }
      catch (e) { if (rawErrorText(e).includes("取消")) throw e; setDownloading({ id, received: 0 }); await api.downloadModel(id, false); } // i18n-ignore (matches the backend's cancel message)
      onDone(); return true;
    }
    catch (e) { if (!rawErrorText(e).includes("取消")) useStore.getState().notify(t("模型下载失败：{error}", { error: errorText(e) })); return false; } // i18n-ignore (matches the backend's cancel message)
    finally { setDownloading(null); }
  };
  return { downloading, start, cancel: (id: string) => api.cancelJob(`model:${id}`) };
}

/** Subtitle status and its action, below the tabs. Always keeps the primary controls (`left` & `right`) uncrowded;
 *  any active job text, progress bar, or action button drops cleanly into a secondary `.status-banner` row below. */
/** The refine tier's state for this episode: a small tag beside the subtitle mode; click pauses or resumes. */
function RefineBadge({ id }: { id: string }) {
  const st = useRefine((s) => s[id]);
  if (!st) return null;
  const pct = st.total > 0 ? Math.min(100, Math.round((st.done / st.total) * 100)) : 0;
  const tip = st.phase === "done"
    ? t("全片精修完成（{done}/{total} 段，100%）", { done: st.done, total: st.total })
    : st.phase === "paused"
      ? t("精修已暂停（{done}/{total} 段，{pct}%），点一下继续", { done: st.done, total: st.total, pct })
      : t("正在后台逐段精修（{done}/{total} 段，{pct}%），点一下暂停", { done: st.done, total: st.total, pct });
  const toggle = st.phase === "running" ? () => pauseRefine(id) : st.phase === "paused" ? () => resumeRefine(id) : undefined;
  return (
    <Tooltip label={tip}>
      <button type="button" className={`refine-tag ${st.phase}`} aria-label={tip} disabled={!toggle} onClick={toggle}>
        {st.phase === "done" ? (
          <Check size={12} strokeWidth={2.5} />
        ) : st.phase === "paused" ? (
          <>
            <Pause size={10} fill="currentColor" />
            <span>{pct}%</span>
          </>
        ) : (
          <>
            <span className="dot" />
            <span>{pct}%</span>
          </>
        )}
      </button>
    </Tooltip>
  );
}

function StatusLine({ left, text, spin, progress, action, right, title, wrapText }: {
  left?: React.ReactNode;
  text: React.ReactNode;
  spin?: boolean;
  progress?: number;
  action?: React.ReactNode;
  right?: React.ReactNode;
  title?: string;
  wrapText?: boolean;
}) {
  const hasBanner = Boolean(text) || progress != null || Boolean(action);
  return (
    <div className="status-wrap" data-source={title}>
      <div className="status-line">
        {left}
        <div className="spacer" />
        {right}
      </div>
      {hasBanner && (
        <div className={wrapText ? "status-banner wrap-text" : "status-banner"}>
          <span className="status-text" key={typeof text === "string" ? text : undefined}>{spin && <Loader2 size={13} className="spin" />}{text}</span>
          {progress != null && <div className="bar slim"><div style={{ width: `${Math.max(2, progress * 100)}%` }} /></div>}
          {action}
        </div>
      )}
    </div>
  );
}

export function TranscriptPanel({ ep }: { ep: Episode }) {
  const transcript = useJobs((s) => s.transcripts[ep.id]);
  const asrJob = useJobs((s) => s.asr[ep.id]);
  const asrStage = asrJob?.stage;
  const polishJob = useJobs((s) => s.polishing[ep.id]);
  const wasTranscribing = useRef(false);
  const [justTranscribed, setJustTranscribed] = useState(false);
  useEffect(() => {
    if (asrStage === "download" || asrStage === "transcribe") {
      wasTranscribing.current = true;
      return;
    }
    if (wasTranscribing.current && transcript?.segments.length) {
      wasTranscribing.current = false;
      setJustTranscribed(true);
      const timer = window.setTimeout(() => setJustTranscribed(false), 1400);
      return () => window.clearTimeout(timer);
    }
  }, [asrStage, transcript]);
  const official = useJobs((s) => s.officialChecked[ep.id]);
  const officialError = useJobs((s) => s.officialError[ep.id]);
  const translation = useJobs((s) => s.translations[ep.id]);
  const machineZh = usePlaceholders((s) => s[ep.id]);
  // Not `time`: it changes several times a second, and only the active line matters here (selected below).
  const { player, settings, saveSettings, current, openSettings } = useStore(useShallow((s) => ({ player: s.player, settings: s.settings, saveSettings: s.saveSettings, current: s.current, openSettings: s.openSettings })));
  const isCurrent = current?.id === ep.id;
  const list = useRef<HTMLDivElement>(null);
  const userScrolled = useRef(0);
  const searchInput = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");
  const [searching, setSearching] = useState(false);
  const [hit, setHit] = useState(0);
  const clipTools = useClipTools();
  const [showHighlightsRaw, setShowHighlights] = useState(false);
  const showHighlights = showHighlightsRaw && clipTools;
  const hlBundle = useHighlights((s) => s.bundles[ep.id]);
  const hlLoading = useHighlights((s) => !!s.loading[ep.id]);
  const [startError, setStartError] = useState<string | null>(null);
  const [canUpgrade, setCanUpgrade] = useState(false);
  const [retransOpen, setRetransOpen] = useState(false);
  const segments = transcript?.segments ?? NO_SEGMENTS;
  // AI 配音 on: the Chinese line shows what the dub says.
  const dubSays = useDubSays(ep.id);
  // Re-renders when the active line changes, not on every time update.
  const active = useStore((s) => (s.current?.id === ep.id ? activeIndex(segments, s.time) : -1));
  const isPlaying = useStore((s) => s.current?.id === ep.id && s.playing);
  // Stable, so the memoised rows don't all re-render whenever this panel does.
  const seek = useCallback((t: number) => { if (isCurrent) player?.seek(t); }, [isCurrent, player]);
  // 对齐字幕 (podcast audio playing here only): while its bar is open, a click on a line lines it up instead.
  const canAlign = isCurrent && !ep.videoId && !!ep.audioUrl;
  const [aligning, setAligning] = useState(false);
  useEffect(() => { if (!canAlign) setAligning(false); }, [canAlign]);
  const wantsZh = transcript ? needsTranslation(transcript) : false;
  const epMode = subtitleModeFor(settings, ep);
  const mode = epMode === "off" ? "off" : wantsZh ? epMode : "original";
  // "关闭" only hides the subtitles over the video; the transcript here still shows, bilingual where it can.
  const lineMode = mode === "off" ? (wantsZh ? "bilingual" : "original") : mode;
  const english = useMemo(
    () => (transcript ? looksEnglish(transcript.language, segments.slice(0, 20).map((x) => x.text).join(" ")) : false),
    [transcript, segments],
  );
  const marks = useLearnMarks(english);
  const learning = !!marks || (english && settings.learnOn);
  const [card, setCard] = useState<CardTarget | null>(null);
  const [shadow, setShadowRaw] = useState(false);
  const setShadow = useCallback((v: boolean) => { setShadowRaw(v); if (v) setAligning(false); }, []);
  const openAlign = useCallback(() => { setShadowRaw(false); setAligning(true); }, []);
  useShadowing(shadow && isCurrent, ep.id, segments, transcript?.language?.startsWith("en") ? "en" : "auto");
  useEffect(() => { if (!learning) setShadowRaw(false); }, [learning]);
  const closeCard = useCallback(() => setCard(null), []);
  // Looking a word up pauses playback (as Language Reactor and asbplayer do), and closing the card resumes it
  // when the card was what paused it.
  const pausedForCard = useRef(false);
  const cardOpen = !!card;
  useEffect(() => {
    const s = useStore.getState();
    if (cardOpen) {
      if (settings.learnPauseCard && isCurrent && s.playing) { s.player?.toggle(); pausedForCard.current = true; }
    } else if (pausedForCard.current) {
      pausedForCard.current = false;
      if (!s.playing) s.player?.toggle();
    }
  }, [cardOpen]);
  // A click on a word opens its card instead of seeking (the rest of the line still seeks).
  const onWordClick = (e: React.MouseEvent) => {
    if (!marks || !settings.learnCard) return;
    const el = (e.target as HTMLElement).closest<HTMLElement>(".lw");
    if (!el) return;
    // Selecting the word itself (a double-click, or dragging across it) also opens its card; a selection that
    // reaches beyond the word is left to the selection tools.
    const sel = window.getSelection();
    const picked = !!sel?.toString().trim();
    if (picked && !(sel!.anchorNode && el.contains(sel!.anchorNode) && sel!.focusNode && el.contains(sel!.focusNode))) return;
    const i = Number(el.closest<HTMLElement>("[data-i]")?.dataset.i);
    const seg = segments[i];
    if (!seg) return;
    e.stopPropagation();
    if (picked) sel!.removeAllRanges();
    // A plain click on the open word closes it; the second click of a double-click keeps it open.
    const toggle = !picked && e.detail < 2;
    setCard((c) => (toggle && c?.el === el ? null : c?.el === el ? c : { el, token: el.textContent ?? "", seg, zh: translation?.items[i] }));
  };

  useEffect(() => { if (transcript) void loadTranslation(ep.id, transcript.segments.length); }, [transcript, ep.id]);
  useEffect(() => { void llmReady("translate").then(setCanUpgrade); }, [settings.translateProvider, settings.translateMode, settings.providers]);


  const readIndex = useZhRead((s) => (s.epId === ep.id ? s.index : null));
  const readingHere = readIndex != null;
  const [readSetup, setReadSetup] = useState(false);
  const zhItems = translation?.items;
  // While reading Chinese, or in the Chinese-only view, a click on a line reads aloud from there instead of playing the original video.
  const readFrom = useCallback((i: number) => void startZhRead(ep.id, zhItems ?? [], i, (m) => { useStore.getState().notify(tr(m)); if (isKeyError(m)) setReadSetup(true); }), [ep.id, zhItems]);
  const readAt = useCallback((_start: number, i: number) => readFrom(i), [readFrom]);
  const readBox = useRef<HTMLDivElement>(null);
  // Leaving the episode stops reading it.
  useEffect(() => () => { if (useZhRead.getState().epId === ep.id) stopZhRead(); }, [ep.id]);
  // Highlight headings: stable callbacks, so the memoised rows don't re-render every tick.
  useClipWarm(ep, segments);
  const onHlPreview = useCallback((c: HighlightClip) => previewEpisodeRange(ep, c.start, c.end), [ep]);
  const onHlClip = useCallback((c: HighlightClip) => openVideoClipDialog({ ep, segments, zh: zhItems, clip: c }), [ep, segments, zhItems]);
  // ⌘F searches the transcript; Enter / ⇧Enter step through matches.
  useEffect(() => {
    const k = (e: KeyboardEvent) => { if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "f") { e.preventDefault(); setShowHighlights(false); setSearching(true); setTimeout(() => searchInput.current?.focus(), 0); } };
    window.addEventListener("keydown", k);
    return () => window.removeEventListener("keydown", k);
  }, []);

  useEffect(() => { setShowHighlights(false); void loadHighlights(ep.id); }, [ep.id]);

  const hlMap = useMemo(() => {
    const starts = new Map<number, HighlightClip>();
    const inside = new Set<number>();
    const ends = new Set<number>();
    for (const c of (clipTools && hlBundle?.clips) || []) {
      starts.set(c.startIdx, c);
      ends.add(c.endIdx);
      for (let i = c.startIdx; i <= c.endIdx; i++) inside.add(i);
    }
    return { starts, inside, ends };
  }, [hlBundle, clipTools]);

  const matches = useMemo(() => {
    if (!query) return null;
    const q = query.toLowerCase();
    return segments.map((s, i) => (s.text.toLowerCase().includes(q) || translation?.items[i]?.toLowerCase().includes(q) ? i : -1)).filter((i) => i >= 0);
  }, [query, segments, translation]);
  const rows = useMemo(() => matches ?? segments.map((_, i) => i), [matches, segments]);
  const virtual = rows.length > VIRTUAL_THRESHOLD;
  const activePos = useMemo(() => (active < 0 ? -1 : matches ? matches.indexOf(active) : active), [active, matches]);

  const heightsRef = useRef<Float32Array>(new Float32Array(0));
  const lastWidthRef = useRef(0);
  const [win, setWin] = useState<{ start: number; end: number; topPad: number; bottomPad: number }>({ start: 0, end: 80, topPad: 0, bottomPad: 0 });
  const [activeOffscreen, setActiveOffscreen] = useState(false);
  const followPaused = useRef(false);
  const programmaticUntil = useRef(0);
  const prevActiveRef = useRef(active);

  const checkActiveOffscreen = useCallback((box: HTMLDivElement | null, pos: number) => {
    if (!box || !isCurrent || pos < 0 || query) {
      setActiveOffscreen(false);
      return false;
    }
    if (virtual) {
      const { top, bottom } = rowBounds(heightsRef.current, pos);
      const st = box.scrollTop;
      const vh = box.clientHeight;
      const off = bottom < st + 8 || top > st + vh - 8;
      setActiveOffscreen(off);
      return off;
    }
    const el = box.querySelector<HTMLElement>("[data-active]");
    if (!el) { setActiveOffscreen(false); return false; }
    const br = box.getBoundingClientRect();
    const er = el.getBoundingClientRect();
    const off = er.bottom < br.top + 8 || er.top > br.bottom - 8;
    setActiveOffscreen(off);
    return off;
  }, [isCurrent, query, virtual]);

  const rowRefs = useRef(new Map<number, HTMLElement>());
  const rowRoRef = useRef<ResizeObserver | null>(null);
  const syncWindowRef = useRef<() => void>(() => {});
  const syncRaf = useRef(0);

  const scheduleSync = useCallback(() => {
    if (syncRaf.current) return;
    syncRaf.current = requestAnimationFrame(() => {
      syncRaf.current = 0;
      syncWindowRef.current();
    });
  }, []);

  useEffect(() => () => { if (syncRaf.current) cancelAnimationFrame(syncRaf.current); }, []);

  syncWindowRef.current = () => {
    const box = list.current;
    if (!box) return;
    if (virtual) {
      const next = computeWindow(heightsRef.current, box.scrollTop, box.clientHeight || 600);
      setWin((prev) =>
        prev.start === next.start &&
        prev.end === next.end &&
        Math.abs(prev.topPad - next.topPad) < 1 &&
        Math.abs(prev.bottomPad - next.bottomPad) < 1
          ? prev
          : next,
      );
    }
    const off = checkActiveOffscreen(box, activePos);
    if (performance.now() > programmaticUntil.current) {
      if (off) followPaused.current = true;
      else followPaused.current = false;
    }
  };

  const registerRow = useCallback((k: number, el: HTMLDivElement | null) => {
    const prev = rowRefs.current.get(k);
    if (prev && prev !== el) {
      rowRoRef.current?.unobserve(prev);
      rowRefs.current.delete(k);
    }
    if (el) {
      el.dataset.k = String(k);
      rowRefs.current.set(k, el);
      rowRoRef.current?.observe(el);
    }
  }, []);

  useEffect(() => {
    if (!virtual) {
      heightsRef.current = new Float32Array(0);
      setWin({ start: 0, end: rows.length, topPad: 0, bottomPad: 0 });
      return;
    }
    const est = lineMode === "bilingual" ? 84 : 46;
    heightsRef.current = new Float32Array(rows.length).fill(est);
    const box = list.current;
    const st = box?.scrollTop ?? 0;
    const vh = box?.clientHeight || 600;
    lastWidthRef.current = box?.clientWidth ?? 0;
    setWin(computeWindow(heightsRef.current, st, vh));
    const raf = requestAnimationFrame(() => {
      let changed = false;
      for (const [k, el] of rowRefs.current) {
        if (k < heightsRef.current.length) {
          const h = el.getBoundingClientRect().height;
          if (h > 0 && Math.abs(heightsRef.current[k] - h) > 0.5) {
            heightsRef.current[k] = h;
            changed = true;
          }
        }
      }
      if (changed) scheduleSync();
    });
    return () => cancelAnimationFrame(raf);
  }, [virtual, rows.length, ep.id, lineMode, query, settings.subtitleSize, settings.subtitleFont, settings.subtitleOrder, scheduleSync]);

  useEffect(() => {
    if (!virtual) return;
    const ro = new ResizeObserver((entries) => {
      let changed = false;
      const box = list.current;
      for (const entry of entries) {
        const el = entry.target as HTMLElement;
        const k = Number(el.dataset.k);
        if (!Number.isFinite(k) || k >= heightsRef.current.length) continue;
        const h = entry.borderBoxSize?.[0]?.blockSize ?? entry.contentRect.height;
        if (h > 0 && Math.abs(heightsRef.current[k] - h) > 0.5) {
          const delta = h - heightsRef.current[k];
          heightsRef.current[k] = h;
          if (box && performance.now() > programmaticUntil.current && el.getBoundingClientRect().bottom <= box.getBoundingClientRect().top + 4) {
            box.scrollTop += delta;
          }
          changed = true;
        }
      }
      if (changed) scheduleSync();
    });
    rowRoRef.current = ro;
    for (const el of rowRefs.current.values()) ro.observe(el);
    return () => {
      ro.disconnect();
      rowRoRef.current = null;
    };
  }, [virtual, scheduleSync]);

  useEffect(() => {
    const box = list.current;
    if (!box) return;
    const ro = new ResizeObserver(() => {
      const w = box.clientWidth;
      if (virtual && Math.abs(w - lastWidthRef.current) > 8) {
        lastWidthRef.current = w;
        heightsRef.current.fill(lineMode === "bilingual" ? 84 : 46);
        for (const [k, el] of rowRefs.current) {
          if (k < heightsRef.current.length) {
            const h = el.getBoundingClientRect().height;
            if (h > 0) heightsRef.current[k] = h;
          }
        }
      }
      scheduleSync();
    });
    ro.observe(box);
    return () => ro.disconnect();
  }, [virtual, lineMode, scheduleSync, !!transcript, showHighlights]);

  const scrollToPos = useCallback((pos: number, behavior: ScrollBehavior) => {
    const box = list.current;
    if (!box || pos < 0 || pos >= rows.length) return;
    const targetIdx = rows[pos];
    const el = box.querySelector<HTMLElement>(`[data-i="${targetIdx}"]`);
    programmaticUntil.current = performance.now() + (behavior === "smooth" ? 650 : 140);
    box.dataset.autoScrollUntil = String(programmaticUntil.current);
    if (el) {
      // Scrolls the list only: scrollIntoView would also move the episode column when the list sits under the player.
      const top = el.getBoundingClientRect().top - box.getBoundingClientRect().top + box.scrollTop;
      box.scrollTo({ top: Math.max(0, top - box.clientHeight / 2 + el.offsetHeight / 2), behavior });
      return;
    }
    if (!virtual) return;
    const { top, height } = rowBounds(heightsRef.current, pos);
    const dest = Math.max(0, top - box.clientHeight / 2 + height / 2);
    const far = Math.abs(dest - box.scrollTop) > box.clientHeight * 2;
    box.scrollTo({ top: dest, behavior: far ? "auto" : behavior });
    if (far || behavior === "auto") {
      setWin(computeWindow(heightsRef.current, dest, box.clientHeight || 600));
    }
    requestAnimationFrame(() => requestAnimationFrame(() => {
      const mounted = list.current?.querySelector<HTMLElement>(`[data-i="${targetIdx}"]`);
      if (mounted) {
        programmaticUntil.current = performance.now() + 140;
        if (list.current) list.current.dataset.autoScrollUntil = String(programmaticUntil.current);
        mounted.scrollIntoView({ block: "center", behavior: "auto" });
      }
    }));
  }, [rows, virtual]);

  useEffect(() => {
    const jumped = Math.abs(active - prevActiveRef.current) > 3;
    prevActiveRef.current = active;
    if (jumped) {
      followPaused.current = false;
      userScrolled.current = 0;
    }
    if (active < 0 || query || !isCurrent || cardOpen) {
      setActiveOffscreen(false);
      return;
    }
    if (followPaused.current || Date.now() - userScrolled.current < 5000) {
      checkActiveOffscreen(list.current, activePos);
      return;
    }
    setActiveOffscreen(false);
    scrollToPos(activePos, jumped ? "auto" : "smooth");
  }, [active, activePos, query, isCurrent, cardOpen, scrollToPos, checkActiveOffscreen]);

  // The line being read aloud stays in view, like the one being played.
  useEffect(() => {
    if (readIndex == null || Date.now() - userScrolled.current < 5000 || query) return;
    scrollToPos(rows.indexOf(readIndex), "smooth");
  }, [readIndex, query, rows, scrollToPos]);

  useEffect(() => { setHit(0); }, [query]);
  useEffect(() => {
    if (!matches?.length) return;
    scrollToPos(hit, "auto");
  }, [hit, matches, scrollToPos]);

  const jumpToActive = () => {
    followPaused.current = false;
    userScrolled.current = 0;
    setActiveOffscreen(false);
    scrollToPos(activePos, "smooth");
  };

  const badSet = useMemo(() => (wantsZh && translation ? new Set(untranslatedIndices(segments, translation.items)) : new Set<number>()), [wantsZh, segments, translation]);
  const badIds = useMemo(() => [...badSet], [badSet]);
  const retryingSet = useMemo(() => new Set(translation?.retrying ?? []), [translation?.retrying]);
  const onRetryLine = useCallback((idx: number) => { void retranslateLine(ep, transcript!, idx); }, [ep, transcript]);
  const notes = useNotes((s) => s.items);
  const notedSet = useMemo(() => {
    const map = new Map<string, string>();
    for (const n of notes) {
      if (n.episodeId !== ep.id) continue;
      map.set(n.zh.trim(), n.id);
      if (n.orig) map.set(n.orig.trim(), n.id);
    }
    return map;
  }, [notes, ep.id]);

  const onToggleNote = useCallback((idx: number) => {
    const seg = segments[idx];
    if (!seg) return;
    const zh = translation?.items[idx]?.trim() || "";
    const orig = seg.text.trim();
    const existingId = (zh && notedSet.get(zh)) || notedSet.get(orig);
    if (existingId) {
      void removeNote(existingId).then((old) => old && useStore.getState().notify(t("已取消收藏"), { label: t("撤销"), run: () => void restoreNote(old) }));
      return;
    }
    void addNote({ ep, zh: zh || orig, orig: zh ? orig : undefined, time: seg.start, source: "transcript" }).then(() => {
      useStore.getState().notify(t("已收藏到笔记"));
    });
  }, [ep, segments, translation?.items, notedSet]);

  const onCopyLine = useCallback((idx: number) => {
    const seg = segments[idx];
    if (!seg) return;
    const zh = translation?.items[idx]?.trim();
    const txt = zh ? `${zh}\n${seg.text}` : seg.text;
    void navigator.clipboard.writeText(txt).then(() => useStore.getState().notify(t("已复制")));
  }, [segments, translation?.items]);

  const [copiedAll, setCopiedAll] = useState(false);
  const copyAllTimer = useRef<number | null>(null);
  useEffect(() => () => { if (copyAllTimer.current != null) window.clearTimeout(copyAllTimer.current); }, []);
  useEffect(() => { setCopiedAll(false); }, [ep.id]);
  const copyAll = useCallback(() => {
    if (!segments.length) return;
    const hasZh = !!translation?.items?.some((x) => !!x?.trim());
    const content: SubContent = mode === "off" ? (hasZh ? "bilingual" : "original") : (!hasZh ? "original" : mode);
    const a = useStore.getState().align;
    const clock = a?.id === ep.id ? a.map : null;
    const blocks = onClock(buildBlocks(segments, translation?.items, content), clock);
    const out = render("txt", [], blocks, { title: ep.title, show: ep.showTitle, url: ep.link }, settings.subtitleOrder === "orig-first");
    void navigator.clipboard.writeText(out).then(() => {
      setCopiedAll(true);
      if (copyAllTimer.current != null) window.clearTimeout(copyAllTimer.current);
      copyAllTimer.current = window.setTimeout(() => setCopiedAll(false), 1400);
      useStore.getState().notify(t("字幕已复制"));
    }).catch(() => useStore.getState().notify(t("复制失败，请重试")));
  }, [ep.id, ep.title, ep.showTitle, ep.link, mode, segments, translation?.items, settings.subtitleOrder]);

  const onPosterLine = useCallback((idx: number) => {
    const seg = segments[idx];
    if (!seg) return;
    const zh = translation?.items[idx]?.trim();
    const text = zh ? `${zh}\n${seg.text}` : seg.text;
    window.dispatchEvent(new CustomEvent("subcast-poster", { detail: { text, ts: seg.start, episode: ep } }));
  }, [ep, segments, translation?.items]);

  const onAskLine = useCallback((idx: number) => {
    const seg = segments[idx];
    if (!seg) return;
    const zh = translation?.items[idx]?.trim();
    window.dispatchEvent(new CustomEvent("subcast-ask-selection", { detail: { text: zh || seg.text, ts: seg.start } }));
  }, [segments, translation?.items]);

  const total = segments.length;
  const done = wantsZh ? Math.max(0, total - badIds.length) : 0;
  useEffect(() => {
    if (wantsZh && done > 0 && mode === "bilingual") recordFeatureUsed("bilingualSub");
  }, [wantsZh, done, mode]);

  if (!transcript) return <NoTranscript ep={ep} official={official} officialError={officialError} />;

  const running = !!translation?.running;
  const providerName = providerFor(settings, "translate")?.name;
  const engineName = translation?.engine === "shared" ? t("共享译文") : translation?.engine === "youtube" ? t("节目方中文字幕") : translation?.engine === "google" ? t("谷歌翻译") : t("{name}翻译", { name: providerName ? t(providerName) : t("模型") });
  const error = startError ?? translation?.error;
  const retryableStatus = error?.match(/翻译服务返回 (429|5\d{2})\b/)?.[1];
  const pending = wantsZh && running;
  const start = (force?: "llm" | "google", reset = false) => {
    setStartError(null);
    translateEpisode(ep, transcript, force, reset ? { reset: true } : undefined).catch((e) => setStartError(rawErrorText(e)));
  };
  const retryMissing = () => {
    if (!badIds.length) return;
    setStartError(null);
    translateEpisode(ep, transcript, undefined, { ids: badIds }).catch((e) => setStartError(rawErrorText(e)));
  };

  const modeOptions = wantsZh
    ? (["bilingual", "translation", "original", "off"] as const)
    : (["original", "off"] as const);
  const modeControl = (
    <div className="seg-control" role="radiogroup" aria-label={t("字幕显示（快捷键 C）")}>
      {modeOptions.map((m) => (
        <button key={m} role="radio" aria-checked={mode === m} className={mode === m ? "on" : ""} onClick={() => saveSettings(subtitleModePatch(settings, ep, m))}>
          {m === "bilingual" ? t("双语") : m === "translation" ? t("中文") : m === "original" ? t("原文") : t("关闭")}
        </button>
      ))}
    </div>
  );
  const searchBtn = <>
    {wantsZh && done > 0 && (mode === "translation" || readingHere) && (
      <div className="read-aloud zh-read" ref={readBox}>
        {readingHere
          ? <button className="icon-btn on" title={t("停止朗读")} aria-label={t("停止朗读")} onClick={stopZhRead}><Square size={13} fill="currentColor" /></button>
          : <button className="icon-btn" title={t("朗读中文")} aria-label={t("朗读中文")} onClick={() => readFrom(Math.max(0, active))}><Volume2 size={16} /></button>}
        <RatePicker />
        <Tooltip label={t("朗读设置")} disabled={readSetup}>
          <button className="icon-btn sm" aria-label={t("朗读设置")} aria-expanded={readSetup} onClick={() => setReadSetup(!readSetup)}><ChevronDown size={13} /></button>
        </Tooltip>
        <ReadAloudSettings open={readSetup} anchorRef={readBox} onClose={() => setReadSetup(false)} />
      </div>
    )}
    {transcript.source.startsWith("youtube") && <TrackPicker ep={ep} language={transcript.language} auto={transcript.source === "youtube-auto"} />}
    {total > 0 && clipTools && (
      <Tooltip label={t("高光金句片段")}>
        <button
          type="button"
          className={`hl-toggle ${showHighlights ? "on" : ""} ${hlBundle?.clips.length ? "has" : ""}`}
          aria-label={t("高光金句片段")}
          aria-pressed={showHighlights}
          onClick={() => { setShowHighlights((v) => !v); if (!showHighlights) setSearching(false); }}
        >
          {hlLoading ? <Loader2 size={13} className="spin" /> : <Sparkles size={13} />}
          <span>{t("高光")}</span>
          {hlBundle?.clips.length ? <span className="hl-badge">{hlBundle.clips.length}</span> : null}
        </button>
      </Tooltip>
    )}
    {total > 0 && (
      <Tooltip label={copiedAll ? t("已复制") : t("复制全文")}>
        <button type="button" className="icon-btn" aria-label={t("复制全文")} onClick={copyAll}>
          {copiedAll ? <Check size={15} className="copy-check-svg" /> : <Copy size={15} />}
        </button>
      </Tooltip>
    )}
    <Tooltip label={t("搜索文稿")} shortcut="⌘F">
      <button className="icon-btn" aria-label={t("搜索文稿（⌘F）")} onClick={() => { setShowHighlights(false); setSearching(true); setTimeout(() => searchInput.current?.focus(), 0); }}><Search size={15} /></button>
    </Tooltip>
    {total > 0 && (
      <PanelMenu
        ep={ep}
        source={transcript.source}
        segments={segments}
        zh={translation?.items}
        onRetranslate={wantsZh && !running ? () => start(canUpgrade ? "llm" : undefined, true) : undefined}
        canGlossary={wantsZh && canUpgrade}
        badCount={!running ? badIds.length : 0}
        onRetryMissing={!running && badIds.length ? retryMissing : undefined}
        learn={learning ? { segments, zh: translation?.items, shadow, setShadow, canShadow: isCurrent } : undefined}
        onAlign={canAlign ? openAlign : undefined}
        polishing={!!polishJob}
        retranscribing={asrStage === "download" || asrStage === "transcribe"}
        onPolish={!polishJob ? () => void polishTranscript(ep, transcript) : undefined}
        onRetranscribe={() => setRetransOpen(true)}
        onRestoreYoutube={ep.videoId && !transcript.source.startsWith("youtube") ? () => void restoreYoutubeTranscript(ep).catch((e) => useStore.getState().notify(errorText(e))) : undefined}
      />
    )}
  </>;
  const source = sourceLabel(transcript.source);

  let status: React.ReactNode;
  if (polishJob) {
    status = <StatusLine left={modeControl} text={t("正在用 AI 补标点与断句…")} spin progress={polishJob.progress} action={<button className="btn ghost sm" onClick={() => stopPolish(ep.id)}>{t("停止")}</button>} right={searchBtn} />;
  }
  else if (asrJob && (asrJob.stage === "download" || asrJob.stage === "transcribe")) {
    const asrLabel = asrJob.stage === "download"
      ? (asrJob.message ? tr(asrJob.message) : t("重新生成字幕 · 正在获取音频…"))
      : t("重新生成字幕 · 正在识别 {pct}%", { pct: Math.round((asrJob.progress ?? 0) * 100) });
    status = <StatusLine left={modeControl} text={asrLabel} spin progress={asrJob.progress} action={<button className="btn ghost sm" onClick={() => void api.cancelJob(ep.id)}>{t("取消")}</button>} right={searchBtn} />;
  }
  else if (!wantsZh) status = <StatusLine left={<span className="source-tag">{source}</span>} text="" right={searchBtn} />;
  else if (running) status = <StatusLine left={modeControl} text={t("{engine} · 正在翻译 {done}/{total}", { engine: engineName, done, total })} spin progress={done / total} action={<button className="btn ghost sm" onClick={() => stopTranslation(ep.id)}>{t("停止")}</button>} right={searchBtn} />;
  else if (retryableStatus) {
    const message = retryableStatus === "429"
      ? t("翻译服务请求过多，请稍后重试（HTTP 429）")
      : t("翻译服务暂时出错（HTTP {status}）", { status: retryableStatus });
    status = (
      <StatusLine left={modeControl} text={message} wrapText
        action={<button className="btn primary sm" onClick={done > 0 ? retryMissing : () => start()}>{t("重试")}</button>} right={searchBtn} />
    );
  }
  else if (error && /设置|API Key|模型/.test(error)) status = (
    <StatusLine left={modeControl} text={tr(error)} wrapText
      action={<button className="btn primary sm" onClick={() => openSettings("model")}>{t("去设置")}</button>} right={searchBtn} />
  );
  else if (badIds.length > 0 && done > 0) status = (
    <StatusLine left={modeControl} text={`${t("{n} 句未译成功", { n: badIds.length })}${error ? ` · ${tr(error)}` : ""}`} wrapText={!!error}
      action={<button className="btn primary sm" onClick={retryMissing}>{t("重译未成功")}</button>} right={searchBtn} />
  );
  else if (badIds.length > 0 && (error || translation?.failed)) {
    const progressText = t("已翻译 {done}/{total}", { done, total });
    status = (
      <StatusLine left={modeControl} text={error ? `${progressText} · ${tr(error)}` : progressText} wrapText={!!error}
        action={<button className="btn primary sm" onClick={() => start()}>{t("重试")}</button>} right={searchBtn} />
    );
  }
  else if (badIds.length > 0) status = <StatusLine left={modeControl} text={source} action={<button className="btn primary sm" onClick={() => start()}>{t("翻译成中文")}</button>} right={searchBtn} />;
  else status = <StatusLine left={<>{modeControl}<RefineBadge id={ep.id} /></>} text="" title={`${source} · ${engineName}`} action={translation?.engine === "google" && canUpgrade ? <button className="btn ghost sm" onClick={() => start("llm", true)}>{t("用模型重译")}</button> : undefined} right={searchBtn} />;

  const visibleStart = virtual ? win.start : 0;
  const visibleEnd = virtual ? win.end : rows.length;
  const visibleRows = virtual ? rows.slice(visibleStart, visibleEnd) : rows;
  const hasHours = (segments[segments.length - 1]?.start ?? 0) >= 3600;

  return (
    <div className="transcript">
      {status}
      {searching && (
        <div className="search-row">
          <Search size={14} />
          <input ref={searchInput} spellCheck={false} value={query} onChange={(e) => setQuery(e.target.value)} placeholder={t("搜索中文或原文")}
            onKeyDown={(e) => {
              if (e.key === "Escape") { setQuery(""); setSearching(false); }
              if (e.key === "Enter" && matches?.length) setHit((h) => (h + (e.shiftKey ? -1 : 1) + matches.length) % matches.length);
            }} />
          {matches && (
            <>
              <span className="muted small search-hits">{matches.length ? `${hit + 1}/${matches.length}` : t("无结果")}</span>
              {matches.length > 1 && (
                <>
                  <button type="button" className="icon-btn sm" title={t("上一处（⇧↵）")} aria-label={t("上一处")} onClick={() => setHit((h) => (h - 1 + matches.length) % matches.length)}><ChevronUp size={14} /></button>
                  <button type="button" className="icon-btn sm" title={t("下一处（↵）")} aria-label={t("下一处")} onClick={() => setHit((h) => (h + 1) % matches.length)}><ChevronDown size={14} /></button>
                </>
              )}
            </>
          )}
          <button className="icon-btn sm" onClick={() => { setQuery(""); setSearching(false); }} aria-label={t("关闭搜索")}><X size={14} /></button>
        </div>
      )}
      {aligning && canAlign && <AlignBar onClose={() => setAligning(false)} />}
      {shadow && isCurrent && (
        <ShadowBar onExit={() => setShadow(false)} />
      )}
      {showHighlights && !searching ? (
        <HighlightsPanel
          ep={ep}
          segments={segments}
          zh={translation?.items}
          onJumpToTranscript={(idx, start) => {
            setShowHighlights(false);
            seek(start);
            window.setTimeout(() => scrollToPos(rows.indexOf(idx), "smooth"), 50);
          }}
        />
      ) : (
      <div
        className={`lines${marks && settings.learnCard ? " learning" : ""}${hasHours ? " has-hours" : ""}${justTranscribed ? " tx-just-done" : ""}${aligning && canAlign ? " aligning" : ""}`}
        ref={list}
        onWheel={() => (userScrolled.current = Date.now())}
        onTouchStart={() => (userScrolled.current = Date.now())}
        onScroll={scheduleSync}
        onClickCapture={onWordClick}
      >
        {english && <LearnTip />}
        {virtual && win.topPad > 0 && <div style={{ height: win.topPad }} aria-hidden />}
        {visibleRows.map((i, offset) => {
          const k = visibleStart + offset;
          const hl = !matches ? hlMap.starts.get(i) : undefined;
          const hlClass = !matches && hlMap.inside.has(i)
            ? `hl-in${hl ? " hl-start" : ""}${hlMap.ends.has(i) ? " hl-end" : ""}`
            : undefined;
          return (
            <Row
              key={i}
              i={i}
              k={k}
              seg={segments[i]}
              voice={segments[i].speaker && segments[i].speaker !== segments[i - 1]?.speaker ? segments[i].speaker : undefined}
              zh={dubSays?.get(i) ?? translation?.items[i]}
              machine={wantsZh ? machineFor(machineZh, segments[i].text) : undefined}
              active={i === active}
              playingActive={i === active && isPlaying}
              firstGlow={justTranscribed && i === 0}
              mode={lineMode}
              origFirst={settings.subtitleOrder === "orig-first"}
              bad={badSet.has(i)}
              retrying={retryingSet.has(i)}
              onRetry={wantsZh && !running && mode !== "original" ? onRetryLine : undefined}
              pending={pending}
              onSeek={aligning && canAlign ? anchorHere : (readingHere || (mode === "translation" && done > 0)) ? readAt : seek}
              query={query}
              current={!!matches && k === hit}
              marks={marks}
              reading={i === readIndex}
              noted={Boolean((translation?.items[i] && notedSet.has(translation.items[i]!.trim())) || notedSet.has(segments[i].text.trim()))}
              onToggleNote={onToggleNote}
              onCopyLine={onCopyLine}
              onPosterLine={onPosterLine}
              onAskLine={onAskLine}
              hlClass={hlClass}
              hl={hl}
              isVideo={!!ep.videoId}
              onHlPreview={onHlPreview}
              onHlClip={ep.videoId ? onHlClip : undefined}
              registerRow={virtual ? registerRow : undefined}
            />
          );
        })}
        {virtual && win.bottomPad > 0 && <div style={{ height: win.bottomPad }} aria-hidden />}
        {card && <WordCard target={card} ep={ep} onClose={closeCard} />}
        {!matches && total > 0 && visibleEnd >= rows.length && (
          <div className={`lines-end ${active === total - 1 ? "reached" : ""}`}>
            <FlatLineArt />
            {active === total - 1 && <p>{t("到最后一句了，耳朵辛苦了")}</p>}
          </div>
        )}
      </div>
      )}
      {isCurrent && active >= 0 && !query && activeOffscreen && (
        <button type="button" className="jump-active" onClick={jumpToActive}>
          <Crosshair size={13} />
          <span>{t("回到当前位置")}</span>
        </button>
      )}
      {retransOpen && <RetranscribeModal ep={ep} source={transcript.source} onClose={() => setRetransOpen(false)} />}
    </div>
  );
}

/** "…" on the subtitle bar: the rarer tools (本集术语表, retranslating with the model, exporting, regenerating). */
interface LearnMenu { segments: Segment[]; zh: (string | null | undefined)[] | undefined; shadow: boolean; setShadow: (v: boolean) => void; canShadow: boolean }

function PanelMenu({ ep, source, segments, zh, onRetranslate, canGlossary, badCount, onRetryMissing, learn, onAlign, polishing, retranscribing, onPolish, onRetranscribe, onRestoreYoutube }: {
  ep: Episode;
  source: string;
  segments: Segment[];
  zh: (string | null | undefined)[] | undefined;
  onRetranslate?: () => void;
  canGlossary?: boolean;
  badCount?: number;
  onRetryMissing?: () => void;
  learn?: LearnMenu;
  onAlign?: () => void;
  polishing?: boolean;
  retranscribing?: boolean;
  onPolish?: () => void;
  onRetranscribe?: () => void;
  onRestoreYoutube?: () => void;
}) {
  const [menu, setMenu] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [gloss, setGloss] = useState(false);
  const [words, setWords] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const isAutoYt = source === "youtube-auto";
  return (
    <div className="panel-menu" ref={box}>
      <Tooltip label={t("更多")} disabled={menu}>
        <button className="icon-btn" aria-label={t("更多")} aria-expanded={menu} onClick={() => setMenu(!menu)}><Ellipsis size={15} /></button>
      </Tooltip>
      <Popover
        open={menu}
        onClose={() => setMenu(false)}
        anchorRef={box}
        align="right"
        side="bottom"
        gap={4}
        className="panel-menu-pop"
        role="menu"
      >
        {learn && <>
            <button role="menuitem" onClick={() => { setMenu(false); setWords(true); }}><ListChecks size={14} /> {t("本期生词…")}</button>
            <button role="menuitemcheckbox" aria-checked={learn.shadow} disabled={!learn.canShadow} title={learn.canShadow ? undefined : t("先播放这一集")} onClick={() => { setMenu(false); learn.setShadow(!learn.shadow); }}><Mic size={14} /> {learn.shadow ? t("退出跟读模式") : t("跟读模式")}</button>
          </>}
          {learn && (onRetranslate || onRetryMissing) && <div className="menu-sep" role="separator" />}
          {badCount && badCount > 0 && onRetryMissing ? (
            <button role="menuitem" onClick={() => { setMenu(false); onRetryMissing(); }}><RefreshCw size={14} /> {t("重译未成功的 {n} 句", { n: badCount })}</button>
          ) : null}
          {onRetranslate && <>
            {canGlossary && <button role="menuitem" onClick={() => { setMenu(false); setGloss(true); }}><BookA size={14} /> {t("本集术语表…")}</button>}
            <button role="menuitem" onClick={() => { setMenu(false); onRetranslate(); }}><RefreshCw size={14} /> {canGlossary ? t("用模型重新翻译") : t("全部重新翻译")}</button>
          </>}
          {(onPolish || onRetranscribe || onRestoreYoutube) && <div className="menu-sep" role="separator" />}
          {onPolish && (
            <button role="menuitem" disabled={polishing || retranscribing} onClick={() => { setMenu(false); onPolish(); }}>
              <Wand2 size={14} /> {isAutoYt ? t("AI 补标点与断句（极速推荐）") : t("AI 补标点与断句")}
            </button>
          )}
          {onRetranscribe && (
            <button role="menuitem" disabled={retranscribing || polishing} onClick={() => { setMenu(false); onRetranscribe(); }}>
              <Mic size={14} /> {t("语音模型重新生成字幕…")}
            </button>
          )}
          {onRestoreYoutube && (
            <button role="menuitem" disabled={retranscribing || polishing} onClick={() => { setMenu(false); onRestoreYoutube(); }}>
              <RotateCcw size={14} /> {t("切回 YouTube 字幕")}
            </button>
          )}
          {onAlign && (learn || onRetranslate || onRetryMissing || onPolish || onRetranscribe) && <div className="menu-sep" role="separator" />}
          {onAlign && <button role="menuitem" onClick={() => { setMenu(false); onAlign(); }}><AudioLines size={14} /> {t("字幕和声音对不上…")}</button>}
          {(learn || onRetranslate || onRetryMissing || onAlign || onPolish || onRetranscribe) && <div className="menu-sep" role="separator" />}
          <button role="menuitem" onClick={() => { setMenu(false); setExporting(true); }}><Download size={14} /> {t("导出字幕…")}</button>
      </Popover>
      {exporting && <SubtitleExport ep={ep} segments={segments} zh={zh} onClose={() => setExporting(false)} />}
      {gloss && canGlossary && onRetranslate && <Glossary ep={ep} onRetranslate={onRetranslate} onClose={() => setGloss(false)} />}
      {words && learn && <EpisodeWords ep={ep} segments={learn.segments} zh={learn.zh} onClose={() => setWords(false)} />}
    </div>
  );
}

const RETRANS_LANGS = [
  { id: "auto", name: tk("自动检测") },
  { id: "zh", name: tk("中文") },
  { id: "en", name: tk("英语") },
  { id: "ja", name: tk("日语") },
  { id: "ko", name: tk("韩语") },
];

function RetranscribeModal({ ep, source, onClose }: { ep: Episode; source: string; onClose: () => void }) {
  const { settings, saveSettings, openSettings, notify } = useStore(useShallow((s) => ({
    settings: s.settings, saveSettings: s.saveSettings, openSettings: s.openSettings, notify: s.notify,
  })));
  const { models, refresh } = useModels();
  const { downloading, start, cancel } = useModelDownload(refresh);
  const [choice, setChoice] = useState<string>(settings.asrEngine === "local" ? `local:${settings.asrModel}` : `cloud:${settings.asrEngine}`);
  const [language, setLanguage] = useState<string>(settings.asrLanguage || "auto");
  const [cloudReadyMap, setCloudReadyMap] = useState<Record<string, boolean>>({});

  useEffect(() => {
    void Promise.all(
      ASR_SERVICES.map(async (s) => {
        const svc = settings.cloudAsr[s.id] ?? s;
        if (!svc.needsKey) return [s.id, true] as const;
        const hasOwn = await api.hasApiKey(`asr.${s.id}`).catch(() => false);
        const hasDs = s.protocol === "deepseek" ? await api.hasApiKey("deepseek").catch(() => false) : false;
        return [s.id, hasOwn || hasDs] as const;
      }),
    ).then((pairs) => setCloudReadyMap(Object.fromEntries(pairs)));
  }, [settings.cloudAsr]);

  const [kind, id] = choice.split(":");
  const localModel = kind === "local" ? (models.find((m) => m.id === id) ?? models[0]) : undefined;
  const cloudSvc = kind === "cloud" ? (settings.cloudAsr[id] ?? ASR_SERVICES.find((s) => s.id === id)) : undefined;
  const needsKey = kind === "cloud" && !!cloudSvc?.needsKey && cloudReadyMap[id] === false;

  const submit = async () => {
    if (needsKey) {
      onClose();
      openSettings("asr");
      return;
    }
    if (kind === "local" && localModel) {
      await saveSettings({ asrEngine: "local", asrModel: localModel.id, asrLanguage: language });
      if (!localModel.installed && !(await start(localModel.id, settings.mirrorFirst))) return;
      onClose();
      void generateTranscript(ep, localModel.id, language, { skipShared: true, cloud: undefined });
      notify(t("正在后台重新识别字幕，旧字幕可继续阅读"));
    } else if (cloudSvc) {
      await saveSettings({ asrEngine: cloudSvc.id, asrLanguage: language });
      const fallbackModel = models.find((m) => m.installed)?.id ?? settings.asrModel;
      onClose();
      void generateTranscript(ep, fallbackModel, language, { skipShared: true, cloud: cloudSvc });
      notify(t("正在后台重新识别字幕，旧字幕可继续阅读"));
    }
  };

  return (
    <Modal title={t("语音模型重新生成字幕")} onClose={onClose}>
      <div className="gloss">
        <p className="muted small">
          {source === "youtube-auto"
            ? t("当前为 YouTube 自动字幕，常缺少标点或断句碎裂。用语音模型重新识别可获得准确标点与词级对齐，期间旧字幕仍可正常阅读。")
            : t("将跳过官方/社区缓存，重新解码音视频并生成全新字幕。期间旧字幕仍可继续阅读。")}
        </p>
        {downloading ? (
          <div className="gen-progress" style={{ margin: "12px 0" }}>
            <div className="bar live"><div style={{ width: `${Math.max(2, (downloading.total ? downloading.received / downloading.total : 0) * 100)}%` }} /></div>
            <span>{downloading.total ? `${Math.round((downloading.received / downloading.total) * 100)}%` : "…"}</span>
            <button type="button" className="btn ghost sm" onClick={() => cancel(downloading.id)}>{t("取消")}</button>
          </div>
        ) : (
          <div className="gloss-list" style={{ gap: 10 }}>
            <label className="small" style={{ display: "flex", flexDirection: "column", gap: 4 }}>
              <span className="muted">{t("识别引擎")}</span>
              <select value={choice} onChange={(e) => setChoice(e.target.value)}>
                <optgroup label={t("本机模型 · 音频不出本机")}>
                  {models.map((m) => (
                    <option key={m.id} value={`local:${m.id}`}>
                      {tr(m.name)}（{m.installed ? t("已下载") : sizeMb(m.sizeMb)}）
                    </option>
                  ))}
                </optgroup>
                <optgroup label={t("云端服务 · 更快，需要 Key")}>
                  {ASR_SERVICES.map((a) => (
                    <option key={a.id} value={`cloud:${a.id}`}>
                      {t(a.name)}{a.needsKey && cloudReadyMap[a.id] === false ? ` · ${t("未配置 Key")}` : ""}
                    </option>
                  ))}
                </optgroup>
              </select>
            </label>
            <label className="small" style={{ display: "flex", flexDirection: "column", gap: 4 }}>
              <span className="muted">{t("音频语言")}</span>
              <select value={language} onChange={(e) => setLanguage(e.target.value)}>
                {RETRANS_LANGS.map((l) => <option key={l.id} value={l.id}>{t(l.name)}</option>)}
              </select>
            </label>
          </div>
        )}
        <div className="gloss-foot">
          <button type="button" className="btn sm" onClick={onClose}>{t("取消")}</button>
          <span className="spacer" />
          <button type="button" className="btn sm primary" disabled={!!downloading} onClick={() => void submit()}>
            {needsKey ? t("去配置 Key") : kind === "local" && localModel && !localModel.installed ? t("下载模型并生成") : t("开始重新生成")}
          </button>
        </div>
      </div>
    </Modal>
  );
}

/** The episode's names and terms (made before translating), editable; edits are kept when it is remade. */
function Glossary({ ep, onRetranslate, onClose }: { ep: Episode; onRetranslate: () => void; onClose: () => void }) {
  const [open, setOpenRaw] = useState(false);
  const setOpen = (v: boolean) => { setOpenRaw(v); if (!v) onClose(); };
  useEffect(() => { void load(); }, []);
  const [ctx, setCtx] = useState<EpisodeContext | null>(null);
  const [rows, setRows] = useState<{ src: string; zh: string; meaning?: string; user?: boolean }[]>([]);
  useLang((s) => s.lang);
  const load = async () => {
    let c: EpisodeContext | null = null;
    try { const raw = await api.getBlob(ep.id, "ctx"); c = raw ? JSON.parse(raw) : null; } catch { c = null; }
    setCtx(c); setRows(c?.terms ?? []); setOpen(true);
  };
  const save = async (andRetranslate: boolean) => {
    const terms = rows.map((r) => ({ src: r.src.trim(), zh: r.zh.trim(), ...(r.meaning ? { meaning: r.meaning } : {}), user: true })).filter((r) => r.src && r.zh);
    const next: EpisodeContext = { summary: ctx?.summary ?? "", speakers: ctx?.speakers ?? [], terms, basis: ctx?.basis };
    await api.setBlob(ep.id, "ctx", JSON.stringify(next));
    void recordShowGlossary(ep.showId, ep.id, next);
    setOpen(false);
    if (andRetranslate) onRetranslate();
  };
  return (
    <>
      {open && (
        <Modal title={t("本集术语表")} onClose={() => setOpen(false)}>
          <div className="gloss">
            <p className="muted small">{t("翻译每一句时都会照这里的译法，保证人名和术语前后一致。改动会保留。")}</p>
            {ctx?.summary && <p className="gloss-summary">{ctx.summary}</p>}
            <div className="gloss-list">
              {rows.map((r, i) => (
                <div className="gloss-row" key={i}>
                  <input value={r.src} placeholder={t("原文")} onChange={(e) => setRows(rows.map((x, j) => (j === i ? { ...x, src: e.target.value } : x)))} />
                  <span className="arrow">→</span>
                  <input value={r.zh} placeholder={t("译为")} onChange={(e) => setRows(rows.map((x, j) => (j === i ? { ...x, zh: e.target.value } : x)))} />
                  <button className="icon-btn sm" aria-label={t("删除")} onClick={() => setRows(rows.filter((_, j) => j !== i))}><X size={13} /></button>
                </div>
              ))}
              {!rows.length && <p className="muted small">{t("还没有术语。翻译开始时会自动整理，也可以自己添加。")}</p>}
            </div>
            <div className="gloss-foot">
              <button className="btn sm" onClick={() => setRows([...rows, { src: "", zh: "" }])}>{t("添加")}</button>
              <span className="spacer" />
              <button className="btn sm" onClick={() => void save(false)}>{t("保存")}</button>
              <button className="btn sm primary" onClick={() => void save(true)}>{t("保存并重新翻译")}</button>
            </div>
          </div>
        </Modal>
      )}
    </>
  );
}

const trackCache = new Map<string, { language: string; auto: boolean }[]>();
/** The subtitle language, when the video has captions in more than one. */
function TrackPicker({ ep, language, auto }: { ep: Episode; language: string; auto: boolean }) {
  const [tracks, setTracks] = useState(trackCache.get(ep.id) ?? null);
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  useLang((s) => s.lang);
  useEffect(() => {
    if (tracks) return;
    void api.youtubeTracks(ep.id).then((list) => { trackCache.set(ep.id, list); setTracks(list); }).catch(() => {});
  }, [ep.id]);
  if (!tracks || tracks.length < 2) return null;
  let names: Intl.DisplayNames | null = null;
  try { names = new Intl.DisplayNames([lang()], { type: "language" }); } catch { /* old WebView */ }
  const name = (l: string) => { try { return names?.of(l) ?? l; } catch { return l; } };
  const label = (x: { language: string; auto: boolean }) => `${name(x.language)}${x.auto ? ` · ${t("自动生成")}` : ""}`;
  const pick = async (x: { language: string; auto: boolean }) => {
    setOpen(false);
    if (x.language === language && x.auto === auto) return;
    setBusy(true);
    try { await switchYoutubeTrack(ep, x.language, x.auto); }
    catch (e) { useStore.getState().notify(t("切换字幕失败：{error}", { error: errorText(e) })); }
    finally { setBusy(false); }
  };
  return (
    <div className="panel-menu" ref={box}>
      <Tooltip label={t("字幕语言")} disabled={open}>
        <button className="track-pick" aria-label={t("字幕语言")} aria-haspopup="menu" aria-expanded={open} disabled={busy} onClick={() => setOpen(!open)}>
          {busy ? <Loader2 size={13} className="spin" /> : <Languages size={14} />}
          <span>{label({ language, auto })}</span>
          <ChevronDown size={12} className={open ? "flip" : ""} />
        </button>
      </Tooltip>
      <Popover
        open={open}
        onClose={() => setOpen(false)}
        anchorRef={box}
        align="right"
        side="bottom"
        gap={4}
        className="panel-menu-pop"
        role="menu"
      >
        {tracks.map((x) => {
          const on = x.language === language && x.auto === auto;
          return <button key={`${x.auto}:${x.language}`} role="menuitemradio" aria-checked={on} className={on ? "on" : ""} onClick={() => void pick(x)}><Check size={14} className="pick-check" />{label(x)}</button>;
        })}
      </Popover>
    </div>
  );
}

/** What the episode's pickers offer: Qwen3-ASR, models already on this computer, the main cloud services and
 *  whatever is in use. The rest are in Settings (the 「更多…」 entry opens it). */
const pickerModels = (models: ModelInfo[], s: Settings) => models.filter((m) => m.id === "qwen3-asr" || m.installed || (s.asrEngine === "local" && s.asrModel === m.id));
const pickerCloud = (s: Settings) => ASR_SERVICES.filter((a) => CLOUD_ASR_MAIN.includes(a.id) || s.asrEngine === a.id);

/** Episodes transcription was started for automatically this session (never twice). */
const autoStarted = new Set<string>();

function AsrEnginePopover({
  anchor,
  models,
  settings,
  onSelect,
  onClose,
}: {
  anchor: HTMLElement;
  models: ModelInfo[];
  settings: Settings;
  onSelect: (value: string) => void;
  onClose: () => void;
}) {
  const popRef = useRef<HTMLDivElement>(null);
  const [coords, setCoords] = useState<{ left: number; top: number; width: number }>({ left: 0, top: 0, width: 268 });
  const localChoices = pickerModels(models, settings);
  const cloudChoices = pickerCloud(settings);

  useLayoutEffect(() => {
    const update = () => {
      const rect = anchor.getBoundingClientRect();
      const popH = popRef.current?.offsetHeight ?? 320;
      const width = Math.min(300, Math.max(256, Math.round(rect.width)));
      const spaceBelow = window.innerHeight - rect.bottom - 12;
      const top = spaceBelow >= Math.min(popH, 220) || rect.top < popH + 16
        ? Math.min(window.innerHeight - popH - 12, rect.bottom + 6)
        : Math.max(12, rect.top - popH - 6);
      const left = Math.max(12, Math.min(rect.right - width, window.innerWidth - width - 12));
      setCoords({ left: Math.round(left), top: Math.max(12, Math.round(top)), width });
    };
    update();
    window.addEventListener("resize", update);
    window.addEventListener("scroll", update, true);
    return () => {
      window.removeEventListener("resize", update);
      window.removeEventListener("scroll", update, true);
    };
  }, [anchor]);

  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (popRef.current?.contains(target) || anchor.contains(target)) return;
      onClose();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("mousedown", onDown, true);
    window.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown, true);
      window.removeEventListener("keydown", onKey);
    };
  }, [anchor, onClose]);

  const choose = (value: string) => {
    onClose();
    onSelect(value);
  };

  return createPortal(
    <div
      ref={popRef}
      className="asr-pop"
      role="menu"
      aria-label={t("选择识别方式")}
      style={{ left: coords.left, top: coords.top, width: coords.width }}
    >
      <div className="asr-pop-group">
        <div className="asr-pop-label">{t("本机模型 · 音频不出本机")}</div>
        {localChoices.map((m) => {
          const selected = settings.asrEngine === "local" && settings.asrModel === m.id;
          return (
            <button
              key={m.id}
              type="button"
              role="menuitemradio"
              aria-checked={selected}
              className={`asr-pop-item${selected ? " on" : ""}`}
              onClick={() => choose(`local:${m.id}`)}
            >
              <span className="asr-pop-name">{tr(m.name)}</span>
              <span className="asr-pop-meta">
                <span>{m.installed ? t("已下载") : sizeMb(m.sizeMb)}</span>
                {selected && <Check size={14} aria-hidden />}
              </span>
            </button>
          );
        })}
      </div>
      <div className="asr-pop-group">
        <div className="asr-pop-label">{t("云端服务 · 更快，需要 Key")}</div>
        {cloudChoices.map((a) => {
          const selected = settings.asrEngine === a.id;
          return (
            <button
              key={a.id}
              type="button"
              role="menuitemradio"
              aria-checked={selected}
              className={`asr-pop-item${selected ? " on" : ""}`}
              onClick={() => choose(`cloud:${a.id}`)}
            >
              <span className="asr-pop-name">{t(a.name)}</span>
              <span className="asr-pop-meta">
                {selected && <Check size={14} aria-hidden />}
              </span>
            </button>
          );
        })}
      </div>
      <div className="asr-pop-foot">
        <button type="button" role="menuitem" className="asr-pop-item" onClick={() => choose("more")}>
          <span className="asr-pop-name">{t("更多识别设置…")}</span>
          <SlidersHorizontal size={13.5} className="muted" aria-hidden />
        </button>
      </div>
    </div>,
    document.body,
  );
}

/** The playhead has caught up with the transcription: say so under the last line instead of leaving it blank. */
function LiveCatchUp({ epId, heard }: { epId: string; heard: number }) {
  const caughtUp = useStore((s) => s.current?.id === epId && s.time >= heard - 0.05);
  if (!caughtUp) return null;
  return (
    <div className="line live line-wait" aria-live="polite">
      <span className="line-time" />
      <div className="line-text"><p className="orig muted"><Loader2 size={12} className="spin" aria-hidden /> {t("识别中…")}</p></div>
    </div>
  );
}

function AsrProgressView({
  ep,
  asr,
  engineName,
  isCloud,
  isQwen,
  isCurrent,
  onSeek,
  onOpenSwitch,
  onCancel,
}: {
  ep: Episode;
  asr: AsrJob;
  engineName: string;
  isCloud: boolean;
  isQwen: boolean;
  isCurrent: boolean;
  onSeek: (start: number) => void;
  onOpenSwitch: (trigger: HTMLButtonElement) => void;
  onCancel: () => void;
}) {
  const isDecode = asr.stage === "transcribe" && /正在解码音频|正在转换音频格式|解码|转换/.test(asr.message ?? "");
  const pct = Math.max(0, Math.min(100, Math.round(asr.progress * 100)));
  const isIndeterminate = asr.progress <= 0.01 && (asr.stage === "download" || isDecode);
  // Grouped lines with their translations while it transcribes (liveTranslate.ts); the raw lines when it isn't running.
  const live = useLive((s) => s[ep.id]);
  const lines = live?.lines ?? asr.live;
  const items = live?.items ?? [];
  const heard = live?.heard ?? (asr.live.length ? asr.live[asr.live.length - 1].end : 0);
  const machine = usePlaceholders((s) => s[ep.id]);
  const showZh = !!live?.translate;
  const origFirst = useStore((s) => s.settings.subtitleOrder === "orig-first");

  if (lines.length > 0) {
    const label = ep.duration
      ? t("正在识别 · {elapsed} / {total}", { elapsed: clock(asr.progress * ep.duration), total: clock(ep.duration) })
      : t("正在识别");
    const offset = Math.max(0, lines.length - 200);
    const liveTail = offset ? lines.slice(offset) : lines;
    return (
      <div className="transcript">
        <div className="asr-live-bar">
          <div className="asr-live-row">
            <span className="asr-live-status">
              <Loader2 size={14} className="spin" aria-hidden />
              <span>{`${label} · ${pct}%`}</span>
            </span>
            <button type="button" className="btn ghost sm" onClick={(e) => onOpenSwitch(e.currentTarget)}>{t("切换")}</button>
            <button type="button" className="btn ghost sm" onClick={onCancel}>{t("取消")}</button>
          </div>
          <div className="asr-live-track" aria-hidden><div style={{ width: `${Math.max(2, pct)}%` }} /></div>
        </div>
        {offset > 0 && (
          <p className="live-head-note muted" style={{ fontSize: 12, margin: "4px 0 8px" }}>
            {t("已识别 {n} 句，仅显示最近 200 句", { n: lines.length })}
          </p>
        )}
        <div className="lines">
          {liveTail.map((s, i) => {
            const at = offset + i;
            const zh = items[at] ?? undefined;
            const placeholder = !zh && showZh ? machineFor(machine, s.text) : undefined;
            const orig = <p key="orig" className="orig">{s.text}{at === lines.length - 1 && <span className="live-caret" aria-hidden />}</p>;
            const zhEl = !showZh ? null
              : zh ? <p key="zh" className="zh">{zh}</p>
              : placeholder ? <p key="zh" className="zh machine">{placeholder}</p>
              : null;
            return (
              <div className="line live" key={`${s.start}|${at}`} role="button" tabIndex={0} onClick={() => isCurrent && onSeek(s.start)}>
                <span className="line-time">{clock(s.start)}</span>
                <div className="line-text">{origFirst ? [orig, zhEl] : [zhEl, orig]}</div>
              </div>
            );
          })}
          {isCurrent && <LiveCatchUp epId={ep.id} heard={heard} />}
        </div>
      </div>
    );
  }

  const step1: "done" | "active" = asr.stage === "download" ? "active" : "done";
  const step2: "done" | "active" | "pending" = asr.stage === "download" ? "pending" : isDecode ? "active" : "done";
  const step3: "active" | "pending" = asr.stage === "transcribe" && !isDecode ? "active" : "pending";
  const title = asr.stage === "download"
    ? t("正在获取音频")
    : isDecode
      ? t("正在处理音频")
      : isCloud
        ? t("云端正在听写")
        : t("本机正在听写");
  const hint = asr.stage === "download"
    ? (asr.message ? tr(asr.message) : t("先把音频取回来，马上开始听写"))
    : isQwen || isCloud
      ? t("识别出的文字会一段一段出现在这里")
      : t("识别出的文字会实时出现在这里");
  const subtitle = [engineName, hint].filter(Boolean).join(" · ");
  const dur = ep.duration ?? 0;
  const leftMetric = asr.stage === "transcribe" && !isDecode && dur > 0
    ? `${clock(asr.progress * dur)} / ${clock(dur)}`
    : asr.stage === "download"
      ? t("音频传输中")
      : t("音频格式转换中");

  const steps: { label: string; state: "done" | "active" | "pending" }[] = [
    { label: t("获取音频"), state: step1 },
    { label: t("解码准备"), state: step2 },
    { label: isCloud ? t("云端识别") : t("本机识别"), state: step3 },
  ];

  return (
    <div className="transcript">
      <div className="asr-stage-wrap">
        <div className="asr-stage-card">
          <div className="asr-art-halo" aria-hidden>
            <CassetteArt mode={asr.stage === "download" ? "fetch" : "listen"} />
          </div>
          <h3 className="asr-stage-title">{title}</h3>
          <p className="asr-stage-sub">{subtitle}</p>

          <div className="asr-steps" aria-label={title}>
            {steps.map((step, i) => (
              <div className="asr-step-group" key={step.label}>
                <div className={`asr-step is-${step.state}`}>
                  <span className="asr-step-dot" aria-hidden>
                    {step.state === "done" && <Check size={10} strokeWidth={2.7} />}
                  </span>
                  <span className="asr-step-label">{step.label}</span>
                </div>
                {i < steps.length - 1 && <span className={`asr-step-line ${step.state === "done" ? "done" : ""}`} aria-hidden />}
              </div>
            ))}
          </div>

          <div className="asr-progress-block">
            <div className="asr-progress-head">
              <span>{leftMetric}</span>
              <span className="num">{isIndeterminate ? t("准备中") : `${pct}%`}</span>
            </div>
            <div className="asr-track" role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100}>
              <div className={`asr-fill ${isIndeterminate ? "indeterminate" : ""}`} style={{ width: `${Math.max(isIndeterminate ? 32 : 3, pct)}%` }} />
            </div>
          </div>

          <p className="asr-bg-note">{t("可继续收听或离开此页，转写将在后台完成")}</p>

          <div className="asr-actions">
            <button type="button" className="asr-btn-switch" onClick={(e) => onOpenSwitch(e.currentTarget)}>
              <ArrowLeftRight size={14} />
              <span>{t("切换引擎")}</span>
            </button>
            <button type="button" className="asr-btn-cancel" onClick={onCancel}>
              <X size={14} />
              <span>{t("取消转写")}</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

function NoTranscript({ ep, official, officialError }: { ep: Episode; official?: string; officialError?: string }) {
  const asr = useJobs((s) => s.asr[ep.id]);
  const { settings, saveSettings, player, current } = useStore(useShallow((s) => ({ settings: s.settings, saveSettings: s.saveSettings, player: s.player, current: s.current })));
  const { models, refresh } = useModels();
  const { downloading, start, cancel } = useModelDownload(refresh);
  // Get笔记 transcribes the episode's link on its servers; the note id is kept by the backend for reuse.
  const [getnote, setGetnote] = useState<{ running: boolean; since: number; error?: string }>({ running: false, since: 0 });
  const [picker, setPicker] = useState<{ mode: "pick" | "switch" | "error"; anchor: HTMLElement } | null>(null);
  const [ytBrowser, setYtBrowser] = useState(settings.ytCookiesBrowser || (IS_MAC ? "chrome" : "firefox"));
  useEffect(() => {
    if (settings.ytCookiesBrowser) setYtBrowser(settings.ytCookiesBrowser);
  }, [settings.ytCookiesBrowser]);
  const model = models.find((m) => m.id === settings.asrModel) ?? models[0];
  const cloud = settings.asrEngine !== "local" ? settings.cloudAsr[settings.asrEngine] : undefined;
  const [cloudKey, setCloudKey] = useState<boolean | null>(null);
  const settingsOpen = useStore((s) => s.settingsOpen);
  useEffect(() => {
    setCloudKey(null);
    // DeepSeek recognition shares the Q&A key.
    if (cloud?.needsKey && !settingsOpen) void Promise.all([api.hasApiKey(`asr.${cloud.id}`), cloud.protocol === "deepseek" ? api.hasApiKey("deepseek") : Promise.resolve(false)]).then(([a, b]) => setCloudKey(a || b));
  }, [cloud?.id, settingsOpen]);
  const missingKey = !!cloud?.needsKey && cloudKey === false;
  const pickEngine = (value: string) => {
    if (value === "more") { useStore.getState().openSettings("asr"); return; }
    const [kind, id] = value.split(":");
    void saveSettings(kind === "cloud" ? { asrEngine: id } : { asrEngine: "local", asrModel: id });
  };
  const generate = async () => {
    if (!model) return;
    if (missingKey) { useStore.getState().openSettings("asr"); return; }
    if (!cloud && !model.installed && !(await start(model.id, settings.mirrorFirst))) return;
    void generateTranscript(ep, model.id, settings.asrLanguage);
  };
  const retry = () => useJobs.setState((s) => { const a = { ...s.asr }; delete a[ep.id]; return { asr: a }; });
  const runGetnote = async () => {
    setGetnote({ running: true, since: Date.now() });
    try {
      const t = await api.getnoteTranscribe(ep.id);
      useJobs.setState((s) => ({
        transcripts: { ...s.transcripts, [ep.id]: t },
        translations: { ...s.translations, [ep.id]: { items: [], running: false, failed: 0 } },
      }));
      void useStore.getState().reloadShows();
      setGetnote({ running: false, since: 0 });
    } catch (e) {
      setGetnote({ running: false, since: 0, error: rawErrorText(e) });
    }
  };
  const rerun = () => {
    retry();
    void generate();
  };
  const ytSignIn = useYouTubeSignIn(() => {
    if (useJobs.getState().asr[ep.id]?.stage === "error") rerun();
    else void loadTranscript(ep);
  });
  const retryWithBrowser = async () => {
    await saveSettings({ ytCookiesBrowser: ytBrowser });
    rerun();
  };
  // Once a way of transcribing is ready (local model downloaded, or a cloud service the listener chose with its
  // key), pressing play on an episode that has no subtitles anywhere (cache, publisher, shared library: all
  // checked by now) starts transcribing by itself. The first time still takes a click (it downloads ~1 GB).
  const playing = useStore((s) => s.playing && s.current?.id === ep.id);
  const ready = !!model && (cloud ? cloudKey === true || !cloud.needsKey : model.installed);
  // Fetching a video's audio spends its first half against YouTube's sign-in check, before a byte arrives and
  // the progress bar can move; a running clock says "still working" in the meantime.
  const [, tick] = useState(0);
  const fetching = asr?.stage === "download" && !asr.progress;
  useEffect(() => {
    if (!fetching && !getnote.running) return;
    const timer = window.setInterval(() => tick((n) => n + 1), 1000);
    return () => window.clearInterval(timer);
  }, [fetching, getnote.running]);
  useEffect(() => {
    if (playing && ready && official === "none" && !asr && !autoStarted.has(ep.id)) { autoStarted.add(ep.id); void generateTranscript(ep, model!.id, settings.asrLanguage); }
  }, [playing, ready, official, !!asr, ep.id]);
  /** Stops the running transcription and waits until it has stopped. */
  const stopRunning = async () => {
    await api.cancelJob(ep.id);
    for (let i = 0; i < 80 && useJobs.getState().asr[ep.id]?.stage !== "error" && useJobs.getState().asr[ep.id]?.stage !== "done"; i++) await new Promise((r) => setTimeout(r, 100));
    retry();
  };
  /** Mid-way, switch to another way of transcribing: the running one stops, the new one starts from the beginning. */
  const switchEngine = async (value: string) => {
    if (value === "more") { useStore.getState().openSettings("asr"); return; }
    const [kind, id] = value.split(":");
    await saveSettings(kind === "cloud" ? { asrEngine: id } : { asrEngine: "local", asrModel: id });
    await stopRunning();
    const m = kind === "cloud" ? models.find((x) => x.id === settings.asrModel) ?? models[0] : models.find((x) => x.id === id);
    if (!m) return;
    if (kind !== "cloud" && !m.installed && !(await start(m.id, settings.mirrorFirst))) return;
    void generateTranscript(ep, m.id, settings.asrLanguage);
  };
  /** After an error, clear the failure and start over with the chosen engine. */
  const restartWith = async (value: string) => {
    if (value === "more") { useStore.getState().openSettings("asr"); return; }
    const [kind, id] = value.split(":");
    await saveSettings(kind === "cloud" ? { asrEngine: id } : { asrEngine: "local", asrModel: id });
    retry();
    const m = kind === "cloud" ? models.find((x) => x.id === settings.asrModel) ?? models[0] : models.find((x) => x.id === id);
    if (!m) return;
    if (kind !== "cloud" && !m.installed && !(await start(m.id, settings.mirrorFirst))) return;
    void generateTranscript(ep, m.id, settings.asrLanguage);
  };
  const handleEngineChoice = (value: string, mode: "pick" | "switch" | "error") => {
    if (mode === "switch") void switchEngine(value);
    else if (mode === "error") void restartWith(value);
    else pickEngine(value);
  };
  const togglePicker = (trigger: HTMLButtonElement, mode: "pick" | "switch" | "error") => {
    setPicker((cur) => (cur && cur.anchor === trigger && cur.mode === mode ? null : { mode, anchor: trigger }));
  };
  const engineLabel = cloud ? t(cloud.name) : model ? tr(model.name) : t("默认引擎");

  if (official === "searching" || official === undefined) {
    return <div className="transcript"><StatusLine text={t("正在查找字幕…")} spin /><SkeletonLines /></div>;
  }
  if (downloading) {
    const pct = downloading.total ? downloading.received / downloading.total : 0;
    return (
      <GenCard icon={<TrayArt busy />} title={t("正在准备识别模型")} note={t("只需下载这一次，完成后自动生成字幕。可以先听着。")}>
        <div className="gen-progress"><div className="bar live"><div style={{ width: `${Math.max(2, pct * 100)}%` }} /></div><span>{Math.round(pct * 100)}%</span></div>
        {downloading.total ? <p className="gen-size num">{bytes(downloading.received)} / {bytes(downloading.total)}</p> : null}
        <button className="btn ghost sm" onClick={() => cancel(downloading.id)}>{t("取消")}</button>
      </GenCard>
    );
  }
  if (getnote.running) {
    return (
      <GenCard icon={<TrayArt busy />} title={t("Get笔记 正在转写")} note={t("在 Get笔记 的服务器上转写，长的节目大约一两分钟；完成后字幕会自动出现在这里。")}>
        <p className="gen-size num">{t("已等待 {time}", { time: clock((Date.now() - getnote.since) / 1000) })}</p>
      </GenCard>
    );
  }
  if (asr && asr.stage !== "done") {
    if (asr.stage === "error") {
      const rawMsg = asr.message ?? "";
      if (needsBrowserAccess(rawMsg)) {
        const b = settings.ytCookiesBrowser || (IS_MAC ? "chrome" : "firefox");
        return (
          <GenCard icon={<CassetteArt mode="tangled" />} title={t("需要允许读取浏览器登录")} note={t("授予权限后会自动继续生成字幕。")}>
            <BrowserAccess browser={b} onRetry={rerun} />
          </GenCard>
        );
      }
      if (isBotCheck(rawMsg)) {
        const lockedErr = browserLocked(rawMsg);
        const expiredErr = signInExpired(rawMsg);
        const browserLabel = browserName(ytBrowser);
        const note = lockedErr
          ? t("{name} 加密了登录信息无法读取。在 SubCast 里登录一次 YouTube 即可继续生成字幕，以后不用再借用浏览器。", { name: browserLabel })
          : expiredErr
            ? t("之前在 SubCast 里登录的 YouTube 已失效，重新登录一次即可自动继续生成字幕。")
            : t("这与识别模型无关，是 YouTube 拦截了当前网络的音频下载。在 SubCast 里登录一次 YouTube 后会自动继续生成字幕，也可以切换代理节点再试。");
        return (
          <GenCard icon={<CassetteArt mode="tangled" />} title={t("YouTube 要求验证「不是机器人」")} note={note}>
            <div className="asr-error-actions">
              <button className="btn primary asr-cta" disabled={ytSignIn.waiting} onClick={() => void ytSignIn.start()}>
                {ytSignIn.waiting ? t("在弹出的窗口里登录…") : t("登录 YouTube 并重新生成")}
              </button>
              <button type="button" className="asr-btn-switch" onClick={rerun}>
                <span>{t("重新识别")}</span>
              </button>
            </div>
            {!lockedErr && (
              <div className="asr-bot-fallback">
                <span>{t("或借用浏览器登录：")}</span>
                <select value={ytBrowser} onChange={(e) => setYtBrowser(e.target.value)} aria-label={t("浏览器")}>
                  {(IS_MAC ? ["chrome", "safari", "edge", "firefox", "brave"] : ["firefox", "chrome", "edge", "brave"]).map((b) => (
                    <option key={b} value={b}>{browserName(b)}</option>
                  ))}
                </select>
                <button type="button" className="btn ghost sm" onClick={() => void retryWithBrowser()}>{t("重试")}</button>
              </div>
            )}
            <button type="button" className="link-btn gen-more" onClick={() => useStore.getState().openSettings("network")}>{t("网络诊断")}</button>
          </GenCard>
        );
      }
      const msg = rawMsg ? tr(rawMsg) : "";
      const isKeyErr = /API Key|密钥|401|未配置|权限/i.test(msg);
      return (
        <>
          <GenCard icon={<CassetteArt mode="tangled" />} title={t("字幕没有生成成功")} note={t("可以换一个识别模型，或检查网络后再试。")}>
            {msg && (
              <Tooltip label={msg} side="top">
                <div className="asr-error-box">{plainError(msg)}</div>
              </Tooltip>
            )}
            <div className="asr-error-actions">
              {isKeyErr ? (
                <button className="btn primary asr-cta" onClick={() => useStore.getState().openSettings("asr")}>{t("检查识别设置")}</button>
              ) : (
                <button className="btn primary asr-cta" onClick={rerun}>{t("重新识别")}</button>
              )}
              <button type="button" className="asr-btn-switch" onClick={(e) => togglePicker(e.currentTarget, "error")}>
                <ArrowLeftRight size={14} />
                <span>{t("切换引擎")}</span>
              </button>
            </div>
          </GenCard>
          {picker && <AsrEnginePopover anchor={picker.anchor} models={models} settings={settings} onSelect={(v) => handleEngineChoice(v, picker.mode)} onClose={() => setPicker(null)} />}
        </>
      );
    }
    return (
      <>
        <AsrProgressView
          ep={ep}
          asr={asr}
          engineName={engineLabel}
          isCloud={!!cloud}
          isQwen={!cloud && settings.asrModel === "qwen3-asr"}
          isCurrent={current?.id === ep.id}
          onSeek={(sec) => current?.id === ep.id && player?.seek(sec)}
          onOpenSwitch={(btn) => togglePicker(btn, "switch")}
          onCancel={() => void stopRunning()}
        />
        {picker && <AsrEnginePopover anchor={picker.anchor} models={models} settings={settings} onSelect={(v) => handleEngineChoice(v, picker.mode)} onClose={() => setPicker(null)} />}
      </>
    );
  }
  const needsDownload = !cloud && model && !model.installed;
  const size = model ? sizeMb(model.sizeMb) : "";
  const badgeText = missingKey ? t("未配置密钥") : needsDownload ? size : null;
  const have = needsDownload ? (models.find((m) => m.installed && !m.from) ?? models.find((m) => m.installed)) : undefined;
  return (
    <>
      <GenCard
        icon={<WaveToTextArt />}
        title={official === "error" ? t("字幕暂未载入") : t("这集还没有字幕")}
        note={cloud
          ? t("用{name}生成，音频会上传到该服务，速度更快。生成后自动翻译成中文。", { name: t(cloud.name) })
          : t("用本机模型生成，音频只在这台电脑上处理。生成后自动翻译成中文。")}
      >
        {official === "error" && officialError && (
          <>
            <Tooltip label={tr(officialError)} side="top">
              <div className="asr-error-box">{t("节目自带的字幕没读到：{error}", { error: plainError(tr(officialError)) })}</div>
            </Tooltip>
            {isBotCheck(officialError) && (
              <button type="button" className="link-btn gen-alt" disabled={ytSignIn.waiting} onClick={() => void ytSignIn.start()}>
                {ytSignIn.waiting ? t("在弹出的窗口里登录…") : t("登录 YouTube 并重试")}
              </button>
            )}
          </>
        )}
        <button type="button" className="asr-engine-chip" aria-haspopup="menu" aria-expanded={picker?.mode === "pick"} onClick={(e) => togglePicker(e.currentTarget, "pick")}>
          <span className="asr-engine-chip-label">{t("识别引擎")}</span>
          <span className="asr-engine-chip-val">
            <span>{engineLabel}</span>
            {badgeText && <span className={missingKey ? "asr-engine-warn" : "asr-engine-size"}>{badgeText}</span>}
            <ChevronRight size={15} aria-hidden />
          </span>
        </button>
        <button className="btn primary asr-cta" onClick={generate} disabled={!model}>{missingKey ? t("先填写 API Key") : t("生成字幕")}</button>
        <button type="button" className="link-btn gen-alt" onClick={() => void runGetnote()}>{t("用 Get笔记 转写（云端）")}</button>
        {getnote.error && <p className="gen-warn"><span>{t("Get笔记 转写失败：{error}", { error: plainError(getnote.error) })}</span></p>}
        {have && (
          <button className="link-btn gen-alt" onClick={() => saveSettings({ asrEngine: "local", asrModel: have.id })}>
            {have.from ? t("改用{app}里已有的 {name}，不用下载", { app: tr(have.from), name: have.name }) : t("改用已下载的 {name}", { name: tr(have.name) })}
          </button>
        )}
        <NightNote />
        <button className="link-btn gen-more" onClick={() => void loadTranscript(ep)}>
          {official === "error" ? t("重新获取官方字幕") : t("重新检查官方 / 社区字幕")}
        </button>
      </GenCard>
      {picker && <AsrEnginePopover anchor={picker.anchor} models={models} settings={settings} onSelect={(v) => handleEngineChoice(v, picker.mode)} onClose={() => setPicker(null)} />}
    </>
  );
}

/** An error for reading: long addresses carry no meaning for the listener (the full text stays in the tooltip). */
const plainError = (m: string) => m.replace(/[：:]?\s*https?:\/\/\S+/g, "").trim() || m;

/** The centred card shown in the subtitle panel while an episode has no subtitles yet. */
function GenCard({ icon, title, note, children }: { icon: React.ReactNode; title: string; note?: string; children?: React.ReactNode }) {
  return (
    <div className="transcript">
      <div className="gen-wrap">
        <div className="gen-card">
          <span className="gen-art" aria-hidden>{icon}</span>
          <h3 className="gen-title">{title}</h3>
          <p className="gen-note">{note}</p>
          {children}
        </div>
      </div>
    </div>
  );
}
