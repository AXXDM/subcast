// Pure helpers for shadowing (跟读模式) pause timing and word-hit scoring.

export const SHADOW_PAUSE_MIN = 2;
export const SHADOW_PAUSE_MAX = 60;
export const SHADOW_PAUSE_PRESETS = [0, 6, 10, 15] as const;

/** Normalizes a custom pause setting: 0 means smart/adaptive, otherwise clamped integer seconds in [2, 60]. */
export function normalizeShadowPauseSec(value: number | null | undefined): number {
  if (value == null || !Number.isFinite(value) || value <= 0) return 0;
  return Math.min(SHADOW_PAUSE_MAX, Math.max(SHADOW_PAUSE_MIN, Math.round(value)));
}

/** Computes timed-mode pause duration (ms) from sentence length and optional user override (seconds). */
export function computeShadowWaitMs(sentenceDurationSec: number, pauseSec?: number | null): number {
  const fixed = normalizeShadowPauseSec(pauseSec);
  if (fixed > 0) return fixed * 1000;
  const dur = Number.isFinite(sentenceDurationSec) && sentenceDurationSec > 0 ? sentenceDurationSec : 2;
  const secs = Math.min(30, Math.max(5, Math.ceil(dur * 1.8 + 2.5)));
  return secs * 1000;
}

/** Enough of the sentence was said: every word for very short sentences (<=3), at least 70% otherwise. */
export function passesShadow(words: { ok: boolean }[]): boolean {
  const n = words.length;
  if (!n) return true;
  const got = words.filter((w) => w.ok).length;
  return n <= 3 ? got === n : got >= Math.ceil(n * 0.7);
}

/** Per-sentence hit summary for UI feedback. */
export function shadowWordStats(words: { ok: boolean }[]): { got: number; total: number; ratio: number; pct: number } {
  const total = words.length;
  const got = words.filter((w) => w.ok).length;
  const ratio = total > 0 ? got / total : 0;
  return { got, total, ratio, pct: Math.round(ratio * 100) };
}

/** Session progress including the active sentence's best attempt so retrying updates the average without double-counting. */
export function computeSessionDisplay(said: number, scoreSum: number, currentBest: number | null): { count: number; avgPct: number } {
  if (currentBest !== null) {
    const count = said + 1;
    return { count, avgPct: Math.round(((scoreSum + currentBest) / count) * 100) };
  }
  return { count: said, avgPct: said > 0 ? Math.round((scoreSum / said) * 100) : 0 };
}
