import { ConfirmHost } from "./components/ConfirmHost";
import { useShallow } from "zustand/react/shallow";
import { Splitter } from "./components/Splitter";
import { SelectionTools } from "./components/SelectionTools";
import { VideoClipDialog } from "./components/VideoClipDialog";
import { SIDEBAR, useLayout } from "./lib/layout";
import { lazy, memo, Suspense, useEffect, useState } from "react";
// Loaded when first opened, not with the app.
const StatsView = lazy(() => import("./components/StatsView").then((m) => ({ default: m.StatsView })));
const SettingsView = lazy(() => import("./components/SettingsDialog").then((m) => ({ default: m.SettingsView })));
const AddDialog = lazy(() => import("./components/AddDialog").then((m) => ({ default: m.AddDialog })));
const IntroTrailer = lazy(() => import("./components/intro/IntroTrailer").then((m) => ({ default: m.IntroTrailer })));
const ChangelogModal = lazy(() => import("./components/ChangelogModal").then((m) => ({ default: m.ChangelogModal })));
import type { View } from "./store";
import { listen } from "@tauri-apps/api/event";
import { api } from "./lib/api";
import { startAutoSync } from "./lib/sync";
import { detectAgents } from "./lib/agents";
import { stepSubScale, useReadingSettings } from "./lib/reading";
import { useThemeSetting } from "./lib/theme";
import { useRevealOnExpand } from "./lib/reveal";
import { startJobListeners, useJobs } from "./lib/jobs";
import { startRefineWatcher } from "./lib/refineJob";
import { useStore } from "./store";
import { useClipMark } from "./lib/clipMark";
import { MiniPlayer, Sidebar, Toast, TopBar } from "./components/Chrome";
import { ManageSubs } from "./components/ManageSubs";
import { DiscoverView, DownloadsView, LatestView, RecentView, ShowView, SinglesView, ChannelView, firstRunSetup } from "./components/Lists";
import { NotesView } from "./components/NotesView";
import { isLibraryView, LibraryShell } from "./components/LibraryShell";
import { QueueDrawer } from "./components/QueueDrawer";
import { ResearchView } from "./components/ResearchView";
import { startOffline } from "./lib/offline";
import { loadFavorites, loadQueue, toggleQueueDrawer } from "./lib/library";
import { loadNotes } from "./lib/notes";
import { startMediaSession } from "./lib/mediaSession";
import { startUpdateChecks } from "./lib/updater";
import { AgentConnectOffer } from "./components/AgentConnect";
import { UpdateBanner } from "./components/UpdateBanner";
import { EpisodeView } from "./components/EpisodeView";
import { VideoDock } from "./components/VideoDock";
import { AudioEngine, cycleMode, noteListening, stepRate, toggleTheater } from "./components/Players";
import { actionFor, comboOf, isPlain, useKeysHelp, type ActionId } from "./lib/shortcuts";
import { activeIndex } from "./components/TranscriptPanel";
import { WordsView } from "./components/Learn";
import { remindReview } from "./lib/words";
import { stepVolume, toggleMute } from "./lib/volume";
import { KeysHelp } from "./components/ShortcutSettings";
import { IS_MAC, t, useLang } from "./lib/i18n";
import { EqBars } from "./components/Illustrations";
import { LaunchTips } from "./components/LaunchTips";
import { EpisodeCompleteCard } from "./components/EpisodeCompleteCard";
import { WhatsNewCard } from "./components/WhatsNewCard";

