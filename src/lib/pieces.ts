/**
 * [INPUT]: depends on splitCjk from ./subtitleText.ts (pure, runtime-free, runnable under Node)
 * [OUTPUT]: exports pieces, pieceAt, timedPieces, wrapCjkLines, segmentProgress
 * [POS]: display-layer chunking and timing for long subtitle blocks in AudioSubtitles, SubtitleLine, and exports.
 *        Uses Intl.Segmenter word boundaries for long punctuation-free Chinese text and uses word-level timestamps
 *        (`seg.words`) when available so piece flips track actual speech cadence instead of uniform linear time.
 * [PROTOCOL]: Update this header on change, then check docs/ARCHITECTURE.md
 */
// Long subtitle blocks shown (and exported) a sentence-sized piece at a time.
// Run tests: node src/lib/pieces.test.ts
import { splitCjk } from "./subtitleText.ts";

/** Splits a subtitle block into reading-sized pieces: at the end of each sentence, at a comma once a piece is
 *  long enough, and between words only when a sentence runs on too long. */
const PIECES_CACHE_MAX = 300;
const piecesCache = new Map<string, string[]>();

/** Splits a subtitle block into reading-sized pieces (cached: subtitles ask for the same block many times a second). */
export function pieces(text: string, cjk: boolean): string[] {
  const key = `${cjk ? 1 : 0}|${text}`;
  const cached = piecesCache.get(key);
  if (cached) { piecesCache.delete(key); piecesCache.set(key, cached); return cached; }
  const res = split(text, cjk);
  piecesCache.set(key, res);
  if (piecesCache.size > PIECES_CACHE_MAX) {
    const oldest = piecesCache.keys().next().value;
    if (oldest !== undefined) piecesCache.delete(oldest);
  }
  return res;
}

function pushPiece(out: string[], piece: string, cjk: boolean, hard: number) {
  const trimmed = piece.trim();
  if (!trimmed) return;
  if (cjk && [...trimmed].length > hard) {
    for (const part of splitCjk(trimmed, hard)) {
      if (part.trim()) out.push(part.trim());
    }
    return;
  }
  out.push(trimmed);
}

