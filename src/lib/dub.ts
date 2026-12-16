/**
 * [INPUT]: depends on dubLine from ./api; the store (current episode, time, playing, player, settings); useJobs for
 *          the transcript and translation; volume.ts to silence the episode and follow the user's level;
 *          dubScript.ts for the sentences and what each one says.
 * [OUTPUT]: exports useDub (state for the interface), useDubSays (spoken line per cue), startDub, stopDub, toggleDub,
 *           retryFailedDub, isDubFatal, DUB_PRICE_PER_MIN, estimateDub, formatDubYuan, type DubEstimate.
 * [POS]: the playback half of AI 配音. Voices the entire episode once the user starts it (prioritizing from the
 *        playhead forward, then wrapping around from the beginning so every sentence is dubbed), then plays each
 *        sentence when the episode reaches it. The episode's player is the clock and stays muted: a dub longer than
 *        its sentence holds the episode until it finishes, and a sentence not voiced yet holds it until it is, so
 *        subtitles never drift. A sentence that fails plays in the original voice.
 * [PROTOCOL]: Update this header on change, then check CLAUDE.md
 */
import { useMemo } from "react";
import { create } from "zustand";
import { useShallow } from "zustand/react/shallow";
import { convertFileSrc } from "@tauri-apps/api/core";
import { api, type Segment } from "./api";
import { useStore } from "../store";
import { useJobs } from "./jobs";
import { setDucked, useVolume, userGainOf } from "./volume";
import { tk } from "./i18n";
import { dubPrompt } from "./settings";
import { dubLines, loadScript, scriptFor, writeScript, type DubLine, type ScriptLine } from "./dubScript";

/** Volcano Engine Ark official `doubao-seed-audio-1-5` 多模态参考生音频（输入不含视频）单价：1.00 元/分钟，按生成音频时长计费。 */
export const DUB_PRICE_PER_MIN = 1.0;
/** Sentences scripted per model call. */
const SCRIPT_BATCH = 24;
/** The fastest Chinese a fitted dub is asked for, characters per second: past it, a short window gets more time. */
const FIT_MAX_CPS = 7;
/** The length a fitted dub is asked for: the original sentence's, unless that would rush the line. */
const fitSeconds = (l: DubLine, say: string) => Math.max(l.end - l.start, say.length / FIT_MAX_CPS, 1).toFixed(1);
/** Entering a sentence later than this (a seek) starts its dub part-way through. */
const LATE = 0.8;

export interface DubEstimate {
  seconds: number;
  lines: number;
  yuan: number;
}

/** Estimates total dubbed audio duration and approximate cost for an episode before the user clicks start. */
export function estimateDub(
  segments: Segment[] | undefined,
  items: (string | null)[] | undefined,
  fallbackSeconds: number,
  fit: boolean,
): DubEstimate | null {
  if (segments?.length) {
    const all = dubLines(segments, items ?? []);
    const cps = fit ? FIT_MAX_CPS : 4.5;
    const seconds = all.reduce((sum, l) => {
      const base = Math.max(0, l.end - l.start);
      const byText = l.zh ? l.zh.length / cps : 0;
      return sum + Math.max(base, byText, 1);
    }, 0);
    if (seconds > 0) return { seconds, lines: all.length, yuan: (seconds / 60) * DUB_PRICE_PER_MIN };
  }
  if (fallbackSeconds > 0) {
    return { seconds: fallbackSeconds, lines: 0, yuan: (fallbackSeconds / 60) * DUB_PRICE_PER_MIN };
  }
  return null;
}

export function formatDubYuan(yuan: number): string {
  if (yuan < 0.1) return "0.1";
  if (yuan < 10) return yuan.toFixed(1);
  return String(Math.round(yuan));
}

