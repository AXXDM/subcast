/**
 * [INPUT]: depends on api.getBlob/setBlob from ./api (blob "show-ctx" keyed by show id, like "show-json");
 *          mergeTerms/mergeSpeakers/mentions and glossary types from ./terms
 * [OUTPUT]: exports SHOW_CTX, ShowGlossary, loadShowGlossary(), recordShowGlossary(), knownTermsFor(), applyShowGlossary()
 * [POS]: show-level memory of src/lib. jobs.ts::episodeContext reads it before making an episode ctx and writes
 *        the new ctx back; TranscriptPanel's glossary editor writes user terms back. Rust ops.rs reads the same
 *        blob for ASR hotwords (asr_context::hotwords), so the stored shape is a contract with Rust.
 * [PROTOCOL]: Update this header on change, then check CLAUDE.md
 */
import { api } from "./api";
import { mentions, mergeSpeakers, mergeTerms, type Counted, type GlossarySpeaker, type GlossaryTerm } from "./terms";

// Guests, companies and running jokes recur across episodes of one show. Each episode ctx is merged into one
// show glossary; the next episode passes it to makeEpisodeContext as known terms, so the model only adds new
// ones and every episode renders a recurring name the same way. User terms win, then terms seen in more
// episodes; the store keeps at most 60 terms and 20 speakers.

export const SHOW_CTX = "show-ctx";
const TERM_CAP = 60;
const SPEAKER_CAP = 20;
const EPISODE_CAP = 200;

/** Blob "show-ctx". `episodes` lists merged episode ids, so remaking one episode's ctx doesn't count its terms twice. */
export interface ShowGlossary {
  v: 1;
  terms: Counted<GlossaryTerm>[];
  speakers: Counted<GlossarySpeaker>[];
  episodes: string[];
}

export async function loadShowGlossary(showId: string): Promise<ShowGlossary | null> {
  if (!showId) return null;
  try {
    const raw = await api.getBlob(showId, SHOW_CTX);
    const v = raw ? (JSON.parse(raw) as Partial<ShowGlossary>) : null;
    if (!v) return null;
    return { v: 1, terms: Array.isArray(v.terms) ? v.terms : [], speakers: Array.isArray(v.speakers) ? v.speakers : [], episodes: Array.isArray(v.episodes) ? v.episodes : [] };
  } catch { return null; }
}

// One write at a time per show: two episodes of a show can finish their ctx together.
const queue = new Map<string, Promise<void>>();

/** Merges one episode's terms and speakers into the show glossary. Never throws: the glossary is a hint. */
export function recordShowGlossary(showId: string, episodeId: string, ctx: { terms?: GlossaryTerm[]; speakers?: GlossarySpeaker[] }): Promise<void> {
  if (!showId) return Promise.resolve();
  const run = async () => {
    const old = (await loadShowGlossary(showId)) ?? { v: 1 as const, terms: [], speakers: [], episodes: [] };
    const fresh = !old.episodes.includes(episodeId);
    const terms = (ctx.terms ?? []).map(({ src, zh, meaning, user }) => ({ src, zh, ...(meaning ? { meaning } : {}), ...(user ? { user } : {}) }));
    const next: ShowGlossary = {
      v: 1,
      terms: mergeTerms(old.terms, terms, fresh, TERM_CAP),
      speakers: mergeSpeakers(old.speakers, ctx.speakers ?? [], fresh, SPEAKER_CAP),
      episodes: fresh ? [...old.episodes, episodeId].slice(-EPISODE_CAP) : old.episodes,
    };
    await api.setBlob(showId, SHOW_CTX, JSON.stringify(next));
  };
  const p = (queue.get(showId) ?? Promise.resolve()).then(run).catch(() => {});
  queue.set(showId, p);
  return p;
}

/** Show terms this episode actually says (whole words in transcript or notes), as plain glossary entries. */
export function knownTermsFor(g: ShowGlossary | null, haystack: string): GlossaryTerm[] {
  if (!g) return [];
  const text = haystack.toLowerCase();
  return g.terms.filter((x) => mentions(text, x.src)).map(({ src, zh, meaning }) => ({ src, zh, ...(meaning ? { meaning } : {}) }));
}

/** Puts known show terms (after the episode's user terms, before its new ones) and mentioned show speakers into ctx.
 *  Order is fixed by the inputs, so the translation system prompt stays byte-stable for the episode. */
export function applyShowGlossary<T extends { terms: GlossaryTerm[]; speakers: GlossarySpeaker[] }>(
  ctx: T, known: GlossaryTerm[], g: ShowGlossary | null, haystack: string, termCap = 40,
): T {
  const has = (list: GlossaryTerm[], x: GlossaryTerm) => list.some((m) => m.src.toLowerCase() === x.src.toLowerCase());
  const mine = ctx.terms.filter((x) => x.user);
  const shown = known.filter((x) => !has(mine, x));
  const rest = ctx.terms.filter((x) => !x.user && !has(shown, x));
  const text = haystack.toLowerCase();
  const speakers = [...ctx.speakers];
  for (const p of g?.speakers ?? []) {
    if (speakers.length >= 8) break;
    if (!speakers.some((s) => s.name.toLowerCase() === p.name.toLowerCase()) && mentions(text, p.name)) {
      speakers.push({ name: p.name, ...(p.zh ? { zh: p.zh } : {}), ...(p.role ? { role: p.role } : {}) });
    }
  }
  return { ...ctx, terms: [...mine, ...shown, ...rest].slice(0, termCap), speakers };
}
