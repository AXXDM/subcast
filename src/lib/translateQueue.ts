/**
 * [INPUT]: 依赖 ./ai 的 Batch 类型（仅类型，运行时零依赖，node 可直接跑测试）
 * [OUTPUT]: 导出前瞻常量（PLACEHOLDER_LEAD_S、LOOK_AHEAD_S、SEEK_SETTLE_MS 等）、effectiveLead、batchCost、nearestBatch、
 *           splitAtPlayhead、pickLive、dueForPlaceholder、isSeek 与 Playhead 跳转去抖器
 * [POS]: lib 的翻译调度规则（方案 §4.7、§4.8、§V.4）。只决定「先译哪批、何时占位、跳转后何时重排」，不发请求。
 *        jobs.ts::translateEpisode（整期）与 liveTranslate.ts（边转边译）共用这套排序；machinePlaceholder.ts 用占位窗口。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
// Run the tests: node src/lib/translateQueue.test.ts
import type { Batch } from "./ai";

// ---- 常量 ------------------------------------------------------------------------------------------------
// read-frog 的实测值（utils/constants/subtitles.ts）：占位提前 1.5s、翻译前瞻 30s、倍速最多放大 4 倍、跳转静置 200ms。
/** 某行在这么多秒内要上屏仍无译文，就先用机翻占位。 */
export const PLACEHOLDER_LEAD_S = 1.5;
/** 播放头之后这么多秒内的行算「马上要看」：边转边译不等凑满一批就发。 */
export const LOOK_AHEAD_S = 30;
/** 倍速放大前瞻的上限。 */
export const MAX_LOOKAHEAD_RATE = 4;
/** 跳转后这么久没有新跳转，才按新位置重排。按住方向键时每 30–90ms 一跳，只为落点排一次。 */
export const SEEK_SETTLE_MS = 200;
/** 播放头偏离预期超过这么多秒算跳转（容纳时钟抖动与暂停）。 */
export const SEEK_JUMP_S = 1.5;
/** 播放头附近先跑的小批行数：一批 ~1s 回来。 */
export const MICRO_BATCH_LINES = 12;
/** 超过这么多行的批才拆出小批。 */
const SPLIT_ABOVE = 14;
/** 字幕下屏后仍保留的秒数（EpisodeView 的覆盖层规则）。 */
const HOLD_AFTER_END_S = 1.5;

export interface Span { start: number; end: number }

// ---- 前瞻 --------------------------------------------------------------------------------------------------
/** 前瞻随倍速放大：基准 × clamp(rate, 1, 4)。慢放不缩短（read-frog effectiveLookAheadMs）。 */
export function effectiveLead(baseS: number, rate: number | undefined): number {
  const r = Math.min(Math.max(rate || 1, 1), MAX_LOOKAHEAD_RATE);
  return baseS * r;
}

// ---- 优先级 ------------------------------------------------------------------------------------------------
/** 一批离播放头的代价：前方按距离；已播过的按两倍距离（回看比前瞻次要）。 */
export function batchCost(span: Span, now: number): number {
  return span.end < now ? (now - span.end) * 2 : Math.max(0, span.start - now);
}

const spanOfBatch = (b: Batch, segs: Span[]): Span => ({ start: segs[b.ids[0]].start, end: segs[b.ids[b.ids.length - 1]].end });

/** 代价最小的批的下标；队列为空时 -1。 */
export function nearestBatch(queue: Batch[], segs: Span[], now: number): number {
  let best = -1, bestCost = Infinity;
  queue.forEach((b, i) => {
    const cost = batchCost(spanOfBatch(b, segs), now);
    if (cost < bestCost) { bestCost = cost; best = i; }
  });
  return best;
}

/**
 * 把离播放头最近的大批拆成三段：播放头起 12 行的小批先跑，其余两段放回队列。
 * 队列原地修改；返回小批，没有可拆的批时返回 null。
 */
export function splitAtPlayhead(queue: Batch[], segs: Span[], now: number, size = MICRO_BATCH_LINES): Batch | null {
  const at = nearestBatch(queue, segs, now);
  if (at < 0 || queue[at].ids.length <= SPLIT_ABOVE) return null;
  const [nearest] = queue.splice(at, 1);
  const pivotRaw = nearest.ids.findIndex((id) => segs[id].end >= now);
  const pivot = pivotRaw >= 0 ? pivotRaw : 0;
  const end = Math.min(nearest.ids.length, pivot + size);
  if (pivot > 0) queue.push({ ids: nearest.ids.slice(0, pivot) });
  if (end < nearest.ids.length) queue.push({ ids: nearest.ids.slice(end) });
  return { ids: nearest.ids.slice(pivot, end) };
}