export type DubPhase = "off" | "preparing" | "on" | "error";
interface Dub {
  episodeId: string | null;
  phase: DubPhase;
  lines: DubLine[];
  ready: Record<number, { path: string; seconds: number }>;
  failed: Record<number, string>;
  /** Sentences being voiced now. */
  busy: number;
  /** The episode is held for a sentence not voiced yet. */
  waiting: boolean;
  error: string | null;
  /** The sentence being spoken. */
  speaking: number | null;
  /** What each scripted sentence says (by sentence), for the transcript to show what is heard. */
  says: Record<number, string>;
}
const OFF: Dub = { episodeId: null, phase: "off", lines: [], ready: {}, failed: {}, busy: 0, waiting: false, error: null, speaking: null, says: {} };
export const useDub = create<Dub>(() => OFF);
const set = (p: Partial<Dub>) => useDub.setState(p);

/** Errors no retry fixes: the key, the model, its activation. */
export const isDubFatal = (m: string) => /API Key|开通|模型 ID|AI 配音」填写/.test(m);

let gen = 0;
let script: Record<string, ScriptLine> = {};
let scripting = false;
const inflight = new Set<number>();
let el: HTMLAudioElement | null = null;
/** The sentence whose dub has started (or was skipped); null between sentences. */
let started: number | null = null;
/** Why the episode is paused by us: a dub running long, or a sentence not voiced yet. */
let holding: "overrun" | "wait" | null = null;
let lastT = 0;
/** The episode has gone quiet since we held it, so playing again is the user's doing, not our pause landing late. */
let heldQuiet = false;

const dub = () => useStore.getState().settings.dub;
const scriptOpts = () => ({ rewrite: dub().rewrite, names: dub().names });
const main = () => useStore.getState().player;

function hold(why: "overrun" | "wait") {
  if (!holding) { heldQuiet = false; main()?.pause?.(); }
  holding = why;
  set({ waiting: why === "wait" });
}
function release() {
  if (!holding) return;
  holding = null;
  set({ waiting: false });
  main()?.play();
}

function silence() {
  if (el) { el.onended = null; el.pause(); el = null; }
  set({ speaking: null });
}

function speak(i: number, from: number) {
  silence();
  const r = useDub.getState().ready[i];
  const a = new Audio(convertFileSrc(r.path));
  a.playbackRate = useStore.getState().settings.playbackRate || 1;
  a.volume = userGainOf();
  if (from > 0) a.currentTime = Math.min(from, Math.max(0, r.seconds - 0.3));
  a.onended = () => {
    if (el !== a) return;
    el = null;
    set({ speaking: null });
    if (holding === "overrun") release();
    tick();
  };
  el = a;
  set({ speaking: i });
  void a.play().catch(() => {});
}

/** The sentence under the playhead, or null between sentences. */
function lineAt(lines: DubLine[], t: number): number | null {
  let lo = 0, hi = lines.length - 1, at = -1;
  while (lo <= hi) { const m = (lo + hi) >> 1; if (lines[m].start <= t + 0.05) { at = m; lo = m + 1; } else hi = m - 1; }
  return at >= 0 && t <= lines[at].end + 0.3 ? at : null;
}

/** Follows the episode's clock: starts each sentence's dub, holds the episode when the dub needs time. */
function tick() {
  const d = useDub.getState();
  if (d.phase === "off" || d.phase === "error") return;
  const s = useStore.getState();
  const t = s.time;
  if (Math.abs(t - lastT) > 1.5 && !holding) { silence(); started = null; }
  lastT = t;
  // The episode started while we held it: the user pressed play/pause. During a long dub that means "pause";
  // while a sentence is still being voiced, it has to wait.
  if (holding && !s.playing) heldQuiet = true;
  if (holding && s.playing && heldQuiet) {
    if (holding === "overrun") { el?.pause(); holding = null; set({ waiting: false }); }
    main()?.pause?.();
    return;
  }
  if (!s.playing && !holding) { el?.pause(); return; }
  if (s.playing && el?.paused) void el.play().catch(() => {});
  const i = lineAt(d.lines, t);
  const failed = i != null && d.failed[i] != null;
  setDucked(!failed);
  if (holding === "wait" && started != null && d.ready[started]) { speak(started, 0); release(); return; }
  if (i == null || i === started || !d.lines[i].zh) return;
  if (el && !el.ended) { hold("overrun"); return; }
  started = i;
  if (d.ready[i]) {
    const late = t - d.lines[i].start;
    speak(i, late > LATE ? late * (d.ready[i].seconds / Math.max(0.5, d.lines[i].end - d.lines[i].start)) : 0);
  } else if (!failed) {
    hold("wait");
    pump();
  }
}

