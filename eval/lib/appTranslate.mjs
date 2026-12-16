/**
 * [INPUT]: depends on node:module register (resolve hooks) and Node's TypeScript type stripping (22.6+) to load
 *          src/lib/ai.ts as the app ships it; on apiStub.mjs for llmChat; on env TRANSLATE_BASE_URL,
 *          TRANSLATE_API_KEY, TRANSLATE_MODEL for the translator endpoint (OpenAI-compatible).
 * [OUTPUT]: exports translatorConfig, translateWithApp(transcript, ctx, opts) → { items, ms, firstBatchMs, calls } and
 *           refineWithApp(transcript, ctx, items, opts) → { items, ms, calls, refine } (the refine tier, --refine).
 * [POS]: the translation-run mode of the evaluation harness: same prompts, batching, line protocol, salvage and
 *        polish as the app (ai.ts batches/batchShape/translateBatch), with the Tauri bridge swapped for fetch.
 *        It does not run jobs.ts scheduling (playhead order, adaptive concurrency), only a fixed worker pool.
 *        refineWithApp runs src/lib/refine.ts (scenes, rewrite, critic, revise, display fit, consistency) the same
 *        way; REFINE_MODEL / REVIEW_MODEL override the writer and reviewer models on the same endpoint. It does not
 *        run refineJob.ts (playhead order, swaps, memory).
 * [PROTOCOL]: Update this header on change, then check CLAUDE.md
 */
import { register } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = fileURLToPath(new URL("../..", import.meta.url));
const SRC = pathToFileURL(`${root}src/`).href;
const STUB = new URL("./apiStub.mjs", import.meta.url).href;

// The app imports without extensions ("./api", "../locales/en") for Vite; node needs ".ts". Inside src/,
// "./api" from src/lib is the Tauri bridge and becomes the stub.
const HOOKS = `
const SRC = ${JSON.stringify(SRC)}, STUB = ${JSON.stringify(STUB)};
export async function resolve(spec, ctx, next) {
  if (ctx.parentURL?.startsWith(SRC) && /^\\.{1,2}\\//.test(spec)) {
    if (spec === "./api" && ctx.parentURL.startsWith(SRC + "lib/")) return { url: STUB, shortCircuit: true };
    if (!/\\.[cm]?[jt]sx?$/.test(spec)) return next(spec + ".ts", ctx);
  }
  return next(spec, ctx);
}`;
let registered = false;
const ensureHooks = () => { if (!registered) { register(`data:text/javascript,${encodeURIComponent(HOOKS)}`); registered = true; } };

export function translatorConfig(env = process.env) {
  const { TRANSLATE_BASE_URL: baseUrl, TRANSLATE_API_KEY: key, TRANSLATE_MODEL: model } = env;
  return baseUrl && model ? { baseUrl: baseUrl.replace(/\/+$/, ""), key, model } : null;
}

