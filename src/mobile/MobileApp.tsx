import { useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { invoke } from "@tauri-apps/api/core";
import { openUrl } from "@tauri-apps/plugin-opener";
import { t } from "../lib/i18n";
import "./mobile.css";

type Show = {
  id: string;
  kind: string;
  title: string;
  author?: string | null;
  cover?: string | null;
  unplayed: number;
};

type Episode = {
  id: string;
  showId: string;
  title: string;
  published?: number | null;
  duration?: number | null;
  audioUrl?: string | null;
  videoId?: string | null;
  cover?: string | null;
  showTitle?: string | null;
  progress: number;
  hasTranscript: boolean;
  watchedOverride?: string | null;
};

type Segment = { start: number; end: number; text: string };
type Transcript = { episodeId: string; source: string; language: string; segments: Segment[] };
type TrackChoice = { language: string; auto: boolean };
type ChatMessage = { role: string; content: string };

const call = <T,>(cmd: string, args?: Record<string, unknown>) => invoke<T>(cmd, args);

/** A blocked network (no proxy, a wall) never answers; the request itself keeps running on the Rust side. */
async function withTimeout<T>(work: Promise<T>, secs: number): Promise<T> {
  let timer: number | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = window.setTimeout(() => reject(new Error(t("网络没有响应，超时了。检查网络或代理后再试。"))), secs * 1000);
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    if (timer) window.clearTimeout(timer);
  }
}

const clock = (secs: number) => {
  if (!Number.isFinite(secs) || secs < 0) return "0:00";
  const s = Math.floor(secs % 60);
  const m = Math.floor(secs / 60) % 60;
  const h = Math.floor(secs / 3600);
  const mm = h > 0 ? String(m).padStart(2, "0") : String(m);
  return `${h > 0 ? `${h}:` : ""}${mm}:${String(s).padStart(2, "0")}`;
};

const day = (ms?: number | null) => {
  if (!ms) return "";
  const d = new Date(ms);
  const now = Date.now();
  const diff = Math.floor((now - ms) / 86400000);
  if (diff <= 0) return t("今天");
  if (diff === 1) return t("昨天");
  if (diff < 30) return t("{n} 天前", { n: diff });
  return `${d.getMonth() + 1}/${d.getDate()}`;
};

function Cover({ src, title, size }: { src?: string | null; title: string; size: "row" | "hero" }) {
  const [broken, setBroken] = useState(false);
  if (!src || broken) {
    return <div className={`mob-cover mob-cover-${size} mob-cover-empty`}>{title.slice(0, 1)}</div>;
  }
  return (
    <img
      className={`mob-cover mob-cover-${size}`}
      src={src}
      alt=""
      loading="lazy"
      referrerPolicy="no-referrer"
      onError={() => setBroken(true)}
    />
  );
}

function Empty({ text }: { text: string }) {
  return <div className="mob-empty">{text}</div>;
}

function Toast({ text }: { text: string | null }) {
  if (!text) return null;
  return <div className="mob-toast">{text}</div>;
}

function ShowList({ shows, onOpen }: { shows: Show[]; onOpen: (s: Show) => void }) {
  if (!shows.length) return <Empty text={t("还没有订阅。点右上角的 + 添加一个播客或 YouTube 频道。")} />;
  return (
    <div className="mob-list">
      {shows.map((s) => (
        <button key={s.id} className="mob-row" onClick={() => onOpen(s)}>
          <Cover src={s.cover} title={s.title} size="row" />
          <div className="mob-row-main">
            <div className="mob-row-title">{s.title}</div>
            <div className="mob-row-sub">{s.author || (s.kind === "youtube" ? "YouTube" : t("播客"))}</div>
          </div>
          {s.unplayed > 0 && <span className="mob-badge">{s.unplayed}</span>}
        </button>
      ))}
    </div>
  );
}