async function voice(i: number, g: number) {
  const d = useDub.getState();
  const l = d.lines[i], sc = scriptFor(script, l), cfg = dub();
  inflight.add(i);
  set({ busy: inflight.size });
  try {
    const r = await api.dubLine({
      episodeId: d.episodeId!, start: l.start, end: l.end, model: cfg.model,
      prompt: dubPrompt(cfg).split("{emo}").join(sc.emo).split("{line}").join(sc.say).split("{dur}").join(fitSeconds(l, sc.say)),
    });
    if (g !== gen) return;
    set({ ready: { ...useDub.getState().ready, [i]: r }, phase: "on" });
  } catch (err) {
    if (g !== gen) return;
    const m = String(err);
    if (isDubFatal(m)) { stopDub(m); return; }
    if (/频繁|额度|429/.test(m)) { inflight.delete(i); window.setTimeout(() => g === gen && pump(), 3000); return; }
    set({ failed: { ...useDub.getState().failed, [i]: m } });
  } finally {
    if (g === gen) { inflight.delete(i); set({ busy: inflight.size }); }
  }
  if (g === gen) { pump(); tick(); }
}

/** Returns all voiced-eligible line indexes, starting from the playhead forward and wrapping back to 0. */
function orderedLines(lines: DubLine[], t: number): number[] {
  const ahead: number[] = [];
  const before: number[] = [];
  lines.forEach((l, i) => {
    if (!l.zh) return;
    if (l.end >= t - 0.5) ahead.push(i);
    else before.push(i);
  });
  return ahead.concat(before);
}

/** Starts work on all sentences of the episode: from the playhead forward first, then wrapping from the start. */
function pump() {
  const d = useDub.getState();
  if (d.phase === "off" || d.phase === "error" || !d.episodeId) return;
  const g = gen, t = useStore.getState().time;
  const want = orderedLines(d.lines, t);
  const unscripted = want.filter((i) => !scriptFor(script, d.lines[i]));
  if (unscripted.length && !scripting) {
    scripting = true;
    const from = unscripted[0];
    // Keep the batch contiguous in episode order so writeScript's preceding context stays coherent.
    const batch = d.lines
      .map((_, i) => i)
      .filter((i) => i >= from && d.lines[i].zh && !scriptFor(script, d.lines[i]))
      .slice(0, SCRIPT_BATCH);
    void writeScript(d.episodeId, d.lines, batch, script, scriptOpts())
      .then((next) => { if (g === gen) { script = next; publishSays(); } })
      .finally(() => { scripting = false; if (g === gen) pump(); });
  }
  const jobs = Math.min(5, Math.max(1, dub().jobs || 4));
  for (const i of want) {
    if (inflight.size >= jobs) break;
    if (d.ready[i] || d.failed[i] != null || inflight.has(i) || !scriptFor(script, d.lines[i])) continue;
    void voice(i, g);
  }
  if (
    d.phase === "preparing"
    && !unscripted.length
    && inflight.size === 0
    && !want.some((i) => !d.ready[i] && d.failed[i] == null)
  ) {
    if (Object.keys(d.ready).length === 0) {
      stopDub(Object.values(d.failed)[0] ?? tk("AI 配音生成失败"));
    } else {
      set({ phase: "on" });
    }
  }
}

