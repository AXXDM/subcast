/**
 * [INPUT]: depends on api (transcribe, blobs, translateTexts); ai.ts for batches and translateBatch; translationMemory.ts;
 *          translateQueue.ts for playhead order and seek settling; liveTranslate.ts for translation while transcribing;
 *          machinePlaceholder.ts (started with the listeners); proofreadJob.ts (loaded on demand) for ASR proofreading;
 *          ../store for the player and settings
 * [OUTPUT]: exports useJobs and the long-running jobs: startJobListeners, loadTranscript, generateTranscript, polishTranscript,
 *           translateEpisode, retranslateLine, onTranslationReset, autoTranslate, episodeContext, llmReady, concurrency, RATE_LIMIT/FATAL
 * [POS]: the job layer of src/lib: work that outlives any one screen (transcription and translation of an episode).
 *        The only writer of items[] and the translation memory's whole-episode entries; liveTranslate.ts writes live ones.
 * [PROTOCOL]: Update this header on change, then check CLAUDE.md
 */
import { asrLog } from "./playbackLog";
import { create } from "zustand";
import { listen } from "@tauri-apps/api/event";
import { api, rawErrorText, type AsrEvent, type CloudAsr, type Episode, type Provider, type Segment, type Transcript } from "./api";
import { batches, batchShape, makeEpisodeContext, PROMPT_VERSION, stripLeadingSpeakerDash, translateBatch, type Batch, type EpisodeContext } from "./ai";
import { applyShowGlossary, knownTermsFor, loadShowGlossary, recordShowGlossary } from "./showGlossary";
import { isChinese } from "./format";
import { lang, t, targetZh } from "./i18n";
import { isUntranslated } from "./translationCheck";
import { providerFor, useStore } from "../store";
import { subtitleModeFor, type AiTask } from "./settings";
import { refreshSaved } from "./offline";
import { beginLive, feedLive, finishLive, stopLive } from "./liveTranslate";
import { startPlaceholders } from "./machinePlaceholder";
import { nearestBatch, Playhead, splitAtPlayhead } from "./translateQueue";
import { configureMemory, fillFromMemory, flush as flushMemory, importItems, put as remember, putMany as rememberMany } from "./translationMemory";

// Messages and errors are kept as the backend wrote them (so they can be matched) and translated with tr() where shown.
export interface AsrJob { stage: "download" | "transcribe" | "done" | "error"; progress: number; message?: string; live: Segment[]; startedAt?: number }
/** youtube: the publisher's own Chinese subtitles, paired with the original lines by the backend. */
export type TranslateEngine = "llm" | "google" | "youtube" | "shared";
export interface TranslationJob { items: (string | null)[]; running: boolean; error?: string; failed: number; engine?: TranslateEngine; retrying?: number[] }

interface Jobs {
  transcripts: Record<string, Transcript | null | undefined>;
  officialChecked: Record<string, "searching" | "none" | "error" | "found">;
  officialError: Record<string, string>;
  asr: Record<string, AsrJob>;
  translations: Record<string, TranslationJob>;
  polishing: Record<string, { progress: number } | undefined>;
  transcriptUpdatedAt: Record<string, number>;
}

export const useJobs = create<Jobs>(() => ({
  transcripts: {},
  officialChecked: {},
  officialError: {},
  asr: {},
  translations: {},
  polishing: {},
  transcriptUpdatedAt: {},
}));
const patch = <K extends keyof Jobs>(key: K, id: string, value: Jobs[K][string]) => useJobs.setState((s) => ({ [key]: { ...s[key], [id]: value } }) as Partial<Jobs>);

let listening = false;
export function startJobListeners() {
  if (listening) return;
  listening = true;
  startPlaceholders();
  listen<AsrEvent>("asr", ({ payload: p }) => {
    const job = useJobs.getState().asr[p.episodeId] ?? { stage: "download", progress: 0, live: [], startedAt: Date.now() };
    // Cloud chunks run in parallel and finish in any order: keep the live lines in time order.
    if (p.stage === "segment" && p.segment) {
      const seg = p.segment;
      const live = job.live.length && job.live[job.live.length - 1].start > seg.start
        ? [...job.live, seg].sort((a, b) => a.start - b.start)
        : [...job.live, seg];
      patch("asr", p.episodeId, { ...job, live });
      feedLive(p.episodeId, live);
      asrLog.line(p.episodeId);
    }
    else patch("asr", p.episodeId, { ...job, stage: p.stage as AsrJob["stage"], progress: p.progress, message: p.message ?? undefined });
  });
}

/** Cached transcript, else the publisher's subtitles, else the shared library: all before an episode is called
 *  "no subtitles", so nobody downloads a model for an episode someone already transcribed. */
