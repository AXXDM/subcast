/**
 * [INPUT]: 依赖 ./api 的 Segment 类型（仅类型，运行时零依赖，node 可直接跑测试）
 * [OUTPUT]: 导出 cleanLive、isPunctuated、groupLines、joinGroup、openRuns、flatText、carryOver、isLiveGap
 * [POS]: lib 里边转边译的「行」规则。ASR 流出的碎句先按 Rust transcript::resegment 的同一规则拼成整句（滞后一组），
 *        这样转写存盘后的行与直播时翻译的行文本一致，翻译记忆直接命中；边界仍不同的行由 carryOver 按时间与文本拼回译文。
 *        liveTranslate.ts 是唯一调用方。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
// Run the tests: node src/lib/liveLines.test.ts
import type { Segment } from "./api";

// ---- 清洗（transcript::clean 的前端子集）--------------------------------------------------------------------
const MUSIC = /^\s*[[(（【]?\s*(music|音乐|applause|掌声|laughter|笑声|♪+)\s*[\])）】]?\s*$/i;

/** 去掉空行、[Music] 一类标记与紧邻的重复行。幻听词表与回声过滤留在 Rust 侧，差异由 carryOver 兜底。 */
export function cleanLive(raw: Segment[]): Segment[] {
  const out: Segment[] = [];
  for (const s of raw) {
    const text = s.text.replace(/♪/g, "").replace(/\[\]|\(\)/g, "").trim();
    if (!text || MUSIC.test(text)) continue;
    if (out.length && out[out.length - 1].text === text) continue;
    out.push(text === s.text ? s : { ...s, text });
  }
  return out;
}

