/**
 * [INPUT]: depends on the refine engine in ./refine (scenes, passes, scheduling predicates); llmChat/api from ./api;
 *          contextBlock/PROMPT_VERSION from ./ai; useJobs/llmReady/onTranslationReset/RATE_LIMIT/FATAL from ./jobs;
 *          the translation memory (clearRefinedMemory/fillFromMemory/putMany/flush); providerFor/useStore from ../store; targetZh from ./i18n.
 * [OUTPUT]: exports startRefineWatcher, refineEnabled, refineProviders, pauseRefine, resumeRefine, cancelRefine,
 *           resetRefine, useRefine (per-episode RefineStatus for the UI) and the RefineStatus type.
 * [POS]: the app shell of the refine tier (plan §V.3, §8). It watches the playing episode and starts once the fast
 *        tier (jobs.ts translateEpisode) has caught up with the playhead or finished. Scenes go from the playhead
 *        forward, then wrap; two at a time. Results go to the translation memory (q "refined") at once and into
 *        items[] only when the line is off screen. jobs.ts never calls this file: App.tsx starts the watcher.
 * [PROTOCOL]: Update this header on change, then check CLAUDE.md
 */
import { create } from "zustand";
import { api, llmChat, rawErrorText, type Episode, type Provider, type Transcript } from "./api";
import { contextBlock, PROMPT_VERSION, type EpisodeContext } from "./ai";
import { targetZh } from "./i18n";
import { FATAL, llmReady, onTranslationReset, RATE_LIMIT, useJobs } from "./jobs";
import { clearRefinedMemory, fillFromMemory, flush as flushMemory, putMany } from "./translationMemory";
import {
  canSwap, caughtUp, consistencyPass, defaultRefineConcurrency, groupScenes, hasDraft, refineScene, sceneOrder,
  sceneReady, type RefineAsk, type RefineLine, type RefineOptions, type Scene,
} from "./refine";
import type { Settings } from "./settings";
import { providerFor, useStore } from "../store";

// ---- settings ----------------------------------------------------------------------------------------------

/** Refine runs for model translation when switched on, or by default with the "精翻" quality. */
export const refineEnabled = (s: Settings) => s.translateMode !== "google" && (s.refine ?? s.translateQuality === "best");

/** Effective scene worker concurrency for background refine (explicit setting 1..8, else provider default). */
export function resolveRefineConcurrency(s: Settings, p?: Provider | null): number {
  if (s.refineConcurrency && s.refineConcurrency >= 1) return Math.min(8, Math.max(1, Math.round(s.refineConcurrency)));
  return defaultRefineConcurrency(p);
}

/** The writer (refine model) and the reviewer (review model, else the writer), both on the translate provider. */
export function refineProviders(s: Settings): { writer: Provider; reviewer: Provider } | null {
  const base = providerFor(s, "translate");
  if (!base) return null;
  const writer = s.refineModel ? { ...base, model: s.refineModel } : base;
  const reviewer = s.reviewModel ? { ...base, model: s.reviewModel } : writer;
  return { writer, reviewer };
}

// ---- status ------------------------------------------------------------------------------------------------

export interface RefineStatus { phase: "running" | "paused" | "done"; done: number; total: number }
export const useRefine = create<Record<string, RefineStatus | undefined>>(() => ({}));
const setStatus = (id: string, st?: RefineStatus) => useRefine.setState((s) => {
  const next = { ...s };
  if (st) next[id] = st; else delete next[id];
  return next;
}, true);

// ---- runs --------------------------------------------------------------------------------------------------

interface Run { tr: Transcript; ctrl: AbortController; paused: boolean }
const runs = new Map<string, Run>();
/** Transcripts a run started on this session: not started again (a failed or finished run doesn't loop) until the
 *  transcript changes, or the run was stopped by switching episodes or turning refine off. */
const ran = new WeakSet<Transcript>();
const RATE_RETRIES = 3;

const sleep = (ms: number, signal?: AbortSignal) => new Promise<void>((res) => {
  const t = window.setTimeout(res, ms);
  signal?.addEventListener("abort", () => { window.clearTimeout(t); res(); });
});
const playhead = (epId: string) => { const s = useStore.getState(); return s.current?.id === epId ? s.time : 0; };
/** Still the same transcript with an index-aligned translation: otherwise every line id is stale. */
const alive = (epId: string, tr: Transcript) => {
  const s = useJobs.getState();
  return s.transcripts[epId] === tr && s.translations[epId]?.items.length === tr.segments.length;
};