export async function loadTranscript(ep: Episode) {
  const s = useJobs.getState();
  if (s.transcripts[ep.id] || s.officialChecked[ep.id] === "searching") return;
  const cached = await api.loadTranscript(ep.id);
  // Before 0.2.1 a Chinese video that also had English subtitles opened in English: fetch those again.
  const stale = cached?.source.startsWith("youtube") && /[\u4e00-\u9fff].*[\u4e00-\u9fff]/.test(ep.title) && !/[\u3040-\u30ff]/.test(ep.title) && !cached.language.toLowerCase().startsWith("zh");
  if (cached && (!stale || (await api.getBlob(ep.id, "track-picked")))) { patch("transcripts", ep.id, cached); return; }
  patch("officialChecked", ep.id, "searching");
  const sharePromise = api.sharedTranscript(ep.id, lang()).catch(() => null);
  const applyShared = async () => {
    const sh = await sharePromise;
    if (sh) { patch("transcripts", ep.id, sh); patch("officialChecked", ep.id, "found"); return true; }
    return false;
  };
  if (!ep.videoId && !ep.transcriptUrl && ep.transcriptType !== "qiaomu") { if (!(await applyShared())) patch("officialChecked", ep.id, "none"); return; }
  try {
    const t = await api.fetchOfficialTranscript(ep.id, lang());
    if (t) {
      // If official only has unpunctuated auto-captions while shared already has a polished/ASR transcript, prefer shared.
      const sh = t.source === "youtube-auto" ? await sharePromise : null;
      const chosen = sh && sh.source !== "youtube-auto" && sh.segments.length ? sh : t;
      if (chosen === sh) void api.saveTranscript(sh.episodeId, sh.source, sh.language, sh.segments).catch(() => {});
      patch("transcripts", ep.id, chosen); patch("officialChecked", ep.id, "found");
      // Still not Chinese (a Chinese title over an English video): settled, don't check again on every open.
      if (stale && !chosen.language.toLowerCase().startsWith("zh")) void api.setBlob(ep.id, "track-picked", "auto");
    } else if (cached) { patch("transcripts", ep.id, cached); patch("officialChecked", ep.id, "found"); }
    else if (!(await applyShared())) patch("officialChecked", ep.id, "none");
  } catch (e) {
    if (cached) { patch("transcripts", ep.id, cached); patch("officialChecked", ep.id, "found"); return; }
    if (await applyShared()) return;
    patch("officialError", ep.id, rawErrorText(e));
    patch("officialChecked", ep.id, "error");
  }
}

export async function generateTranscript(
  ep: Episode,
  model: string,
  language: string,
  opts?: { skipShared?: boolean; cloud?: CloudAsr },
) {
  patch("asr", ep.id, { stage: "download", progress: 0, live: [], startedAt: Date.now() });
  beginLive(ep, language);
  asrLog.start(ep.id, ep.title);
  try {
    const { settings } = useStore.getState();
    const cloud = opts && "cloud" in opts ? opts.cloud : (settings.asrEngine !== "local" ? settings.cloudAsr[settings.asrEngine] : undefined);
    let t = await api.transcribe(ep.id, model, language, cloud, opts?.skipShared ?? false);
    asrLog.done(ep.id, `${t.source}${cloud ? "" : `:${model}`}`);
    // Lines translated while it transcribed go into the memory under the saved lines, so nothing is asked twice.
    const sentencedLive = await finishLive(ep.id, t).catch(() => null);
    if (sentencedLive) t = await adoptLiveSentencing(ep, t, sentencedLive);
    stopTranslation(ep.id);
    useJobs.setState((s) => {
      const translations = { ...s.translations };
      delete translations[ep.id];
      return {
        translations,
        transcripts: { ...s.transcripts, [ep.id]: t },
        transcriptUpdatedAt: { ...s.transcriptUpdatedAt, [ep.id]: Date.now() },
      };
    });
    void useStore.getState().reloadShows();
    // The audio it was made from is kept to play from (its times fit it exactly).
    void refreshSaved();
    autoTranslate(ep);
  } catch (e) {
    const job = useJobs.getState().asr[ep.id];
    stopLive(ep.id);
    asrLog.fail(ep.id, rawErrorText(e));
    patch("asr", ep.id, { ...(job ?? { live: [], progress: 0 }), stage: "error", message: rawErrorText(e) });
  }
}

const polishControllers = new Map<string, AbortController>();

export function stopPolish(id: string) {
  polishControllers.get(id)?.abort();
  polishControllers.delete(id);
  patch("polishing", id, undefined);
}

