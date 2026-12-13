/**
 * [INPUT]: depends on nothing but the fixture shapes (cues {start, end, text, words?}, translations (string|null)[],
 *          ctx terms {src, zh}).
 * [OUTPUT]: exports segmentationMetrics, translationMetrics, chrF and the shared helpers round/summarize.
 * [POS]: the deterministic half of the evaluation harness; scripts/eval-translate.mjs calls it per fixture,
 *        judge.mjs is the model-scored half. Same input, same numbers: no clock, no randomness, no network.
 * [PROTOCOL]: Update this header on change, then check CLAUDE.md
 */

// ---- shared ------------------------------------------------------------------------------------------------

export const round = (v, d = 2) => Math.round((Number(v) || 0) * 10 ** d) / 10 ** d;
const percentile = (values, p) => {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(sorted.length * p) - 1)];
};
export const summarize = (values) => ({
  avg: round(values.length ? values.reduce((a, b) => a + b, 0) / values.length : 0),
  p95: round(percentile(values, 0.95)),
  max: round(values.length ? Math.max(...values) : 0),
});
const rate = (n, d) => (d ? round((n / d) * 100, 1) : 0);

/** Sound effects and music tags carry no speech: excluded from length and reading-speed checks. */
const NON_SPEECH = /^\s*[[(（【♪♫].*[\])）】♪♫]\s*$|^\s*[♪♫]+\s*$/;
const words = (text) => text.trim().split(/\s+/).filter(Boolean);

// ---- segmentation ------------------------------------------------------------------------------------------

/** Words and punctuation marks as a multiset (KISS Translator's coverage idea): what the candidate cues lost
 *  or repeated from the source text, independent of where the boundaries fell. */
const tokens = (text) => text.toLowerCase().replace(/[‘’]/g, "'").match(/[\p{L}\p{N}']+|[^\s\p{L}\p{N}']/gu) ?? [];
function counts(texts) {
  const m = new Map();
  for (const t of texts) for (const tok of tokens(t)) m.set(tok, (m.get(tok) ?? 0) + 1);
  return m;
}

/**
 * @param source  the cues the transcript started from (coverage baseline)
 * @param cues    the cues being judged (the same array when judging the transcript as it is)
 */
export function segmentationMetrics(source, cues) {
  const src = counts(source.map((c) => c.text)), out = counts(cues.map((c) => c.text));
  let total = 0, missing = 0, duplicated = 0;
  for (const [tok, n] of src) { total += n; missing += Math.max(0, n - (out.get(tok) ?? 0)); }
  for (const [tok, n] of out) duplicated += Math.max(0, n - (src.get(tok) ?? 0));

  const speech = cues.filter((c) => !NON_SPEECH.test(c.text));
  const durations = speech.map((c) => Math.max(0, c.end - c.start));
  const hasWords = cues.some((c) => c.words?.length > 1);
  // A cue that runs over a pause longer than 1s shows text while nobody says it.
  const overSilence = hasWords
    ? cues.filter((c) => (c.words ?? []).some((w, i, ws) => i > 0 && w.s - ws[i - 1].e > 1)).length
    : null;
  let overlaps = 0;
  cues.forEach((c, i) => { if (i > 0 && c.start < cues[i - 1].end - 0.01) overlaps++; });
  return {
    cues: cues.length,
    coveragePct: total ? round(((total - missing) / total) * 100) : 100,
    missingTokens: missing,
    duplicatedTokens: duplicated,
    words: summarize(speech.map((c) => words(c.text).length)),
    seconds: summarize(durations),
    under1s: durations.filter((d) => d < 1).length,
    overSilence1s: overSilence,
    overlaps,
  };
}

// ---- translation -------------------------------------------------------------------------------------------

