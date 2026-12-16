/**
 * [INPUT]: 依赖 ./liveLines 的拼句与 carryOver；./translateQueue 的 pickLive 与 Playhead；./sentencing 的 sentenceChunk 与
 *          needsSentencing；./ai 的 translateBatch、batches、batchShape；./translationMemory 的 putMany 与 sourceKey；
 *          ./jobs 的 llmReady、concurrency、RATE_LIMIT、FATAL；./subtitlePolish 的 sentencingAsk（动态导入）；
 *          api.translateTexts（谷歌）与 ../store 的播放头、设置
 * [OUTPUT]: 导出 useLive（转写中可显示的行与译文）、beginLive、feedLive、finishLive、stopLive 与 LiveTrack 类型
 * [POS]: lib 的边转边译（方案 §V.4、期 4）。jobs.ts 的 ASR 监听把 asr.live 喂进来：碎句先成句（规则拼句，或自动字幕式的
 *        无标点结果走模型 sentenceChunk，滞后一组），再按离播放头的距离进快译队列，译文写进翻译记忆。
 *        转写存盘时 finishLive 把译文接续到存盘后的行，translateEpisode 从记忆补齐，不重译。
 *        机翻占位不在这里：machinePlaceholder.ts 读 useLive 的行自己补。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { create } from "zustand";
import { api, rawErrorText, type Episode, type Provider, type Segment, type Transcript } from "./api";
import { batches, batchShape, stripLeadingSpeakerDash, translateBatch, type Batch, type EpisodeContext } from "./ai";
import { isChinese } from "./format";
import { targetZh } from "./i18n";
import { concurrency, episodeContext, FATAL, llmReady, RATE_LIMIT, type TranslateEngine } from "./jobs";
import { carryOver, cleanLive, flatText, groupLines, isPunctuated, joinGroup, openRuns } from "./liveLines";
import { needsSentencing, sentenceChunk, type Ask, type ChunkState, type Unit } from "./sentencing";
import { subtitleModeFor } from "./settings";
import { putMany, sourceKey } from "./translationMemory";
import { isUntranslated } from "./translationCheck";
import { Playhead, pickLive } from "./translateQueue";
import { providerFor, useStore } from "../store";

// ---- 显示 --------------------------------------------------------------------------------------------------
/** 转写中可显示的轨：已成句的行与还在等下一块的碎句，按时间排序；items 与 lines 下标对齐。 */
export interface LiveTrack {
  lines: Segment[];
  items: (string | null)[];
  /** 已识别到的位置（秒）。播放头越过它即「识别中」。 */
  heard: number;
  /** 这次转写会出中文：外语原文，且字幕模式不是「仅原文」。 */
  translate: boolean;
}
export const useLive = create<Record<string, LiveTrack | undefined>>(() => ({}));
const setTrack = (id: string, track: LiveTrack | undefined) => useLive.setState((s) => ({ ...s, [id]: track }));

// ---- 参数 --------------------------------------------------------------------------------------------------
/** 云端一块的几十行同步到达：攒 250ms 再处理。 */
const FEED_DEBOUNCE_MS = 250;
/** 攒够这么多行再判断要不要模型成句（needsSentencing 至少要 5 行）。 */
const DECIDE_AT = 8;
/** 还在长的末批凑够这么多行才发（进入前瞻窗口的不等）。 */
const MIN_LINES = 8;
/** 已成句这么多行后开始做本集 ctx（摘要与术语表），之前的批不带 ctx。 */
const CTX_AT = 12;
/** 一行最多试几次；剩下的交给转写完成后的整期翻译。 */
const MAX_TRIES = 2;

const keyOf = (text: string) => sourceKey(text) ?? text;
const rawKey = (s: Segment) => `${s.start}|${s.text}`;
const byStart = (a: Segment, b: Segment) => a.start - b.start;
const sleep = (ms: number, signal: AbortSignal) => new Promise<void>((res) => {
  const t = window.setTimeout(res, ms);
  signal.addEventListener("abort", () => { window.clearTimeout(t); res(); });
});

/** 已提交的行按时间插入（云端乱序块的行会插在中间）。 */
function insertSorted(list: Segment[], seg: Segment) {
  let i = list.length;
  while (i > 0 && list[i - 1].start > seg.start) i--;
  list.splice(i, 0, seg);
}

/** 模型成句留着等下一块的末组，作为一行显示。 */
function tailLine(tail: Unit[]): Segment | null {
  if (!tail.length) return null;
  return { start: tail[0].start, end: Math.max(...tail.map((u) => u.end)), text: tail.map((u) => u.text).join(" ") };
}