// ---- 拼句（transcript::resegment 的移植）--------------------------------------------------------------------
const ENDS_SENTENCE = /[.?!。？！…"”]$/;
const endsSentence = (text: string) => ENDS_SENTENCE.test(text.trimEnd());
const chars = (s: string) => [...s].length;

/** 有标点的识别结果：至少 1/6 的行以句末标点结尾（与 Rust 同一阈值）。 */
export function isPunctuated(segs: Segment[]): boolean {
  return segs.filter((s) => endsSentence(s.text)).length * 6 >= Math.max(1, segs.length);
}

/** 当前组的发声结束：有词级时间时用末词起点加估计时长（YouTube 的 cue 结束含显示时长）。 */
function effectiveEnd(group: Segment[]): number {
  const end = Math.max(...group.map((s) => s.end));
  const words = group.flatMap((s) => s.words ?? []);
  const w = words[words.length - 1];
  if (!w) return end;
  const est = Math.min(1.5, Math.max(0.4, chars(w.w) * 0.12));
  return Math.min(w.s + est, end);
}

/**
 * 把按时间排序的碎句分组，规则逐条对应 Rust resegment：句末且时长 >1.2s、间隔 >2s、无标点时停顿 >0.65s、
 * 超长（字数或秒数）、换说话人，任一成立即断开。返回每组的成员，最后一组可能还会长。
 */
export function groupLines(segs: Segment[], punctuated: boolean): Segment[][] {
  const [maxLen, maxSecs] = punctuated ? [320, 30] : [140, 10];
  const out: Segment[][] = [];
  let cur: Segment[] | null = null;
  let text = "";
  for (const s of segs) {
    if (!cur) { cur = [s]; text = s.text; continue; }
    const eff = effectiveEnd(cur);
    const gap = s.start - eff;
    const curChars = chars(text);
    const curDur = eff - cur[0].start;
    const tooLong = curChars > maxLen || s.end - cur[0].start > maxSecs;
    const pauseBreak = !punctuated && gap > 0.65 && (curDur >= 4 || curChars >= 25);
    const newVoice = s.speaker != null && s.speaker !== cur[cur.length - 1].speaker;
    if ((punctuated && endsSentence(text) && curDur > 1.2) || gap > 2 || pauseBreak || tooLong || newVoice) {
      out.push(cur);
      cur = [s];
      text = s.text;
    } else {
      cur.push(s);
      text = joinText(text, s.text);
    }
  }
  if (cur) out.push(cur);
  return out;
}

/** Rust 的拼接：下一段以 CJK 字开头时不加空格。 */
function joinText(a: string, b: string): string {
  const first = b.codePointAt(0) ?? 0;
  return first > 0x2e80 ? a + b : `${a} ${b}`;
}

/** 一组成员合成一行（文本按 Rust 规则拼接，时间取首尾，词级时间顺接）。 */
export function joinGroup(group: Segment[]): Segment {
  const words = group.some((s) => s.words?.length) ? group.flatMap((s) => s.words ?? []) : undefined;
  const seg: Segment = {
    start: group[0].start,
    end: Math.max(...group.map((s) => s.end)),
    text: group.slice(1).reduce((t, s) => joinText(t, s.text), group[0].text),
  };
  if (words) seg.words = words;
  if (group[0].speaker) seg.speaker = group[0].speaker;
  return seg;
}

/**
 * 还没并入任何已提交行的碎句，按排序后的位置切成连续段。云端识别按块并发，块可能乱序到达：
 * 夹在已提交行之间的段已经完整（closed），只有排在最后的段还会长。
 */
export function openRuns(raw: Segment[], used: (s: Segment) => boolean): { run: Segment[]; closed: boolean }[] {
  const out: { run: Segment[]; closed: boolean }[] = [];
  let cur: Segment[] = [];
  for (const s of raw) {
    if (used(s)) {
      if (cur.length) out.push({ run: cur, closed: true });
      cur = [];
    } else cur.push(s);
  }
  if (cur.length) out.push({ run: cur, closed: false });
  return out;
}

// ---- 接续：把直播时的译文搬到存盘后的行 --------------------------------------------------------------------
/** 比较用的全文：NFKC、小写、去掉空白、标点与符号。 */
export const flatText = (s: string) => s.normalize("NFKC").toLowerCase().replace(/[\s\p{P}\p{S}]/gu, "");

const EPS = 0.05;

/**
 * 存盘后的每一行，若从同一时刻起的若干条直播行按序拼起来全文相同、且都已译出，就把这些译文按序连起来作为它的译文。
 * 拿不到的行为 null（照常进翻译队列）。只比开始时间与全文：Rust 会修剪结束时间，结束时间对不上。live 按开始时间排序。
 */
export function carryOver(finals: Segment[], live: Segment[], zhOf: (s: Segment) => string | null | undefined): (string | null)[] {
  let j = 0;
  return finals.map((f) => {
    while (j < live.length && live[j].start < f.start - EPS) j++;
    const target = flatText(f.text);
    if (!target || j >= live.length || live[j].start > f.start + EPS) return null;
    const parts: Segment[] = [];
    let acc = "";
    for (let k = j; k < live.length && acc.length < target.length; k++) {
      const piece = flatText(live[k].text);
      if (!piece || !target.startsWith(acc + piece)) break;
      acc += piece;
      parts.push(live[k]);
    }
    if (acc !== target) return null;
    const zh = parts.map(zhOf);
    return zh.every((x) => x) ? zh.join("") : null;
  });
}

// ---- 并发云端块空洞检测 --------------------------------------------------------------------------------------
/**
 * 转写进行中，判断播放头 `time` 是否已经追上进度，或落进尚未返回的早期并发块空洞里（应显示「识别中…」而非空白）。
 * `segs` 按开始时间排序，`heard` 为目前收到的最远时间戳。
 */
export function isLiveGap(segs: readonly Pick<Segment, "start" | "end">[], heard: number, time: number): boolean {
  if (time >= heard - 0.05) return true;
  if (!segs.length) return true;
  // 云端并发切块（常见 60s 一块）：第 2+ 块先返回时，开头块仍在路上（排除正常短片头音乐）。
  if (segs[0].start >= 15 && time < segs[0].start - 1.5) return true;
  // 相邻两段间出现 ≥25s 大空洞且播放头落入其中，视为中间并发块尚未返回。
  for (let i = 0; i + 1 < segs.length; i++) {
    const end = segs[i].end, nextStart = segs[i + 1].start;
    if (time <= end + 1.5) return false;
    if (time < nextStart - 1.5) return nextStart - end >= 25;
  }
  return false;
}
