// Per-episode AI quotes state backed by the synced `(episodeId, "ai-quotes")` blob.
import { create } from "zustand";
import { generateAiQuotes, type AiQuote } from "./ai";
import { api, type Episode, type Provider, type Segment } from "./api";
import { resolveEpisodeAiContext } from "./episodeContext";
import { scheduleAutoSync } from "./sync";

export interface EpisodeQuotesState {
  quotes: AiQuote[];
  loaded: boolean;
  busy: boolean;
  stage: "mining" | "curating" | null;
  done: number;
  total: number;
  error: string | null;
}

interface QuotesStore {
  byEpisode: Record<string, EpisodeQuotesState>;
}

const EMPTY: EpisodeQuotesState = {
  quotes: [],
  loaded: false,
  busy: false,
  stage: null,
  done: 0,
  total: 0,
  error: null,
};

export const useQuotes = create<QuotesStore>(() => ({ byEpisode: {} }));

function patchEp(id: string, patch: Partial<EpisodeQuotesState>) {
  useQuotes.setState((s) => ({
    byEpisode: {
      ...s.byEpisode,
      [id]: { ...(s.byEpisode[id] ?? EMPTY), ...patch },
    },
  }));
}

export async function loadEpisodeQuotes(episodeId: string): Promise<AiQuote[]> {
  const existing = useQuotes.getState().byEpisode[episodeId];
  if (existing?.loaded) return existing.quotes;
  try {
    const raw = await api.getBlob(episodeId, "ai-quotes");
    const parsed = raw ? (JSON.parse(raw) as AiQuote[]) : [];
    const quotes = Array.isArray(parsed) ? parsed : [];
    patchEp(episodeId, { quotes, loaded: true });
    return quotes;
  } catch {
    patchEp(episodeId, { quotes: [], loaded: true });
    return [];
  }
}

export async function runEpisodeQuotes(opts: {
  ep: Episode;
  provider: Provider;
  segments?: Segment[];
  translation?: (string | null)[];
  more?: boolean;
  signal?: AbortSignal;
}): Promise<AiQuote[]> {
  const { ep, provider, segments, translation, more, signal } = opts;
  const current = useQuotes.getState().byEpisode[ep.id] ?? EMPTY;
  if (current.busy) return current.quotes;

  patchEp(ep.id, { busy: true, stage: "mining", done: 0, total: 1, error: null });
  try {
    const ctx = await resolveEpisodeAiContext(ep, segments, translation);
    if (!ctx.transcriptText) {
      throw new Error("empty-context");
    }
    const existing = more ? current.quotes : [];
    const generated = await generateAiQuotes({
      provider,
      title: ep.title,
      show: ep.showTitle || "",
      segments: segments ?? [],
      translation,
      fallbackText: ctx.transcriptText,
      exclude: existing.map((q) => q.zh || q.orig).filter(Boolean),
      onProgress: (stage, done, total) => {
        patchEp(ep.id, { stage, done, total });
      },
      signal,
    });
    const merged = more ? [...existing, ...generated.filter((g) => !existing.some((e) => e.zh === g.zh))] : generated;
    await api.setBlob(ep.id, "ai-quotes", JSON.stringify(merged));
    scheduleAutoSync();
    patchEp(ep.id, { quotes: merged, loaded: true, busy: false, stage: null, error: null });
    return merged;
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    patchEp(ep.id, { busy: false, stage: null, error: msg });
    throw e;
  }
}