/**
 * 边转边译选下一批（方案 §V.4 第 3 步）。ASR 还在跑时（open），停在最后一行的批还会长：
 * 它凑满 minLines 行、或已进入前瞻窗口才发，免得每来一行就发一个请求。其余批按离播放头的代价选。
 * 返回批的下标，没有可发的批时返回 -1。
 */
export function pickLive(
  queue: Batch[],
  segs: Span[],
  now: number,
  o: { rate?: number; open: boolean; minLines: number },
): number {
  const windowEnd = now + effectiveLead(LOOK_AHEAD_S, o.rate);
  const last = segs.length - 1;
  let best = -1, bestCost = Infinity;
  queue.forEach((b, i) => {
    const span = spanOfBatch(b, segs);
    const growing = o.open && b.ids[b.ids.length - 1] === last;
    if (growing && b.ids.length < o.minLines && !(span.start <= windowEnd && span.end >= now)) return;
    const cost = batchCost(span, now);
    if (cost < bestCost) { bestCost = cost; best = i; }
  });
  return best;
}

// ---- 机翻占位 ----------------------------------------------------------------------------------------------
/**
 * 需要机翻占位的行（方案 §4.7）：正在屏幕上（最后一个已开始的行，含下屏后 1.5s 的保留）或 PLACEHOLDER_LEAD_S × 倍速内要上屏，且没有译文。
 * segs 按开始时间排序。最多返回 max 行，按时间先后。
 */
export function dueForPlaceholder(segs: Span[], has: (i: number) => boolean, now: number, rate?: number, max = 3): number[] {
  if (!segs.length) return [];
  const leadEnd = now + effectiveLead(PLACEHOLDER_LEAD_S, rate);
  // 最后一个 start ≤ now 的行（二分）。
  let lo = 0, hi = segs.length - 1, at = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (segs[mid].start <= now) { at = mid; lo = mid + 1; } else hi = mid - 1;
  }
  const out: number[] = [];
  // 屏幕上只有最后一个已开始的行（activeIndex 的规则），更早的行不再显示。
  for (let i = Math.max(0, at); i < segs.length && out.length < max; i++) {
    const s = segs[i];
    if (s.start > leadEnd) break;
    if (s.end + HOLD_AFTER_END_S < now || has(i)) continue;
    out.push(i);
  }
  return out;
}

// ---- 跳转去抖 ----------------------------------------------------------------------------------------------
export interface Tick { t: number; wall: number }

/** 两次观测之间是否发生了跳转：后退超过 SEEK_JUMP_S，或前进超过「经过的墙钟 × 倍速 + SEEK_JUMP_S」。 */
export function isSeek(prev: Tick, next: Tick, rate = 1): boolean {
  const dt = next.t - prev.t;
  const allowed = Math.max(0, (next.wall - prev.wall) / 1000) * Math.max(rate, 1) + SEEK_JUMP_S;
  return dt < -SEEK_JUMP_S || dt > allowed;
}

export interface Timers {
  set: (fn: () => void, ms: number) => unknown;
  clear: (handle: unknown) => void;
}
const realTimers: Timers = {
  set: (fn, ms) => setTimeout(fn, ms),
  clear: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
};

/**
 * 调度用的播放头（方案 §4.8）。正常播放时跟随实际时间；一次跳转后冻结在跳转前的位置，
 * SEEK_SETTLE_MS 内没有新跳转才落到新位置并回调 onSettle（调用方据此重排队列）。
 */
export class Playhead {
  /** 调度应当使用的时间。 */
  settled: number;
  private last: Tick | null = null;
  private timer: unknown = null;
  private readonly onSettle: (t: number) => void;
  private readonly timers: Timers;
  private readonly settleMs: number;

  // 不用参数属性：node 的 strip-only 模式不支持。
  constructor(start: number, onSettle: (t: number) => void, timers: Timers = realTimers, settleMs = SEEK_SETTLE_MS) {
    this.settled = start;
    this.onSettle = onSettle;
    this.timers = timers;
    this.settleMs = settleMs;
  }

  observe(t: number, wall: number, rate = 1): void {
    const prev = this.last;
    this.last = { t, wall };
    if (prev && isSeek(prev, this.last, rate)) {
      if (this.timer != null) this.timers.clear(this.timer);
      this.timer = this.timers.set(() => {
        this.timer = null;
        this.settled = this.last?.t ?? this.settled;
        this.onSettle(this.settled);
      }, this.settleMs);
      return;
    }
    if (this.timer == null) this.settled = t;
  }

  dispose(): void {
    if (this.timer != null) this.timers.clear(this.timer);
    this.timer = null;
  }
}
