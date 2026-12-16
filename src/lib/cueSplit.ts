/**
 * [INPUT]: 依赖 ./api 的 Segment 类型（仅类型，运行时零依赖，node 可直接跑测试）
 * [OUTPUT]: 导出 PIECE_MARK、sentenceGroups、splitPieces、fixGlue、charBudgets
 * [POS]: 快译档的「整句送译、拆回各行」。ai.ts translateBatch 用 sentenceGroups 把一句话的几条 cue 合成一行送译，
 *        用 splitPieces 把整句译文按 ‖ 拆回各 cue；charBudgets 给语速快的句子一个中文字数上限。
 *        cue 本身不变：items[] 仍按行存，存储、共享、剪辑导出都不受影响（借鉴 Baocut 的「先整句译，再拆行」）。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
// Run the tests: node src/lib/cueSplit.test.ts
import type { Segment } from "./api";

// ---- 常量 ------------------------------------------------------------------------------------------------
/** 整句里 cue 之间的分隔符。罕见字符，模型不会与原文混淆，`id|text` 行协议也不受影响。 */
export const PIECE_MARK = "‖";
const SENTENCE_END = /[.?!。？！…]["'”’）)\]]*\s*$/;
/** 一组最多几条 cue、多少字符：防止无标点的转写把整段并成一句。 */
const MAX_GROUP_CUES = 4;
const MAX_GROUP_CHARS = 360;
/** 超过这个静音就不算同一句（与成句的硬边界一致）。 */
const MAX_GAP_S = 1.0;
/** 中文每秒阅读字数（Baocut 与精修档同值）。 */
const ZH_CPS = 9;
/** 一个英文词约合几个汉字，用来估计自然译文长度。 */
const ZH_PER_WORD = 1.6;
/** 不能出现在行首的黏着字与标点：出现时并回上一行行尾。 */
const GLUE_HEAD = /^[的了吗呢吧着过地得么嘛啊呀哦，。、；：？！…）」』”’》]+/;
/** 拆分时优先落在这些字符之后。 */
const SOFT_BREAK = /[，。、；：？！…,;:!?\s]/;

// ---- ① 分组 ------------------------------------------------------------------------------------------------
/**
 * 把一批行（ids 已按顺序）分成句子组：上一条没以句末标点结束、间隔 ≤1s、同一说话人，就与下一条同组。
 * 单条组照旧逐行翻译；多条组合成一行送译。
 */
export function sentenceGroups(segments: Segment[], ids: number[]): number[][] {
  const out: number[][] = [];
  let cur: number[] = [], chars = 0;
  for (const id of ids) {
    const seg = segments[id];
    const prev = cur.length ? segments[cur[cur.length - 1]] : null;
    const joins = prev != null
      && cur[cur.length - 1] === id - 1
      && !SENTENCE_END.test(prev.text)
      && seg.start - prev.end <= MAX_GAP_S
      && seg.speaker === prev.speaker
      && cur.length < MAX_GROUP_CUES
      && chars + seg.text.length <= MAX_GROUP_CHARS;
    if (!joins && cur.length) { out.push(cur); cur = []; chars = 0; }
    cur.push(id);
    chars += seg.text.length;
  }
  if (cur.length) out.push(cur);
  return out;
}

// ---- ② 字数预算 --------------------------------------------------------------------------------------------
const latinWords = (s: string) => (s.match(/[\p{L}\p{N}]+(?:['’][\p{L}]+)?/gu) ?? []).length;

/**
 * 语速快的组：按时长 × 9 字/秒给中文字数上限。只列出估计的自然译文会超出预算的组，
 * 其余组不加约束（预算是提示，不能为它丢信息）。键是组首 id。
 */
export function charBudgets(segments: Segment[], groups: number[][]): Map<number, number> {
  const out = new Map<number, number>();
  for (const g of groups) {
    const first = segments[g[0]], last = segments[g[g.length - 1]];
    const dur = Math.max(0, last.end - first.start);
    const budget = Math.max(4, Math.floor(dur * ZH_CPS));
    const text = g.map((id) => segments[id].text).join(" ");
    const natural = latinWords(text) * ZH_PER_WORD;
    if (natural > budget * 1.15) out.set(g[0], budget);
  }
  return out;
}

// ---- ③ 拆回各行 --------------------------------------------------------------------------------------------
/** 黏着字和行首标点并回上一行；并完为空的行由后续均分兜底。 */
export function fixGlue(pieces: string[]): string[] {
  const out = pieces.map((p) => p.trim());
  for (let k = 1; k < out.length; k++) {
    const head = out[k].match(GLUE_HEAD)?.[0];
    if (!head || head.length >= out[k].length) continue;
    out[k - 1] += head;
    out[k] = out[k].slice(head.length).trimStart();
  }
  return out;
}

/** 按原文各段字数的比例切开整句译文，切点就近落在标点或空格之后，不切开拉丁词。 */
function proportionalSplit(text: string, weights: number[]): string[] {
  const chars = [...text];
  const n = weights.length;
  if (n <= 1) return [text.trim()];
  const total = weights.reduce((a, b) => a + b, 0) || n;
  const cuts: number[] = [];
  let acc = 0;
  for (let k = 0; k < n - 1; k++) {
    acc += weights[k] || total / n;
    const ideal = Math.round((acc / total) * chars.length);
    const lo = Math.max((cuts[cuts.length - 1] ?? 0) + 1, 1);
    const hi = chars.length - (n - 1 - k);
    const reach = Math.max(2, Math.round(chars.length / n / 3));
    let best = Math.min(Math.max(ideal, lo), hi), bestScore = -Infinity;
    for (let at = Math.max(lo, ideal - reach); at <= Math.min(hi, ideal + reach); at++) {
      const before = chars[at - 1] ?? "", after = chars[at] ?? "";
      if (/[A-Za-z0-9]/.test(before) && /[A-Za-z0-9]/.test(after)) continue; // 不切开拉丁词
      const score = (SOFT_BREAK.test(before) ? 3 : 0) - Math.abs(at - ideal) / reach;
      if (score > bestScore) { bestScore = score; best = at; }
    }
    cuts.push(best);
  }
  const out: string[] = [];
  let from = 0;
  for (const c of [...cuts, chars.length]) { out.push(chars.slice(from, c).join("").trim()); from = c; }
  return out;
}

/**
 * 整句译文 → 各 cue 的译文。模型给出的 ‖ 数正确且每段非空时照用；否则把整句按原文字数比例生拆
 * （电影字幕也常如此：句子译准比逐段对照更重要）。最后修正黏着字。
 */
export function splitPieces(text: string, sources: string[]): string[] {
  const n = sources.length;
  const given = text.split(PIECE_MARK).map((p) => p.trim());
  if (n === 1) return [given.join("")];
  if (given.length === n && given.every((p, k) => p || !sources[k].trim())) {
    const glued = fixGlue(given);
    if (glued.every((p, k) => p || !sources[k].trim())) return glued;
  }
  const whole = given.filter(Boolean).join("");
  const weights = sources.map((s) => Math.max(1, latinWords(s) + (s.match(/[㐀-鿿]/g) ?? []).length / 2));
  const split = fixGlue(proportionalSplit(whole, weights));
  return split.every(Boolean) ? split : proportionalSplit(whole, weights);
}