export default function App() {
  useReadingSettings();
  useThemeSetting();
  useRevealOnExpand();
  const [whatsNewOpen, setWhatsNewOpen] = useState(false);
  const { ready, view, addOpen, manageOpen, introOpen, changelogOpen, init } = useStore(
    useShallow((s) => ({
      ready: s.ready,
      view: s.view,
      addOpen: s.addOpen,
      manageOpen: s.manageOpen,
      introOpen: s.introOpen,
      changelogOpen: s.changelogOpen,
      init: s.init,
    })),
  );

  useEffect(() => {
    startJobListeners();
    startRefineWatcher();
    void startOffline();
    void loadFavorites();
    void loadNotes();
    void loadQueue();
    startMediaSession();
    startUpdateChecks();
    // Listening time is flushed when playback stops, not only every 20 s.
    const offPlaying = useStore.subscribe((s, prev) => { if (prev.playing && !s.playing && s.current) noteListening(s.current, false); });
    window.addEventListener("beforeunload", () => { const c = useStore.getState().current; if (c) noteListening(c, false); });
    // Local AI agents (Claude Code and the like): found once settings are loaded, put to work if nothing else is set up.
    void init().then(() => {
      const st = useStore.getState();
      if (!st.settings.introSeen && !st.settings.onboarded && st.shows.length === 0) st.openIntro();
      startAutoSync();
      void firstRunSetup();
      void detectAgents();
      window.setTimeout(() => void remindReview(), 4000);
    });
    // Rendered: tells the app a hot-updated interface works (otherwise it falls back on its own; see ota.rs).
    void api.uiReady().then((info) => useStore.setState({ uiBuild: info.build })).catch(() => {});
    // Shortcuts come from one registry (lib/shortcuts.ts), so Settings › 快捷键 can change them.
    const onKey = (e: KeyboardEvent) => {
      if (useStore.getState().introOpen) return;
      const typing = (e.target as HTMLElement).closest?.("input, textarea, select, [contenteditable], [role=separator], .shortcut-recorder");
      if (!typing) {
        const mod = IS_MAC ? e.metaKey : e.ctrlKey;
        if ((mod && !e.shiftKey && !e.altKey && (e.key === "[" || e.key === "]")) || (!IS_MAC && e.altKey && !e.metaKey && !e.ctrlKey && (e.key === "ArrowLeft" || e.key === "ArrowRight"))) {
          e.preventDefault();
          const st = useStore.getState();
          if (e.key === "[" || e.key === "ArrowLeft") st.back();
          else st.forward();
          return;
        }
      }
      const combo = comboOf(e);
      if (!combo) return;
      const { settings } = useStore.getState();
      const action = actionFor(combo, settings.shortcuts);
      if (!action) return;
      // Text boxes keep their own keys: plain ones, and arrows with modifiers (⌘↑ jumps to the top).
      if (typing && (isPlain(combo) || combo.includes("Arrow"))) return;
      // Don't hijack Space on focused interactive controls (buttons, tabs, radios, links).
      if (combo === "Space" && (e.target as HTMLElement).closest?.("button, a, [role=button], [role=tab], [role=radio]")) return;
      if (document.querySelector(".shortcut-recorder.recording")) return;
      // Don't hijack Space/arrows for the background player while a modal dialog is open; ⌘/ still closes its own help dialog.
      if (document.querySelector(".modal-back") && !(action === "keysHelp" && useKeysHelp.getState().open)) return;
      const { player, time, current } = useStore.getState();
      const segs = current ? useJobs.getState().transcripts[current.id]?.segments : undefined;
      const lineSeek = (dir: -1 | 1) => {
        if (!segs?.length) return false;
        const i = activeIndex(segs, time);
        const j = Math.min(segs.length - 1, Math.max(0, dir < 0 ? (time - (segs[i]?.start ?? 0) > 2 ? i : i - 1) : i + 1));
        player?.seek(segs[j].start);
        return true;
      };
      const run: Record<ActionId, () => boolean | void> = {
        playPause: () => player?.toggle(),
        back: () => player?.seek(Math.max(0, time - (settings.skipBack ?? 15))),
        forward: () => player?.seek(time + (settings.skipForward ?? 30)),
        backShort: () => player?.seek(Math.max(0, time - 5)),
        forwardShort: () => player?.seek(time + 5),
        prevLine: () => lineSeek(-1),
        nextLine: () => lineSeek(1),
        speedUp: () => stepRate(1),
        speedDown: () => stepRate(-1),
        mute: () => { useStore.getState().notify(toggleMute() ? t("已静音") : t("已取消静音")); },
        volumeUp: () => { useStore.getState().notify(t("音量 {n}%", { n: Math.round(stepVolume(1) * 100) })); },
        volumeDown: () => { useStore.getState().notify(t("音量 {n}%", { n: Math.round(stepVolume(-1) * 100) })); },
        fullscreen: () => toggleTheater(),
        subtitleMode: () => cycleMode(),
        toggleStamps: () => {
          const next = settings.readStamps === "hide" ? "show" : "hide";
          void useStore.getState().saveSettings({ readStamps: next });
          useStore.getState().notify(next === "hide" ? t("已隐藏文中时间戳") : t("已显示文中时间戳"));
        },
        subBigger: () => stepSubScale(1),
        subSmaller: () => stepSubScale(-1),
        snip: () => { window.dispatchEvent(new CustomEvent("subcast-snip")); },
        clipIn: () => {
          const st = useStore.getState();
          if (!st.current?.videoId || st.settings.clipTools === false) return false;
          useClipMark.getState().setIn(st.current.id, time, st.length || st.current.duration || 0);
        },
        clipOut: () => {
          const st = useStore.getState();
          if (!st.current?.videoId || st.settings.clipTools === false) return false;
          useClipMark.getState().setOut(st.current.id, time, st.length || st.current.duration || 0);
        },
        toggleQueue: () => { toggleQueueDrawer(); },
        research: () => { useStore.getState().go({ kind: "research" }); },
        toggleSidebar: () => { const l = useLayout.getState(); l.put({ sideOpen: !l.sideOpen }); },
        togglePanel: () => { const l = useLayout.getState(); l.put({ panelOpen: !l.panelOpen }); },
        search: () => { const box = document.querySelector<HTMLInputElement>(".top-search input"); if (!box) return false; box.focus(); box.select(); },
        settings: () => useStore.getState().openSettings(),
        keysHelp: () => useKeysHelp.setState((s) => ({ open: !s.open })),
      };
      if (run[action]() !== false) e.preventDefault();
    };
    window.addEventListener("keydown", onKey);
    const scrollTimers = new WeakMap<Element, number>();
    const scrollLast = new WeakMap<Element, number>();
    const onScroll = (e: Event) => {
      const el = e.target;
      if (!(el instanceof HTMLElement)) return;
      if (!el.classList.contains("is-scrolling")) el.classList.add("is-scrolling");
      const now = performance.now();
      if (now - (scrollLast.get(el) ?? 0) < 150) return;
      scrollLast.set(el, now);
      window.clearTimeout(scrollTimers.get(el));
      scrollTimers.set(el, window.setTimeout(() => el.classList.remove("is-scrolling"), 900));
    };
    document.addEventListener("scroll", onScroll, { capture: true, passive: true });
    const offMenu = listen("open-settings", () => useStore.getState().openSettings());
    // The first time our subtitles help someone else, say so once (and where to turn it off).
    const offShared = listen("shared-upload", () => {
      if (localStorage.getItem("sharedNoticeShown")) return;
      localStorage.setItem("sharedNoticeShown", "1");
      useStore.getState().notify(t("你的字幕已匿名分享给其他听友（设置 › 通用 可关闭）"));
    });
    return () => { offPlaying(); window.removeEventListener("keydown", onKey); document.removeEventListener("scroll", onScroll, { capture: true }); void offMenu.then((f) => f()); void offShared.then((f) => f()); };
  }, []);

  const { sidebar, sideOpen, put: putLayout } = useLayout(useShallow((l) => ({ sidebar: l.sidebar, sideOpen: l.sideOpen, put: l.put })));
  const keysHelp = useKeysHelp((s) => s.open);
  const lang = useLang((s) => s.lang); // re-render the tree when the interface language changes
  if (!ready) return <div className="boot" role="status" aria-label={t("正在启动")}><EqBars /></div>;
  return (
    <div className={`app ${sideOpen ? "" : "side-collapsed"}`} style={{ "--sidebar-w": `${sideOpen ? sidebar : 72}px` } as React.CSSProperties}>
      <Sidebar />
      {sideOpen && <Splitter value={sidebar} min={SIDEBAR.min} max={SIDEBAR.max} def={SIDEBAR.def} snap={SIDEBAR.snap} edge="right" label={t("侧栏宽度")} onChange={(w) => putLayout({ sidebar: w, sideOpen: true })} onCollapse={() => putLayout({ sideOpen: false })} />}
      <Main view={view} lang={lang} />
      <MiniPlayer />
      <QueueDrawer />
      <AudioEngine />
      <VideoDock />
      {keysHelp && <KeysHelp />}
      {addOpen && <Suspense fallback={null}><AddDialog /></Suspense>}
      {manageOpen && <ManageSubs />}
      <SelectionTools />
      <VideoClipDialog />
      <UpdateBanner />
      <EpisodeCompleteCard />
      <WhatsNewCard onVisibilityChange={setWhatsNewOpen} />
      <LaunchTips yieldToOther={whatsNewOpen} />
      <AgentConnectOffer />
      <ConfirmHost />
      <Toast />
      {changelogOpen && <Suspense fallback={null}><ChangelogModal /></Suspense>}
      {introOpen && <Suspense fallback={null}><IntroTrailer /></Suspense>}
    </div>
  );
}