function EpisodeList({
  episodes,
  onOpen,
  loading,
}: {
  episodes: Episode[];
  onOpen: (e: Episode) => void;
  loading: boolean;
}) {
  if (loading) return <div className="mob-loading">{t("加载中…")}</div>;
  if (!episodes.length) return <Empty text={t("这里还没有节目。下拉刷新或点右上角刷新。")} />;
  return (
    <div className="mob-list">
      {episodes.map((e) => {
        const pct = e.duration && e.progress ? Math.min(100, (e.progress / e.duration) * 100) : 0;
        return (
          <button key={e.id} className="mob-ep" onClick={() => onOpen(e)}>
            <div className="mob-ep-head">
              <span className="mob-ep-date">{day(e.published)}</span>
              {e.duration ? <span className="mob-ep-dur">{clock(e.duration)}</span> : null}
              {e.videoId ? <span className="mob-chip">VIDEO</span> : null}
            </div>
            <div className="mob-ep-title">{e.title}</div>
            <div className="mob-ep-meta">
              {e.hasTranscript ? <span className="mob-chip mob-chip-ok">{t("有字幕")}</span> : null}
              {e.progress > 0 ? <span className="mob-chip">{t("听到 {time}", { time: clock(e.progress) })}</span> : null}
            </div>
            {pct > 0 && (
              <div className="mob-progress">
                <i style={{ width: `${pct}%` }} />
              </div>
            )}
          </button>
        );
      })}
    </div>
  );
}

function Player({
  episode,
  audioRef,
  onProgress,
}: {
  episode: Episode;
  audioRef: RefObject<HTMLAudioElement | null>;
  onProgress: (secs: number) => void;
}) {
  if (episode.videoId) {
    const origin = typeof location !== "undefined" ? location.origin : "";
    const src = `https://www.youtube-nocookie.com/embed/${episode.videoId}?playsinline=1&rel=0&modestbranding=1&enablejsapi=1&origin=${encodeURIComponent(origin)}`;
    return (
      <div className="mob-video">
        <iframe
          src={src}
          title={episode.title}
          allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share"
          allowFullScreen
        />
      </div>
    );
  }
  if (episode.audioUrl) {
    return (
      <audio
        ref={audioRef}
        className="mob-audio"
        controls
        preload="metadata"
        src={episode.audioUrl}
        onTimeUpdate={(e) => onProgress(e.currentTarget.currentTime)}
      />
    );
  }
  return <div className="mob-noplay">{t("这一集没有可直接播放的音频，点下面的「在 YouTube 打开」。")}</div>;
}

function TranscriptList({
  segments,
  zh,
  active,
  onSeek,
}: {
  segments: Segment[];
  zh: (string | null)[] | null;
  active: number;
  onSeek: (secs: number) => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!active || !ref.current) return;
    const el = ref.current.querySelector<HTMLElement>(`[data-i="${active}"]`);
    el?.scrollIntoView({ block: "center", behavior: "smooth" });
  }, [active]);
  if (!segments.length) {
    return <Empty text={t("还没有字幕。点上面的「获取字幕」或「翻译成中文」。")} />;
  }
  return (
    <div className="mob-subs" ref={ref}>
      {segments.map((s, i) => (
        <button key={i} data-i={i} className={`mob-sub ${i === active ? "is-active" : ""}`} onClick={() => onSeek(s.start)}>
          <span className="mob-sub-time">{clock(s.start)}</span>
          <span className="mob-sub-text">
            <span className="mob-sub-en">{s.text}</span>
            {zh?.[i] ? <span className="mob-sub-zh">{zh[i]}</span> : null}
          </span>
        </button>
      ))}
    </div>
  );
}