/** Episodes whose sentencing has started this session: auto-sentencing runs once, so a failed or still
 *  unpunctuated result never loops back into another attempt. */
const sentenced = new Set<string>();

/** Raw auto captions (no punctuation, all lowercase, lines cut mid-phrase) are sentenced before their first
 *  translation, so the translator gets whole sentences. Only when nothing is translated yet (an existing
 *  translation is keyed by line and would be thrown away) and the user's model translates anyway. */
async function sentenceFirst(ep: Episode, tr: Transcript, job: TranslationJob): Promise<boolean> {
  // Sentencing replaces every line: translating now would be thrown away when it lands (it calls autoTranslate).
  if (useJobs.getState().polishing[ep.id]) return true;
  if (sentenced.has(ep.id) || tr.source === "youtube-auto-polished" || job.engine || job.items.some((x) => x != null)) return false;
  const { needsSentencing } = await import("./sentencing");
  if (!needsSentencing(tr.segments) || !(await llmReady("translate"))) return false;
  void polishTranscript(ep, tr);
  return true;
}

/** Live sentencing (liveTranslate.ts) covered the whole saved text: its lines become the transcript, so sentencing
 *  isn't done again and the lines translated live keep their translations. The ASR record survives the save. */
async function adoptLiveSentencing(ep: Episode, tr: Transcript, segments: Segment[]): Promise<Transcript> {
  try {
    const meta = await api.getBlob(ep.id, "asr-meta");
    const saved = await api.saveTranscript(ep.id, tr.source, tr.language, segments);
    if (meta) await api.setBlob(ep.id, "asr-meta", meta);
    sentenced.add(ep.id);
    return saved;
  } catch {
    return tr;
  }
}

/** Sentencing: the model punctuates and picks line breaks; text and times are rebuilt from the source (sentencing.ts). */
export async function polishTranscript(ep: Episode, tr: Transcript) {
  if (useJobs.getState().polishing[ep.id]) return;
  sentenced.add(ep.id);
  const controller = new AbortController();
  polishControllers.set(ep.id, controller);
  patch("polishing", ep.id, { progress: 0.05 });
  try {
    const { polishTranscriptPunctuation } = await import("./subtitlePolish");
    const next = await polishTranscriptPunctuation(
      ep,
      tr,
      (p) => patch("polishing", ep.id, { progress: p }),
      controller.signal,
    );
    stopTranslation(ep.id);
    useJobs.setState((s) => {
      const translations = { ...s.translations };
      delete translations[ep.id];
      return {
        translations,
        transcripts: { ...s.transcripts, [ep.id]: next },
        transcriptUpdatedAt: { ...s.transcriptUpdatedAt, [ep.id]: Date.now() },
      };
    });
    autoTranslate(ep);
    useStore.getState().notify(t("已补全标点并重新断句"));
  } catch (e) {
    if (!controller.signal.aborted) {
      useStore.getState().notify(rawErrorText(e));
      // Auto-sentencing held the translation back: start it on the original lines.
      autoTranslate(ep);
    }
  } finally {
    polishControllers.delete(ep.id);
    patch("polishing", ep.id, undefined);
  }
}

/** Episodes being proofread this session (proofreadJob.ts marks finished texts, so a later session skips them). */
const proofreading = new Set<string>();

/** Resolves once the episode's translation run has wound down (at most 10 s). */
function translationStopped(id: string): Promise<void> {
  if (!useJobs.getState().translations[id]?.running) return Promise.resolve();
  return new Promise((done) => {
    const timer = window.setTimeout(finish, 10_000);
    const off = useJobs.subscribe((s) => { if (!s.translations[id]?.running) finish(); });
    function finish() { window.clearTimeout(timer); off(); done(); }
  });
}

/** ASR proofreading runs beside the translation. When it corrected lines, the corrected transcript replaces the shown
 *  one and translation restarts: unchanged lines come back from the translation memory (keyed by source text), so
 *  only the corrected lines are translated again. Best effort: a failure leaves the original lines. */
