/**
 * [INPUT]: depends on global fetch and an OpenAI-compatible chat endpoint named by env EVAL_BASE_URL,
 *          EVAL_API_KEY, EVAL_MODEL (never stored in the repo or the report).
 * [OUTPUT]: exports judgeConfig and mqmJudge(cues, items, ctx, opts) → { lines, errors, penalty, per100Words, byCategory }.
 * [POS]: the model-scored half of the evaluation harness (metrics.mjs is the deterministic half). Use a model
 *        other than the translator's, so the judge does not grade its own habits.
 * [PROTOCOL]: Update this header on change, then check CLAUDE.md
 */
import { round } from "./metrics.mjs";

/** MQM weights (Freitag et al. 2021): minor 1, major 5, critical 25. */
const WEIGHT = { minor: 1, major: 5, critical: 25 };
const CATEGORIES = ["mistranslation", "omission", "addition", "terminology", "fluency", "style"];

export function judgeConfig(env = process.env) {
  const { EVAL_BASE_URL: baseUrl, EVAL_API_KEY: key, EVAL_MODEL: model } = env;
  return baseUrl && model ? { baseUrl: baseUrl.replace(/\/+$/, ""), key, model } : null;
}

const SYSTEM = `You are a professional MQM annotator for English→Chinese subtitle translation.
Each line is one timed subtitle cue; a source sentence may span several cues, so judge a cue's translation
together with its neighbours and do not flag a fragment that only reads as a fragment because the source is one.
Annotate only real errors. Categories: ${CATEGORIES.join(", ")}. Severities: minor, major, critical.
- mistranslation: meaning changed. omission: source content missing. addition: content not in the source.
- terminology: a glossary term or name rendered against the glossary or inconsistently.
- fluency: ungrammatical or unnatural Chinese. style: translationese, wrong register.
Reply with JSON only: {"errors":[{"id":<cue id>,"category":"...","severity":"...","note":"<≤12 words>"}]}.
An empty list is a valid answer.`;

async function ask(cfg, user, signal) {
  const res = await fetch(`${cfg.baseUrl}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(cfg.key ? { authorization: `Bearer ${cfg.key}` } : {}) },
    body: JSON.stringify({ model: cfg.model, messages: [{ role: "system", content: SYSTEM }, { role: "user", content: user }], temperature: 0 }),
    signal,
  });
  if (!res.ok) throw new Error(`judge HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const data = await res.json();
  return data.choices?.[0]?.message?.content ?? "";
}

function parse(answer) {
  const text = answer.replace(/^```(?:json)?\s*|\s*```$/g, "");
  const start = text.indexOf("{"), end = text.lastIndexOf("}");
  if (start < 0 || end < start) return [];
  try { return JSON.parse(text.slice(start, end + 1)).errors ?? []; } catch { return []; }
}

/**
 * Scores up to `limit` translated cues in batches of `batch`, each with 2 cues of context on either side.
 * @returns null when no judge is configured.
 */
export async function mqmJudge(cues, items, ctx, { limit = 200, batch = 20, cfg = judgeConfig() } = {}) {
  if (!cfg) return null;
  const ids = cues.map((_, i) => i).filter((i) => (items[i] ?? "").trim()).slice(0, limit);
  const glossary = (ctx?.terms ?? []).map((t) => `${t.src} = ${t.zh}`).join("; ");
  const errors = [];
  for (let k = 0; k < ids.length; k += batch) {
    const chunk = ids.slice(k, k + batch);
    const lo = Math.max(0, chunk[0] - 2), hi = Math.min(cues.length - 1, chunk[chunk.length - 1] + 2);
    const lines = [];
    for (let i = lo; i <= hi; i++) lines.push(`${chunk.includes(i) ? "" : "(context) "}${i}\tSRC: ${cues[i].text}\n${i}\tZH: ${items[i] ?? ""}`);
    const user = `${ctx?.summary ? `Episode: ${ctx.summary}\n` : ""}${glossary ? `Glossary: ${glossary}\n` : ""}Annotate cues ${chunk[0]}–${chunk[chunk.length - 1]} (not the context ones):\n\n${lines.join("\n")}`;
    for (const e of parse(await ask(cfg, user))) {
      if (!chunk.includes(Number(e.id)) || !WEIGHT[e.severity]) continue;
      errors.push({ id: Number(e.id), category: CATEGORIES.includes(e.category) ? e.category : "style", severity: e.severity, note: String(e.note ?? "").slice(0, 120) });
    }
  }
  const words = ids.reduce((n, i) => n + cues[i].text.trim().split(/\s+/).length, 0);
  const penalty = errors.reduce((n, e) => n + WEIGHT[e.severity], 0);
  const byCategory = Object.fromEntries(CATEGORIES.map((c) => [c, errors.filter((e) => e.category === c).length]));
  return { model: cfg.model, lines: ids.length, errors: errors.length, penalty, per100Words: words ? round((penalty / words) * 100) : 0, byCategory, detail: errors };
}