/** llmChat over fetch, non-streaming: onDelta gets the whole answer once. */
function llmOverFetch(cfg, stats) {
  return async ({ system, messages, maxTokens, onDelta, signal }) => {
    stats.calls++;
    const res = await fetch(`${cfg.baseUrl}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(cfg.key ? { authorization: `Bearer ${cfg.key}` } : {}) },
      body: JSON.stringify({ model: cfg.model, messages: [{ role: "system", content: system }, ...messages.map(({ role, content }) => ({ role, content }))], ...(maxTokens ? { max_tokens: maxTokens } : {}) }),
      signal,
    });
    if (!res.ok) throw new Error(`translate HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
    const data = await res.json();
    const u = data.usage ?? {};
    stats.inputTokens += u.prompt_tokens ?? 0;
    stats.outputTokens += u.completion_tokens ?? 0;
    stats.cachedTokens += u.prompt_tokens_details?.cached_tokens ?? u.prompt_cache_hit_tokens ?? 0;
    const text = data.choices?.[0]?.message?.content ?? "";
    onDelta?.(text);
    return text;
  };
}

/**
 * Translates every cue of a fixture with the app's own code.
 * @param tr   { title, show, segments }
 * @param ctx  EpisodeContext or null
 */
export async function translateWithApp(tr, ctx, { cfg = translatorConfig(), workers = 4, polish = false } = {}) {
  if (!cfg) throw new Error("set TRANSLATE_BASE_URL and TRANSLATE_MODEL (and TRANSLATE_API_KEY) for --translate");
  ensureHooks();
  const stats = { calls: 0, inputTokens: 0, outputTokens: 0, cachedTokens: 0 };
  globalThis.__EVAL_LLM__ = llmOverFetch(cfg, stats);
  const ai = await import(`${SRC}lib/ai.ts`);
  const provider = { id: "eval", name: "eval", protocol: "openai", baseUrl: cfg.baseUrl, model: cfg.model, needsKey: Boolean(cfg.key), group: "provider" };
  const segs = tr.segments;
  const items = segs.map(() => null);
  const queue = ai.batches(segs, items, ai.batchShape(provider));
  const t0 = performance.now();
  let firstBatchMs = null;
  const work = async () => {
    for (let b = queue.shift(); b; b = queue.shift()) {
      try {
        const out = await ai.translateBatch(provider, segs, b, { title: tr.title ?? "", show: tr.show ?? "", ctx, polish });
        for (const [i, text] of out) items[i] = text;
      } catch (e) { console.warn(`  batch ${b.ids[0]}–${b.ids.at(-1)} failed: ${e.message}`); }
      firstBatchMs ??= Math.round(performance.now() - t0);
    }
  };
  await Promise.all(Array.from({ length: workers }, work));
  return { items, ms: Math.round(performance.now() - t0), firstBatchMs, model: cfg.model, ...stats };
}

/**
 * Refines a translated fixture with the app's refine engine: every scene in order, then the consistency pass.
 * @param tr     { title, show, segments }
 * @param ctx    EpisodeContext or null
 * @param items  the fast-tier translation, index-aligned with tr.segments
 */
export async function refineWithApp(tr, ctx, items, { cfg = translatorConfig(), workers = 2, env = process.env } = {}) {
  if (!cfg) throw new Error("set TRANSLATE_BASE_URL and TRANSLATE_MODEL (and TRANSLATE_API_KEY) for --refine");
  ensureHooks();
  const stats = { calls: 0, inputTokens: 0, outputTokens: 0, cachedTokens: 0 };
  const writerModel = env.REFINE_MODEL || cfg.model, reviewerModel = env.REVIEW_MODEL || writerModel;
  const writer = llmOverFetch({ ...cfg, model: writerModel }, stats), reviewer = llmOverFetch({ ...cfg, model: reviewerModel }, stats);
  const ask = (role, system, user, signal) => (role === "writer" ? writer : reviewer)({ system, messages: [{ role: "user", content: user }], maxTokens: 16000, signal });
  const ai = await import(`${SRC}lib/ai.ts`);
  const rf = await import(`${SRC}lib/refine.ts`);
  const segs = tr.segments, out = [...items];
  const o = { variant: "zh-CN", brief: ai.contextBlock(tr.title ?? "", tr.show ?? "", ctx), ctx };
  const totals = { scenes: 0, failedScenes: 0, rewritten: 0, flagged: 0, revised: 0, trimmed: 0, rejected: 0, consistencyFixed: 0 };
  const lineOf = (i, draft) => ({ id: i, src: segs[i].text, draft, start: segs[i].start, end: segs[i].end, speaker: segs[i].speaker });
  const queue = rf.groupScenes(segs);
  totals.scenes = queue.length;
  const t0 = performance.now();
  const work = async () => {
    for (let sc = queue.shift(); sc; sc = queue.shift()) {
      const lines = [];
      for (let i = sc.first; i <= sc.last; i++) if (rf.hasDraft(segs[i], items[i])) lines.push(lineOf(i, items[i]));
      const r = await rf.refineScene(lines, ask, o);
      if (!r.ok) { totals.failedScenes++; console.warn(`  scene ${sc.first}–${sc.last} kept drafts: ${r.stats.errors[0] ?? "no answer"}`); continue; }
      for (const [id, text] of r.out) out[id] = text;
      for (const k of ["rewritten", "flagged", "revised", "trimmed", "rejected"]) totals[k] += r.stats[k];
    }
  };
  await Promise.all(Array.from({ length: workers }, work));
  const all = [];
  out.forEach((x, i) => { if (rf.hasDraft(segs[i], x)) all.push(lineOf(i, x)); });
  const fixed = await rf.consistencyPass(all, ask, o);
  for (const [id, text] of fixed) out[id] = text;
  totals.consistencyFixed = fixed.size;
  return { items: out, ms: Math.round(performance.now() - t0), model: writerModel, reviewer: reviewerModel, refine: totals, ...stats };
}