// ---- 会话 --------------------------------------------------------------------------------------------------
class Session {
  readonly ep: Episode;
  readonly language: string;
  readonly ctrl = new AbortController();
  /** 清洗后的识别行（时间序）。 */
  raw: Segment[] = [];
  /** 已提交（成句完成）的行，翻译只针对它们。 */
  units: Segment[] = [];
  /** 已并入 units、或已交给模型成句的识别行。 */
  used = new Set<string>();
  /** 正在等模型成句的识别行（照常显示）。 */
  pendingModel: Segment[] = [];
  chunk: ChunkState | null = null;
  ask: Ask | null = null;
  mode: "wait" | "rule" | "model" = "wait";
  translate = false;
  engine: TranslateEngine = "google";
  provider: Provider | null = null;
  ctx: EpisodeContext | null = null;
  ctxStarted = false;
  zh = new Map<string, string>();
  /** 流式半成品：只显示，不进记忆。 */
  partial = new Map<string, string>();
  inflight = new Set<string>();
  tries = new Map<string, number>();
  active = 0;
  limit = 2;
  limited = 0;
  /** A fatal error (no key, no balance, no network): no more requests; machine placeholders still fill in. */
  halted = false;
  closing = false;
  ready: Promise<void>;
  heard = 0;
  private feedTimer = 0;
  private serial: Promise<void> = Promise.resolve();
  private playhead: Playhead;
  private unwatch: () => void;

  constructor(ep: Episode, language: string) {
    this.ep = ep;
    this.language = language;
    const s = useStore.getState();
    this.playhead = new Playhead(s.current?.id === ep.id ? s.time : 0, () => this.pump());
    this.unwatch = useStore.subscribe((st, prev) => {
      if (st.current?.id === ep.id && st.time !== prev.time) this.playhead.observe(st.time, performance.now(), st.settings.playbackRate);
      // Playback here started, or stopped elsewhere: maybe something can go now.
      if (st.current !== prev.current || st.playing !== prev.playing) this.pump();
    });
    this.ready = this.setup();
  }

  private async setup() {
    const { settings } = useStore.getState();
    this.translate = subtitleModeFor(settings, this.ep) !== "original";
    if (!this.translate) return;
    this.engine = (await llmReady("translate")) ? "llm" : "google";
    this.provider = this.engine === "llm" ? providerFor(settings, "translate") ?? null : null;
    // A share of the provider's room: the whole-episode job comes after and the user may chat meanwhile.
    this.limit = this.engine === "google" ? 3 : Math.max(1, Math.min(4, concurrency(this.provider).start));
  }

  /** Stops listening to the player; requests in flight go on. */
  private detach() {
    window.clearTimeout(this.feedTimer);
    this.playhead.dispose();
    this.unwatch();
  }

  dispose() {
    this.ctrl.abort();
    this.detach();
  }

  // ---- 进行 ----
  feed(live: Segment[]) {
    this.raw = cleanLive(live);
    this.heard = live.reduce((m, s) => Math.max(m, s.end), this.heard);
    // Chinese speech needs no translation: known from the first lines, before any machine placeholder is asked for.
    if (this.mode === "wait" && isChinese(this.language, this.raw.slice(0, 12).map((s) => s.text).join(" "))) this.translate = false;
    this.publish();
    window.clearTimeout(this.feedTimer);
    this.feedTimer = window.setTimeout(() => { this.serial = this.serial.then(() => this.commit()).catch(() => {}); }, FEED_DEBOUNCE_MS);
  }

  /** 把识别行变成已提交的行。还在长的最后一段留下末组，等下一块再定边界。 */
  private async commit() {
    await this.ready;
    if (this.ctrl.signal.aborted || this.closing) return;
    if (this.mode === "wait") {
      if (this.raw.length < DECIDE_AT) return;
      this.mode = this.translate && needsSentencing(this.raw) && this.engine === "llm" ? "model" : "rule";
      if (this.mode === "model") {
        try { this.ask = await (await import("./subtitlePolish")).sentencingAsk(); } catch { this.mode = "rule"; }
      }
    }
    const runs = openRuns(this.raw, (s) => this.used.has(rawKey(s)));
    if (this.mode === "rule") {
      const punctuated = isPunctuated(this.raw);
      for (const { run, closed } of runs) {
        const groups = groupLines(run, punctuated);
        for (const g of closed ? groups : groups.slice(0, -1)) this.accept(g, joinGroup(g));
      }
    } else {
      for (const { run, closed } of runs) {
        if (this.ctrl.signal.aborted || this.closing) return;
        run.forEach((s) => this.used.add(rawKey(s)));
        this.pendingModel = run;
        // A late cloud chunk (closed) is sentenced on its own; the open end continues the running state.
        const res = await sentenceChunk(closed ? null : this.chunk, run, this.ask!, { final: closed, signal: this.ctrl.signal });
        if (this.closing) return;
        if (!closed) this.chunk = res.state;
        this.pendingModel = [];
        for (const seg of res.segments) insertSorted(this.units, seg);
      }
    }
    this.publish();
    void this.startCtx();
    this.pump();
  }