async function proofreadInBackground(ep: Episode, tr: Transcript) {
  if (proofreading.has(ep.id) || useJobs.getState().polishing[ep.id] || !(await llmReady("translate"))) return;
  proofreading.add(ep.id);
  try {
    const { runProofread } = await import("./proofreadJob");
    const res = await runProofread(ep, tr);
    if (!res || useJobs.getState().transcripts[ep.id] !== tr) return;
    if (useJobs.getState().translations[ep.id]?.running) {
      stopTranslation(ep.id);
      await translationStopped(ep.id);
    }
    if (useJobs.getState().transcripts[ep.id] !== tr) return;
    // The stopped run may still hold a pending save of its items: cancel it, then keep every translation except
    // the corrected lines' (they translated the misheard text), so only those are asked again.
    window.clearTimeout(saveTimers.get(ep.id));
    const prev = useJobs.getState().translations[ep.id];
    const changed = new Set(res.changed);
    const items = res.transcript.segments.map((_, i) => (changed.has(i) ? null : prev?.items[i] ?? null));
    useJobs.setState((s) => ({
      // An episode with no translation keeps having none.
      translations: prev ? { ...s.translations, [ep.id]: { items, running: false, failed: 0, engine: prev.engine } } : s.translations,
      transcripts: { ...s.transcripts, [ep.id]: res.transcript },
      transcriptUpdatedAt: { ...s.transcriptUpdatedAt, [ep.id]: Date.now() },
    }));
    // Saving the transcript dropped the translation blobs: write the kept lines back.
    if (items.some((x) => x != null)) await api.setBlob(ep.id, "zh", JSON.stringify(items));
    if (prev?.engine) await api.setBlob(ep.id, "zh-engine", prev.engine);
    autoTranslate(ep);
    useStore.getState().notify(t("已改正 {n} 处识别错误", { n: res.changed.length }));
  } catch { /* the original lines stay */ } finally {
    proofreading.delete(ep.id);
  }
}

/** Switches back from a locally/cloud-recognized transcript to YouTube's official/auto captions. */
export async function restoreYoutubeTranscript(ep: Episode) {
  stopTranslation(ep.id);
  const tr = await api.fetchOfficialTranscript(ep.id, lang());
  if (!tr) throw new Error(t("未找到可用的 YouTube 字幕"));
  useJobs.setState((s) => {
    const translations = { ...s.translations };
    delete translations[ep.id];
    return {
      translations,
      transcripts: { ...s.transcripts, [ep.id]: tr },
      transcriptUpdatedAt: { ...s.transcriptUpdatedAt, [ep.id]: Date.now() },
    };
  });
  autoTranslate(ep);
}

const controllers = new Map<string, AbortController>();
const saveTimers = new Map<string, number>();

// The translation memory lives in its own blob row ("tm:<episode>", kind = target language): saving a new
// transcript deletes the episode's own blobs ("zh" included), and the memory must outlive exactly that.
configureMemory({
  load: (epId, language) => api.getBlob(`tm:${epId}`, language),
  save: (epId, language, data) => api.setBlob(`tm:${epId}`, language, data),
  lang: targetZh,
});

export async function loadTranslation(id: string, total: number) {
  if (useJobs.getState().translations[id]) return;
  const raw = await api.getBlob(id, "zh");
  let items: (string | null)[] = [];
  try { items = raw ? JSON.parse(raw) : []; } catch { items = []; }
  if (items.length !== total) items = Array.from({ length: total }, (_, i) => items[i] ?? null);
  const engine = ((await api.getBlob(id, "zh-engine")) as TranslateEngine | null) ?? undefined;
  const tier = await api.getBlob(id, "zh-tier");
  const promptV = await api.getBlob(id, "zh-prompt-v");
  patch("translations", id, { items, running: false, failed: 0, engine });
  // Lines translated before the memory existed join it now, while items[] still matches the transcript.
  const segs = useJobs.getState().transcripts[id]?.segments;
  if (segs?.length === total && items.some((x) => x)) {
    const cleanItems = items.map((x, i) => (isUntranslated(segs[i].text, x) ? null : x));
    if (engine === "shared" && tier === "refined") {
      void importItems(id, segs, cleanItems, { e: "llm", q: "refined", v: promptV || String(PROMPT_VERSION) });
    } else {
      void importItems(id, segs, cleanItems, { e: engine ?? "unknown" });
    }
  }
}

export function needsTranslation(t: Transcript) {
  return !isChinese(t.language, t.segments.slice(0, 5).map((s) => s.text).join(""));
}

/** Whether the user's own model is ready for the given use; for translation, falls back to free Google translation. */
export async function llmReady(use: AiTask = "default"): Promise<boolean> {
  const settings = useStore.getState().settings;
  if (use === "translate" && settings.translateMode === "google") return false;
  const p = providerFor(settings, use);
  // A local agent picks its own model when none is set.
  if (p?.protocol === "cli") return true;
  return Boolean(p?.model && p.baseUrl !== "" && (!p.needsKey || (await api.hasApiKey(p.id))));
}

