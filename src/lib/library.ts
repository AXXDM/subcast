import { playSoon } from "../components/Players";
// Saved episodes (favorites) and the persistent play queue.
import { create } from "zustand";
import { api, type Episode } from "./api";
import { t } from "./i18n";
import { scheduleAutoSync } from "./sync";
import { isWatched } from "./watched";
import { useStore } from "../store";

interface Fav { id: string; at: number }
interface Library {
  favorites: Fav[];
  /** Episodes still to play after the current one, in order. */
  queue: Episode[];
  queueOpen: boolean;
}

export const useLibrary = create<Library>(() => ({ favorites: [], queue: [], queueOpen: false }));
const FAV_KEY = ["_app", "favorites"] as const;
const QUEUE_KEY = ["_app", "queue"] as const;

export const setQueueOpen = (open: boolean) => useLibrary.setState({ queueOpen: open });
export const toggleQueueDrawer = () => useLibrary.setState((s) => ({ queueOpen: !s.queueOpen }));

function persistQueue(queue: Episode[]) {
  useLibrary.setState({ queue });
  void api.setBlob(...QUEUE_KEY, JSON.stringify(queue.slice(0, 100)));
}

export async function loadFavorites() {
  try { const raw = await api.getBlob(...FAV_KEY); if (raw) useLibrary.setState({ favorites: JSON.parse(raw) }); } catch { /* none yet */ }
}

export async function loadQueue() {
  try {
    const raw = await api.getBlob(...QUEUE_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw) as Episode[];
    if (Array.isArray(parsed)) useLibrary.setState({ queue: parsed });
  } catch {
    // No saved queue yet.
  }
}

export const isFavorite = (id: string) => useLibrary.getState().favorites.some((f) => f.id === id);

export function toggleFavorite(ep: Episode) {
  const { favorites } = useLibrary.getState();
  const on = favorites.some((f) => f.id === ep.id);
  const next = on ? favorites.filter((f) => f.id !== ep.id) : [{ id: ep.id, at: Date.now() }, ...favorites];
  useLibrary.setState({ favorites: next });
  void api.setBlob(...FAV_KEY, JSON.stringify(next)).then(() => scheduleAutoSync());
  useStore.getState().notify(on ? t("已取消收藏") : t("已收藏，在首页「接下来听」里能找到"));
}

/** Opens an episode and starts it (video episodes need their page open to play). */
function start(ep: Episode) {
  const s = useStore.getState();
  s.load(ep);
  s.openEpisode(ep);
  playSoon(ep.id);
}

/** Plays a single episode while keeping the rest of the Up Next queue intact. */
export function playSingle(ep: Episode) {
  const filtered = useLibrary.getState().queue.filter((x) => x.id !== ep.id);
  persistQueue(filtered);
  start(ep);
}

/** Plays the list in order, starting with the first. */
export function playAll(eps: Episode[]) {
  if (!eps.length) return;
  persistQueue(eps.slice(1));
  start(eps[0]);
}

/** Inserts an episode at the top of the Up Next queue. */
export function addNextInQueue(ep: Episode) {
  const curId = useStore.getState().current?.id;
  if (ep.id === curId) return;
  const rest = useLibrary.getState().queue.filter((x) => x.id !== ep.id);
  persistQueue([ep, ...rest]);
  useStore.getState().notify(t("已设为下一首播放"));
}

/** Appends an episode to the end of the Up Next queue. */
export function addToQueue(ep: Episode) {
  const rest = useLibrary.getState().queue.filter((x) => x.id !== ep.id);
  persistQueue([...rest, ep]);
  useStore.getState().notify(t("已加入播放列表"));
}

export function removeFromQueue(id: string) {
  persistQueue(useLibrary.getState().queue.filter((x) => x.id !== id));
}

export function moveInQueue(index: number, delta: -1 | 1) {
  const q = [...useLibrary.getState().queue];
  const target = index + delta;
  if (index < 0 || target < 0 || target >= q.length) return;
  const [item] = q.splice(index, 1);
  q.splice(target, 0, item);
  persistQueue(q);
}

export function playFromQueue(ep: Episode) {
  persistQueue(useLibrary.getState().queue.filter((x) => x.id !== ep.id));
  start(ep);
}

/** Plays the next item explicitly (from queue or autoNext) and opens it. */
export async function playNextInQueue(): Promise<boolean> {
  const { queue } = useLibrary.getState();
  if (queue.length > 0) {
    const [next, ...rest] = queue;
    persistQueue(rest);
    useStore.getState().notify(t("接着播放：{title}", { title: next.title.slice(0, 40) }));
    start(next);
    return true;
  }
  const s = useStore.getState();
  const cur = s.current;
  if (!cur || cur.showId === "single") return false;
  const eps = await api.listEpisodes(cur.showId).catch(() => [] as Episode[]);
  const after = eps
    .filter((e) => (e.published ?? 0) > (cur.published ?? 0) && !isWatched(e) && (e.audioUrl || e.videoId))
    .sort((a, b) => (a.published ?? 0) - (b.published ?? 0))[0];
  if (!after) return false;
  s.notify(t("接着播放：{title}", { title: after.title.slice(0, 40) }));
  start(after);
  return true;
}

/** Called when an episode ends: moves on to the next one in the queue, or next unwatched in the show if autoNext is on. */
export async function playNext() {
  const { queue } = useLibrary.getState();
  if (!queue.length) {
    const s = useStore.getState();
    if (!s.settings.autoNext) return;
    await playNextInQueue();
    return;
  }
  const [next, ...rest] = queue;
  persistQueue(rest);
  useStore.getState().notify(t("接着播放：{title}", { title: next.title.slice(0, 40) }));
  start(next);
}

export const clearQueue = () => persistQueue([]);