export function pauseRefine(id: string) {
  const run = runs.get(id), st = useRefine.getState()[id];
  if (!run || !st) return;
  run.paused = true;
  setStatus(id, { ...st, phase: "paused" });
}

export function resumeRefine(id: string) {
  const run = runs.get(id), st = useRefine.getState()[id];
  if (!run || !st) return;
  run.paused = false;
  setStatus(id, { ...st, phase: "running" });
}

/** Stops a run. Finished scenes stay in the memory and pending swaps still land; the next run resumes after them. */
export function cancelRefine(id: string) {
  const run = runs.get(id);
  if (!run) return;
  run.ctrl.abort();
  runs.delete(id);
  if (useRefine.getState()[id]?.phase !== "done") setStatus(id);
}

/** Resets refine state when an episode is retranslated: full resets cancel and clear refined memory; targeted retries unlock `ran`. */
export async function resetRefine(epId: string, tr?: Transcript, full = true): Promise<void> {
  if (full) {
    cancelRefine(epId);
    pending.delete(epId);
    shareWhenSettled.delete(epId);
    if (tr) ran.delete(tr);
    setStatus(epId);
    await clearRefinedMemory(epId);
    return;
  }
  if (!runs.has(epId) && tr) ran.delete(tr);
}

// ---- swaps -------------------------------------------------------------------------------------------------
// A refined line replaces its draft only while the draft is still there (the fast tier or the listener may have
// changed it since: then the refined line is dropped) and only when the line is off screen.

interface Swap { from: string; to: string }
const pending = new Map<string, { tr: Transcript; swaps: Map<number, Swap> }>();
const shareWhenSettled = new Map<string, string>();
const saveTimers = new Map<string, number>();
let ticker = 0;

function queueSwaps(epId: string, tr: Transcript, list: [number, string, string][]) {
  let p = pending.get(epId);
  if (!p || p.tr !== tr) { p = { tr, swaps: new Map() }; pending.set(epId, p); }
  for (const [id, from, to] of list) {
    const old = p.swaps.get(id);
    // A later pass on a line still waiting: one swap from the line on screen to the newest text.
    p.swaps.set(id, old && old.to === from ? { from: old.from, to } : { from, to });
  }
  applySwaps(epId);
  if (!ticker && pending.size) ticker = window.setInterval(() => {
    for (const id of [...pending.keys()]) applySwaps(id);
    if (!pending.size) { window.clearInterval(ticker); ticker = 0; }
  }, 700);
}

function applySwaps(epId: string) {
  const p = pending.get(epId);
  if (!p) return;
  const job = useJobs.getState().translations[epId];
  if (!job || !alive(epId, p.tr)) { pending.delete(epId); shareWhenSettled.delete(epId); return; }
  const here = useStore.getState().current?.id === epId, now = playhead(epId);
  let items: (string | null)[] | null = null;
  for (const [id, { from, to }] of p.swaps) {
    if ((items ?? job.items)[id] !== from) { p.swaps.delete(id); continue; }
    if (here && !canSwap(p.tr.segments[id], now)) continue;
    items ??= [...job.items];
    items[id] = to;
    p.swaps.delete(id);
  }
  if (items) {
    const next = items;
    useJobs.setState((s) => ({ translations: { ...s.translations, [epId]: { ...s.translations[epId], items: next } } }));
    saveItems(epId);
  }
  if (!p.swaps.size) { pending.delete(epId); void settled(epId); }
}

function saveItems(epId: string) {
  window.clearTimeout(saveTimers.get(epId));
  saveTimers.set(epId, window.setTimeout(() => {
    saveTimers.delete(epId);
    const items = useJobs.getState().translations[epId]?.items;
    if (items) void api.setBlob(epId, "zh", JSON.stringify(items));
  }, 800));
}

/** Once a finished episode has every refined line on screen, its items go to the shared library again. The share
 *  command carries no quality or prompt version (that needs Rust and server changes), so the upload replaces the
 *  fast translation with the refined one under the same engine. */
