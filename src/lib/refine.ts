/**
 * [INPUT]: depends on parseLineProtocol and stripLeadingSpeakerDash from ./lineProtocol, isUntranslated from ./translationCheck, mentions from ./terms
 *          (all pure, imported with ".ts" so node runs this file); Segment and EpisodeContext as types only.
 * [OUTPUT]: exports REFINE (tunables), defaultRefineConcurrency, groupScenes, sceneOrder, hasDraft, sceneReady, caughtUp, canSwap, overSpeed, displayLength,
 *           checkCandidate, parseCritic, findInconsistent, the five refine prompts, refineScene, consistencyPass,
 *           and the Scene / RefineLine / RefineAsk / RefineOptions / SceneStats types.
 * [POS]: the refine-tier engine of src/lib (plan §V.3, §8). Pure logic plus LLM passes behind an injected RefineAsk,
 *        like sentencing.ts. refineJob.ts is the app shell (scheduling, swaps, memory, store); eval/lib runs the same
 *        passes under node. The fast tier (ai.ts translateBatch) makes the drafts this file rewrites.
 * [PROTOCOL]: Update this header on change, then check CLAUDE.md
 */
// Run the tests: node src/lib/refine.test.ts
import type { Segment } from "./api";
import type { EpisodeContext } from "./ai";
import { parseLineProtocol, stripLeadingSpeakerDash } from "./lineProtocol.ts";
import { mentions } from "./terms.ts";
import { isUntranslated } from "./translationCheck.ts";

// ---- tunables ----------------------------------------------------------------------------------------------
// Scenes of 2–5 minutes: long enough for register and running jokes to show, short enough for one request.
// 9 chars/s is the plan's reading-speed line (§2.2). Swaps wait until a line is off screen (§8 替换规则).

export const REFINE = {
  sceneMin: 120,
  sceneMax: 300,
  sceneMaxLines: 90,
  /** A gap this long after a sentence end cuts a scene as soon as it is sceneMin long. */
  scenePause: 1.5,
  maxCps: 9,
  /** Critic → revise rounds per scene. */
  rounds: 2,
  /** Lines this close ahead of the playhead (or on screen) are not swapped. */
  holdBefore: 2,
  holdAfter: 0.5,
  /** The fast tier has caught up when every spoken line this far past the playhead is translated. */
  lookahead: 60,
  concurrency: 2,
};

/** Default background refine concurrency by provider: fast cloud APIs run 5 scenes at once, local models run 1. */
export function defaultRefineConcurrency(p?: { id?: string; baseUrl?: string; group?: string; protocol?: string } | null): number {
  if (!p) return 3;
  if (p.group === "local" && p.id !== "magpie") return 1;
  if (p.protocol === "cli") return 2;
  if (
    p.id === "magpie"
    || /deepseek|siliconflow|openrouter|openai|generativelanguage|tokendance/i.test(`${p.id ?? ""}${p.baseUrl ?? ""}`)
  ) {
    return 5;
  }
  return 3;
}

/** A run of consecutive segments, ids inclusive. */
export interface Scene { first: number; last: number; start: number; end: number }