/** How many requests at once, by provider. Adaptive: halved on a rate limit, grown back after a run of successes. */
export function concurrency(p?: Provider | null): { start: number; max: number } {
  if (!p) return { start: 4, max: 8 };
  if (p.group === "local" && p.id !== "magpie") return { start: 2, max: 2 };
  if (p.protocol === "cli") return { start: 2, max: 3 };
  if (p.protocol === "anthropic") return { start: 4, max: 8 };
  if (
    p.id === "magpie"
    || /deepseek|siliconflow|openrouter|openai|generativelanguage|tokendance/i.test(p.id + p.baseUrl)
  ) {
    return { start: 6, max: 12 };
  }
  return { start: 4, max: 8 };
}

export const RATE_LIMIT = /太频繁|429|rate.?limit|overload|繁忙|busy/i;
export const FATAL = /API Key|权限|不存在|连不上|网络|余额|insufficient/i;
const sleep = (ms: number, signal?: AbortSignal) => new Promise<void>((res) => { const t = window.setTimeout(res, ms); signal?.addEventListener("abort", () => { window.clearTimeout(t); res(); }); });

/** The episode's summary and glossary for translation (blob "ctx"), made once per model, notes and prompt version;
 *  the user's own terms are kept when it is remade. Known show terms (blob "show-ctx") go in as hints and into the
 *  result, and the result goes back into the show glossary. Null when it can't be made: translation goes on without it. */
export async function episodeContext(ep: Episode, t: Transcript, provider: Provider, signal?: AbortSignal): Promise<EpisodeContext | null> {
  const notes = useStore.getState().settings.useShowNotes ? ((await api.fullNotes(ep.id).catch(() => null)) ?? ep.notes ?? "") : "";
  const basis = `${provider.model}|${ep.title}|${notes.length}|${t.segments.length}|${targetZh()}|p${PROMPT_VERSION}`;
  let old: EpisodeContext | null = null;
  try { const raw = await api.getBlob(ep.id, "ctx"); old = raw ? JSON.parse(raw) : null; } catch { old = null; }
  if (old?.basis === basis) return old;
  try {
    const show = await loadShowGlossary(ep.showId);
    const said = `${t.segments.map((s) => s.text).join("\n")}\n${notes}`;
    const knownTerms = knownTermsFor(show, said);
    const made = await makeEpisodeContext(provider, { title: ep.title, show: ep.showTitle ?? "", notes, segments: t.segments, knownTerms, signal });
    if (!made) return old;
    const mine = (old?.terms ?? []).filter((x) => x.user);
    made.terms = [...mine, ...made.terms.filter((x) => !mine.some((m) => m.src.toLowerCase() === x.src.toLowerCase()))];
    const ctx: EpisodeContext = { ...applyShowGlossary(made, knownTerms, show, said), basis };
    await api.setBlob(ep.id, "ctx", JSON.stringify(ctx));
    void recordShowGlossary(ep.showId, ep.id, ctx);
    return ctx;
  } catch { return old; }
}

type TranslationResetListener = (epId: string, tr: Transcript, full: boolean) => void | Promise<void>;
const translationResetListeners = new Set<TranslationResetListener>();

/** Notifies subscribers (e.g. background refine) when an episode's translation is reset or targeted for retry. */
export function onTranslationReset(fn: TranslationResetListener): () => void {
  translationResetListeners.add(fn);
  return () => { translationResetListeners.delete(fn); };
}

async function notifyTranslationReset(epId: string, tr: Transcript, full: boolean) {
  await Promise.all([...translationResetListeners].map((fn) => fn(epId, tr, full)));
}