  private accept(group: Segment[], line: Segment) {
    group.forEach((s) => this.used.add(rawKey(s)));
    insertSorted(this.units, line);
  }

  /** 收尾（同步）：剩下的识别行按规则成句，模型留着的末组照模型的边界提交。不再发新请求。 */
  close() {
    this.closing = true;
    this.detach();
    // Lines still with the sentencing model are sentenced by rule instead.
    this.pendingModel.forEach((s) => this.used.delete(rawKey(s)));
    this.pendingModel = [];
    if (this.mode === "model" && this.chunk?.tail.length) {
      const last = tailLine(this.chunk.tail);
      if (last) insertSorted(this.units, last);
      this.chunk = { tail: [], context: this.chunk.context };
    }
    const punctuated = isPunctuated(this.raw);
    for (const { run } of openRuns(this.raw, (s) => this.used.has(rawKey(s)))) {
      for (const g of groupLines(run, punctuated)) this.accept(g, joinGroup(g));
    }
  }

  // ---- 显示 ----
  publish() {
    if (this.closing) return;
    const extra = this.raw.filter((s) => !this.used.has(rawKey(s)));
    const tail = this.chunk ? tailLine(this.chunk.tail) : null;
    const lines = [...this.units, ...this.pendingModel, ...extra, ...(tail ? [tail] : [])].sort(byStart);
    const committed = new Set(this.units);
    const items = lines.map((l) => {
      if (!committed.has(l)) return null;
      const k = keyOf(l.text);
      return this.zh.get(k) ?? this.partial.get(k) ?? null;
    });
    setTrack(this.ep.id, { lines, items, heard: this.heard, translate: this.translate });
  }

  // ---- 翻译 ----
  private async startCtx() {
    if (this.ctxStarted || this.engine !== "llm" || !this.provider || this.units.length < CTX_AT) return;
    this.ctxStarted = true;
    // An existing ctx (a re-transcription) is used as it is; otherwise one is made from the lines so far. It is saved
    // like any ctx, kept across the transcript save, and remade by translateEpisode for the whole episode.
    try {
      const raw = await api.getBlob(this.ep.id, "ctx");
      if (raw) { this.ctx = JSON.parse(raw); return; }
    } catch { /* made below */ }
    const draft: Transcript = { episodeId: this.ep.id, source: "live", language: this.language, segments: this.units.slice() };
    this.ctx = await episodeContext(this.ep, draft, this.provider, this.ctrl.signal).catch(() => null);
  }

  /** Someone is listening to another episode: this one waits (the whole-episode job translates it later anyway). */
  private listeningElsewhere() {
    const s = useStore.getState();
    return !!s.current && s.current.id !== this.ep.id && s.playing;
  }

  pump() {
    if (!this.translate || this.halted || this.closing || this.ctrl.signal.aborted || this.mode === "wait" || this.listeningElsewhere()) return;
    const shape = this.engine === "llm"
      ? { ...batchShape(this.provider), lines: Math.min(16, batchShape(this.provider).lines) }
      : { lines: 16, chars: 3000, before: 0, after: 0 };
    const rate = useStore.getState().settings.playbackRate;
    while (this.active < this.limit) {
      const segs = this.units.slice();
      const done = segs.map((s) => {
        const k = keyOf(s.text);
        return this.zh.has(k) || this.inflight.has(k) || (this.tries.get(k) ?? 0) >= MAX_TRIES ? "" : null;
      });
      const queue = batches(segs, done, shape);
      const at = pickLive(queue, segs, this.playhead.settled, { rate, open: true, minLines: MIN_LINES });
      if (at < 0) return;
      this.dispatch(segs, queue[at]);
    }
  }

  private dispatch(segs: Segment[], b: Batch) {
    const keys = b.ids.map((i) => keyOf(segs[i].text));
    keys.forEach((k) => this.inflight.add(k));
    this.active++;
    void this.run(segs, b).finally(() => {
      this.active--;
      // Streamed halves of lines that didn't come back whole are dropped (the placeholder shows again).
      keys.forEach((k) => { this.inflight.delete(k); if (!this.zh.has(k)) this.partial.delete(k); });
      this.publish();
      this.pump();
    });
  }