const SENTENCE_END = /[.?!。？！…]["'”’）)\]]*\s*$/;

// ---- scenes ------------------------------------------------------------------------------------------------

/** Cuts the transcript into scenes of sceneMin–sceneMax seconds. Past sceneMin a scene ends at the first sentence end
 *  followed by a long pause; at sceneMax (or sceneMaxLines) it ends at the best cut seen since sceneMin (gap length,
 *  plus one for a sentence end). A short tail joins the scene before it. */
export function groupScenes(segments: Segment[], o = REFINE): Scene[] {
  const scenes: Scene[] = [];
  const gap = (i: number) => (i + 1 < segments.length ? Math.max(0, segments[i + 1].start - segments[i].end) : Infinity);
  const score = (i: number) => gap(i) + (SENTENCE_END.test(segments[i].text) ? 1 : 0);
  let first = 0;
  const close = (last: number) => {
    scenes.push({ first, last, start: segments[first].start, end: segments[last].end });
    first = last + 1;
  };
  for (let i = 0; i < segments.length; i++) {
    const elapsed = segments[i].end - segments[first].start;
    if (i === segments.length - 1) { close(i); break; }
    if (elapsed >= o.sceneMin && SENTENCE_END.test(segments[i].text) && gap(i) >= o.scenePause) { close(i); continue; }
    if (elapsed >= o.sceneMax || i - first + 1 >= o.sceneMaxLines) {
      let best = i;
      for (let k = i; k >= first && segments[k].end - segments[first].start >= o.sceneMin; k--) if (score(k) > score(best)) best = k;
      close(best);
      i = best;
    }
  }
  const tail = scenes[scenes.length - 1], prev = scenes[scenes.length - 2];
  if (tail && prev && tail.end - tail.start < o.sceneMin / 2 && tail.end - prev.start <= o.sceneMax * 1.25) {
    scenes.splice(-2, 2, { first: prev.first, last: tail.last, start: prev.start, end: tail.end });
  }
  return scenes;
}

/** Scene indices in refine order: the scene at (or after) the playhead and onward, then the earlier ones from the start. */
export function sceneOrder(scenes: Scene[], playhead: number): number[] {
  let at = scenes.findIndex((s) => s.end > playhead);
  if (at < 0) at = 0;
  return [...scenes.keys()].slice(at).concat([...scenes.keys()].slice(0, at));
}

/** Whether a line has a draft worth refining: spoken source and a real translation. */
export const hasDraft = (seg: Segment, zh: string | null | undefined) => !!zh?.trim() && !isUntranslated(seg.text, zh);

/** A scene can be refined once every spoken line has its draft, or the fast tier has stopped (its gaps stay gaps). */
export function sceneReady(scene: Scene, segments: Segment[], items: (string | null)[], fastRunning: boolean): boolean {
  if (!fastRunning) return true;
  for (let i = scene.first; i <= scene.last; i++) if (isUntranslated(segments[i].text, items[i])) return false;
  return true;
}

/** The fast tier has caught up with the playhead: every spoken line within `lookahead` seconds after it is translated. */
export function caughtUp(segments: Segment[], items: (string | null)[], playhead: number, lookahead = REFINE.lookahead): boolean {
  for (let i = 0; i < segments.length; i++) {
    const s = segments[i];
    if (s.end < playhead) continue;
    if (s.start > playhead + lookahead) break;
    if (isUntranslated(s.text, items[i])) return false;
  }
  return true;
}

/** Whether a line may change now: not on screen and not about to be. */
export function canSwap(seg: Segment, playhead: number, o = REFINE): boolean {
  return playhead < seg.start - o.holdBefore || playhead > seg.end + o.holdAfter;
}

/** Characters a reader reads: everything but whitespace (punctuation counts, as in the eval metrics). */
export const displayLength = (zh: string) => zh.replace(/\s+/g, "").length;

/** Whether a line reads faster than `cps` characters per second over its time on screen. */
export function overSpeed(zh: string, seconds: number, cps = REFINE.maxCps): boolean {
  return seconds > 0 && displayLength(zh) / seconds > cps;
}

// ---- deterministic checks ------------------------------------------------------------------------------------

const LEAK = /\b(?:ORIG|DRAFT|ZH|NOTE|MAX|LONG|SHORT)\s*:|\|\|/;
const LATIN_WORD = /[A-Za-z]{3,}/g;
const NUMBER = /\d+(?:[.,]\d+)?/g;

/** Why a model's line can't replace `base` (the line it rewrites), or null when it can. Every pass runs this, and a
 *  rejected line keeps `base`: a refine step never makes a line worse than the fast draft by these measures. */
export function checkCandidate(src: string, base: string, cand: string | undefined): string | null {
  const c = cand?.trim() ?? "";
  if (!c) return "empty";
  if (LEAK.test(c)) return "protocol leak";
  if (isUntranslated(src, c)) return "untranslated";
  const latin = (s: string) => s.match(LATIN_WORD)?.length ?? 0;
  if (latin(c) - latin(base) >= 3) return "untranslated English run";
  const lb = displayLength(base), lc = displayLength(c);
  if (lb >= 6 && (lc / lb < 0.4 || lc / lb > 2)) return "length ratio";
  const nums = new Set(c.match(NUMBER) ?? []);
  for (const n of base.match(NUMBER) ?? []) if (!nums.has(n)) return `number ${n} lost`;
  return null;
}

// ---- critic protocol -----------------------------------------------------------------------------------------

export interface Flag { category: string; note: string }

/** Parses `id|category|note` lines (verdicts like `id|ok` parse with an empty note). Unknown ids and "OK" are ignored. */
export function parseCritic(answer: string, ids: number[]): Map<number, Flag> {
  const want = new Set(ids), out = new Map<number, Flag>();
  for (const raw of answer.replace(/^```[^\n]*\n?|\n?```\s*$/g, "").split(/\r?\n/)) {
    const m = raw.trim().match(/^(?:\[|【)?(\d+)(?:\]|】)?\s*[|｜]\s*([A-Za-z]+)\s*(?:[|｜]\s*(.*))?$/);
    if (!m) continue;
    const id = Number(m[1]);
    if (want.has(id) && !out.has(id)) out.set(id, { category: m[2].toLowerCase(), note: (m[3] ?? "").trim() });
  }
  return out;
}

// ---- consistency (§4.4) ----------------------------------------------------------------------------------------

export interface TermIssue { id: number; term: string; want: string }

const renders = (zh: string, want: string) => zh.toLowerCase().includes(want.toLowerCase());

/** Lines that render a glossary term or speaker name otherwise than ctx says, for terms said on ≥2 lines. A source
 *  word with two glossary meanings is skipped: which rendering a line needs is the model's call, not a string test. */
export function findInconsistent(lines: { id: number; src: string; zh: string }[], ctx?: EpisodeContext | null): TermIssue[] {
  if (!ctx) return [];
  const pairs: { term: string; want: string }[] = [];
  const count = new Map<string, number>();
  for (const x of ctx.terms ?? []) count.set(x.src.toLowerCase(), (count.get(x.src.toLowerCase()) ?? 0) + 1);
  for (const x of ctx.terms ?? []) if (x.zh?.trim() && count.get(x.src.toLowerCase()) === 1) pairs.push({ term: x.src, want: x.zh.trim() });
  for (const p of ctx.speakers ?? []) if (p.zh?.trim() && p.zh.trim() !== p.name) pairs.push({ term: p.name, want: p.zh.trim() });
  const out: TermIssue[] = [];
  const lower = lines.map((l) => l.src.toLowerCase());
  for (const { term, want } of pairs) {
    const hits = lines.filter((_, i) => mentions(lower[i], term));
    if (hits.length < 2) continue;
    for (const l of hits) if (!renders(l.zh, want)) out.push({ id: l.id, term, want });
  }
  return out;
}

// ---- prompts -----------------------------------------------------------------------------------------------
// Short, rigid, one positive example each: Flash-class models follow form, and an edge case shown in an example
// gets copied (plan §4.9). `brief` is ai.ts contextBlock: the same bytes for every request of an episode.

type Variant = "zh-CN" | "zh-TW";
const variantName = (v: Variant) => (v === "zh-TW" ? "Traditional Chinese (繁體中文)" : "Simplified Chinese"); // i18n-ignore
const pick = (v: Variant, cn: string, tw: string) => (v === "zh-TW" ? tw : cn);

// i18n-ignore-start (prompts sent to the model)
export const REWRITE_SYSTEM = (v: Variant, brief: string) => `You rewrite one scene of ${variantName(v)} podcast/video subtitles so it reads like natural spoken ${variantName(v)}.
Each input line: id|ORIG: source (may start with [speaker]) || DRAFT: current translation.
Rules:
1. Keep every fact, name, number, negation, hedge and joke of ORIG. Add, explain or drop nothing.
2. Each id keeps its own content. Never merge, split or move content between ids.
3. Sound like the speaker: casual stays casual; keep each person's register and forms of address.
4. Remove translationese: source word order, idioms translated word for word, needless 被/的/一个, stiff written words in speech. Drop any leading speaker dash ("- ").
5. Use GLOSSARY renderings only, never the source term in parentheses.
6. If DRAFT is already natural and correct, return it unchanged.
Output ONLY id|text lines, one per input id, in input order. No commentary.
Example input:
7|ORIG: That's not gonna fly with the board. || DRAFT: ${pick(v, "那不会和董事会一起飞。", "那不會和董事會一起飛。")}
Example output:
7|${pick(v, "董事会那关肯定过不去。", "董事會那關肯定過不去。")}

${brief}`;

export const CRITIC_SYSTEM = (v: Variant, brief: string) => `You are a strict reviewer of ${variantName(v)} subtitle translations. Compare each ZH with its ORIG.
Each input line: id|ORIG: source || ZH: translation.
Flag only real errors, by MQM category:
accuracy = mistranslation, omission, addition, wrong negation or number
terminology = GLOSSARY or a name not followed
fluency = ungrammatical or translationese ${variantName(v)}
style = wrong register for the speaker
Output one line per flagged id: id|category|what to fix, in Chinese, under 30 characters.
Output only OK when nothing needs fixing. No commentary.
Example output:
12|accuracy|${pick(v, "漏了否定：原文是“不会”", "漏了否定：原文是「不會」")}

${brief}`;

export const REVISE_SYSTEM = (v: Variant, brief: string) => `You fix ${variantName(v)} subtitle lines following a reviewer's notes.
Each input line: id|ORIG: source || ZH: current translation || NOTE: what to fix.
Rules:
1. Apply the NOTE and change nothing else. Keep every fact, number, negation and hedge of ORIG.
2. Each id keeps its own content. Never merge or move content between ids.
3. Use GLOSSARY renderings only, never the source term in parentheses.
Output ONLY id|text lines, one per input id. No commentary.
Example input:
12|ORIG: I wouldn't bet on it. || ZH: ${pick(v, "我会押注它。", "我會押注它。")} || NOTE: 漏了否定
Example output:
12|${pick(v, "这事我可不敢打包票。", "這事我可不敢打包票。")}

${brief}`;

export const TRIM_SYSTEM = (v: Variant) => `You shorten ${variantName(v)} subtitle lines that are too long to read in time.
Each input line: id|MAX: n || ORIG: source || ZH: current translation.
Rules:
1. Rewrite ZH in at most n characters by cutting redundancy: fillers, repeated words, wordy phrasing.
2. Never drop a fact, name, number, negation or hedge. If that is impossible, return ZH unchanged.
3. Each id keeps its own content.
Output ONLY id|text lines, one per input id. No commentary.
Example input:
4|MAX: 12 || ORIG: And so, basically, what we ended up doing was raising prices. || ZH: ${pick(v, "所以基本上我们最后最终做的事情就是提高了价格。", "所以基本上我們最後最終做的事情就是提高了價格。")}
Example output:
4|${pick(v, "所以我们最后涨了价。", "所以我們最後漲了價。")}`;

export const VERIFY_SYSTEM = (v: Variant) => `You check that shortened ${variantName(v)} subtitle lines lost no information.
Each input line: id|LONG: original line || SHORT: shortened line.
For each id output id|ok when SHORT keeps every fact, name, number, negation and hedge of LONG; otherwise id|lost|what is missing.
Output only those lines. No commentary.
Example output:
4|ok`;

const termNote = (v: Variant, term: string, want: string) => pick(v, `术语统一：「${term}」译作「${want}」`, `術語統一：「${term}」譯作「${want}」`);
// i18n-ignore-end

// ---- passes ------------------------------------------------------------------------------------------------

/** One model request. "writer" rewrites (the refine model); "reviewer" judges (the review model, thinking harder). */
export type RefineAsk = (role: "writer" | "reviewer", system: string, user: string, signal?: AbortSignal) => Promise<string>;

export interface RefineLine { id: number; src: string; draft: string; start: number; end: number; speaker?: string }

export interface RefineOptions {
  variant: Variant;
  /** ai.ts contextBlock(title, show, ctx). */
  brief: string;
  ctx?: EpisodeContext | null;
  signal?: AbortSignal;
  rounds?: number;
  maxCps?: number;
}

export interface SceneStats {
  rewritten: number; flagged: number; revised: number; trimmed: number; rejected: number;
  /** Messages of requests that failed (the scene kept what it had). */
  errors: string[];
}
const newStats = (): SceneStats => ({ rewritten: 0, flagged: 0, revised: 0, trimmed: 0, rejected: 0, errors: [] });

const flat = (s: string) => s.replace(/\r?\n/g, " ").trim();
const orig = (l: RefineLine) => `${l.speaker ? `[${l.speaker}] ` : ""}${flat(l.src)}`;

/** Runs a request; a failure other than cancelling counts as "no answer" (noted in stats), so the scene keeps what it has. */
async function tryAsk(ask: RefineAsk, role: "writer" | "reviewer", system: string, user: string, stats: SceneStats, signal?: AbortSignal): Promise<string | null> {
  try { return await ask(role, system, user, signal); }
  catch (e) {
    if (signal?.aborted) throw e;
    stats.errors.push(e instanceof Error ? e.message : String(e));
    return null;
  }
}

/** Takes each parsed line that passes checkCandidate against `base`; returns the ids that changed. */
function accept(lines: RefineLine[], cur: Map<number, string>, got: Map<number, string>, stats: SceneStats, extra?: (l: RefineLine, c: string) => boolean): number[] {
  const changed: number[] = [];
  for (const l of lines) {
    const raw = got.get(l.id);
    if (raw == null) continue;
    const c = stripLeadingSpeakerDash(raw).trim();
    const base = cur.get(l.id)!;
    if (c === base) continue;
    if (checkCandidate(l.src, base, c) || (extra && !extra(l, c))) { stats.rejected++; continue; }
    cur.set(l.id, c);
    changed.push(l.id);
  }
  return changed;
}

/** Refines one scene: expressive rewrite of the drafts, critic → revise (≤ rounds), then display fit. Returns the
 *  final text of every line given (unchanged lines keep their draft) and what happened. `ok` is false when the
 *  rewrite or the first review got no answer: the scene is not refined yet and should be tried again later.
 *  Only cancelling throws. */
export async function refineScene(lines: RefineLine[], ask: RefineAsk, o: RefineOptions): Promise<{ out: Map<number, string>; stats: SceneStats; ok: boolean }> {
  const stats = newStats();
  const cur = new Map(lines.map((l) => [l.id, stripLeadingSpeakerDash(l.draft).trim()]));
  const ids = lines.map((l) => l.id);
  const byId = new Map(lines.map((l) => [l.id, l]));
  if (!lines.length) return { out: cur, stats, ok: true };

  // (a) expressive rewrite of the whole scene
  const rewrite = await tryAsk(ask, "writer", REWRITE_SYSTEM(o.variant, o.brief), lines.map((l) => `${l.id}|ORIG: ${orig(l)} || DRAFT: ${cur.get(l.id)}`).join("\n"), stats, o.signal);
  if (!rewrite) return { out: cur, stats, ok: false };
  stats.rewritten = accept(lines, cur, parseLineProtocol(rewrite, ids), stats).length;

  // (b)+(c) critic, then revise the flagged lines with its notes; a 2nd review runs only when round 0 caught accuracy errors.
  let review = ids;
  for (let round = 0; round < (o.rounds ?? REFINE.rounds) && review.length; round++) {
    const answer = await tryAsk(ask, "reviewer", CRITIC_SYSTEM(o.variant, o.brief), review.map((id) => `${id}|ORIG: ${orig(byId.get(id)!)} || ZH: ${cur.get(id)}`).join("\n"), stats, o.signal);
    if (!answer) { if (round === 0) return { out: cur, stats, ok: false }; break; }
    const flags = parseCritic(answer, review);
    if (!flags.size) break;
    stats.flagged += flags.size;
    const hasAccuracy = [...flags.values()].some((f) => f.category === "accuracy");
    const flagged = lines.filter((l) => flags.has(l.id));
    const fixed = await tryAsk(ask, "writer", REVISE_SYSTEM(o.variant, o.brief), flagged.map((l) => {
      const f = flags.get(l.id)!;
      return `${l.id}|ORIG: ${orig(l)} || ZH: ${cur.get(l.id)} || NOTE: ${f.category}${f.note ? `: ${flat(f.note)}` : ""}`;
    }).join("\n"), stats, o.signal);
    if (!fixed) break;
    review = accept(flagged, cur, parseLineProtocol(fixed, flagged.map((l) => l.id)), stats);
    stats.revised += review.length;
    if (!hasAccuracy) break;
  }

  // (d) display fit: only lines that read too fast; the reviewer confirms nothing was lost
  const cps = o.maxCps ?? REFINE.maxCps;
  const slow = lines.filter((l) => overSpeed(cur.get(l.id)!, l.end - l.start, cps));
  if (slow.length) {
    const max = (l: RefineLine) => Math.max(4, Math.floor(cps * (l.end - l.start)));
    const trimmed = await tryAsk(ask, "writer", TRIM_SYSTEM(o.variant), slow.map((l) => `${l.id}|MAX: ${max(l)} || ORIG: ${orig(l)} || ZH: ${cur.get(l.id)}`).join("\n"), stats, o.signal);
    if (trimmed) {
      const shorter = new Map<number, string>();
      for (const [id, c] of parseLineProtocol(trimmed, slow.map((l) => l.id))) {
        const l = byId.get(id)!, base = cur.get(id)!;
        if (displayLength(c) < displayLength(base) && !checkCandidate(l.src, base, c)) shorter.set(id, c.trim());
      }
      if (shorter.size) {
        const verdict = await tryAsk(ask, "reviewer", VERIFY_SYSTEM(o.variant), [...shorter].map(([id, c]) => `${id}|LONG: ${cur.get(id)} || SHORT: ${c}`).join("\n"), stats, o.signal);
        const ok = verdict ? parseCritic(verdict, [...shorter.keys()]) : new Map<number, Flag>();
        for (const [id, c] of shorter) if (ok.get(id)?.category === "ok") { cur.set(id, c); stats.trimmed++; }
      }
    }
  }
  return { out: cur, stats, ok: true };
}

/** Episode-wide consistency (§4.4): lines whose term or name rendering departs from ctx are fixed in one request.
 *  Returns only the lines that changed and now use the wanted rendering. */
export async function consistencyPass(lines: RefineLine[], ask: RefineAsk, o: RefineOptions): Promise<Map<number, string>> {
  const issues = findInconsistent(lines.map((l) => ({ id: l.id, src: l.src, zh: l.draft })), o.ctx);
  if (!issues.length) return new Map();
  const notes = new Map<number, TermIssue[]>();
  for (const x of issues) notes.set(x.id, [...(notes.get(x.id) ?? []), x]);
  const todo = lines.filter((l) => notes.has(l.id));
  const stats = newStats();
  const answer = await tryAsk(ask, "writer", REVISE_SYSTEM(o.variant, o.brief), todo.map((l) =>
    `${l.id}|ORIG: ${orig(l)} || ZH: ${l.draft.trim()} || NOTE: ${notes.get(l.id)!.map((x) => termNote(o.variant, x.term, x.want)).join("; ")}`).join("\n"), stats, o.signal);
  if (!answer) return new Map();
  const cur = new Map(todo.map((l) => [l.id, l.draft.trim()]));
  const changed = accept(todo, cur, parseLineProtocol(answer, todo.map((l) => l.id)), stats, (l, c) => notes.get(l.id)!.every((x) => renders(c, x.want)));
  return new Map(changed.map((id) => [id, cur.get(id)!]));
}