async function settled(epId: string) {
  const model = shareWhenSettled.get(epId);
  if (model == null || pending.has(epId)) return;
  shareWhenSettled.delete(epId);
  window.clearTimeout(saveTimers.get(epId));
  saveTimers.delete(epId);
  const job = useJobs.getState().translations[epId];
  if (!job || job.engine !== "llm" || job.running) return;
  await api.setBlob(epId, "zh", JSON.stringify(job.items));
  void api.shareTranslation(epId, "llm", model, targetZh(), "refined", PROMPT_VERSION).catch(() => {});
}

// ---- the run -----------------------------------------------------------------------------------------------

async function readCtx(epId: string): Promise<EpisodeContext | null> {
  try { const raw = await api.getBlob(epId, "ctx"); return raw ? JSON.parse(raw) : null; } catch { return null; }
}

async function runRefine(ep: Episode, tr: Transcript) {
  const pv = refineProviders(useStore.getState().settings);
  if (!pv) return;
  const run: Run = { tr, ctrl: new AbortController(), paused: false };
  runs.set(ep.id, run);
  ran.add(tr);
  const signal = run.ctrl.signal;
  const v = String(PROMPT_VERSION);
  const meta = { e: "llm", q: "refined" as const, v };
  const items = () => useJobs.getState().translations[ep.id]?.items ?? [];
  const ask: RefineAsk = (role, system, user, sig) => llmChat({
    provider: role === "writer" ? pv.writer : pv.reviewer,
    system,
    messages: [{ role: "user", content: user }],
    maxTokens: 8192,
    jsonMode: false,
    // Writers stay fast ("off"); the critic uses the user's refineThinking setting (default "off").
    thinkingMode: role === "writer" ? "off" : (useStore.getState().settings.refineThinking ?? "off"),
    signal: sig,
  });
  const ctx = await readCtx(ep.id);
  const o: RefineOptions = { variant: targetZh(), brief: contextBlock(ep.title, ep.showTitle ?? "", ctx), ctx, signal };

  // Scenes whose every drafted line already has a refined memory entry (this prompt version) are done; a refined
  // line whose swap was lost (the app quit first) is queued again.
  const scenes = groupScenes(tr.segments);
  const known = await fillFromMemory(ep.id, tr.segments, (m) => m.q === "refined" && m.v === v);
  const finals = new Map<number, string>();
  const done = new Set<number>();
  const lost: [number, string, string][] = [];
  const now0 = items(), fast0 = !!useJobs.getState().translations[ep.id]?.running;
  scenes.forEach((sc, k) => {
    // Lines the fast tier has yet to translate: the scene waits for them, it is not done.
    if (!sceneReady(sc, tr.segments, now0, fast0)) return;
    for (let i = sc.first; i <= sc.last; i++) if (hasDraft(tr.segments[i], now0[i]) && known[i] == null) return;
    done.add(k);
    for (let i = sc.first; i <= sc.last; i++) {
      const was = now0[i], got = known[i];
      if (got == null || !hasDraft(tr.segments[i], was)) continue;
      finals.set(i, got);
      if (was !== got) lost.push([i, was!, got]);
    }
  });
  if (lost.length) queueSwaps(ep.id, tr, lost);
  const fresh = done.size < scenes.length;
  const report = () => setStatus(ep.id, { phase: run.paused ? "paused" : "running", done: done.size, total: scenes.length });
  report();

  const linesOf = (sc: Scene): RefineLine[] => {
    const now = items(), out: RefineLine[] = [];
    for (let i = sc.first; i <= sc.last; i++) {
      const s = tr.segments[i];
      if (hasDraft(s, now[i])) out.push({ id: i, src: s.text, draft: now[i]!, start: s.start, end: s.end, speaker: s.speaker });
    }
    return out;
  };
  const inflight = new Set<number>(), failed = new Set<number>(), retries = new Map<number, number>();
  const pick = (): number | "wait" | null => {
    const job = useJobs.getState().translations[ep.id];
    let waiting = false;
    for (const k of sceneOrder(scenes, playhead(ep.id))) {
      if (done.has(k) || inflight.has(k) || failed.has(k)) continue;
      if (!sceneReady(scenes[k], tr.segments, job?.items ?? [], !!job?.running)) { waiting = true; continue; }
      return k;
    }
    return waiting ? "wait" : null;
  };
  const scene = async (k: number) => {
    const lines = linesOf(scenes[k]);
    const { out, stats, ok } = await refineScene(lines, ask, o);
    if (!ok) throw new Error(stats.errors[0] ?? "refine: no answer");
    if (signal.aborted || !alive(ep.id, tr)) return;
    await putMany(ep.id, lines.map((l) => [l.src, out.get(l.id)]), meta);
    const swaps: [number, string, string][] = [];
    for (const l of lines) {
      const text = out.get(l.id)!;
      finals.set(l.id, text);
      if (text !== l.draft.trim()) swaps.push([l.id, l.draft, text]);
    }
    queueSwaps(ep.id, tr, swaps);
    done.add(k);
  };
  const worker = async () => {
    while (!signal.aborted) {
      if (!alive(ep.id, tr)) { cancelRefine(ep.id); return; }
      if (run.paused) { await sleep(1000, signal); continue; }
      const k = pick();
      if (k === null) return;
      if (k === "wait") { await sleep(2000, signal); continue; }
      inflight.add(k);
      try { await scene(k); }
      catch (e) {
        if (signal.aborted) return;
        const msg = rawErrorText(e);
        if (FATAL.test(msg)) { cancelRefine(ep.id); return; }
        const n = (retries.get(k) ?? 0) + 1;
        retries.set(k, n);
        if (RATE_LIMIT.test(msg) && n <= RATE_RETRIES) await sleep(15_000 * n, signal);
        else failed.add(k);
      } finally { inflight.delete(k); }
      report();
    }
  };
  const workers = resolveRefineConcurrency(useStore.getState().settings, pv.writer);
  await Promise.all(Array.from({ length: workers }, worker));
  if (signal.aborted || runs.get(ep.id) !== run) return;

  // Episode-wide consistency once every scene is refined (skipped when nothing new was refined this run).
  if (!failed.size && done.size === scenes.length) {
    if (fresh) {
      const lines: RefineLine[] = [...finals].sort((a, b) => a[0] - b[0]).map(([id, text]) => {
        const s = tr.segments[id];
        return { id, src: s.text, draft: text, start: s.start, end: s.end, speaker: s.speaker };
      });
      const fixed = await consistencyPass(lines, ask, o).catch(() => new Map<number, string>());
      if (fixed.size && alive(ep.id, tr)) {
        await putMany(ep.id, [...fixed].map(([id, text]) => [tr.segments[id].text, text]), meta);
        queueSwaps(ep.id, tr, [...fixed].map(([id, text]) => [id, finals.get(id)!, text]));
      }
      shareWhenSettled.set(ep.id, pv.writer.model);
    }
    setStatus(ep.id, { phase: "done", done: scenes.length, total: scenes.length });
  } else setStatus(ep.id);
  void flushMemory(ep.id);
  runs.delete(ep.id);
  if (shareWhenSettled.has(ep.id) && !pending.has(ep.id)) void settled(ep.id);
}

