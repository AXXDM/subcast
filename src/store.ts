import { create } from "zustand";
import { api, setThinkingModeGetter, type Episode, type Show } from "./lib/api";
import { invalidateEpisodes, setShowEpisodes } from "./lib/cache";
import { DEFAULTS, loadSettings, type AiTask, type Settings } from "./lib/settings";
import { setLang, setTranslateNames, t } from "./lib/i18n";
import { resetYouTubeEmbedState } from "./lib/youtube";
import type { Aligned, AlignStatus } from "./lib/timemap";

export type View =
  | { kind: "latest" }
  | { kind: "recent" }
  | { kind: "singles" }
  | { kind: "stats" }
  | { kind: "discover" }
  | { kind: "downloads" }
  | { kind: "notes" }
  | { kind: "research" }
  | { kind: "show"; id: string }
  | { kind: "channel"; input: string }
  | { kind: "episode"; id: string }
  | { kind: "words" }
  | { kind: "settings" };

export interface PlayerHandle {
  /** To a subtitle time. */
  seek(seconds: number): void;
  /** To a time on the player's own clock (the progress bar), when it differs from subtitle time. */
  seekRaw?(seconds: number): void;
  toggle(): void;
  play(): void;
  pause?(): void;
  setRate(rate: number): void;
  /** Fastest speed this player can do, when below the list's top. */
  maxRate?: number;
  /** The episode this player plays. A video's player can be ready before the episode becomes current. */
  episodeId?: string;
}

const CHECKPOINT_KEY = "subcast-checkpoint";

export function saveLocalCheckpoint(episodeId: string, time: number) {
  try {
    if (!episodeId || !Number.isFinite(time)) return;
    localStorage.setItem(CHECKPOINT_KEY, JSON.stringify({ episodeId, time: Math.max(0, Math.round(time)), at: Date.now() }));
  } catch { /* ignore storage quota */ }
}

export type SettingsSection = "subtitles" | "ai" | "general" | "sync" | "advanced" | "learn" | "about" | "model" | "asr" | "reading" | "tts" | "dub" | "shortcuts" | "storage" | "agents" | "network";

interface State {
  speaking: boolean;
  ready: boolean;
  /** The hot update of the interface in use (ota.rs), null when it is the one built into the app. */
  uiBuild?: number | null;
  settings: Settings;
  shows: Show[];
  singleCount: number;
  view: View;
  history: View[];
  future: View[];
  /** The episode loaded in the player (may differ from the one being viewed). */
  current: Episode | null;
  time: number;
  /** The audio element's own clock; differs from `time` (subtitle time) when the subtitles were made from another
   *  cut of the episode (src/lib/timemap.ts). */
  rawTime?: number;
  /** How the current episode's subtitles line up with its audio. */
  align?: (Omit<Aligned, "status"> & { id: string; status: AlignStatus | "working" }) | null;
  /** Playing something only this audio file has (an ad, most likely) until this time on its clock. */
  gapEnd?: number | null;
  length: number;
  playing: boolean;
  player: PlayerHandle | null;
  /** Since when playback has been asked for but no sound has come yet (connecting, buffering); null when not waiting. */
  loadingSince?: number | null;
  /** Play as soon as the player for `current` is ready (it may take a few seconds to appear). */
  playWhenReady?: string | null;
  /** Seek here as soon as this episode's player appears. */
  seekWhenReady?: { id: string; at: number } | null;
  /** First run: show the welcome card; shows are being subscribed in the background. */
  welcome?: boolean;
  settingUp?: boolean;
  /** The video fills the window (and the window the screen), subtitles on it. */
  theater?: boolean;
  /** Which tab the add dialog opens on. */
  addTab?: "search" | "link" | "import";
  toast: string | null;
  toastAction: { label: string; run: () => void } | null;
  /** The settings page is showing (kept in step with `view`, for panels that recheck keys when it closes). */
  settingsOpen: boolean;
  settingsSection?: SettingsSection;
  /** Bumped by each openSettings call, so a page already open still jumps to the asked section. */
  settingsNonce?: number;
  addOpen: boolean;
  /** The bulk "manage subscriptions" dialog is open. */
  manageOpen: boolean;
  /** Full-screen first-install / About replay intro trailer overlay. */
  introOpen: boolean;
  /** In-app Changelog modal open state. */
  changelogOpen: boolean;
  /** Recently subscribed show ID for sidebar entry motion. */
  justSubscribedId: string | null;
  /** One-time celebratory completion toast for natural episode end. */
  finishedCard: { id: string; title: string; prevCount: number; count: number; nonce: number } | null;
  init(): Promise<void>;
  go(view: View): void;
  back(): void;
  forward(): void;
  reloadShows(): Promise<void>;
  reloadSingles(): Promise<void>;
  /** `lazy`: for text being typed. The change shows at once; the disk write waits until typing pauses. */
  saveSettings(patch: Partial<Settings>, lazy?: boolean): Promise<void>;
  openEpisode(ep: Episode): void;
  /** Loads an episode into the player without navigating. */
  load(ep: Episode): void;
  /** A short message at the bottom; `action` adds a button (kept on screen longer). */
  notify(text: string, action?: { label: string; run: () => void }): void;
  openSettings(section?: SettingsSection): void;
  openIntro(): void;
  closeIntro(markSeen?: boolean): void;
  openChangelog(): void;
  closeChangelog(): void;
  markJustSubscribed(showId: string): void;
  /** Checks every subscription for new episodes; tells the user when there are some. */
  checkUpdates(): Promise<void>;
  lastChecked: number;
  set(patch: Partial<State>): void;
}

