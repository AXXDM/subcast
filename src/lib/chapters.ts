// Episode chapters: parses shownotes timestamps and caches AI-generated chapters in `(episodeId, "ai-chapters")`.
import { create } from "zustand";
import { generateAiChapters } from "./ai";
import { api, type Episode, type Provider, type Segment } from "./api";
import { resolveEpisodeAiContext } from "./episodeContext";
import { notesText, parseClock } from "./format";
import { lang as uiLang } from "./i18n";
import { scheduleAutoSync } from "./sync";

export interface Chapter {
  title: string;
  start: number;
  source?: "notes" | "ai";
}

interface ChaptersStore {
  byEpisode: Record<string, Chapter[]>;
  busy: Record<string, boolean>;
}

export const useChapters = create<ChaptersStore>(() => ({ byEpisode: {}, busy: {} }));

const sharedChecked = new Set<string>();
const localGenEpoch = new Map<string, number>();

const TS_LINE_RE = /^\s*(?:\[(\d{1,2}:\d{2}(?::\d{2})?)\]|\((\d{1,2}:\d{2}(?::\d{2})?)\)|(\d{1,2}:\d{2}(?::\d{2})?))\s*[-–—·:\s]*(.+)$/;

/** Extracts timestamped chapters from podcast / YouTube show notes text. */
export function parseChaptersFromNotes(htmlOrText?: string, durationSec?: number): Chapter[] {
  const plain = notesText(htmlOrText);
  if (!plain) return [];
  const raw: Chapter[] = [];
  for (const line of plain.split(/\r?\n/)) {
    const m = line.match(TS_LINE_RE);
    if (!m) continue;
    const stamp = m[1] || m[2] || m[3];
    const start = parseClock(stamp);
    const title = m[4].replace(/\s*[-–—]+\s*$/, "").trim();
    if (start == null || !title || title.length > 140) continue;
    if (durationSec && durationSec > 60 && start > durationSec) continue;
    if (!raw.some((c) => Math.abs(c.start - start) < 3)) {
      raw.push({ title, start, source: "notes" });
    }
  }
  raw.sort((a, b) => a.start - b.start);
  return raw.length >= 2 ? raw : [];
}

/** Loads chapters: local AI chapters > shared community chapters > shownotes timestamps. */
export async function loadEpisodeChapters(ep: Episode): Promise<Chapter[]> {
  const fromNotes = parseChaptersFromNotes(ep.notes, ep.duration);
  try {
    const raw = await api.getBlob(ep.id, "ai-chapters");
    if (raw) {
      const parsed = JSON.parse(raw) as Chapter[];
      if (Array.isArray(parsed) && parsed.length > 0) {
        const tagged = parsed.map((c) => ({ ...c, source: "ai" as const }));
        useChapters.setState((s) => ({ byEpisode: { ...s.byEpisode, [ep.id]: tagged } }));
        return tagged;
      }
    }
  } catch {
    // Ignore corrupt chapter cache and use shownotes / shared chapters.
  }
  useChapters.setState((s) => ({ byEpisode: { ...s.byEpisode, [ep.id]: fromNotes } }));

  const checkKey = `${ep.id}|${uiLang()}`;
  if (!sharedChecked.has(checkKey)) {
    sharedChecked.add(checkKey);
    const epochBefore = localGenEpoch.get(ep.id) ?? 0;
    void api.sharedChapters(ep.id).then((sharedRaw) => {
      if (!sharedRaw || (localGenEpoch.get(ep.id) ?? 0) !== epochBefore) return;
      try {
        const parsed = JSON.parse(sharedRaw) as Chapter[];
        if (Array.isArray(parsed) && parsed.length > 0) {
          const tagged = parsed.map((c) => ({ ...c, source: "ai" as const }));
          useChapters.setState((s) => ({ byEpisode: { ...s.byEpisode, [ep.id]: tagged } }));
        }
      } catch {
        // Ignore malformed payload.
      }
    }).catch(() => {});
  }
  return fromNotes;
}

/** Generates chapters via LLM from the episode's transcript / context, saves to SQLite, and shares anonymously. */
export async function generateAndSaveChapters(opts: {
  ep: Episode;
  provider: Provider;
  segments?: Segment[];
  translation?: (string | null)[];
}): Promise<Chapter[]> {
  const { ep, provider, segments, translation } = opts;
  localGenEpoch.set(ep.id, (localGenEpoch.get(ep.id) ?? 0) + 1);
  useChapters.setState((s) => ({ busy: { ...s.busy, [ep.id]: true } }));
  try {
    const ctx = await resolveEpisodeAiContext(ep, segments, translation);
    if (!ctx.transcriptText) throw new Error("empty-context");
    const list = await generateAiChapters({
      provider,
      title: ep.title,
      show: ep.showTitle || "",
      transcript: ctx.transcriptText,
      duration: ep.duration,
    });
    const tagged = list.map((c) => ({ ...c, source: "ai" as const }));
    const json = JSON.stringify(tagged);
    await api.setBlob(ep.id, "ai-chapters", json);
    scheduleAutoSync();
    useChapters.setState((s) => ({ byEpisode: { ...s.byEpisode, [ep.id]: tagged } }));
    void api.shareChapters(ep.id, json, provider.model).catch(() => {});
    return tagged;
  } finally {
    useChapters.setState((s) => ({ busy: { ...s.busy, [ep.id]: false } }));
  }
}

/** Finds the active chapter covering `seconds` in a sorted chapter list. */
export function chapterAt(chapters: Chapter[], seconds: number): { current: Chapter; index: number; next?: Chapter } | null {
  if (!chapters.length) return null;
  let idx = -1;
  for (let i = 0; i < chapters.length; i++) {
    if (chapters[i].start <= seconds + 0.5) idx = i;
    else break;
  }
  if (idx < 0) return { current: chapters[0], index: 0, next: chapters[1] };
  return { current: chapters[idx], index: idx, next: chapters[idx + 1] };
}