export function retryFailedDub() {
  const d = useDub.getState();
  if (d.phase !== "on" && d.phase !== "preparing") return;
  set({ failed: {} });
  pump();
}

function publishSays() {
  const says: Record<number, string> = {};
  useDub.getState().lines.forEach((l, i) => { const sc = scriptFor(script, l); if (sc) says[i] = sc.say; });
  set({ says });
}

/** The spoken line per cue while this episode is dubbed: the whole sentence on its first cue, blank on the rest. */
export function useDubSays(episodeId: string): Map<number, string> | null {
  const { lines, says, on } = useDub(useShallow((d) => ({ lines: d.lines, says: d.says, on: d.episodeId === episodeId && (d.phase === "on" || d.phase === "preparing") })));
  return useMemo(() => {
    if (!on) return null;
    const m = new Map<number, string>();
    lines.forEach((l, i) => {
      const say = says[i];
      if (!say) return;
      l.ids.forEach((id, k) => m.set(id, k ? "\u200b" : say));
    });
    return m;
  }, [lines, says, on]);
}

/** The sentences of the current episode, from its transcript and translation as they are now. */
function rebuild() {
  const id = useDub.getState().episodeId;
  if (!id) return;
  const j = useJobs.getState();
  const segments = j.transcripts[id]?.segments ?? [];
  const lines = dubLines(segments, j.translations[id]?.items ?? []);
  const prev = useDub.getState().lines;
  // Same sentences: keep the voiced ones. Regrouped: start over (files stay cached on disk).
  const same = prev.length === lines.length && prev.every((l, i) => l.start === lines[i].start);
  set(same ? { lines } : { lines, ready: {}, failed: {} });
  publishSays();
}

export async function startDub() {
  const ep = useStore.getState().current;
  if (!ep) return;
  stopDub();
  const g = ++gen;
  set({ ...OFF, episodeId: ep.id, phase: "preparing" });
  script = await loadScript(ep.id, scriptOpts());
  if (g !== gen) return;
  rebuild();
  if (!useDub.getState().lines.some((l) => l.zh)) {
    stopDub(tk("这一集还没有中文字幕：先打开字幕等翻译出来，再开 AI 配音"));
    return;
  }
  setDucked(true);
  lastT = useStore.getState().time;
  pump();
  tick();
}

/** Turns AI 配音 off; with `error`, says why (the button shows it). */
export function stopDub(error?: string) {
  gen++;
  silence();
  started = null;
  inflight.clear();
  if (holding) release();
  setDucked(false);
  set(error ? { ...OFF, phase: "error", error, episodeId: useDub.getState().episodeId } : OFF);
}

export const toggleDub = () => (useDub.getState().phase === "on" || useDub.getState().phase === "preparing" ? stopDub() : void startDub());

// ---- following the episode ------------------------------------------------------------------------------

useStore.subscribe((s, prev) => {
  const d = useDub.getState();
  if (d.phase === "off") return;
  if (s.current?.id !== d.episodeId) { stopDub(); return; }
  if (s.time !== prev.time || s.playing !== prev.playing) tick();
  if (Math.floor(s.time / 10) !== Math.floor(prev.time / 10)) pump();
  if (el && s.settings.playbackRate !== prev.settings.playbackRate) el.playbackRate = s.settings.playbackRate || 1;
});
useVolume.subscribe(() => { if (el) el.volume = userGainOf(); });
let rebuildTimer = 0;
useJobs.subscribe((j, prev) => {
  const id = useDub.getState().episodeId;
  if (!id || useDub.getState().phase === "off") return;
  if (j.translations[id] === prev.translations[id] && j.transcripts[id] === prev.transcripts[id]) return;
  window.clearTimeout(rebuildTimer);
  rebuildTimer = window.setTimeout(() => { rebuild(); pump(); }, 1000);
});