/** The settings shared through ai-config.json: the same list as SHARED_KEYS in crates/subcast-core/src/ai_sync.rs.
 *  Changing one stamps aiConfigUpdatedAt, the time other devices compare. */
const AI_CONFIG_KEYS: (keyof Settings)[] = [
  "providers",
  "defaultProvider",
  "defaultModel",
  "chatProvider",
  "chatModel",
  "articleProvider",
  "articleModel",
  "guideProvider",
  "guideModel",
  "chaptersProvider",
  "chaptersModel",
  "translateProvider",
  "translateModel",
  "translateMode",
  "translateQuality",
  "thinkingMode",
  "refine",
  "refineThinking",
  "refineModel",
  "reviewModel",
  "modelChosen",
  "chatPrompt",
  "chatPromptOn",
  "quickPrompts",
  "cloudAsr",
  "ttsServices",
];

const CHECK_EVERY = 30 * 60_000;

let toastTimer: number | undefined;
let subMotionTimer: number | undefined;
let lastDbVersion = 0;

function sameView(a: View, b: View): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === "show" && b.kind === "show") return a.id === b.id;
  if (a.kind === "channel" && b.kind === "channel") return a.input === b.input;
  if (a.kind === "episode" && b.kind === "episode") return a.id === b.id;
  return true;
}