export async function translateEpisode(
  ep: Episode,
  tr: Transcript,
  force?: TranslateEngine,
  options?: { reset?: boolean; ids?: number[] },
) {
  const { settings } = useStore.getState();
  const provider = providerFor(settings, "translate");
  const engine: TranslateEngine = force ?? ((await llmReady("translate")) ? "llm" : "google");
  await loadTranslation(ep.id, tr.segments.length);
  const job = useJobs.getState().translations[ep.id];
  if (job.running) return;
  const targeted = options?.ids && options.ids.length > 0 ? new Set(options.ids) : null;
  const controller = new AbortController();
  controllers.set(ep.id, controller);
  const signal = controller.signal;
  // Switching engine retranslates everything so one episode never mixes two translators. The publisher's own
  // Chinese and shared translations are the exception: they stay, and only the gaps are machine-translated.
  const keep = !options?.reset && !targeted && (job.engine === "youtube" || job.engine === "shared") && force == null;
  const fullReset = !targeted && Boolean(options?.reset || (job.engine && job.engine !== engine && !keep));
  let items = targeted
    ? [...job.items]
    : fullReset
      ? tr.segments.map(() => null)
      : [...job.items];
  const label: TranslateEngine = targeted ? (force ?? job.engine ?? engine) : keep ? job.engine! : engine;
  if (fullReset) await notifyTranslationReset(ep.id, tr, true);
  else if (targeted) await notifyTranslationReset(ep.id, tr, false);
  patch("translations", ep.id, { items, running: true, failed: 0, engine: label, retrying: [] });
  if (!targeted || force) void api.setBlob(ep.id, "zh-engine", label);
  // Gaps whose text this engine (or the kept one) already translated, under any segmentation, are filled from
  // the translation memory instead of being asked again. An explicit retranslation (reset, ids) skips it.
  let recalled = 0;
  if (!targeted && !options?.reset) {
    const known = await fillFromMemory(ep.id, tr.segments, (m) => m.e === engine || m.e === label);
    items = items.map((x, i) => {
      const k = known[i], text = tr.segments[i].text;
      if (k == null || !isUntranslated(text, x) || isUntranslated(text, k)) return x;
      recalled++;
      return k;
    });
    if (recalled) patch("translations", ep.id, { ...useJobs.getState().translations[ep.id], items });
  }
  const save = () => {
    window.clearTimeout(saveTimers.get(ep.id));
    saveTimers.set(ep.id, window.setTimeout(() => void api.setBlob(ep.id, "zh", JSON.stringify(useJobs.getState().translations[ep.id].items)), 800));
  };
  /** Streamed partial lines are shown but only finished lines (`final`) enter the translation memory. */
  const merge = (result: Map<number, string>, final = true) => {
    items = [...useJobs.getState().translations[ep.id].items];
    for (const [i, text] of result) items[i] = text;
    patch("translations", ep.id, { ...useJobs.getState().translations[ep.id], items });
    save();
    if (final) void rememberMany(ep.id, [...result].map(([i, text]) => [tr.segments[i].text, text]), { e: engine, q: "fast" });
  };
  if (recalled) save();

  // The glossary takes a model call (seconds; more with a local CLI). Don't stall concurrency longer than 1.8s:
  // first screen runs a 12-line micro-batch at once, and full parallelism opens when ctx resolves or 1.8s elapses.
  const ctxReady = engine === "llm" && provider ? episodeContext(ep, tr, provider, signal) : Promise.resolve(null);
  let ctx: EpisodeContext | null = null, ctxDone = engine !== "llm";
  const ctxTimer = engine === "llm"
    ? window.setTimeout(() => { if (!ctxDone) { ctxDone = true; pumpNow(); } }, 1800)
    : 0;
  void ctxReady.then((c) => {
    window.clearTimeout(ctxTimer);
    ctx = c;
    ctxDone = true;
    pumpNow();
  });
  const useRefine = settings.translateMode !== "google" && (settings.refine ?? settings.translateQuality === "best");
  const opts = () => ({ title: ep.title, show: ep.showTitle ?? "", ctx, signal, polish: settings.translateQuality === "best" && !useRefine });
  const doneMask = targeted
    ? tr.segments.map((_, i) => (targeted.has(i) ? null : ""))
    : items.map((x, i) => (isUntranslated(tr.segments[i].text, x) ? null : x));
  const queue = batches(tr.segments, doneMask, engine === "llm" ? batchShape(provider) : undefined);

  // The playhead the queue is ordered by: it follows playback, and after a seek it moves once the seeking has
  // settled for 200 ms (translateQueue.ts), when the batch under the new position is split into a micro-batch.
  const playheadNow = () => { const s = useStore.getState(); return s.current?.id === ep.id ? s.time : 0; };
  const playhead = new Playhead(playheadNow(), (at) => {
    if (!signal.aborted && !firstMicroBatch) { firstMicroBatch = splitAtPlayhead(queue, tr.segments, at); pumpNow(); }
  });
  const unwatch = useStore.subscribe((s, prev) => {
    if (s.current?.id === ep.id && (s.time !== prev.time || s.current !== prev.current)) playhead.observe(s.time, performance.now(), s.settings.playbackRate);
  });
  // Split the batch nearest the current playhead into a fast 12-line micro-batch so on-screen lines translate in ~1s.
  let firstMicroBatch: Batch | null = targeted ? null : splitAtPlayhead(queue, tr.segments, playhead.settled);

  const tries = new Map<number, number>();
  // The batch nearest to where the listener is (ahead of the playhead counts double), so the lines on screen come first.
  const next = (): Batch | undefined => {
    if (firstMicroBatch) {
      const b = firstMicroBatch;
      firstMicroBatch = null;
      return b;
    }
    const best = nearestBatch(queue, tr.segments, playhead.settled);
    return best < 0 ? undefined : queue.splice(best, 1)[0];
  };
  const limits = engine === "google" ? { start: 4, max: 4 } : concurrency(provider);
  let limit = limits.start, active = 0, streak = 0, limited = 0;
  let failed = 0, lastError = "";
  const one = async (b: Batch) => {
    try {
      if (engine === "google") {
        const zh = targetZh();
        const out = await api.translateTexts(b.ids.map((i) => tr.segments[i].text), zh);
        const valid = new Map<number, string>();
        const bad: number[] = [];
        b.ids.forEach((id, j) => {
          const text = stripLeadingSpeakerDash(out[j] ?? "").trim();
          if (!isUntranslated(tr.segments[id].text, text)) valid.set(id, text);
          else bad.push(id);
        });
        if (valid.size) merge(valid);
        if (bad.length) {
          if (b.ids.length === 1) {
            failed += 1;
          } else {
            for (const id of bad) {
              if (signal.aborted) break;
              try {
                const single = await api.translateTexts([tr.segments[id].text], zh);
                const text = stripLeadingSpeakerDash(single[0] ?? "").trim();
                if (!isUntranslated(tr.segments[id].text, text)) merge(new Map([[id, text]]));
                else failed += 1;
              } catch {
                failed += 1;
              }
            }
          }
        }
      } else {
        const raw = await translateBatch(provider!, tr.segments, b, {
          ...opts(),
          onPartial: (partial) => {
            const live = new Map<number, string>();
            for (const [id, text] of partial) {
              if (!isUntranslated(tr.segments[id].text, text)) live.set(id, text);
            }
            if (live.size) merge(live, false);
          },
        });
        const got = new Map<number, string>();
        for (const [id, text] of raw) {
          if (!isUntranslated(tr.segments[id].text, text)) got.set(id, text);
        }
        if (got.size) merge(got);
        // Lines that didn't come back (or echoed the source) go round again on their own; after three tries a line is given up.
        const missing = b.ids.filter((id) => !got.has(id) && (tries.set(id, (tries.get(id) ?? 0) + 1).get(id) ?? 0) < 3);
        for (let i = 0; i < missing.length; i += 6) queue.push({ ids: missing.slice(i, i + 6) });
        failed += b.ids.filter((id) => !got.has(id) && (tries.get(id) ?? 0) >= 3).length;
      }
      limited = 0;
      if (++streak >= 10 && limit < limits.max) { limit++; streak = 0; }
    } catch (err) {
      if (signal.aborted) return;
      lastError = rawErrorText(err);
      // A 429 is mostly "too many at once"; six in a row without a success means the quota is gone.
      if (RATE_LIMIT.test(lastError) && limited < 6) {
        // Rate limited: fewer at once, wait (2, 4, 8… s with jitter), and the batch goes back to the front.
        limited++; streak = 0; limit = Math.max(1, Math.floor(limit / 2));
        queue.unshift(b);
        await sleep(1000 * 2 ** limited + Math.random() * 1000, signal);
        return;
      }
      if (FATAL.test(lastError) || RATE_LIMIT.test(lastError)) { controller.abort(); return; }
      // Anything else: split once into halves, then give the lines up.
      if (b.ids.length >= 4) { const h = Math.ceil(b.ids.length / 2); queue.push({ ids: b.ids.slice(0, h) }, { ids: b.ids.slice(h) }); }
      else failed += b.ids.length;
    }
  };
  let pumpNow = () => {};
  let started = 0;
  await new Promise<void>((done) => {
    const pump = () => {
      if (signal.aborted && active === 0) return done();
      // Before the glossary (or 1.8s timeout) is ready only the first micro-batch runs; then full concurrency opens.
      while (!signal.aborted && active < (ctxDone ? limit : 1) && (firstMicroBatch || queue.length) && (ctxDone || started === 0)) {
        started++;
        const b = next()!;
        active++;
        void one(b).finally(() => { active--; pump(); });
      }
      if (active === 0 && !firstMicroBatch && (!queue.length || signal.aborted) && ctxDone) done();
      if (active === 0 && signal.aborted) done();
    };
    pumpNow = pump;
    pump();
  });
  window.clearTimeout(ctxTimer);
  unwatch();
  playhead.dispose();
  controllers.delete(ep.id);
  const final = useJobs.getState().translations[ep.id];
  await api.setBlob(ep.id, "zh", JSON.stringify(final.items));
  void flushMemory(ep.id);
  patch("translations", ep.id, { ...final, running: false, failed, error: failed || signal.aborted ? lastError || undefined : undefined });
  // A finished machine translation goes to the shared library with the transcript (when sharing is on), so the
  // next listener of this episode opens it bilingual at once.
  if (!signal.aborted && (engine === "llm" || engine === "google") && !keep && !targeted && final.items.every((x, i) => !isUntranslated(tr.segments[i].text, x))) {
    void api.shareTranslation(
      ep.id,
      engine,
      engine === "llm" ? provider?.model ?? "" : "",
      targetZh(),
      engine === "google" ? "google" : "fast",
      PROMPT_VERSION,
    ).catch(() => {});
  }
}

