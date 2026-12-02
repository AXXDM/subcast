// Saved highlights & timestamped notes store backed by the synced `_app/notes` SQLite blob.
// Field names (`episodeId`, `zh`, `orig`, `summary`, `time`) match `crates/subcast-core/src/ops.rs` library search indexing.
import { create } from "zustand";
import { api, type Episode } from "./api";
import { clock } from "./format";
import { t } from "./i18n";
import { scheduleAutoSync } from "./sync";

export type NoteSource = "transcript" | "deep" | "article" | "quote" | "snip" | "manual";

export interface SavedNote {
  id: string;
  episodeId: string;
  showId?: string;
  showTitle?: string;
  episodeTitle: string;
  /** Primary saved text (Chinese or original if monolingual). */
  zh: string;
  /** Original-language sentence when saved bilingually. */
  orig?: string;
  /** User's personal thought/memo attached to this highlight. */
  summary?: string;
  /** Playback position in seconds, when anchored to audio/video. */
  time?: number;
  source: NoteSource;
  createdAt: number;
  cover?: string;
}

interface NotesState {
  items: SavedNote[];
  loaded: boolean;
}

export const useNotes = create<NotesState>(() => ({ items: [], loaded: false }));

const BLOB_EP = "_app";
const BLOB_KIND = "notes";

function cleanText(s?: string | null): string {
  return (s ?? "").replace(/\s+/g, " ").trim();
}

function sameQuote(a: SavedNote, episodeId: string, zh: string, orig?: string): boolean {
  if (a.episodeId !== episodeId) return false;
  const az = cleanText(a.zh);
  const bz = cleanText(zh);
  if (az && bz && az === bz) return true;
  if (orig && a.orig && cleanText(a.orig) === cleanText(orig)) return true;
  return false;
}

async function persist(items: SavedNote[]) {
  useNotes.setState({ items, loaded: true });
  try {
    await api.setBlob(BLOB_EP, BLOB_KIND, JSON.stringify(items));
    scheduleAutoSync();
  } catch {
    // Keep in-memory state if persistence fails transiently.
  }
}

function validTimestamp(v: unknown): number {
  if (typeof v === "number" && Number.isFinite(v) && v > 0) return v;
  if (typeof v === "string") {
    const n = Number(v);
    if (Number.isFinite(n) && n > 0) return n;
    const ms = Date.parse(v);
    if (Number.isFinite(ms) && ms > 0) return ms;
  }
  return 0;
}

export async function loadNotes(): Promise<SavedNote[]> {
  try {
    const raw = await api.getBlob(BLOB_EP, BLOB_KIND);
    const parsed = raw ? (JSON.parse(raw) as unknown) : [];
    const items = Array.isArray(parsed)
      ? parsed
          .filter((x): x is SavedNote & { savedAt?: unknown } => !!x && typeof x.id === "string" && typeof x.episodeId === "string" && typeof x.zh === "string")
          .map((x) => ({
            ...x,
            createdAt: validTimestamp(x.createdAt) || validTimestamp(x.savedAt),
          }))
      : [];
    items.sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0));
    useNotes.setState({ items, loaded: true });
    return items;
  } catch {
    useNotes.setState({ loaded: true });
    return [];
  }
}

export async function addNote(input: {
  ep: Pick<Episode, "id" | "title" | "showId" | "showTitle" | "cover">;
  zh: string;
  orig?: string;
  summary?: string;
  time?: number;
  source: NoteSource;
}): Promise<{ item: SavedNote; duplicate: boolean }> {
  const zh = cleanText(input.zh) || cleanText(input.orig);
  const orig = input.orig && cleanText(input.orig) !== zh ? cleanText(input.orig) : undefined;
  if (!useNotes.getState().loaded) await loadNotes();
  const cur = useNotes.getState().items;
  const existing = cur.find((n) => sameQuote(n, input.ep.id, zh, orig));
  if (existing) return { item: existing, duplicate: true };
  const item: SavedNote = {
    id: `n-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
    episodeId: input.ep.id,
    showId: input.ep.showId,
    showTitle: input.ep.showTitle,
    episodeTitle: input.ep.title,
    zh,
    orig,
    summary: input.summary?.trim() || undefined,
    time: typeof input.time === "number" && Number.isFinite(input.time) ? Math.max(0, Math.round(input.time)) : undefined,
    source: input.source,
    createdAt: Date.now(),
    cover: input.ep.cover,
  };
  await persist([item, ...cur]);
  return { item, duplicate: false };
}

export async function removeNote(id: string): Promise<SavedNote | null> {
  const cur = useNotes.getState().items;
  const target = cur.find((n) => n.id === id) ?? null;
  if (!target) return null;
  await persist(cur.filter((n) => n.id !== id));
  return target;
}

export async function restoreNote(item: SavedNote): Promise<void> {
  const cur = useNotes.getState().items;
  if (cur.some((n) => n.id === item.id)) return;
  const next = [item, ...cur].sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0));
  await persist(next);
}

export async function updateNoteMemo(id: string, memo: string): Promise<void> {
  const cur = useNotes.getState().items;
  const clean = memo.trim() || undefined;
  const next = cur.map((n) => (n.id === id ? { ...n, summary: clean } : n));
  await persist(next);
}

export function isTextNoted(episodeId: string, zh: string, orig?: string): boolean {
  return useNotes.getState().items.some((n) => sameQuote(n, episodeId, zh, orig));
}

export function exportAllNotesMarkdown(notes: SavedNote[]): string {
  const byEp = new Map<string, { title: string; show?: string; items: SavedNote[] }>();
  for (const n of notes) {
    let g = byEp.get(n.episodeId);
    if (!g) {
      g = { title: n.episodeTitle, show: n.showTitle, items: [] };
      byEp.set(n.episodeId, g);
    }
    g.items.push(n);
  }
  const sections: string[] = [`# ${t("收藏的句子与笔记")} (${notes.length})\n`];
  for (const g of byEp.values()) {
    sections.push(`## ${g.title}${g.show ? ` — ${g.show}` : ""}\n`);
    for (const n of g.items) {
      const ts = typeof n.time === "number" ? `\`[${clock(n.time)}]\` ` : "";
      sections.push(`> ${ts}${n.zh}`);
      if (n.orig) sections.push(`> \n> ${n.orig}`);
      if (n.summary) sections.push(`\n${t("笔记")}：${n.summary}`);
      sections.push("");
    }
  }
  return sections.join("\n").trim() + "\n";
}