function AskSheet({
  episode,
  onClose,
}: {
  episode: Episode;
  onClose: () => void;
}) {
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const send = async (question?: string) => {
    const text = (question ?? draft).trim();
    if (!text || busy) return;
    const next: ChatMessage[] = [...messages, { role: "user", content: text }];
    setMessages(next);
    setDraft("");
    setBusy(true);
    setError(null);
    try {
      const answer = await withTimeout(
        call<string>("ask", { episodeId: episode.id, question: text, history: messages }),
        150,
      );
      setMessages([...next, { role: "assistant", content: answer }]);
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="mob-sheet-bg" onClick={onClose}>
      <div className="mob-sheet" onClick={(e) => e.stopPropagation()}>
        <div className="mob-sheet-grip" />
        <div className="mob-sheet-head">
          <strong>{t("问这一集")}</strong>
          <button className="mob-link" onClick={onClose}>
            {t("关闭")}
          </button>
        </div>
        <div className="mob-chat-input">
          <textarea
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            placeholder={t("就这一集提问…")}
            rows={1}
          />
          <button className="mob-btn mob-btn-primary" disabled={busy || !draft.trim()} onClick={() => send()}>
            {t("发送")}
          </button>
        </div>
        <div className="mob-chat">
          {!messages.length && (
            <div className="mob-chat-hint">
              <p>{t("AI 会读这一集的字幕再回答，并标出时间点。比如：")}</p>
              {(episode.videoId
                ? [t("这一集的核心观点是什么？"), t("帮我找提到「产品」的片段"), t("用三句话总结")]
                : [t("这一集的核心观点是什么？"), t("主持人举了哪些例子？"), t("用三句话总结")]
              ).map((q) => (
                <button key={q} className="mob-suggest" onClick={() => send(q)}>
                  {q}
                </button>
              ))}
            </div>
          )}
          {messages.map((m, i) => (
            <div key={i} className={`mob-msg mob-msg-${m.role}`}>
              {m.content}
            </div>
          ))}
          {busy && <div className="mob-msg mob-msg-assistant mob-typing">{t("正在读字幕…")}</div>}
          {error && <div className="mob-msg mob-msg-error">{error}</div>}
        </div>
      </div>
    </div>
  );
}

function AddSheet({
  onClose,
  onDone,
}: {
  onClose: () => void;
  onDone: () => void;
}) {
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submit = async () => {
    if (!input.trim() || busy) return;
    setBusy(true);
    setError(null);
    try {
      const r = await withTimeout(call<{ show?: Show | null }>("add_subscription", { input: input.trim() }), 60);
      if (!r.show) {
        setError(t("这是一个单集链接，请先在桌面版里打开。"));
        return;
      }
      onDone();
      onClose();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="mob-sheet-bg" onClick={onClose}>
      <div className="mob-sheet mob-sheet-short" onClick={(e) => e.stopPropagation()}>
        <div className="mob-sheet-grip" />
        <div className="mob-sheet-head">
          <strong>{t("添加订阅")}</strong>
          <button className="mob-link" onClick={onClose}>
            {t("关闭")}
          </button>
        </div>
        <p className="mob-hint">{t("粘贴播客 RSS、YouTube 频道或视频链接，也可以直接输入频道名。")}</p>
        <textarea
          className="mob-add-input"
          value={input}
          autoFocus
          onChange={(e) => setInput(e.target.value)}
          placeholder="https://www.youtube.com/@…"
          rows={3}
        />
        {error && <div className="mob-msg mob-msg-error">{error}</div>}
        <button className="mob-btn mob-btn-primary mob-btn-wide" disabled={busy || !input.trim()} onClick={submit}>
          {busy ? t("正在解析…") : t("订阅")}
        </button>
      </div>
    </div>
  );
}

const PROVIDERS = [
  { id: "deepseek", name: "DeepSeek" },
  { id: "siliconflow", name: t("硅基流动") },
  { id: "openrouter", name: "OpenRouter" },
  { id: "openai", name: "OpenAI" },
  { id: "anthropic", name: "Claude" },
  { id: "moonshot", name: "Kimi" },
  { id: "zhipu", name: t("智谱 GLM") },
  { id: "qwen-cn", name: t("通义千问") },
];

function Settings({
  onToast,
  info,
}: {
  onToast: (s: string) => void;
  info: { version: string; dataDir: string; shows: number; episodes: number } | null;
}) {
  const [provider, setProvider] = useState("deepseek");
  const [model, setModel] = useState("");
  const [proxy, setProxy] = useState("");
  const [key, setKey] = useState("");
  const [hasKey, setHasKey] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    (async () => {
      try {
        const s = await call<Record<string, unknown>>("get_settings");
        const p = (s?.chatProvider as string) || "deepseek";
        setProvider(p);
        setModel((s?.chatModel as string) || "");
        setProxy((s?.proxy as string) || "");
        const k = await call<{ has: boolean }>("has_api_key", { provider: p });
        setHasKey(k.has);
      } catch {
        /* first run: settings are empty */
      }
    })();
  }, []);

  const save = async () => {
    setBusy(true);
    try {
      const current = await call<Record<string, unknown>>("get_settings");
      const next: Record<string, unknown> = { ...(current ?? {}), chatProvider: provider, translateProvider: provider };
      if (model.trim()) next.chatModel = model.trim();
      next.proxy = proxy.trim();
      await call("set_settings", { settings: next });
      if (key.trim()) {
        await call("set_api_key", { provider, key: key.trim() });
        setKey("");
        setHasKey(true);
      }
      onToast(t("已保存"));
    } catch (e) {
      onToast(String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="mob-settings">
      <div className="mob-card">
        <div className="mob-card-title">{t("AI 模型")}</div>
        <p className="mob-hint">{t("中文字幕和问答都用这个模型。手机上不跑本地模型，全部走在线 API。")}</p>
        <label className="mob-field">
          <span>{t("服务商")}</span>
          <select
            value={provider}
            onChange={async (e) => {
              const p = e.target.value;
              setProvider(p);
              const k = await call<{ has: boolean }>("has_api_key", { provider: p });
              setHasKey(k.has);
            }}
          >
            {PROVIDERS.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        </label>
        <label className="mob-field">
          <span>{t("模型（可留空用默认）")}</span>
          <input value={model} onChange={(e) => setModel(e.target.value)} placeholder={t("留空即可")} />
        </label>
        <label className="mob-field">
          <span>{t("代理（可选）")}</span>
          <input value={proxy} onChange={(e) => setProxy(e.target.value)} placeholder="http://127.0.0.1:7890" />
        </label>
        <label className="mob-field">
          <span>
            API Key{hasKey ? ` · ${t("已保存")}` : ""}
          </span>
          <input
            type="password"
            value={key}
            onChange={(e) => setKey(e.target.value)}
            placeholder={hasKey ? t("已保存，留空则不修改") : "sk-…"}
          />
        </label>
        <button className="mob-btn mob-btn-primary mob-btn-wide" disabled={busy} onClick={save}>
          {busy ? t("保存中…") : t("保存")}
        </button>
      </div>

      <div className="mob-card">
        <div className="mob-card-title">{t("关于")}</div>
        <div className="mob-kv">
          <span>{t("版本")}</span>
          <span>{info?.version ?? "—"}</span>
        </div>
        <div className="mob-kv">
          <span>{t("订阅")}</span>
          <span>{info ? t("{n} 个频道 · {m} 集", { n: info.shows, m: info.episodes }) : "—"}</span>
        </div>
        <div className="mob-kv mob-kv-wrap">
          <span>{t("数据目录")}</span>
          <span className="mob-mono">{info?.dataDir ?? "—"}</span>
        </div>
        <p className="mob-hint">
          {t("手机版只做订阅、播放、双语字幕和 AI 问答；转写、剪辑、朗读这些需要桌面版。")}
        </p>
      </div>
    </div>
  );
}

export default function MobileApp() {
  const [tab, setTab] = useState<"subs" | "recent" | "settings">("subs");
  const [shows, setShows] = useState<Show[]>([]);
  const [show, setShow] = useState<Show | null>(null);
  const [episodes, setEpisodes] = useState<Episode[]>([]);
  const [episode, setEpisode] = useState<Episode | null>(null);
  const [transcript, setTranscript] = useState<Transcript | null>(null);
  const [zh, setZh] = useState<(string | null)[] | null>(null);
  const [active, setActive] = useState(0);
  const [busy, setBusy] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [asking, setAsking] = useState(false);
  const [info, setInfo] = useState<{ version: string; dataDir: string; shows: number; episodes: number } | null>(null);
  const [loadingList, setLoadingList] = useState(false);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const toastTimer = useRef<number | null>(null);
  const saveTimer = useRef<number | null>(null);

  const say = (msg: string) => {
    setToast(msg);
    if (toastTimer.current) window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToast(null), 2600);
  };

  const loadShows = async () => {
    try {
      setShows(await call<Show[]>("list_shows"));
    } catch (e) {
      say(String(e));
    }
  };

  const loadRecent = async () => {
    setLoadingList(true);
    try {
      setEpisodes(await call<Episode[]>("recent_episodes", { limit: 120 }));
    } catch (e) {
      say(String(e));
    } finally {
      setLoadingList(false);
    }
  };

  useEffect(() => {
    loadShows();
    call<{ version: string; dataDir: string; shows: number; episodes: number }>("app_info")
      .then(setInfo)
      .catch(() => undefined);
  }, []);

  useEffect(() => {
    if (tab === "recent") loadRecent();
  }, [tab]);

  const openShow = async (s: Show) => {
    setShow(s);
    setEpisodes([]);
    setLoadingList(true);
    try {
      setEpisodes(await call<Episode[]>("list_episodes", { showId: s.id, limit: 300 }));
    } catch (e) {
      say(String(e));
    } finally {
      setLoadingList(false);
    }
  };

  const openEpisode = async (e: Episode) => {
    setEpisode(e);
    setTranscript(null);
    setZh(null);
    setActive(0);
    try {
      const [tr, lines] = await Promise.all([
        call<Transcript | null>("load_transcript", { episodeId: e.id }),
        call<(string | null)[] | null>("bilingual_lines", { episodeId: e.id }),
      ]);
      setTranscript(tr);
      setZh(lines);
    } catch (err) {
      say(String(err));
    }
  };

  const fetchSubs = async () => {
    if (!episode || busy) return;
    setBusy(true);
    try {
      const tracks = episode.videoId
        ? await withTimeout(call<TrackChoice[]>("youtube_tracks", { episodeId: episode.id }), 45)
        : [];
      const pick =
        tracks.find((x) => /^en/i.test(x.language) && !x.auto) ??
        tracks.find((x) => /^en/i.test(x.language)) ??
        tracks.find((x) => !x.auto) ??
        tracks[0];
      if (pick) {
        const tr = await withTimeout(
          call<Transcript>("use_youtube_track", { episodeId: episode.id, language: pick.language, auto: pick.auto }),
          60,
        );
        setTranscript(tr);
        say(t("已获取 {n} 条字幕", { n: tr.segments.length }));
        return;
      }
      const official = await withTimeout(
        call<Transcript | null>("fetch_official_transcript", { episodeId: episode.id }),
        60,
      );
      if (official?.segments?.length) {
        setTranscript(official);
        say(t("已获取 {n} 条字幕", { n: official.segments.length }));
      } else {
        say(t("这一集没有找到现成字幕。"));
      }
    } catch (e) {
      say(String(e));
    } finally {
      setBusy(false);
    }
  };

  const translate = async () => {
    if (!episode || busy) return;
    if (!transcript?.segments.length) {
      say(t("先获取字幕，再翻译。"));
      return;
    }
    setBusy(true);
    try {
      const lines = await withTimeout(call<(string | null)[]>("translate_transcript", { episodeId: episode.id }), 240);
      setZh(lines);
      say(t("中文已生成"));
    } catch (e) {
      say(String(e));
    } finally {
      setBusy(false);
    }
  };

  const seek = (secs: number) => {
    if (audioRef.current) {
      audioRef.current.currentTime = secs;
      void audioRef.current.play().catch(() => undefined);
      return;
    }
    const frame = document.querySelector<HTMLIFrameElement>(".mob-video iframe");
    frame?.contentWindow?.postMessage(
      JSON.stringify({ event: "command", func: "seekTo", args: [secs, true] }),
      "*",
    );
  };

  const onAudioProgress = (secs: number) => {
    if (!episode) return;
    setActive(findSegment(transcript, secs));
    if (saveTimer.current) return;
    saveTimer.current = window.setTimeout(() => {
      saveTimer.current = null;
      call("set_progress", { id: episode.id, seconds: secs }).catch(() => undefined);
    }, 5000);
  };

  const refresh = async () => {
    if (busy) return;
    setBusy(true);
    try {
      const r = await withTimeout(call<{ shows: number; newEpisodes: number }>("refresh_all"), 180);
      await loadShows();
      if (show) await openShow(show);
      say(t("刷新完成：新增 {n} 集", { n: r.newEpisodes }));
    } catch (e) {
      say(String(e));
    } finally {
      setBusy(false);
    }
  };

  const markWatched = async () => {
    if (!episode) return;
    try {
      await call("set_watched", { id: episode.id, watched: "done" });
      setEpisode({ ...episode, watchedOverride: "done" });
      say(t("已标记为听完"));
    } catch (e) {
      say(String(e));
    }
  };

  const title = useMemo(() => {
    if (episode) return show?.title || episode.showTitle || t("节目");
    if (show) return show.title;
    if (tab === "recent") return t("最近");
    if (tab === "settings") return t("设置");
    return t("订阅");
  }, [episode, show, tab]);

  return (
    <div className="mob">
      <header className="mob-top">
        {(show || episode) && (
          <button
            className="mob-icon"
            onClick={() => {
              if (episode) {
                setEpisode(null);
                setTranscript(null);
                setZh(null);
              } else {
                setShow(null);
                setEpisodes([]);
              }
            }}
            aria-label={t("返回")}
          >
            ‹
          </button>
        )}
        <div className="mob-title">{title}</div>
        {!episode && (show || tab === "subs") && (
          <button className="mob-icon" onClick={() => (show ? refresh() : setAdding(true))} aria-label={t("添加")}>
            {show ? "⟳" : "+"}
          </button>
        )}
        {!show && !episode && tab !== "subs" && <span className="mob-icon mob-icon-ghost" />}
      </header>

      <main className="mob-main">
        {episode ? (
          <>
            <div className="mob-hero">
              <div className="mob-hero-title">{episode.title}</div>
              <div className="mob-hero-meta">
                {episode.showTitle ? <span>{episode.showTitle}</span> : null}
                {episode.published ? <span>{day(episode.published)}</span> : null}
                {episode.duration ? <span>{clock(episode.duration)}</span> : null}
              </div>
            </div>
            <Player episode={episode} audioRef={audioRef} onProgress={onAudioProgress} />
            <div className="mob-actions">
              <button className="mob-btn" disabled={busy} onClick={fetchSubs}>
                {busy ? t("处理中…") : t("获取字幕")}
              </button>
              <button className="mob-btn" disabled={busy} onClick={translate}>
                {zh ? t("重新翻译") : t("翻译成中文")}
              </button>
              <button className="mob-btn" onClick={() => setAsking(true)}>
                {t("问 AI")}
              </button>
              {episode.videoId && (
                <button
                  className="mob-btn"
                  onClick={() => openUrl(`https://www.youtube.com/watch?v=${episode.videoId}`).catch((e) => say(String(e)))}
                >
                  {t("在 YouTube 打开")}
                </button>
              )}
              <button className="mob-btn" onClick={markWatched}>
                {episode.watchedOverride === "done" ? t("已听完") : t("标记听完")}
              </button>
            </div>
            <TranscriptList segments={transcript?.segments ?? []} zh={zh} active={active} onSeek={seek} />
          </>
        ) : show ? (
          <EpisodeList episodes={episodes} onOpen={openEpisode} loading={loadingList} />
        ) : tab === "subs" ? (
          <ShowList shows={shows} onOpen={openShow} />
        ) : tab === "recent" ? (
          <EpisodeList episodes={episodes} onOpen={openEpisode} loading={loadingList} />
        ) : (
          <Settings onToast={say} info={info} />
        )}
      </main>

      {!episode && !show && (
        <nav className="mob-tabs">
          <button className={tab === "subs" ? "is-on" : ""} onClick={() => setTab("subs")}>
            <span>▤</span>
            {t("订阅")}
          </button>
          <button className={tab === "recent" ? "is-on" : ""} onClick={() => setTab("recent")}>
            <span>◷</span>
            {t("最近")}
          </button>
          <button className={tab === "settings" ? "is-on" : ""} onClick={() => setTab("settings")}>
            <span>⚙</span>
            {t("设置")}
          </button>
        </nav>
      )}

      {adding && (
        <AddSheet
          onClose={() => setAdding(false)}
          onDone={() => {
            loadShows();
            say(t("订阅成功"));
          }}
        />
      )}
      {asking && episode && <AskSheet episode={episode} onClose={() => setAsking(false)} />}
      <Toast text={toast} />
    </div>
  );
}

function findSegment(tr: Transcript | null, secs: number) {
  if (!tr?.segments.length) return 0;
  let lo = 0;
  let hi = tr.segments.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (tr.segments[mid].start <= secs) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}
