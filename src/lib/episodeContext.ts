// Resolves authoritative episode text context for AI Q&A, article writing, chapters, and quotes.
// Prefers timed transcript segments, falling back to official transcript docs, curated deep-read articles, or show notes.
import { api, type Episode, type Segment } from "./api";
import { clock, notesText } from "./format";

export type AiContextKind = "transcript" | "official-doc" | "deep-read" | "notes" | "empty";

export interface EpisodeAiContext {
  /** Formatted text block passed into system prompts. */
  contextBlock: string;
  /** Raw transcript-style text for length-sensitive operations. */
  transcriptText: string;
  /** True when sourced from an official transcript document rather than timed ASR/caption segments. */
  isOfficial: boolean;
  sourceKind: AiContextKind;
}

/** Formats timed subtitle segments (with optional translations) into `[mm:ss] orig ｜ zh` lines within `limitChars`. */
export function buildAiTranscript(
  segments: Segment[],
  translation?: (string | null)[],
  limitChars = 300_000,
): string {
  const lines = segments.map((s, i) => {
    const clean = s.text.replace(/\s+/g, " ").trim();
    const zh = translation?.[i]?.trim();
    return `[${clock(s.start)}] ${clean}${zh ? ` ｜ ${zh}` : ""}`;
  });
  let text = lines.join("\n");
  if (text.length > limitChars) {
    text = lines.map((l) => l.split(" ｜ ")[0]).join("\n").slice(0, limitChars);
  }
  return text;
}

/** Resolves the richest text context available for an episode so AI features work even without timed subtitles. */
export async function resolveEpisodeAiContext(
  ep: Episode,
  segments?: Segment[],
  translation?: (string | null)[],
): Promise<EpisodeAiContext> {
  if (segments && segments.length > 0) {
    const transcriptText = buildAiTranscript(segments, translation);
    return {
      contextBlock: transcriptText,
      transcriptText,
      isOfficial: false,
      sourceKind: "transcript",
    };
  }

  try {
    const official = await api.officialTranscriptDoc(ep.id);
    if (official && official.trim().length > 80) {
      const clean = notesText(official).slice(0, 300_000);
      return {
        contextBlock: clean,
        transcriptText: clean,
        isOfficial: true,
        sourceKind: "official-doc",
      };
    }
  } catch {
    // Fall through to cached blobs / deep-read / show notes.
  }

  if (ep.deep) {
    try {
      const detail = await api.qiaomuDetail(ep.id);
      if (detail.deepRead && detail.deepRead.trim().length > 80) {
        const clean = notesText(detail.deepRead).slice(0, 200_000);
        return {
          contextBlock: clean,
          transcriptText: clean,
          isOfficial: true,
          sourceKind: "deep-read",
        };
      }
    } catch {
      // Ignore and try article blob / show notes.
    }
  }

  try {
    const article = await api.getBlob(ep.id, "article");
    if (article && article.trim().length > 80) {
      const clean = article.trim().slice(0, 200_000);
      return {
        contextBlock: clean,
        transcriptText: clean,
        isOfficial: false,
        sourceKind: "deep-read",
      };
    }
  } catch {
    // Ignore and fall back to show notes.
  }

  const notes = notesText(ep.notes);
  if (notes.length > 40) {
    const clean = notes.slice(0, 120_000);
    return {
      contextBlock: clean,
      transcriptText: clean,
      isOfficial: false,
      sourceKind: "notes",
    };
  }

  return {
    contextBlock: "",
    transcriptText: "",
    isOfficial: false,
    sourceKind: "empty",
  };
}