/** The page itself, memoised: dragging the sidebar or opening a dialog re-renders App, not the page under it. */
// `lang` is passed so a language change still reaches the page.
const Main = memo(function Main({ view }: { view: View; lang: string }) {
  const libraryPage = isLibraryView(view.kind) ? (
    <LibraryShell active={view.kind}>
      {view.kind === "singles" && <SinglesView />}
      {view.kind === "stats" && <Suspense fallback={<div className="page stats" />}><StatsView /></Suspense>}
      {view.kind === "downloads" && <DownloadsView />}
      {view.kind === "notes" && <NotesView />}
      {view.kind === "words" && <WordsView />}
    </LibraryShell>
  ) : null;

  return (
    <main className="main">
      {view.kind !== "episode" && <TopBar />}
      {view.kind === "latest" && <LatestView />}
      {view.kind === "discover" && <DiscoverView />}
      {view.kind === "recent" && <RecentView />}
      {view.kind === "research" && <ResearchView />}
      {libraryPage}
      {view.kind === "show" && <ShowView key={view.id} id={view.id} />}
      {view.kind === "channel" && <ChannelView key={view.input} input={view.input} />}
      {view.kind === "episode" && <EpisodeView key={view.id} id={view.id} />}
      {view.kind === "settings" && <Suspense fallback={null}><SettingsView /></Suspense>}
    </main>
  );
});