/** Ends a sentence in the source: . ? ! … and closing quotes/brackets after them. */
const SRC_END = /[.?!…]["'”’)\]]*\s*$/;
/** Ends a sentence in the translation. */
const ZH_END = /[。？！…?!.]["'”’」』）)]*\s*$/;
/** Characters on screen: everything but whitespace (Netflix counts punctuation too). */
const screenChars = (text) => [...text.replace(/\s+/g, "")].length;
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * @param cues   source cues
 * @param items  index-aligned translations (null = untranslated)
 * @param terms  ctx glossary [{src, zh}]
 */
export function translationMetrics(cues, items, terms = []) {
  const done = cues.map((c, i) => [c, (items[i] ?? "").trim(), i]).filter(([, t]) => t);
  const speech = done.filter(([c]) => !NON_SPEECH.test(c.text));
  // Half sentence: the source cue stops mid-sentence and the translation shows it (no sentence end either).
  const half = speech.filter(([c, t]) => !SRC_END.test(c.text) && !ZH_END.test(t)).length;
  const chars = speech.map(([, t]) => screenChars(t));
  const cps = speech.map(([c, t]) => screenChars(t) / Math.max(0.1, c.end - c.start));

  // Terms: each glossary term seen ≥2 times is consistent when every occurrence uses one rendering, and that
  // rendering is the glossary's (or the source form kept as is, for names like "GPT-3").
  const termRows = [];
  for (const { src, zh } of terms) {
    if (!src || !zh) continue;
    const re = new RegExp(`(^|[^\\p{L}\\p{N}])${escapeRe(src)}($|[^\\p{L}\\p{N}])`, "iu");
    const seen = done.filter(([c]) => re.test(c.text));
    if (seen.length < 2) continue;
    const renderings = new Set(seen.map(([, t]) => (t.includes(zh) ? "glossary" : t.toLowerCase().includes(src.toLowerCase()) ? "source" : "other")));
    termRows.push({ src, zh, occurrences: seen.length, glossaryHits: seen.filter(([, t]) => t.includes(zh)).length, consistent: renderings.size === 1 && !renderings.has("other") });
  }
  return {
    translated: done.length,
    translatedPct: rate(done.length, cues.length),
    halfSentencePct: rate(half, speech.length),
    zhChars: summarize(chars),
    over16Pct: rate(chars.filter((n) => n > 16).length, speech.length),
    over32Pct: rate(chars.filter((n) => n > 32).length, speech.length),
    over9cpsPct: rate(cps.filter((v) => v > 9).length, speech.length),
    terms: {
      checked: termRows.length,
      consistentPct: termRows.length ? rate(termRows.filter((r) => r.consistent).length, termRows.length) : null,
      inconsistent: termRows.filter((r) => !r.consistent).map((r) => `${r.src}→${r.zh} (${r.glossaryHits}/${r.occurrences})`),
    },
  };
}

// ---- reference ---------------------------------------------------------------------------------------------

/** chrF (character n-gram F-score, n = 1…6, β = 2), whitespace ignored: a cheap reference metric that suits
 *  Chinese, where word-level BLEU needs a segmenter. 0–100. */
export function chrF(hyps, refs, maxN = 6, beta = 2) {
  let p = 0, r = 0, k = 0;
  for (let n = 1; n <= maxN; n++) {
    let match = 0, hypTotal = 0, refTotal = 0;
    hyps.forEach((h, i) => {
      const ref = refs[i];
      if (h == null || ref == null) return;
      const grams = (s) => { const a = [...s.replace(/\s+/g, "")], m = new Map(); for (let j = 0; j + n <= a.length; j++) { const g = a.slice(j, j + n).join(""); m.set(g, (m.get(g) ?? 0) + 1); } return m; };
      const hg = grams(h), rg = grams(ref);
      for (const [g, c] of hg) { hypTotal += c; match += Math.min(c, rg.get(g) ?? 0); }
      for (const c of rg.values()) refTotal += c;
    });
    if (!hypTotal || !refTotal) continue;
    p += match / hypTotal; r += match / refTotal; k++;
  }
  if (!k) return null;
  p /= k; r /= k;
  return p + r ? round(((1 + beta ** 2) * p * r) / (beta ** 2 * p + r) * 100, 1) : 0;
}
