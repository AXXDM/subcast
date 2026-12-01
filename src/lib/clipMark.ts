import { create } from "zustand";

export interface TimelineClip {
  id: string;
  start: number;
  end: number;
}

const MIN_DUR = 0.5;
let nextSeq = 1;
const uid = () => `seg-${nextSeq++}`;

function sortClips(clips: TimelineClip[]): TimelineClip[] {
  return [...clips].sort((a, b) => a.start - b.start);
}

/** Inserts `[a, b]` cleanly while trimming or dropping any overlapped portions so clips remain disjoint. */
function insertNonOverlapping(existing: TimelineClip[], a: number, b: number, id: string): TimelineClip[] {
  const next: TimelineClip[] = [];
  for (const c of existing) {
    if (c.end <= a || c.start >= b) {
      next.push(c);
      continue;
    }
    if (c.start < a && a - c.start >= MIN_DUR) {
      next.push({ id: c.id, start: c.start, end: Number(a.toFixed(2)) });
    }
    if (c.end > b && c.end - b >= MIN_DUR) {
      next.push({ id: c.start < a ? uid() : c.id, start: Number(b.toFixed(2)), end: c.end });
    }
  }
  next.push({ id, start: Number(a.toFixed(2)), end: Number(b.toFixed(2)) });
  return sortClips(next);
}

/** Paired-slicing NLE state: gray track by default, S once marks start, S twice creates a blue clip block. */
export interface ClipTimelineState {
  open: boolean;
  episodeId: string | null;
  clips: TimelineClip[];
  pendingStart: number | null;
  selectedId: string | null;
  openFor: (episodeId: string) => void;
  close: () => void;
  select: (id: string | null) => void;
  cancelPending: () => void;
  resetAll: () => void;
  pressCut: (at: number, duration: number) => "started" | "created" | "split" | "too-short";
  movePending: (at: number, duration: number) => void;
  trimClip: (id: string, edge: "start" | "end", nextTime: number, duration: number) => void;
  removeClip: (id: string) => void;
  setIn: (episodeId: string, at: number, duration: number) => void;
  setOut: (episodeId: string, at: number, duration: number) => void;
  clear: () => void;
}

export const useClipMark = create<ClipTimelineState>((set) => ({
  open: false,
  episodeId: null,
  clips: [],
  pendingStart: null,
  selectedId: null,

  openFor: (episodeId) =>
    set((s) => {
      if (s.episodeId === episodeId) return { open: true };
      return {
        open: true,
        episodeId,
        clips: [],
        pendingStart: null,
        selectedId: null,
      };
    }),

  close: () => set({ open: false }),

  select: (id) => set({ selectedId: id }),

  cancelPending: () => set({ pendingStart: null }),

  resetAll: () => set({ clips: [], pendingStart: null, selectedId: null }),

  pressCut: (at, duration) => {
    let outcome: "started" | "created" | "split" | "too-short" = "started";
    set((s) => {
      const cap = Math.max(duration, at + MIN_DUR, s.clips[s.clips.length - 1]?.end ?? 1);
      const t = Number(Math.max(0, Math.min(cap, at)).toFixed(2));

      if (s.pendingStart != null) {
        const a = Math.min(s.pendingStart, t);
        const b = Math.max(s.pendingStart, t);
        if (b - a < MIN_DUR) {
          outcome = "too-short";
          return s;
        }
        const id = uid();
        const next = insertNonOverlapping(s.clips, a, b, id);
        outcome = "created";
        return {
          open: true,
          clips: next,
          pendingStart: null,
          selectedId: id,
        };
      }

      const inside = s.clips.find((c) => t - c.start >= MIN_DUR && c.end - t >= MIN_DUR);
      if (inside) {
        const left: TimelineClip = { id: inside.id, start: inside.start, end: t };
        const rightId = uid();
        const right: TimelineClip = { id: rightId, start: t, end: inside.end };
        outcome = "split";
        return {
          open: true,
          clips: sortClips(s.clips.filter((c) => c.id !== inside.id).concat(left, right)),
          selectedId: rightId,
        };
      }

      outcome = "started";
      return { open: true, pendingStart: t };
    });
    return outcome;
  },

  movePending: (at, duration) =>
    set((s) => {
      if (s.pendingStart == null) return s;
      const cap = Math.max(duration, at + MIN_DUR, s.clips[s.clips.length - 1]?.end ?? 1);
      return { pendingStart: Number(Math.max(0, Math.min(cap, at)).toFixed(2)) };
    }),

  trimClip: (id, edge, nextTime, duration) =>
    set((s) => {
      const sorted = sortClips(s.clips);
      const idx = sorted.findIndex((c) => c.id === id);
      if (idx < 0) return s;
      const cur = sorted[idx];
      const cap = Math.max(duration, sorted[sorted.length - 1].end, nextTime + MIN_DUR);
      const lo = idx > 0 ? sorted[idx - 1].end : 0;
      const hi = idx < sorted.length - 1 ? sorted[idx + 1].start : cap;
      const t = Number(Math.max(lo, Math.min(hi, nextTime)).toFixed(2));
      const next: TimelineClip = edge === "start"
        ? { ...cur, start: Math.min(t, Number((cur.end - MIN_DUR).toFixed(2))) }
        : { ...cur, end: Math.max(t, Number((cur.start + MIN_DUR).toFixed(2))) };
      return {
        clips: sorted.map((c) => (c.id === id ? next : c)),
      };
    }),

  removeClip: (id) =>
    set((s) => {
      const idx = s.clips.findIndex((c) => c.id === id);
      if (idx < 0) return s;
      const next = s.clips.filter((c) => c.id !== id);
      const nextSel = next[Math.min(idx, next.length - 1)]?.id ?? null;
      return { clips: next, selectedId: s.selectedId === id ? nextSel : s.selectedId };
    }),

  setIn: (episodeId, at, duration) =>
    set((s) => {
      const base = s.episodeId === episodeId ? s.clips : [];
      const cap = Math.max(duration, at + MIN_DUR, base[base.length - 1]?.end ?? 1);
      const t = Number(Math.max(0, Math.min(cap, at)).toFixed(2));
      return { open: true, episodeId, clips: base, pendingStart: t };
    }),

  setOut: (episodeId, at, duration) =>
    set((s) => {
      const base = s.episodeId === episodeId ? s.clips : [];
      const cap = Math.max(duration, at + MIN_DUR, base[base.length - 1]?.end ?? 1);
      const t = Number(Math.max(0, Math.min(cap, at)).toFixed(2));
      const anchor = s.episodeId === episodeId && s.pendingStart != null ? s.pendingStart : Math.max(0, Number((t - 30).toFixed(2)));
      const a = Math.min(anchor, t);
      const b = Math.max(anchor, t);
      if (b - a < MIN_DUR) return { open: true, episodeId, clips: base, pendingStart: anchor };
      const id = uid();
      return {
        open: true,
        episodeId,
        clips: insertNonOverlapping(base, a, b, id),
        pendingStart: null,
        selectedId: id,
      };
    }),

  clear: () => set({ open: false, episodeId: null, clips: [], pendingStart: null, selectedId: null }),
}));
