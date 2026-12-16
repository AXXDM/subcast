import { ask } from "../lib/confirm";
import { useShallow } from "zustand/react/shallow";
import { TopBar } from "./Chrome";
import { Component, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { t, tk } from "../lib/i18n";
import { scheduleAutoSync } from "../lib/sync";
import { getCachedEpisode, rememberEpisodes, updateCachedProgress } from "../lib/cache";

class PanelBoundary extends Component<{ children: ReactNode }, { error: string | null }> {
  state = { error: null as string | null };
  static getDerivedStateFromError(e: Error) { return { error: e.message }; }
  render() {
    return this.state.error ? (
      <div className="panel-empty"><p className="lead">{t("这里出了点问题")}</p><p className="muted small">{this.state.error}</p>
        <button className="btn" onClick={() => this.setState({ error: null })}>{t("重试")}</button></div>
    ) : this.props.children;
  }
}
import { ArrowDownToLine, BookOpen, Captions, Check, ChevronDown, Copy, Download, FileDown, ListPlus, ListStart, Quote, ScrollText, ExternalLink, MessageCircle, MoreHorizontal, PanelRightClose, PanelRightOpen, Play, Plus, FolderOpen, Sparkles, Trash2, Youtube, Bookmark, Pause, Loader2 } from "lucide-react";
import { DoneCheck } from "./Illustrations";
import { Splitter } from "./Splitter";
import { DeepRead } from "./DeepRead";
import { SkeletonEpisode } from "./Skeleton";
import { PANEL, useLayout } from "../lib/layout";
import { openUrl } from "@tauri-apps/plugin-opener";
import { api, errorText, type Episode, type Segment } from "../lib/api";
import { date, duration, notesText } from "../lib/format";
import { sameFeed, showName } from "../lib/picks";
import { isZh, useZh, useZhParagraphs } from "../lib/zh";
import { autoTranslate, loadTranscript, useJobs } from "../lib/jobs";
import { providerFor, seekSoon, useStore } from "../store";
import { ArticlePanel, ChatPanel, SummaryPanel } from "./AiPanels";
import { ChapterPopover } from "./ChapterPopover";
import { QuotesPanel } from "./QuotesPanel";
import { Popover } from "./Popover";
import { Tooltip } from "./Tooltip";
import { summarizeSnip } from "../lib/ai";
import { generateAndSaveChapters, loadEpisodeChapters, useChapters } from "../lib/chapters";
import { exportEpisodeMarkdown } from "../lib/exportMd";
import { exportEpisodePdf } from "../lib/exportPdf";
import { addNote, useNotes } from "../lib/notes";
import { useQuotes } from "../lib/quotes";
import { episodePlatformLinks } from "../lib/sourceLinks";
import { Controls, playSoon, waiting } from "./Players";
import { ClipTimelineDrawer } from "./ClipTimelineDrawer";
import { VideoSlot } from "./VideoDock";
import { bytes, cancelDownload, downloadEpisode, isSaved, removeDownload, useOffline } from "../lib/offline";
import { showLinks } from "../lib/showLinks";
import { addNextInQueue, addToQueue, toggleFavorite, useLibrary } from "../lib/library";
import { markWatched, useEpisodeWatch } from "../lib/watched";
import { YtVideoStrip } from "./YtPromo";
import { SubtitleTune } from "./SubtitleTune";
import { pieceAt, pieces, segmentProgress, wrapCjkLines } from "../lib/pieces";
import { setSubLift } from "../lib/reading";
import { subtitleModeFor } from "../lib/settings";
import { isUntranslated } from "../lib/translationCheck";
import { activeIndex, TranscriptPanel } from "./TranscriptPanel";
import { recognizing, useCueTrack } from "../lib/cueTrack";
import { machineFor, usePlaceholders } from "../lib/machinePlaceholder";
import { LearnText, WordCard, useSubCard, useSubtitleMarks, type LearnMarks } from "./Learn";
import { burstFavorite, reducedMotion } from "../lib/motion";

type Tab = "transcript" | "deep" | "summary" | "quotes" | "chat";
const TAB_NAMES: Record<Tab, string> = { transcript: tk("字幕"), deep: tk("精读"), summary: tk("AI 导读"), quotes: tk("金句"), chat: tk("AI 问答") };

/** Which piece (sentence-sized) of a block is being spoken, assuming speech is spread evenly over it. */
function pieceIndex(ps: string[], progress: number): number {
  const total = ps.reduce((n, p) => n + p.length, 0) || 1;
  let acc = 0;
  for (let k = 0; k < ps.length; k++) { acc += ps[k].length; if (acc / total >= progress) return k; }
  return ps.length - 1;
}

const KARAOKE_RE = /([A-Za-z0-9]+(?:['’.-][A-Za-z0-9]+)*|[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]|\s+|.)/g;
interface KaraokeToken { text: string; start: number; end: number }

/** Splits a subtitle line into timed tokens preserving every character and weighted by natural speech duration. */
function tokenizeKaraoke(text: string): KaraokeToken[] {
  const parts = text.match(KARAOKE_RE);
  if (!parts?.length) return [];
  const weights = parts.map((p) => {
    if (/^\s+$/.test(p)) return 0.1;
    if (/^[A-Za-z0-9]/.test(p)) return Math.max(1.0, p.length * 0.48);
    if (/^[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]$/.test(p)) return 1.0;
    return 0.25;
  });
  const total = weights.reduce((a, b) => a + b, 0) || 1;
  let acc = 0;
  return parts.map((p, idx) => {
    const start = acc / total;
    acc += weights[idx];
    return { text: p, start, end: acc / total };
  });
}

function KaraokeText({ text }: { text: string }) {
  if (reducedMotion()) return <>{text}</>;
  const tokens = tokenizeKaraoke(text);
  return (
    <>
      {tokens.map((tok, idx) => (
        <span key={idx} className="k-tok" data-ks={tok.start} data-ke={tok.end}>
          {tok.text}
        </span>
      ))}
    </>
  );
}

/** Audio episodes: the sentence being spoken, and the next one already there, faded, so reading runs ahead of
 *  the voice. Both are sentence pieces, not whole blocks, so it stays two short lines (four when bilingual). */
function AudioSubtitles({ ep }: { ep: Episode }) {
  const track = useCueTrack(ep.id);
  const items = track?.items;
  const machine = usePlaceholders((s) => s[ep.id]);
  const mode = useStore((s) => subtitleModeFor(s.settings, ep));
  const origFirst = useStore((s) => s.settings.subtitleOrder === "orig-first");
  // Something only this audio has (an ad, most likely): say so instead of holding a line that isn't being said.
  const gapLeft = useStore((s) => (s.current?.id === ep.id && s.gapEnd && s.rawTime != null ? Math.ceil(s.gapEnd - s.rawTime) : 0));
  const segs = track?.segs;
  const livePos = useStore(useShallow((s) => {
    const t = s.current?.id === ep.id ? s.time : ep.progress;
    // Playback has caught up with the transcription (or landed inside an unreturned cloud chunk gap).
    const idx = segs?.length ? activeIndex(segs, t) : -1;
    const activeSeg = idx >= 0 ? segs?.[idx] : undefined;
    const onLine = !!activeSeg && t >= activeSeg.start - 1.5 && t <= activeSeg.end + 1.5;
    const wait = recognizing(track, t) && !onLine;
    if (!segs?.length || wait) return { i: -1, k: 0, wait };
    const i = Math.max(0, idx);
    const seg = segs[i];
    if (!seg) return { i: -1, k: 0, wait };
    const progress = segmentProgress(seg, t);
    const cjk = /[一-鿿]/.test(seg.text);
    const origPs = pieces(seg.text, cjk);
    return { i, k: pieceIndex(origPs, progress), wait };
  }));
  const marks = useSubtitleMarks(ep.id);
  const { card, pick, close } = useSubCard(ep.id);
  // While a word card is open the lines hold still, so the word stays under it.
  const held = useRef(livePos);
  if (!card) held.current = livePos;
  const pos = held.current;
  const karaokeRef = useRef<HTMLParagraphElement>(null);
  const activeSeg = segs?.[pos.i];
  const segStart = activeSeg?.start ?? 0;
  const segEnd = activeSeg?.end ?? 0;
  const segOrigText = activeSeg?.text ?? "";
  const segWords = activeSeg?.words;
  const segZhRaw = pos.i >= 0 ? items?.[pos.i] ?? machineFor(machine, segOrigText) : undefined;
  const isPlayingHere = useStore((s) => s.current?.id === ep.id && s.playing);

  useLayoutEffect(() => {
    const container = karaokeRef.current;
    if (!container || reducedMotion()) return;
    const spans = Array.from(container.querySelectorAll<HTMLElement>(".k-tok")).map((el) => ({
      el,
      ks: Number(el.dataset.ks ?? 0),
      ke: Number(el.dataset.ke ?? 1),
      lastOp: "",
    }));
    if (!spans.length || !segOrigText || pos.i < 0) return;

    const cjk = /[\u4e00-\u9fff]/.test(segOrigText);
    const ps = pieces(segOrigText, cjk);
    const totalLen = ps.reduce((acc, p) => acc + p.length, 0) || 1;
    let accLen = 0;
    for (let j = 0; j < pos.k; j++) accLen += ps[j]?.length ?? 0;
    const pStart = accLen / totalLen;
    const pLen = Math.max(0.05, (ps[pos.k]?.length ?? 1) / totalLen);
    const timedSeg = { start: segStart, end: segEnd, words: segWords };
    const feather = 0.065;
    let anchorStoreTime = useStore.getState().time;
    let anchorPerf = performance.now();

    const paint = () => {
      const st = useStore.getState();
      if (st.current?.id !== ep.id) {
        for (const s of spans) {
          if (s.lastOp !== "1.00") { s.el.style.opacity = "1"; s.lastOp = "1.00"; }
        }
        return;
      }
      const nowPerf = performance.now();
      if (Math.abs(st.time - anchorStoreTime) > 1e-4) {
        anchorStoreTime = st.time;
        anchorPerf = nowPerf;
      }
      const rate = st.settings.playbackRate ?? 1;
      const estTime = isPlayingHere
        ? anchorStoreTime + Math.min(0.35, Math.max(0, ((nowPerf - anchorPerf) / 1000) * rate))
        : st.time;
      const overall = segmentProgress(timedSeg, estTime);
      const frac = Math.min(1, Math.max(0, (overall - pStart) / pLen));

      if (!isPlayingHere && frac <= 0.02) {
        for (const s of spans) {
          if (s.lastOp !== "1.00") { s.el.style.opacity = "1"; s.lastOp = "1.00"; }
        }
        return;
      }

      for (const s of spans) {
        const width = Math.max(s.ke - s.ks, feather);
        const p = Math.min(1, Math.max(0, (frac - s.ks) / width));
        const op = (0.3 + 0.7 * p).toFixed(2);
        if (s.lastOp !== op) {
          s.el.style.opacity = op;
          s.lastOp = op;
        }
      }
    };
    paint();
    if (!isPlayingHere) return;
    let raf = 0;
    const loop = () => {
      paint();
      raf = window.requestAnimationFrame(loop);
    };
    raf = window.requestAnimationFrame(loop);
    return () => window.cancelAnimationFrame(raf);
  }, [ep.id, pos.i, pos.k, segStart, segEnd, segOrigText, segWords, segZhRaw, isPlayingHere, mode, origFirst, !!marks]);

  if (!track || mode === "off") return null;
  if (gapLeft > 0) return (
    <div className="asub asub-gap" aria-live="off">
      <p>{t("这一段只在你的音频里，多半是广告，{n} 秒后回到正文", { n: gapLeft })}</p>
      <button className="btn ghost sm" onClick={() => { const s = useStore.getState(); if (s.gapEnd) s.player?.seekRaw?.(s.gapEnd); }}>{t("跳过")}</button>
    </div>
  );
  if (pos.wait) return (
    <div className="asub" aria-live="off">
      <div className="asub-line now single"><p className="sub-orig sub-wait">{t("识别中…")}</p></div>
    </div>
  );
  if (!segs?.length || pos.i < 0) return null;
  const { i, k } = pos;
  const seg = segs[i];
  if (!seg) return null;
  const cjk = (x: string) => /[\u4e00-\u9fff]/.test(x);
  const origPs = pieces(seg.text, cjk(seg.text));
  // A line without its translation yet shows the machine placeholder, greyed, until the model's arrives.
  const zhOf = (s: Segment, raw: string | null | undefined) => raw && !isUntranslated(s.text, raw) ? raw : track.wantsZh ? machineFor(machine, s.text) : undefined;
  const zhRaw = items?.[i];
  const zh = zhOf(seg, zhRaw);
  const machineNow = !!zh && zh !== zhRaw;
  const zhPs = zh ? pieces(zh, true) : [];
  // The translation has its own pieces; the matching one is at the same share of the block.
  const kz = zhPs.length ? Math.min(zhPs.length - 1, Math.floor((k / origPs.length) * zhPs.length + 1e-9)) : 0;
  const nextSeg = segs[i + 1];
  const nextZhRaw = items?.[i + 1];
  const nextZh = nextSeg ? zhOf(nextSeg, nextZhRaw) : undefined;
  const machineNext = !!nextZh && nextZh !== nextZhRaw;
  const nowLine = { orig: origPs[k], zh: zhPs.length ? (zhPs.length === origPs.length ? zhPs[k] : zhPs[kz]) : undefined, machine: machineNow };
  const nextLine = k + 1 < origPs.length
    ? { orig: origPs[k + 1], zh: zhPs.length ? (zhPs.length === origPs.length ? zhPs[k + 1] : kz + 1 < zhPs.length ? zhPs[kz + 1] : undefined) : undefined, machine: machineNow }
    : nextSeg ? { orig: pieces(nextSeg.text, cjk(nextSeg.text))[0], zh: nextZh ? pieces(nextZh, true)[0] : undefined, machine: machineNext } : null;
  const line = (l: { orig: string; zh?: string; machine: boolean }, role: "now" | "next", key: string, at: number) => {
    const showZh = !!(l.zh && mode !== "original");
    const showOrig = mode !== "translation" || !l.zh;
    const karaokeOnZh = role === "now" && showZh && (!origFirst || !showOrig || !!marks);
    const karaokeOnOrig = role === "now" && showOrig && !karaokeOnZh && !marks;
    const zhEl = showZh ? (
      <p key="zh" className={`sub-zh${l.machine ? " machine" : ""}`} ref={karaokeOnZh ? karaokeRef : undefined}>
        {karaokeOnZh ? <KaraokeText text={l.zh!} /> : l.zh}
      </p>
    ) : null;
    const origEl = showOrig ? (
      <p key="orig" className="sub-orig" ref={karaokeOnOrig ? karaokeRef : undefined}>
        {karaokeOnOrig ? <KaraokeText text={l.orig} /> : <SubText text={l.orig} marks={marks} />}
      </p>
    ) : null;
    const single = !!zhEl !== !!origEl;
    return (
      <div key={key} className={`asub-line ${role}${single ? " single" : ""}`} aria-hidden={role === "next"} data-i={at}>
        {origFirst ? [origEl, zhEl] : [zhEl, origEl]}
      </div>
    );
  };
  const onClick = (e: React.MouseEvent) => {
    const el = marks && (e.target as HTMLElement).closest<HTMLElement>(".lw");
    const at = Number(el?.closest<HTMLElement>("[data-i]")?.dataset.i);
    if (!el || !segs[at]) return;
    e.stopPropagation();
    pick(el, segs[at], items?.[at]);
  };
  return (
    <div className={`asub${marks ? " sub-learn" : ""}${isPlayingHere ? " is-playing" : ""}`} aria-live="off" onClick={onClick}>
      {line(nowLine, "now", `${i}-${k}`, i)}
      {nextLine && line(nextLine, "next", `${i}-${k}-n`, k + 1 < origPs.length ? i : i + 1)}
      {card && <WordCard target={card} ep={ep} onClose={close} />}
    </div>
  );
}

/** A subtitle line with its English words clickable when the learning mode is on, plain text otherwise. */
function SubText({ text, marks }: { text: string; marks: LearnMarks | null }) {
  return marks ? <LearnText text={text} marks={marks} /> : <>{text}</>;
}

function SubtitleOverlay({ ep }: { ep: Episode }) {
  // While it transcribes, the live lines show (and "识别中" when playback has caught up).
  const has = useCueTrack(ep.id) != null;
  if (!has) return null;
  return <><SubtitleLine ep={ep} /><SubtitleTune ep={ep} video /></>;
}

/** The line being spoken, over the video. Dragging it moves the subtitles up or down (kept for every video); a
 *  click without moving plays or pauses like the rest of the picture. */
function SubtitleLine({ ep }: { ep: Episode }) {
  const track = useCueTrack(ep.id);
  const items = track?.items;
  const machine = usePlaceholders((s) => s[ep.id]);
  const mode = useStore((s) => subtitleModeFor(s.settings, ep));
  const origFirst = useStore((s) => s.settings.subtitleOrder === "orig-first");
  const drag = useRef<{ y: number; lift: number; h: number; moved: boolean; word: HTMLElement | null; hadCard: boolean } | null>(null);
  const marks = useSubtitleMarks(ep.id);
  const { card, pick, close, busy } = useSubCard(ep.id);
  /** The word last clicked and when, so the second click of a double-click doesn't close its card again. */
  const lastWord = useRef<{ el: HTMLElement; at: number } | null>(null);
  const [dragging, setDragging] = useState(false);
  // A click plays or pauses a moment later, so a double-click (back to the usual place) doesn't do both.
  const click = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(click.current), []);
  // Only the piece being shown is subscribed to, so the overlay re-renders when the words change, not every tick.
  const segs = track?.segs;
  const liveCue = useStore(useShallow((s) => {
    const t = s.current?.id === ep.id ? s.time : ep.progress;
    const none = { i: -1, orig: "", zh: "", machine: false, wait: recognizing(track, t) };
    if (!segs?.length) return none;
    const i = activeIndex(segs, t);
    const seg = segs[i];
    if (!seg || t > seg.end + 1.5) return none;
    const progress = segmentProgress(seg, t);
    const cjk = /[一-鿿]/.test(seg.text);
    const zhRaw = items?.[i];
    const validZh = zhRaw && !isUntranslated(seg.text, zhRaw) ? zhRaw : "";
    // No translation yet: the machine placeholder, greyed, until the model's arrives.
    const placeholder = validZh || !track?.wantsZh ? "" : machineFor(machine, seg.text) ?? "";
    const zh = validZh || placeholder;
    return {
      i,
      orig: pieceAt(seg.text, cjk, progress),
      zh: zh ? pieceAt(zh, true, progress) : "",
      machine: !validZh && !!placeholder,
      wait: false,
    };
  }));
  // While a word card is open the line holds still, so the word stays under it.
  const held = useRef(liveCue);
  if (!card) held.current = liveCue;
  const cue = held.current;
  if (mode === "off") return null;
  if (cue.i < 0) {
    return cue.wait ? (
      <div className="subtitle-overlay">
        <div className="sub-box"><p className="sub-orig sub-wait">{t("识别中…")}</p></div>
      </div>
    ) : null;
  }
  const down = (e: React.PointerEvent<HTMLDivElement>) => {
    const video = e.currentTarget.closest<HTMLElement>(".video");
    if (e.button !== 0 || !video) return;
    // Pointer capture retargets the release to the box, so the word under the press is noted now.
    const word = marks ? (e.target as HTMLElement).closest<HTMLElement>(".lw") : null;
    e.currentTarget.setPointerCapture(e.pointerId);
    drag.current = { y: e.clientY, lift: useStore.getState().settings.subtitleLift ?? 0, h: video.clientHeight || 1, moved: false, word, hadCard: busy() };
  };
  const move = (e: React.PointerEvent) => {
    const d = drag.current;
    if (!d) return;
    const dy = d.y - e.clientY;
    if (!d.moved && Math.abs(dy) < 4) return;
    if (!d.moved) { d.moved = true; setDragging(true); }
    setSubLift(d.lift + (dy / d.h) * 100);
  };
  const up = () => {
    const d = drag.current;
    drag.current = null;
    setDragging(false);
    if (!d || d.moved) return;
    window.clearTimeout(click.current);
    const seg = segs?.[cue.i];
    if (d.word && seg) {
      // A click on a word opens its card instead of playing or pausing.
      const last = lastWord.current;
      lastWord.current = { el: d.word, at: performance.now() };
      if (last?.el === d.word && performance.now() - last.at < 350) return;
      pick(d.word, seg, items?.[cue.i]);
      return;
    }
    // A click that closed the card is just that; the card resumes playback itself.
    if (d.hadCard) return;
    click.current = window.setTimeout(() => useStore.getState().player?.toggle(), 260);
  };
  const zhWrap = cue.zh && mode !== "original" ? wrapCjkLines(cue.zh) : null;
  const zhEl = zhWrap && zhWrap.lines.length ? (
    <p key="zh" className={`sub-zh${cue.machine ? " machine" : ""}${zhWrap.compact ? " compact" : ""}`}>
      {zhWrap.lines.length > 1 ? zhWrap.lines.map((l, idx) => <span key={idx}>{idx > 0 && <br />}{l}</span>) : zhWrap.lines[0]}
    </p>
  ) : null;
  const origEl = (mode !== "translation" || !cue.zh) ? <p key="orig" className="sub-orig"><SubText text={cue.orig} marks={marks} /></p> : null;
  return (
    <div className="subtitle-overlay">
      <div className={`sub-box ${dragging ? "dragging" : ""}${marks ? " sub-learn" : ""}`} onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={up} onDoubleClick={(e) => { e.stopPropagation(); window.clearTimeout(click.current); if (!(e.target as HTMLElement).closest(".lw")) setSubLift(0); }}>
        {origFirst ? [origEl, zhEl] : [zhEl, origEl]}
      </div>
      {card && <WordCard target={card} ep={ep} onClose={close} className="over-video" />}
    </div>
  );
}

/** Cover artwork play/pause trigger, isolated so `playing` changes do not re-render the episode body. */
function CoverPlay({ ep, isCurrent, onToggle }: { ep: Episode; isCurrent: boolean; onToggle: () => void }) {
  const playing = useStore((s) => isCurrent && s.playing);
  return (
    <button
      type="button"
      className={`cover-play ${playing ? "is-playing" : ""}`}
      onClick={onToggle}
      aria-label={playing ? t("暂停（空格）") : t("播放（空格）")}
    >
      {ep.cover ? <img src={ep.cover} alt="" /> : <span className="cover-fallback" />}
      <span className={`cover-play-btn ${playing ? "playing" : ""}`}>
        {playing ? <Pause size={30} fill="currentColor" /> : <Play size={30} fill="currentColor" />}
      </span>
    </button>
  );
}

/** Feed for this episode: the subscribed show, a channel opened before subscribing, or the channel behind a pasted video. */
async function subscriptionInput(ep: Episode): Promise<string | null> {
  if (ep.showId !== "single") {
    const live = useStore.getState().shows.find((s) => s.id === ep.showId);
    if (live?.feedUrl) return live.feedUrl;
    const raw = await api.getBlob(ep.showId, "show-json");
    if (raw) {
      try {
        const feed = (JSON.parse(raw) as { feedUrl?: string }).feedUrl;
        if (feed) return feed;
      } catch { /* not a show */ }
    }
  }
  if (ep.videoId) return api.youtubeChannelFeed(ep.videoId);
  return null;
}

/** Subscription state and actions for an episode's show (used by inline subscribe pill and overflow menu). */
function useShowSubscription(ep: Episode) {
  const [input, setInput] = useState<string | null>(null);
  const show = useStore((s) => s.shows.find((x) => x.id === ep.showId || (input && (
    sameFeed(x.feedUrl, input) ||
    (input.startsWith("https://www.youtube.com/feeds/videos.xml?playlist_id=UULF") &&
      x.feedUrl === input.replace("playlist_id=UULF", "channel_id=UC"))
  ))));
  const reloadShows = useStore((s) => s.reloadShows);
  const notify = useStore((s) => s.notify);
  const [busy, setBusy] = useState(false);
  const canSub = ep.showId !== "single" || !!ep.videoId;
  const subscribed = !!show;

  useEffect(() => {
    if (!canSub || show || input) return;
    let active = true;
    void subscriptionInput(ep).then((feed) => { if (active) setInput(feed); }).catch(() => {});
    return () => { active = false; };
  }, [canSub, ep, show, input]);

  const subscribe = async () => {
    setBusy(true);
    try {
      const feed = input ?? await subscriptionInput(ep);
      if (!feed) { notify(t("找不到这个节目的订阅源")); return; }
      const r = await api.addSubscription(feed);
      if (!r.show) { notify(t("找不到这个节目的订阅源")); return; }
      setInput(r.show.feedUrl);
      await reloadShows();
      scheduleAutoSync();
      notify(t("已订阅「{name}」", { name: showName(r.show.title) }));
      if (ep.showId === "single") {
        void useStore.getState().reloadSingles();
        const stillThere = await api.getEpisode(ep.id).catch(() => null);
        if (!stillThere) {
          const list = await api.listEpisodes(r.show.id, 300).catch(() => [] as Episode[]);
          const merged = list.find((x) => (ep.videoId && x.videoId === ep.videoId) || (ep.guid && x.guid === ep.guid));
          if (merged) {
            const st = useStore.getState();
            if (st.current?.id === ep.id) st.set({ current: { ...merged, progress: st.time || merged.progress } });
            st.go({ kind: "episode", id: merged.id });
          }
        }
      }
    } catch (e) { notify(errorText(e)); }
    finally { setBusy(false); }
  };
  const unsubscribe = async () => {
    if (!show) return;
    const label = showName(show.title);
    setBusy(true);
    try {
      if (!(await ask({ title: t("取消订阅「{name}」？", { name: label }), message: t("已生成的字幕、精读和收听进度会保留。"), ok: t("取消订阅"), danger: true }))) return;
      await api.removeShow(show.id, ep.id);
      setInput(show.feedUrl);
      await reloadShows();
      scheduleAutoSync();
      notify(t("已取消订阅「{name}」", { name: label }));
    } catch (e) { notify(errorText(e)); }
    finally { setBusy(false); }
  };
  return { canSub, subscribed, busy, input, subscribe, unsubscribe };
}

/** Overflow menu on the episode header so secondary actions never crowd the title. */
function EpisodeMoreMenu({ ep, isCurrent, watched, sub, onExportMd, onExportPdf, onGenerateChapters, hasAiContext, chaptersBusy, onSnip, snipBusy, hasTranscript }: {
  ep: Episode;
  isCurrent: boolean;
  watched: boolean;
  sub: ReturnType<typeof useShowSubscription>;
  onExportMd: (mode: "save" | "copy") => void;
  onExportPdf: () => void;
  onGenerateChapters: () => void;
  hasAiContext: boolean;
  chaptersBusy: boolean;
  onSnip: () => void;
  snipBusy: boolean;
  hasTranscript: boolean;
}) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const epShow = useStore((s) => s.shows.find((x) => x.id === ep.showId));
  const s = Math.floor(isCurrent ? useStore.getState().time : ep.progress ?? 0);
  const platformLinks = episodePlatformLinks(ep, epShow, s);
  return (
    <div className="menu-wrap" ref={box}>
      <Tooltip label={t("更多")} disabled={open}>
        <button type="button" className="round-btn" aria-haspopup="menu" aria-expanded={open} aria-label={t("更多")} onClick={() => setOpen((v) => !v)}>
          <MoreHorizontal size={15} />
        </button>
      </Tooltip>
      <Popover
        open={open}
        onClose={() => setOpen(false)}
        anchorRef={box}
        align="right"
        side="bottom"
        gap={6}
        className="menu right"
        role="menu"
      >
        {(ep.audioUrl || ep.videoId) && (
            <>
              <button role="menuitem" onClick={() => { setOpen(false); addNextInQueue(ep); }}>
                <ListStart size={14} /> {t("下一首播放")}
              </button>
              <button role="menuitem" onClick={() => { setOpen(false); addToQueue(ep); }}>
                <ListPlus size={14} /> {t("加入播放列表")}
              </button>
            </>
          )}
          {hasTranscript && (
            <button role="menuitem" disabled={snipBusy} onClick={() => { setOpen(false); onSnip(); }}>
              {snipBusy ? <Loader2 size={14} className="spin" /> : <Quote size={14} />}
              <span>{t("抓当前金句")}</span>
              <span className="menu-kbd">S</span>
            </button>
          )}
          <button role="menuitem" onClick={() => { setOpen(false); void markWatched(ep, !watched); }}>
            <Check size={14} strokeWidth={watched ? 2.6 : 2} /> {watched ? t("标为未看") : t("标为已看")}
          </button>
          <button role="menuitem" onClick={() => { setOpen(false); onExportMd("save"); }}>
            <Download size={14} /> {t("导出 Markdown 笔记…")}
          </button>
          <button role="menuitem" onClick={() => { setOpen(false); onExportPdf(); }}>
            <FileDown size={14} /> {t("导出 PDF 笔记…")}
          </button>
          <button role="menuitem" onClick={() => { setOpen(false); onExportMd("copy"); }}>
            <Copy size={14} /> {t("复制 Markdown")}
          </button>
          {hasAiContext && (
            <button role="menuitem" disabled={chaptersBusy} onClick={() => { setOpen(false); onGenerateChapters(); }}>
              {chaptersBusy ? <Loader2 size={14} className="spin" /> : <Sparkles size={14} />} {t("AI 划分章节")}
            </button>
          )}
          {sub.canSub && (
            <button role="menuitem" disabled={sub.busy} className={sub.subscribed ? "danger" : undefined} onClick={() => { setOpen(false); void (sub.subscribed ? sub.unsubscribe() : sub.subscribe()); }}>
              {sub.busy ? <Loader2 size={14} className="spin" /> : sub.subscribed ? <Check size={14} /> : <Plus size={14} />}
              {sub.subscribed ? t("取消订阅") : t("订阅这个节目")}
            </button>
          )}
          {platformLinks.map((lnk) => (
            <button key={lnk.kind + lnk.url} role="menuitem" onClick={() => { setOpen(false); void openUrl(lnk.url); }}>
              {lnk.kind === "youtube" ? <Youtube size={14} /> : <ExternalLink size={14} />}
              {lnk.label}
            </button>
          ))}
      </Popover>
    </div>
  );
}

function offlineAudioOnly(e: Episode): boolean {
  const savedPath = useOffline.getState().saved[e.id]?.path ?? "";
  return !!e.videoId && !navigator.onLine && isSaved(e.id) && !/\.(mp4|m4v|mov|webm)$/i.test(savedPath);
}

export function EpisodeView({ id }: { id: string }) {
  const { load } = useStore(useShallow((s) => ({ load: s.load })));
  const [ep, setEp] = useState<Episode | null>(() => getCachedEpisode(id) ?? null);
  const [tab, setTab] = useState<Tab>("transcript");
  const [startAudio, setStartAudio] = useState(() => {
    const c = getCachedEpisode(id);
    return c ? offlineAudioOnly(c) : false;
  });
  const [loadErr, setLoadErr] = useState<string | null>(null);
  const [retryNonce, setRetryNonce] = useState(0);

  useEffect(() => {
    let live = true;
    setLoadErr(null);
    api.getEpisode(id).then((e) => {
      if (!live) return;
      if (!e) {
        if (!getCachedEpisode(id)) setLoadErr(t("这里出了点问题"));
        return;
      }
      rememberEpisodes([e]);
      // Offline with the audio saved: a YouTube episode starts in audio mode instead of a player that cannot load.
      // A saved video (mp4) still plays as video offline; only a saved audio track needs audio mode.
      const offline = offlineAudioOnly(e);
      setStartAudio(offline);
      setEp(e);
      if (e.deep) setTab((t) => (t === "transcript" ? "deep" : t));
      void loadTranscript(e);
      // Opening an episode loads it into the player, unless something else is playing.
      const s = useStore.getState();
      if (s.current?.id !== e.id && !s.playing) load(offline ? { ...e, videoId: undefined } : e);
      // 乔木精读 episodes learn their audio address from their page in the background without blocking first render.
      if (e.transcriptType === "qiaomu" && !e.audioUrl) {
        void api.qiaomuDetail(e.id).then(async () => {
          if (!live) return;
          const fresh = await api.getEpisode(id).catch(() => null);
          if (!live || !fresh) return;
          rememberEpisodes([fresh]);
          setEp(fresh);
          const st = useStore.getState();
          if (st.current?.id === fresh.id && !st.current.audioUrl && fresh.audioUrl) {
            st.set({
              current: { ...st.current, audioUrl: fresh.audioUrl, duration: fresh.duration ?? st.current.duration },
              ...(st.length ? {} : fresh.duration ? { length: fresh.duration } : {}),
            });
          }
        }).catch(() => { /* plays video, or shows the error later */ });
      }
    }).catch((err) => {
      if (live && !getCachedEpisode(id)) setLoadErr(errorText(err));
    });
    return () => {
      live = false;
      const s = useStore.getState();
      if (s.current?.id === id) updateCachedProgress(id, s.time);
    };
  }, [id, retryNonce]);

  if (!ep && loadErr) {
    return (
      <div className="episode">
        <div className="ep-body">
          <div className="ep-leftcol">
            <TopBar />
            <div className="panel-empty">
              <p className="lead">{t("这里出了点问题")}</p>
              <p className="muted small">{loadErr}</p>
              <button className="btn" onClick={() => setRetryNonce((n) => n + 1)}>{t("重试")}</button>
            </div>
          </div>
        </div>
      </div>
    );
  }
  if (!ep) return <SkeletonEpisode />;
  return <EpisodeBody ep={ep} tab={tab} setTab={setTab} startAudio={startAudio} />;
}

/** Chapter times in show notes ("00:00 开场", "1:02:30") become buttons that seek; links open in the browser. */
function withStamps(text: string, seek: (s: number) => void): ReactNode[] {
  return text.split(/(https?:\/\/[^\s<>"'）)】]+|\b(?:\d{1,2}:)?\d{1,2}:\d{2}\b)/g).map((part, i) => {
    if (i % 2 === 0) return part;
    if (/^https?:/.test(part)) return <a key={i} href={part} className="notes-link" onClick={(e) => { e.preventDefault(); e.stopPropagation(); void openUrl(part); }}>{part.replace(/^https?:\/\/(www\.)?/, "").slice(0, 60)}</a>;
    const sec = part.split(":").map(Number).reduce((a, b) => a * 60 + b, 0);
    return <button key={i} type="button" className="stamp" title={t("跳到这里播放")} onClick={(e) => { e.stopPropagation(); seek(sec); }}>{part}</button>;
  });
}

function Notes({ ep, text, defaultOpen = false }: { ep: Episode; text: string; defaultOpen?: boolean }) {
  const [open, setOpen] = useState(defaultOpen);
  const [orig, setOrig] = useState(false);
  const zhAlready = isZh(text);
  // Translated with Google in the background as soon as the page opens, so it is ready before the card is.
  const google = useZhParagraphs(text, !zhAlready);
  const [model, setModel] = useState<{ paras: string[]; by: string; src?: string } | null>(null);
  const paras = text.split(/\n{2,}/).map((p) => p.trim()).filter(Boolean);
  const srcKey = `${text.length}:${text.slice(0, 40)}`;
  const seek = (sec: number) => {
    const s = useStore.getState();
    if (s.current?.id === ep.id) s.player?.seek(sec);
    else { s.load({ ...ep, progress: sec }); seekSoon(sec); }
  };

  useEffect(() => {
    setModel(null);
    api.getBlob(ep.id, "notes-zh").then((raw) => { if (raw) try { const m = JSON.parse(raw); if (!m.src || m.src === srcKey) setModel(m); } catch { /* ignore */ } });
  }, [ep.id, srcKey]);

  const zh = model?.paras.length ? model.paras : google;
  const shown = zhAlready || orig || !zh ? paras : zh;
  return (
    <div className={`notes ${open ? "open" : ""}`}>
      <div className="notes-head" role="button" tabIndex={0} onClick={() => setOpen(!open)} onKeyDown={(e) => e.key === "Enter" && setOpen(!open)}>
        <span>{t("本集简介")}</span>
        {open && zh && !zhAlready && <span className="notes-by">{model?.paras.length ? t("{name} 翻译", { name: t(model.by) }) : t("谷歌翻译")}</span>}
        {open && zh && !zhAlready && <button className="link-btn" onClick={(e) => { e.stopPropagation(); setOrig(!orig); }}>{orig ? t("看中文") : t("原文")}</button>}
        <ChevronDown size={14} className={open ? "flip" : ""} />
      </div>
      {open && (
        <div className="notes-body">
          {!zh && !orig && !zhAlready && <p className="muted small">{t("正在翻译…")}</p>}
          {shown.map((p, i) => <p key={i}>{withStamps(p, seek)}</p>)}
        </div>
      )}
    </div>
  );
}
/** Save for offline listening; shows progress while saving and the saved state after. */
function DownloadButton({ ep }: { ep: Episode }) {
  const [menu, setMenu] = useState(false);
  const menuBox = useRef<HTMLDivElement>(null);
  const notify = useStore((s) => s.notify);
  const go = useStore((s) => s.go);
  const saved = useOffline((s) => s.saved[ep.id]);
  const progress = useOffline((s) => s.active[ep.id]);
  if (!ep.audioUrl && !ep.videoId) return null;
  if (progress !== undefined) {
    const r = 7, c = 2 * Math.PI * r;
    return (
      <Tooltip label={progress == null ? t("正在下载，点一下取消") : t("已下载 {pct}%，点一下取消", { pct: Math.round(progress * 100) })}>
        <button className="round-btn dl-busy" aria-label={progress == null ? t("正在下载，点一下取消") : t("已下载 {pct}%，点一下取消", { pct: Math.round(progress * 100) })} onClick={() => cancelDownload(ep.id)}>
          <svg viewBox="0 0 20 20" width="18" height="18" className={progress == null ? "dl-ring spin" : "dl-ring"} aria-hidden>
            <circle cx="10" cy="10" r={r} className="dl-track" />
            <circle cx="10" cy="10" r={r} className="dl-fill" strokeDasharray={c} strokeDashoffset={c * (1 - (progress ?? 0.25))} />
          </svg>
        </button>
      </Tooltip>
    );
  }
  if (saved) {
    // A download that just finished draws its tick once; older saves show it already drawn.
    const fresh = Date.now() - saved.savedAt < 5000;
    const close = () => setMenu(false);
    return (
      <div className="menu-wrap" ref={menuBox}>
        <Tooltip label={t("已下载 · {size}", { size: bytes(saved.bytes) })} disabled={menu}>
          <button className="round-btn dl-done" aria-label={t("已下载 · {size}", { size: bytes(saved.bytes) })} aria-haspopup="menu" aria-expanded={menu} onClick={() => setMenu(!menu)}><DoneCheck fresh={fresh} /></button>
        </Tooltip>
        <Popover
          open={menu}
          onClose={close}
          anchorRef={menuBox}
          align="right"
          side="bottom"
          gap={6}
          className="menu right"
          role="menu"
        >
          <p className="menu-note">{t("已下载 · {size}", { size: bytes(saved.bytes) })}</p>
          <button role="menuitem" onClick={() => { close(); void api.revealDownload(ep.id).catch((e) => notify(errorText(e))); }}><FolderOpen size={14} /> {t("在文件夹中显示")}</button>
          {ep.videoId && !/\.(mp4|m4v|mov|webm)$/i.test(saved.path) && (
            <button role="menuitem" onClick={() => { close(); void removeDownload(ep.id).then(() => downloadEpisode(ep)); }}><ArrowDownToLine size={14} /> {t("改为下载视频")}</button>
          )}
          <button role="menuitem" onClick={() => { close(); go({ kind: "downloads" }); }}><ArrowDownToLine size={14} /> {t("管理全部下载")}</button>
          <button role="menuitem" className="danger" onClick={() => { close(); void ask({ title: ep.videoId ? t("删除这一集已下载的文件？") : t("删除这一集已下载的音频？"), message: t("之后在线播放，字幕和进度都会保留。"), ok: t("删除"), danger: true }).then((yes) => { if (yes) void removeDownload(ep.id); }); }}><Trash2 size={14} /> {t("删除下载")}</button>
        </Popover>
      </div>
    );
  }
  const dlLabel = ep.audioUrl ? t("下载，离线也能听") : t("下载视频，打开就播，离线也能看");
  return (
    <Tooltip label={dlLabel}>
      <button className="round-btn" aria-label={dlLabel} onClick={() => void downloadEpisode(ep)}><ArrowDownToLine size={15} /></button>
    </Tooltip>
  );
}

function EpisodeBody({ ep, tab, setTab, startAudio }: { ep: Episode; tab: Tab; setTab: (t: Tab) => void; startAudio: boolean }) {
  // Feeds sometimes mark a deep-read that isn't there: then the tab goes away.
  const [noDeep, setNoDeep] = useState<string | null>(null);
  const { current, load, otherPlaying } = useStore(useShallow((s) => ({ current: s.current, load: s.load, otherPlaying: !!s.current && s.current.id !== ep.id && s.playing })));
  const go = useStore((s) => s.go);
  // Only a subscribed show has a page to go back to; others (opened from search or Discover) stay plain text.
  const hasShow = useStore((s) => s.shows.some((x) => x.id === ep.showId));
  const titleZh = useZh(ep.title);
  const isCurrent = current?.id === ep.id;
  const fav = useLibrary((s) => s.favorites.some((f) => f.id === ep.id));
  const watched = useEpisodeWatch(ep).status === "watched";
  // Translate foreign-language subtitles whichever tab is open: the video's subtitles need the Chinese too.
  const transcript = useJobs((s) => s.transcripts[ep.id]);
  const translation = useJobs((s) => s.translations[ep.id]);
  const chapters = useChapters((s) => s.byEpisode[ep.id]) ?? [];
  const chaptersBusy = useChapters((s) => !!s.busy[ep.id]);
  const [snipBusy, setSnipBusy] = useState(false);
  const currentTime = useStore((s) => (s.current?.id === ep.id ? s.time : ep.progress ?? 0));
  const mode = useStore((s) => subtitleModeFor(s.settings, ep));
  useEffect(() => { if (transcript) autoTranslate(ep); }, [transcript, mode]);
  useEffect(() => { void loadEpisodeChapters(ep); }, [ep.id, ep.notes]);
  useEffect(() => {
    const onAskSel = () => {
      useLayout.getState().put({ panelOpen: true });
      setTab("chat");
    };
    window.addEventListener("subcast-ask-selection", onAskSel);
    return () => window.removeEventListener("subcast-ask-selection", onAskSel);
  }, []);
  const coverToggle = () => {
    if (isCurrent) { useStore.getState().player?.toggle(); return; }
    load(ep); playSoon(ep.id);
  };
  // When the player controls scroll out of view, a copy docks at the bottom of the column.
  const leftRef = useRef<HTMLElement>(null);
  const controlsRef = useRef<HTMLDivElement>(null);
  const [docked, setDocked] = useState(false);
  useEffect(() => {
    const root = leftRef.current, el = controlsRef.current;
    if (!root || !el) { setDocked(false); return; }
    const io = new IntersectionObserver(([e]) => setDocked(!e.isIntersecting && e.boundingClientRect.top < (e.rootBounds?.top ?? 0)), { root, threshold: 0 });
    io.observe(el);
    return () => io.disconnect();
  }, [isCurrent, ep.id]);
  // rss.qiaomu.ai channels only carry a ~300-character summary; fetch the full notes once (YouTube or 小宇宙).
  const [fullNotes, setFullNotes] = useState<string | null>(null);
  useEffect(() => {
    setFullNotes(null);
    const short = notesText(ep.notes).length < 800;
    if (short && (ep.videoId || ep.link?.includes("xiaoyuzhoufm.com/episode/"))) void api.fullNotes(ep.id).then((n) => n && setFullNotes(n)).catch(() => {});
  }, [ep.id]);
  const notes = notesText(fullNotes ?? ep.notes);
  const { panel, panelOpen, put, below } = useLayout(useShallow((l) => ({ panel: l.panel, panelOpen: l.panelOpen, put: l.put, below: l.transcriptBelow })));
  const hasDeep = !!ep.deep && noDeep !== ep.id;
  const hasAiContext = !!(transcript?.segments.length || hasDeep || notes.length > 40);
  // Subtitles under the player: the right column keeps the other tabs and opens on the first of them.
  const shownTab: Tab = below && tab === "transcript" ? (hasDeep ? "deep" : "summary") : tab;

  const generateChapters = () => {
    const provider = providerFor(useStore.getState().settings, "chapters");
    if (!provider) { useStore.getState().openSettings("ai"); return; }
    void generateAndSaveChapters({ ep, provider, segments: transcript?.segments, translation: translation?.items })
      .then((chs) => useStore.getState().notify(chs.length ? t("已生成 {n} 个章节", { n: chs.length }) : t("未提取出有效章节")))
      .catch((e) => useStore.getState().notify(errorText(e)));
  };

  const captureSnip = async () => {
    if (snipBusy) return;
    if (!transcript?.segments.length) {
      useStore.getState().notify(t("有了字幕后才能抓当前片段金句"));
      return;
    }
    const at = isCurrent ? useStore.getState().time : (ep.progress ?? 0);
    const from = Math.max(0, at - 25);
    const to = at + 6;
    const windowSegs = transcript.segments
      .map((seg, idx) => ({ seg, idx }))
      .filter((x) => x.seg.end >= from && x.seg.start <= to);
    const picked = windowSegs.length ? windowSegs : (() => {
      const i = Math.max(0, activeIndex(transcript.segments, at));
      return [{ seg: transcript.segments[i], idx: i }];
    })();
    const origLines = picked.map((x) => x.seg.text.trim()).filter(Boolean);
    const zhLines = picked.map((x) => translation?.items[x.idx]?.trim()).filter(Boolean) as string[];
    const anchor = picked[0].seg.start;
    const provider = providerFor(useStore.getState().settings, "default");
    setSnipBusy(true);
    try {
      let zh = zhLines.join(" ") || origLines.join(" ");
      let summary: string | undefined;
      if (provider && origLines.length >= 2) {
        try {
          const linesText = picked.map((x) => `${x.seg.text}${translation?.items[x.idx] ? ` ｜ ${translation.items[x.idx]}` : ""}`).join("\n");
          const res = await summarizeSnip({ provider, title: ep.title, linesText });
          if (res.zh) { zh = res.zh; summary = res.note; }
        } catch { /* fall back to raw subtitle window */ }
      }
      await addNote({ ep, zh, orig: origLines.join(" "), summary, time: anchor, source: "snip" });
      useStore.getState().notify(t("已抓下当前金句并加入收藏"));
    } finally {
      setSnipBusy(false);
    }
  };

  const snipRef = useRef(captureSnip);
  snipRef.current = captureSnip;
  useEffect(() => {
    const onSnip = () => { if (useStore.getState().current?.id === ep.id || useStore.getState().view.kind === "episode") void snipRef.current(); };
    window.addEventListener("subcast-snip", onSnip);
    return () => window.removeEventListener("subcast-snip", onSnip);
  }, [ep.id]);

  const exportMd = (modeArg: "save" | "copy") => {
    const epNotes = useNotes.getState().items.filter((n) => n.episodeId === ep.id);
    const epQuotes = useQuotes.getState().byEpisode[ep.id]?.quotes;
    void exportEpisodeMarkdown(ep, {
      show: epShow,
      notes: epNotes,
      quotes: epQuotes,
      chapters,
      segments: transcript?.segments,
      translation: translation?.items,
      mode: modeArg,
    }).catch((e) => useStore.getState().notify(errorText(e)));
  };
  const exportPdf = () => {
    const epNotes = useNotes.getState().items.filter((n) => n.episodeId === ep.id);
    const epQuotes = useQuotes.getState().byEpisode[ep.id]?.quotes;
    void exportEpisodePdf(ep, {
      show: epShow,
      notes: epNotes,
      quotes: epQuotes,
      chapters,
      segments: transcript?.segments,
      translation: translation?.items,
    }).catch((e) => useStore.getState().notify(t("导出 PDF 失败：{error}", { error: errorText(e) })));
  };
  // Video first; the audio file is the fallback (and a choice, for listening without the picture).
  const activeIsAudioOnly = useStore((s) => s.current?.id === ep.id && !s.current.videoId);
  const [audioMode, setAudioMode] = useState(() => startAudio || activeIsAudioOnly);
  useEffect(() => {
    if (activeIsAudioOnly) setAudioMode(true);
  }, [activeIsAudioOnly]);
  const saved = useOffline((s) => !!s.saved[ep.id]);
  // Every video has a sound-only way: the podcast's audio, a saved copy, or YouTube's own audio stream.
  const both = !!ep.videoId || !!ep.cloud;
  const showVideo = (!!ep.videoId || !!ep.cloud) && !audioMode;
  const ytPromo = useStore((s) => s.settings.youtubePromo);
  const epShow = useStore((s) => s.shows.find((x) => x.id === ep.showId));
  const showAlias = useStore((s) => (ep.showId && ep.showId !== "single" ? s.settings.showAliases?.[ep.showId]?.trim() : undefined));
  const showDisplay = showAlias || (ep.showTitle ? showName(ep.showTitle) : "");
  const ytChannel = showLinks(epShow?.feedUrl).youtube;
  const [switchingAudio, setSwitchingAudio] = useState(false);
  const switchSeq = useRef(0);
  useEffect(() => () => { switchSeq.current += 1; }, [ep.id]);
  const switchTo = async (audio: boolean, why?: string) => {
    const seq = ++switchSeq.current;
    const s0 = useStore.getState();
    // Cancelling an in-flight switch to audio while still in video mode: leave the video player alone.
    if (!audio && !audioMode) {
      setSwitchingAudio(false);
      if (s0.current?.id === ep.id && !s0.playing) waiting(false);
      return;
    }
    const wanted = s0.current?.id === ep.id && (s0.playing || !!s0.loadingSince || s0.playWhenReady === ep.id);
    // No podcast audio and no saved copy: YouTube's own audio stream, fetched now (it expires, so not stored).
    let audioUrl = ep.audioUrl;
    if (audio && !audioUrl && !saved && ep.videoId) {
      setSwitchingAudio(true);
      if (wanted) waiting(true);
      try { audioUrl = await api.youtubeAudioStream(ep.videoId); }
      catch (e) {
        if (switchSeq.current === seq) {
          if (wanted) waiting(false);
          s0.notify(t("没能取到这个视频的音频：{why}", { why: errorText(e) }));
        }
        return;
      } finally {
        if (switchSeq.current === seq) setSwitchingAudio(false);
      }
      if (switchSeq.current !== seq) return;
    } else {
      setSwitchingAudio(false);
    }
    const s = useStore.getState();
    const at = s.current?.id === ep.id ? s.time : ep.progress;
    setAudioMode(audio);
    // Another episode is playing (this page was only opened): switch this page, leave the player alone.
    if (s.current?.id !== ep.id) return;
    // The time map belongs to the file that played (the podcast audio or the video): the other one gets its own.
    const sourceVideoId = audio && !ep.audioUrl && !saved && ep.videoId ? ep.videoId : undefined;
    s.set({
      current: audio
        ? { ...ep, videoId: undefined, sourceVideoId, audioUrl, progress: at }
        : { ...ep, sourceVideoId: undefined, progress: at },
      time: at,
      player: null,
      playing: false,
      loadingSince: null,
      align: null,
    });
    // Keep playing if it was playing or starting up.
    if (wanted) playSoon(ep.id);
    if (why) s.notify(why);
  };

  const sub = useShowSubscription(ep);
  // Stable, so the video (kept at the app's root, see VideoDock) isn't told about a change every render.
  const videoOverlay = useMemo(() => <SubtitleOverlay ep={ep} />, [ep.id]);
  const switchRef = useRef(switchTo);
  switchRef.current = switchTo;
  const onUnplayable = useMemo(() => () => void switchRef.current(true, t("这个视频无法在应用内播放，已切换为音频")), [ep.id]);

  return (
    <div className="episode">
      <div className={`ep-body ${panelOpen ? "" : "panel-collapsed"}`} style={{ "--panel-w": `${panelOpen ? panel : 0}px` } as React.CSSProperties}>
        <div className="ep-leftcol">
        <TopBar />
        <section className={`ep-left ${below ? "transcript-below" : ""}`} ref={leftRef}>
          <div className="ep-title-block">
            <div className="ep-title">
              <p className="meta-line">
                {[
                  ep.showTitle
                    ? ep.showId !== "single"
                      ? (hasShow ? <Tooltip key="s" label={t("查看这档节目的全部单集")} side="bottom"><button className="show-link" onClick={() => go({ kind: "show", id: ep.showId })}>{showDisplay}</button></Tooltip> : <span key="s">{showDisplay}</span>)
                      : (sub.input ? <Tooltip key="s" label={t("查看这个频道")} side="bottom"><button className="show-link" onClick={() => go({ kind: "channel", input: sub.input! })}>{showDisplay}</button></Tooltip> : <span key="s">{showDisplay}</span>)
                    : null,
                  date(ep.published),
                  duration(ep.duration),
                ].filter(Boolean).map((x, i) => (
                  <span key={i} className="meta-seg">
                    {i > 0 && <span className="meta-dot" aria-hidden="true">·</span>}
                    {x}
                  </span>
                ))}
                {sub.canSub && !sub.subscribed && (
                  <Tooltip label={t("订阅这个节目")} side="bottom">
                    <button type="button" className="ep-sub-inline" disabled={sub.busy} onClick={() => void sub.subscribe()}>
                      {sub.busy ? <Loader2 size={11} className="spin" /> : <Plus size={11} />} {t("订阅")}
                    </button>
                  </Tooltip>
                )}
                {watched && <span className="ep-watched-tag"><Check size={11} strokeWidth={2.5} /> {t("已看")}</span>}
              </p>
              <h1>{titleZh ?? ep.title}</h1>
              {titleZh && titleZh !== ep.title && <p className="orig-line clamp1">{ep.title}</p>}
            </div>
            {!panelOpen && (
              <Tooltip label={t("显示字幕栏")} shortcut="⌘\">
                <button className="round-btn" aria-label={t("显示字幕栏")} onClick={() => put({ panelOpen: true })}><PanelRightOpen size={15} /></button>
              </Tooltip>
            )}
            <Tooltip label={fav ? t("取消收藏") : t("收藏这一集")}>
              <button
                className={`round-btn fav-btn ${fav ? "on" : ""}`}
                aria-pressed={fav}
                aria-label={fav ? t("取消收藏") : t("收藏这一集")}
                onClick={(e) => {
                  if (!fav) burstFavorite(e.currentTarget);
                  toggleFavorite(ep);
                }}
              >
                <Bookmark size={15} fill={fav ? "currentColor" : "none"} />
              </button>
            </Tooltip>
            <DownloadButton ep={ep} />
            <EpisodeMoreMenu
              ep={ep}
              isCurrent={isCurrent}
              watched={watched}
              sub={sub}
              onExportMd={exportMd}
              onExportPdf={exportPdf}
              onGenerateChapters={generateChapters}
              hasAiContext={hasAiContext}
              chaptersBusy={chaptersBusy}
              onSnip={() => void captureSnip()}
              snipBusy={snipBusy}
              hasTranscript={!!transcript?.segments.length}
            />
          </div>
          {(chapters.length > 0 || hasAiContext || both) && (
            <div className={`ep-stage-bar${showVideo ? " is-video" : ""}`}>
              <div className="ep-stage-bar-left">
                {(chapters.length > 0 || hasAiContext) && (
                  <ChapterPopover
                    chapters={chapters}
                    currentTime={currentTime}
                    busy={chaptersBusy}
                    hasAiContext={hasAiContext}
                    onSeek={(sec) => {
                      if (isCurrent) useStore.getState().player?.seek(sec);
                      else { load({ ...ep, progress: sec }); seekSoon(sec); playSoon(ep.id); }
                    }}
                    onGenerate={generateChapters}
                  />
                )}
              </div>
              {both && (
                <div className="media-switch seg-control" role="radiogroup" aria-label={t("播放方式")}>
                  <button role="radio" aria-checked={!audioMode} className={!audioMode ? "on" : ""} onClick={() => (audioMode || switchingAudio) && void switchTo(false)}>{t("视频")}</button>
                  <button role="radio" aria-checked={audioMode} aria-busy={switchingAudio} disabled={switchingAudio} className={audioMode ? "on" : ""} onClick={() => !audioMode && !switchingAudio && void switchTo(true)}>
                    {switchingAudio && <Loader2 size={12} className="spin" />}
                    {t("仅音频")}
                  </button>
                </div>
              )}
            </div>
          )}
          {showVideo ? (
            otherPlaying ? (
              <div className="video-slot video-standby" role="button" tabIndex={0} onClick={() => { load(ep); playSoon(ep.id); }} onKeyDown={(e) => (e.key === "Enter" || e.key === " ") && (e.preventDefault(), load(ep), playSoon(ep.id))} title={t("播放这一集")}>
                {ep.cover ? <img src={ep.cover} alt="" /> : ep.videoId ? <img src={`https://i.ytimg.com/vi/${ep.videoId}/hqdefault.jpg`} alt="" /> : null}
                <span className="big-play"><Play size={28} fill="currentColor" /></span>
              </div>
            ) : (
              <VideoSlot ep={ep} overlay={videoOverlay} onUnplayable={onUnplayable} />
            )
          ) : (
            <div className="audio-stage">
              <CoverPlay ep={ep} isCurrent={isCurrent} onToggle={coverToggle} />
              <div className="audio-sub">
                <AudioSubtitles ep={ep} />
                {transcript && <SubtitleTune ep={ep} video={false} />}
              </div>
            </div>
          )}
          {isCurrent ? <div className="controls-slot" ref={controlsRef}><Controls video={showVideo} chapters={chapters} /></div> : (
            <button className="btn primary" onClick={() => { load(ep); playSoon(ep.id); }}><Play size={14} /> {t("播放这一集")}</button>
          )}
          {isCurrent && showVideo && <ClipTimelineDrawer ep={ep} />}
          {below && <section className="ep-transcript" aria-label={t("字幕")}><TranscriptPanel ep={ep} /></section>}
          {ytPromo && ytChannel && <YtVideoStrip channel={ytChannel} name={showName(epShow?.title ?? "")} cover={epShow?.cover} />}
          {notes && <Notes ep={ep} text={notes} defaultOpen />}
          {isCurrent && docked && <div className="controls-dock"><Controls video={showVideo} chapters={chapters} /></div>}
        </section>
        </div>
        {panelOpen && <Splitter value={panel} min={PANEL.min} max={PANEL.max} def={PANEL.def} snap={PANEL.snap} edge="left" label={t("字幕栏宽度")} onChange={(w) => put({ panel: w })} onCollapse={() => put({ panelOpen: false })} />}
        {panelOpen && <section className="ep-right">
          <div className="tabs" role="tablist" data-tauri-drag-region>
            {!below && <Tooltip label={t(TAB_NAMES.transcript)} side="bottom"><button role="tab" aria-label={t(TAB_NAMES.transcript)} aria-selected={shownTab === "transcript"} className={shownTab === "transcript" ? "on" : ""} onClick={() => setTab("transcript")}><Captions size={15} /><span className="tab-label">{t("字幕")}</span></button></Tooltip>}
            <Tooltip label={t(TAB_NAMES.deep)} side="bottom"><button role="tab" aria-label={t(TAB_NAMES.deep)} aria-selected={shownTab === "deep"} className={shownTab === "deep" ? "on" : ""} onClick={() => setTab("deep")}><BookOpen size={15} /><span className="tab-label">{t("精读")}</span></button></Tooltip>
            <Tooltip label={t(TAB_NAMES.summary)} side="bottom"><button role="tab" aria-label={t(TAB_NAMES.summary)} aria-selected={shownTab === "summary"} className={shownTab === "summary" ? "on" : ""} onClick={() => setTab("summary")}><ScrollText size={15} /><span className="tab-label">{t("导读")}</span></button></Tooltip>
            <Tooltip label={t(TAB_NAMES.quotes)} side="bottom"><button role="tab" aria-label={t(TAB_NAMES.quotes)} aria-selected={shownTab === "quotes"} className={shownTab === "quotes" ? "on" : ""} onClick={() => setTab("quotes")}><Quote size={15} /><span className="tab-label">{t("金句")}</span></button></Tooltip>
            <Tooltip label={t(TAB_NAMES.chat)} side="bottom"><button role="tab" aria-label={t(TAB_NAMES.chat)} aria-selected={shownTab === "chat"} className={shownTab === "chat" ? "on" : ""} onClick={() => setTab("chat")}><MessageCircle size={15} /><span className="tab-label">{t("问答")}</span></button></Tooltip>
            <span className="spacer" data-tauri-drag-region />
            <Tooltip label={t("收起字幕栏")} shortcut="⌘\" side="bottom">
              <button className="icon-btn tabs-close" aria-label={t("收起字幕栏")} onClick={() => put({ panelOpen: false })}><PanelRightClose size={16} /></button>
            </Tooltip>
          </div>
          <div className="tab-body">
            <PanelBoundary key={shownTab}>
              {shownTab === "transcript" && <TranscriptPanel ep={ep} />}
              {shownTab === "chat" && <ChatPanel ep={ep} />}
              {shownTab === "summary" && <SummaryPanel ep={ep} />}
              {shownTab === "quotes" && (
                <QuotesPanel
                  ep={ep}
                  segments={transcript?.segments}
                  translation={translation?.items}
                  hasContext={hasAiContext}
                  onSeek={(sec) => {
                    if (isCurrent) useStore.getState().player?.seek(sec);
                    else { load({ ...ep, progress: sec }); seekSoon(sec); playSoon(ep.id); }
                  }}
                  onAsk={(txt, ts) => {
                    window.dispatchEvent(new CustomEvent("subcast-ask-selection", { detail: { text: txt, ts } }));
                  }}
                />
              )}
              {shownTab === "deep" && (
                hasDeep ? (
                  <DeepRead ep={ep} onMissing={() => setNoDeep(ep.id)}>
                    <ArticlePanel ep={ep} />
                  </DeepRead>
                ) : (
                  <ArticlePanel ep={ep} />
                )
              )}

            </PanelBoundary>
          </div>
        </section>}
      </div>
    </div>
  );
}