function split(text: string, cjk: boolean): string[] {
  const soft = cjk ? 14 : 38, hard = cjk ? 30 : 80;
  // A "." inside a number ("1.5") doesn't end anything.
  const units = cjk ? text.split(/(?<=[，。！？；：、,!?;]|\.(?!\d))/) : text.split(/(?<=\s)/);
  const out: string[] = [];
  let cur = "";
  for (let n = 0; n < units.length; n++) {
    const u = units[n];
    // A sentence only ends at "." when what follows starts a new one (a capital, a digit-free quote, CJK), so
    // "raised to 1. point five" or "e.g. this" stay together.
    const nextStart = (units[n + 1] ?? "").trimStart()[0] ?? "";
    const continues = !cjk && /\.$/.test(u.trim()) && /[a-z0-9]/.test(nextStart);
    if (cur && (cur + u).trim().length > hard) { pushPiece(out, cur, cjk, hard); cur = ""; }
    cur += u;
    const t = cur.trim();
    // Initials and titles end in a full stop without ending the sentence ("J.P.", "Mr.", "U.S.").
    const last = u.trim();
    const abbrev = !cjk && /^(?:[A-Z]\.)+(?:[A-Z]\.?)?$|^(?:Mr|Mrs|Ms|Dr|St|vs|etc|Inc|Co|Jr|Sr|No|Vol)\.$/.test(last);
    if ((!abbrev && !continues && /[。！？.!?]["”')）]*$/.test(t)) || (t.length >= soft && /[，；：,;:]$/.test(t))) { pushPiece(out, t, cjk, hard); cur = ""; }
  }
  if (cur.trim()) pushPiece(out, cur, cjk, hard);
  return out.length ? out : [text];
}

/**
 * Display-layer wrapping for Chinese video overlay lines (plan §3.7):
 * - <= maxPerLine (default 16) chars: single line;
 * - <= maxPerLine * 2 chars: two balanced lines broken at word/punctuation boundaries;
 * - longer: still split into two balanced lines and marked `compact` so CSS shrinks one size step without clipping.
 */
export function wrapCjkLines(text: string, maxPerLine = 16): { lines: string[]; compact: boolean } {
  const clean = text.replace(/\s+/g, " ").trim();
  const len = [...clean].length;
  if (!clean || len <= maxPerLine) return { lines: clean ? [clean] : [], compact: false };
  const limit = len <= maxPerLine * 2 ? maxPerLine : Math.ceil(len / 2);
  const raw = splitCjk(clean, limit).map((s) => s.trim()).filter(Boolean);
  if (raw.length <= 2) return { lines: raw, compact: len > maxPerLine * 2 };
  // Merge into two balanced lines if splitCjk returned 3+ pieces.
  const mid = Math.ceil(raw.length / 2);
  return {
    lines: [raw.slice(0, mid).join(""), raw.slice(mid).join("")],
    compact: true,
  };
}

export interface TimedWord { s: number; e: number; w: string }
export interface TimedSegment { start: number; end: number; words?: TimedWord[] }

/**
 * Reading progress [0, 1] within a segment at playback time `t`.
 * Uses word-level timestamps (`seg.words`) when available so pauses and uneven speaking speed stay accurate;
 * falls back to linear progress over `[seg.start, seg.end]` when word timings are absent.
 */
export function segmentProgress(seg: TimedSegment, t: number): number {
  const words = seg.words;
  if (words && words.length >= 2) {
    let total = 0;
    const weights = new Array<number>(words.length);
    for (let i = 0; i < words.length; i++) {
      const w = words[i].w.trim().length || 1;
      weights[i] = w;
      total += w;
    }
    if (total > 0) {
      let acc = 0;
      for (let i = 0; i < words.length; i++) {
        const w = words[i];
        const wt = weights[i];
        if (t <= w.s) return Math.min(1, Math.max(0, acc / total));
        const end = Math.max(w.e, w.s + 0.02);
        if (t < end) return Math.min(1, Math.max(0, (acc + wt * ((t - w.s) / (end - w.s))) / total));
        acc += wt;
      }
      return 1;
    }
  }
  return Math.min(1, Math.max(0, (t - seg.start) / Math.max(0.5, seg.end - seg.start)));
}

/** The piece being spoken now, assuming speech is spread evenly over the block. */
export function pieceAt(text: string, cjk: boolean, progress: number): string {
  const ps = pieces(text, cjk);
  const total = ps.reduce((n, p) => n + p.length, 0);
  let acc = 0;
  for (const p of ps) { acc += p.length; if (acc / total >= progress) return p; }
  return ps[ps.length - 1];
}

/** Shorter pieces join the next one: a cue that flashes by can't be read (or said back). */
const MIN_CUE = 1;

/** Pieces of a block with times spread over it by length (as the overlay assumes speech is spread evenly). */
export function timedPieces(text: string, cjk: boolean, start: number, end: number): { start: number; end: number; text: string }[] {
  const ps = pieces(text, cjk);
  const total = ps.reduce((n, p) => n + p.length, 0) || 1;
  const out: { start: number; end: number; text: string }[] = [];
  let acc = 0;
  for (const p of ps) {
    const s = start + (end - start) * (acc / total);
    acc += p.length;
    const e = start + (end - start) * (acc / total);
    const last = out[out.length - 1];
    if (last && last.end - last.start < MIN_CUE) { last.end = e; last.text += (cjk ? "" : " ") + p; }
    else out.push({ start: s, end: e, text: p });
  }
  const last = out[out.length - 1];
  if (out.length > 1 && last.end - last.start < MIN_CUE) { const prev = out[out.length - 2]; prev.end = last.end; prev.text += (cjk ? "" : " ") + last.text; out.pop(); }
  return out;
}