  private async run(segs: Segment[], b: Batch) {
    const signal = this.ctrl.signal;
    try {
      let got: Map<number, string>;
      if (this.engine === "google") {
        const out = await api.translateTexts(b.ids.map((i) => segs[i].text), targetZh());
        got = new Map(b.ids.map((id, j) => [id, stripLeadingSpeakerDash(out[j] ?? "").trim()]));
      } else {
        const s = useStore.getState().settings;
        const useRefine = s.translateMode !== "google" && (s.refine ?? s.translateQuality === "best");
        got = await translateBatch(this.provider!, segs, b, {
          title: this.ep.title,
          show: this.ep.showTitle ?? "",
          ctx: this.ctx,
          signal,
          polish: s.translateQuality === "best" && !useRefine,
          onPartial: (partial) => {
            for (const [id, text] of partial) if (!isUntranslated(segs[id].text, text)) this.partial.set(keyOf(segs[id].text), text);
            this.publish();
          },
        });
      }
      if (signal.aborted) return;
      const pairs: [string, string][] = [];
      for (const id of b.ids) {
        const text = got.get(id);
        const k = keyOf(segs[id].text);
        this.partial.delete(k);
        if (text && !isUntranslated(segs[id].text, text)) { this.zh.set(k, text); pairs.push([segs[id].text, text]); }
        else this.tries.set(k, (this.tries.get(k) ?? 0) + 1);
      }
      if (pairs.length) void putMany(this.ep.id, pairs, { e: this.engine, q: "fast" });
      this.limited = 0;
      this.publish();
    } catch (e) {
      if (signal.aborted) return;
      const msg = rawErrorText(e);
      if (RATE_LIMIT.test(msg) && this.limited < 4) {
        // Fewer at once and a pause (2, 4, 8… s); the lines go back to the pool.
        this.limited++;
        this.limit = Math.max(1, Math.floor(this.limit / 2));
        await sleep(1000 * 2 ** this.limited, signal);
        return;
      }
      // No key, no balance, no network: stop here; the whole-episode job reports it after the transcription.
      if (FATAL.test(msg) || RATE_LIMIT.test(msg)) { this.halted = true; return; }
      for (const id of b.ids) { const k = keyOf(segs[id].text); this.tries.set(k, (this.tries.get(k) ?? 0) + 1); }
    }
  }
}

const sessions = new Map<string, Session>();

// ---- API ---------------------------------------------------------------------------------------------------
/** 一次转写开始：新会话替换同一集的旧会话。 */
export function beginLive(ep: Episode, language: string) {
  stopLive(ep.id);
  sessions.set(ep.id, new Session(ep, language));
  setTrack(ep.id, { lines: [], items: [], heard: 0, translate: subtitleModeFor(useStore.getState().settings, ep) !== "original" });
}

/** ASR 每来一行调用一次，传入 asr.live（按时间排序的全部识别行）。 */
export function feedLive(epId: string, live: Segment[]) {
  sessions.get(epId)?.feed(live);
}

/**
 * 转写存盘后调用：收尾成句，把已出的译文按存盘后的行写进翻译记忆（translateEpisode 由此补齐，不重译）。
 * 模型成句的结果与存盘文本逐字相同时返回这些行，调用方存回 transcript（成句不必再做一遍）；否则返回 null。
 * 进行中的请求照常完成并写进记忆。
 */
export async function finishLive(epId: string, t: Transcript): Promise<Segment[] | null> {
  const s = sessions.get(epId);
  if (!s) return null;
  sessions.delete(epId);
  s.close();
  setTrack(epId, undefined);
  const live = s.units;
  const whole = (segs: Segment[]) => flatText(segs.map((x) => x.text).join(""));
  const adopt = s.mode === "model" && live.length > 0 && whole(live) === whole(t.segments) ? live.slice() : null;
  if (s.translate && s.zh.size) {
    const target = adopt ?? t.segments;
    const carried = carryOver(target, live, (u) => s.zh.get(keyOf(u.text)));
    const pairs = target.flatMap((f, i): [string, string][] => (carried[i] ? [[f.text, carried[i]!]] : []));
    await putMany(epId, pairs, { e: s.engine, q: "fast" }).catch(() => {});
  }
  return adopt;
}

/** 转写取消或失败：停掉请求与显示。已写进记忆的译文留着，重试时直接用。 */
export function stopLive(epId: string) {
  const s = sessions.get(epId);
  if (s) { s.dispose(); sessions.delete(epId); }
  setTrack(epId, undefined);
}