export const useStore = create<State>((set, get) => ({
  ready: false,
  speaking: false,
  settings: DEFAULTS,
  shows: [],
  singleCount: 0,
  view: { kind: "latest" },
  history: [],
  future: [],
  current: null,
  time: 0,
  length: 0,
  playing: false,
  player: null,
  toast: null,
  toastAction: null,
  settingsOpen: false,
  addOpen: false,
  manageOpen: false,
  introOpen: false,
  changelogOpen: false,
  justSubscribedId: null,
  finishedCard: null,
  async init() {
    const [settings, shows, singles] = await Promise.all([
      loadSettings(),
      api.listShows(),
      api.listEpisodes("single", 300).catch(() => [] as Episode[]),
    ]);
    setLang(settings.uiLang);
    setTranslateNames(settings.translateShowNames);
    void api.setMenuLabels([t("设置…")]).catch(() => {});
    setShowEpisodes("single", singles);
    set({ settings, shows, singleCount: singles.length, ready: true });
    // Restore the last active audio/video episode paused at its saved checkpoint.
    if (!get().current) {
      try {
        const raw = localStorage.getItem(CHECKPOINT_KEY);
        const cp = raw ? (JSON.parse(raw) as { episodeId?: string; time?: number }) : null;
        if (cp?.episodeId) {
          void api.getEpisode(cp.episodeId).then((ep) => {
            if (!ep || get().current) return;
            const time = Math.max(ep.progress || 0, cp.time || 0);
            const rate = settings.showRates?.[ep.showId];
            if (rate && rate !== settings.playbackRate) {
              set((s) => ({ settings: { ...s.settings, playbackRate: rate } }));
            }
            set({ current: ep, time, length: ep.duration || 0, playing: false });
          }).catch(() => {});
        }
      } catch { /* ignore invalid checkpoint */ }
    }
    void api.dbDataVersion().then((v) => { lastDbVersion = v; }).catch(() => {});
    window.setTimeout(() => void get().checkUpdates(), 3500);
    // Periodically, and when the window comes back after a while (the app may sit in the background for hours).
    window.setInterval(() => void get().checkUpdates(), CHECK_EVERY);
    window.addEventListener("focus", () => {
      if (Date.now() - get().lastChecked > 10 * 60_000) void get().checkUpdates();
      void api.dbDataVersion().then(async (v) => {
        if (!v || v === lastDbVersion) return;
        lastDbVersion = v;
        invalidateEpisodes();
        const freshSettings = await loadSettings();
        setLang(freshSettings.uiLang);
        setTranslateNames(freshSettings.translateShowNames);
        set({ settings: freshSettings });
        await get().reloadShows();
      }).catch(() => {});
    });
  },
  lastChecked: 0,
  async checkUpdates() {
    if (!get().shows.some((s) => s.kind !== "single")) return;
    set({ lastChecked: Date.now() });
    try {
      const r = await api.refreshAll();
      if (r.skipped) return;
      await get().reloadShows();
      if (r.newEpisodes > 0) get().notify(t("订阅有 {n} 期新节目", { n: r.newEpisodes }));
    } catch { /* offline: try again next time */ }
  },
  go(view) {
    const cur = get().view;
    // Opening settings again while on it only switches the section (see openSettings), no new history entry.
    if (view.kind === "settings" && cur.kind === "settings") return;
    if (sameView(cur, view)) return;
    set((s) => ({ view, history: [...s.history.slice(-30), s.view], future: [], settingsOpen: view.kind === "settings" }));
  },
  back() {
    const h = get().history;
    if (!h.length) return;
    const view = h[h.length - 1];
    set((s) => ({ view, history: h.slice(0, -1), future: [s.view, ...s.future].slice(0, 30), settingsOpen: view.kind === "settings" }));
  },
  forward() {
    const f = get().future;
    if (!f.length) return;
    const view = f[0];
    set((s) => ({ view, history: [...s.history.slice(-30), s.view], future: f.slice(1), settingsOpen: view.kind === "settings" }));
  },
  async reloadShows() {
    // Unchanged after a refresh (the usual case): keep the same array, so pages that depend on it don't reload.
    const shows = await api.listShows();
    if (JSON.stringify(shows) !== JSON.stringify(get().shows)) {
      invalidateEpisodes();
      set({ shows });
    }
    void get().reloadSingles();
  },
  async reloadSingles() {
    const singles = await api.listEpisodes("single", 300).catch(() => null);
    if (!singles) return;
    setShowEpisodes("single", singles);
    if (singles.length !== get().singleCount) set({ singleCount: singles.length });
  },
  async saveSettings(patch, lazy) {
    const aiTouched = patch.aiConfigUpdatedAt === undefined && AI_CONFIG_KEYS.some((k) => k in patch);
    const settings = { ...get().settings, ...patch, ...(aiTouched ? { aiConfigUpdatedAt: Date.now() } : {}) };
    if (patch.uiLang) { setLang(patch.uiLang); void api.setMenuLabels([t("设置…")]).catch(() => {}); }
    if (patch.translateShowNames !== undefined) setTranslateNames(patch.translateShowNames);
    if (patch.proxy !== undefined) resetYouTubeEmbedState();
    set({ settings });
    window.clearTimeout(settingsTimer);
    settingsTimer = 0;
    if (lazy) { settingsTimer = window.setTimeout(() => { settingsTimer = 0; void api.setSettings(get().settings).then(() => api.dbDataVersion()).then((v) => { lastDbVersion = v; }).catch(() => {}); }, 400); return; }
    await api.setSettings(settings);
    void api.dbDataVersion().then((v) => { lastDbVersion = v; }).catch(() => {});
  },
  openEpisode(ep) {
    // The episode page decides whether to load it into the player (it leaves a playing episode alone).
    get().go({ kind: "episode", id: ep.id });
  },
  load(ep) {
    // Keep a player that already belongs to this episode (a video ready before "play" was pressed).
    if (get().current?.id !== ep.id) {
      const p = get().player;
      const s = get().settings;
      const showRate = ep.showId ? s.showRates?.[ep.showId] : undefined;
      set({
        current: ep,
        time: ep.progress || 0,
        rawTime: undefined,
        align: null,
        gapEnd: null,
        length: ep.duration || 0,
        playing: false,
        player: p?.episodeId === ep.id ? p : standby.get(ep.id) ?? null,
        ...(showRate && showRate !== s.playbackRate ? { settings: { ...s, playbackRate: showRate } } : {}),
      });
      saveLocalCheckpoint(ep.id, ep.progress || 0);
    }
  },
  notify(text, action) {
    set({ toast: text, toastAction: action ?? null });
    window.clearTimeout(toastTimer);
    toastTimer = window.setTimeout(() => set({ toast: null, toastAction: null }), action ? 8000 : 4200);
  },
  openSettings(section) {
    set((s) => ({ settingsSection: section, settingsNonce: (s.settingsNonce ?? 0) + 1 }));
    get().go({ kind: "settings" });
  },
  openIntro() {
    set({ introOpen: true });
  },
  closeIntro(markSeen = true) {
    set({ introOpen: false });
    if (!markSeen) return;
    const prev = get().settings.launchTips ?? { index: 0, used: [], dismissed: 0 };
    const today = new Date().toLocaleDateString("sv");
    void get().saveSettings({ introSeen: true, launchTips: { ...prev, lastIntroDay: today } });
  },
  openChangelog() {
    set({ changelogOpen: true });
  },
  closeChangelog() {
    set({ changelogOpen: false });
  },
  markJustSubscribed(showId) {
    set({ justSubscribedId: showId });
    window.clearTimeout(subMotionTimer);
    subMotionTimer = window.setTimeout(() => {
      if (get().justSubscribedId === showId) set({ justSubscribedId: null });
    }, 1800);
  },
  set: (patch) => set(patch),
}));