/** Retranslates a single subtitle segment and persists it on success; leaves the existing array intact on failure. */
export async function retranslateLine(ep: Episode, tr: Transcript, index: number): Promise<boolean> {
  await loadTranslation(ep.id, tr.segments.length);
  const seg = tr.segments[index];
  if (!seg) return false;
  const cur = useJobs.getState().translations[ep.id];
  if (!cur || cur.running || cur.retrying?.includes(index)) return false;
  patch("translations", ep.id, { ...cur, retrying: [...(cur.retrying ?? []), index] });

  const { settings } = useStore.getState();
  const provider = providerFor(settings, "translate");
  const engine: TranslateEngine = (await llmReady("translate")) ? "llm" : "google";
  let result: string | null = null;
  try {
    if (engine === "llm" && provider) {
      let ctx: EpisodeContext | null = null;
      try { const raw = await api.getBlob(ep.id, "ctx"); ctx = raw ? JSON.parse(raw) : null; } catch { ctx = null; }
      const useRefine = settings.translateMode !== "google" && (settings.refine ?? settings.translateQuality === "best");
      const polish = settings.translateQuality === "best" && !useRefine;
      const got = await translateBatch(provider, tr.segments, { ids: [index] }, { title: ep.title, show: ep.showTitle ?? "", ctx, polish });
      let text = got.get(index) ?? null;
      if ((text == null || isUntranslated(seg.text, text)) && polish) {
        const retryGot = await translateBatch(provider, tr.segments, { ids: [index] }, { title: ep.title, show: ep.showTitle ?? "", ctx, polish: false });
        text = retryGot.get(index) ?? null;
      }
      if (text != null && !isUntranslated(seg.text, text)) result = text;
    } else {
      const out = await api.translateTexts([seg.text], targetZh());
      const text = out[0] ?? null;
      if (text != null && !isUntranslated(seg.text, text)) result = text;
    }
  } catch {
    result = null;
  }

  const latest = useJobs.getState().translations[ep.id];
  const retrying = (latest?.retrying ?? []).filter((id) => id !== index);
  if (result != null) {
    const items = [...(latest?.items ?? [])];
    items[index] = result;
    patch("translations", ep.id, { ...latest, items, retrying });
    await api.setBlob(ep.id, "zh", JSON.stringify(items));
    void remember(ep.id, seg.text, result, { e: engine, q: "fast" });
    return true;
  }
  patch("translations", ep.id, { ...latest, retrying });
  useStore.getState().notify(
    engine === "google"
      ? t("谷歌翻译没有返回中文，可以在设置里配模型再试")
      : t("这句暂时没能译成中文，可以换个模型再试"),
  );
  return false;
}