// ---- watcher -----------------------------------------------------------------------------------------------

let watching = false, checkTimer = 0;

/** Starts refining the playing episode when refine is on, its model translation exists, and the fast tier has
 *  caught up with the playhead (or stopped). One episode at a time: switching episodes stops the old run. */
export function startRefineWatcher() {
  if (watching) return;
  watching = true;
  const later = () => { if (!checkTimer) checkTimer = window.setTimeout(() => { checkTimer = 0; void check(); }, 1000); };
  onTranslationReset((epId, tr, full) => resetRefine(epId, tr, full));
  useJobs.subscribe(later);
  useStore.subscribe((s, prev) => { if (s.current?.id !== prev.current?.id || s.settings !== prev.settings) later(); });
  later();
}

async function check() {
  const { settings, current: ep } = useStore.getState();
  const on = refineEnabled(settings);
  for (const [id, r] of [...runs]) if (!on || id !== ep?.id) { ran.delete(r.tr); cancelRefine(id); }
  if (!on || !ep) return;
  const { transcripts, translations } = useJobs.getState();
  const tr = transcripts[ep.id], job = translations[ep.id];
  if (!tr || !job || job.engine !== "llm" || job.items.length !== tr.segments.length) return;
  const run = runs.get(ep.id);
  if (run) { if (run.tr === tr) return; cancelRefine(ep.id); }
  if (ran.has(tr)) return;
  if (job.running && !caughtUp(tr.segments, job.items, playhead(ep.id))) return;
  if (!job.running && !job.items.some((x, i) => hasDraft(tr.segments[i], x))) return;
  if (!(await llmReady("translate")) || runs.has(ep.id)) return;
  void runRefine(ep, tr).catch(() => { runs.delete(ep.id); setStatus(ep.id); });
}