/** Players that exist for an episode that isn't the current one (a video page opened while something else plays).
 *  Only the current episode's player drives the global controls; another becomes current when it is loaded. */
const standby = new Map<string, PlayerHandle>();

/** A player is ready for its episode: it takes the controls if that episode is current, else waits here. */
export function offerPlayer(h: PlayerHandle & { episodeId: string }, extra?: Partial<State>) {
  standby.set(h.episodeId, h);
  const s = useStore.getState();
  if (s.current?.id === h.episodeId) s.set({ player: h, ...extra });
}

/** A player is going away: it stops being offered, and leaves the controls if it had them. */
export function withdrawPlayer(h: PlayerHandle & { episodeId: string }) {
  if (standby.get(h.episodeId) === h) standby.delete(h.episodeId);
  const s = useStore.getState();
  if (s.player === h) s.set({ player: null, playing: false });
}

/** Seeks once the current episode's player exists (a video's player takes a moment to appear). */
export function seekSoon(seconds: number) {
  const s = useStore.getState();
  if (s.player) { s.player.seek(seconds); return; }
  if (s.current) s.set({ time: seconds, seekWhenReady: { id: s.current.id, at: seconds } });
}

let settingsTimer = 0;
// A typed setting still waiting is written as soon as the window loses focus or hides (⌘Q may not give
// the page a chance to unload).
const flushSettings = () => { if (settingsTimer) { window.clearTimeout(settingsTimer); settingsTimer = 0; void api.setSettings(useStore.getState().settings); } };
window.addEventListener("blur", flushSettings);
document.addEventListener("visibilitychange", flushSettings);
window.addEventListener("beforeunload", flushSettings);

export function defaultProviderId(settings: Settings): string {
  return settings.defaultProvider || settings.chatProvider || "deepseek";
}

export function defaultModelOf(settings: Settings): string {
  return settings.defaultProvider ? (settings.defaultModel || "") : (settings.defaultModel || settings.chatModel || "");
}

export function providerFor(settings: Settings, use: AiTask = "default") {
  const resolve = (overrideProvider?: string, overrideModel?: string) => {
    const pid = overrideProvider || defaultProviderId(settings);
    const p = settings.providers[pid];
    const m = overrideModel || (!overrideProvider ? defaultModelOf(settings) : "");
    return p && m ? { ...p, model: m } : p;
  };
  if (use === "translate") return resolve(settings.translateProvider, settings.translateModel);
  if (use === "article") return resolve(settings.articleProvider, settings.articleModel);
  if (use === "guide") return resolve(settings.guideProvider, settings.guideModel);
  if (use === "chapters") return resolve(settings.chaptersProvider, settings.chaptersModel);
  if (use === "chat") return resolve(settings.chatProvider, settings.chatModel);
  return resolve("", "");
}

setThinkingModeGetter(() => useStore.getState().settings.thinkingMode ?? "auto");