/** Starts translating a foreign-language episode as soon as its transcript is there, whichever tab is open:
 *  the subtitles on the video need the Chinese lines too. */
export function autoTranslate(ep: Episode) {
  const t = useJobs.getState().transcripts[ep.id];
  if (!t) return;
  const subMode = subtitleModeFor(useStore.getState().settings, ep);
  // Nothing to translate (a Chinese episode, or original subtitles only): the machine transcript is still
  // proofread, since the subtitles, Q&A, guide and article all read it.
  if (subMode === "original" || !needsTranslation(t)) { void proofreadInBackground(ep, t); return; }
  void loadTranslation(ep.id, t.segments.length).then(async () => {
    const job = useJobs.getState().translations[ep.id];
    if (!job || job.running || job.error || job.items.every((x) => x != null)) return;
    if (await sentenceFirst(ep, t, job)) return;
    void proofreadInBackground(ep, t);
    void translateEpisode(ep, t).catch((e) => patch("translations", ep.id, { ...useJobs.getState().translations[ep.id], running: false, error: rawErrorText(e) }));
  });
}

/** Shows the video's subtitles in another of its YouTube languages. */
export async function switchYoutubeTrack(ep: Episode, language: string, auto: boolean) {
  stopTranslation(ep.id);
  const t = await api.useYoutubeTrack(ep.id, language, auto, lang());
  useJobs.setState((s) => { const translations = { ...s.translations }; delete translations[ep.id]; return { translations, transcripts: { ...s.transcripts, [ep.id]: t } }; });
  autoTranslate(ep);
}

export function stopTranslation(id: string) {
  controllers.get(id)?.abort();
}
