// Multi-turn cross-podcast research chatbot: compound composer, collapsible retrieval trace, inline [E1 @ mm:ss] citations, and local thread history.
import { useEffect, useMemo, useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import {
  ArrowDown,
  ArrowUp,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Download,
  History,
  Loader2,
  Pencil,
  Play,
  RotateCcw,
  SlidersHorizontal,
  Sparkles,
  Square,
  SquarePen,
  Trash2,
  X,
} from "lucide-react";
import { askLibrary, expandResearchTerms, type LibraryPassage } from "../lib/ai";
import { api, errorText, type ChatMessage, type Episode, type LibraryHit, type LibraryStats } from "../lib/api";
import { warmAgent } from "../lib/agents";
import { saveMarkdownFile } from "../lib/exportMd";
import { clock } from "../lib/format";
import { t, tk } from "../lib/i18n";
import { showName } from "../lib/picks";
import { providerFor, useStore } from "../store";
import { ModelPicker, shortModel } from "./ChatTools";
import { AskArt } from "./Illustrations";
import { Markdown } from "./Markdown";
import { playSoon } from "./Players";
import { ReadAloud } from "./ReadAloud";
import { Tooltip } from "./Tooltip";

type Scope = "all" | "highlights" | "recent30";
type Stage = "expand" | "search" | "answer" | "done" | "error";

interface ResearchTurn {
  id: string;
  role: "user" | "assistant";
  content: string;
  hits?: LibraryHit[];
  terms?: string[];
  model?: string;
  status?: Stage;
  ts: number;
}

interface ResearchThread {
  id: string;
  title: string;
  updatedAt: number;
  scope: Scope;
  showIds: string[];
  turns: ResearchTurn[];
}

const THREADS_KEY = "subcast-research-threads";
const MAX_THREADS = 25;

const STARTERS = [
  tk("关于 AI Agent，最近不同嘉宾有哪些相反的判断？"),
  tk("我收藏和收听的节目里，哪些提到了具体可落地的产品思路？"),
  tk("总结几期对话里最反复出现的核心洞察和书籍推荐"),
  tk("大家在聊技术商业化和护城河时，举过哪些最反直觉的真实案例？"),
];

const SOURCE_BADGE: Record<string, string> = {
  note: tk("收藏笔记"),
  quote: tk("精选金句"),
  summary: tk("导读"),
  deep: tk("精读"),
  transcript: tk("文稿"),
  notes: tk("简介"),
  title: tk("标题"),
};

function trimEpisode(ep: Episode): Episode {
  return {
    id: ep.id,
    showId: ep.showId,
    title: ep.title,
    showTitle: ep.showTitle,
    cover: ep.cover,
    audioUrl: ep.audioUrl,
    videoId: ep.videoId,
    published: ep.published,
    duration: ep.duration,
    progress: ep.progress,
    link: ep.link,
    deep: ep.deep,
    transcriptType: ep.transcriptType,
    hasTranscript: ep.hasTranscript,
    notes: "",
    guid: ep.guid,
  };
}

function compactThreads(list: ResearchThread[]): ResearchThread[] {
  return list.slice(0, MAX_THREADS).map((th) => ({
    ...th,
    turns: th.turns.map((turn) => ({
      ...turn,
      status: turn.status === "expand" || turn.status === "search" || turn.status === "answer" ? "done" : turn.status,
      hits: turn.hits?.map((h) => ({
        ...h,
        snippet: h.snippet.slice(0, 360),
        episode: trimEpisode(h.episode),
      })),
    })),
  }));
}

function loadThreads(): ResearchThread[] {
  try {
    const raw = JSON.parse(localStorage.getItem(THREADS_KEY) ?? "[]");
    return Array.isArray(raw) ? raw.filter((x) => x && typeof x.id === "string" && Array.isArray(x.turns)) : [];
  } catch {
    return [];
  }
}

function saveThreads(list: ResearchThread[]) {
  try {
    localStorage.setItem(THREADS_KEY, JSON.stringify(compactThreads(list)));
  } catch { /* storage full */ }
}

function createEmptyThread(): ResearchThread {
  return {
    id: `rt-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
    title: "",
    updatedAt: Date.now(),
    scope: "all",
    showIds: [],
    turns: [],
  };
}

function uniqueSourceHits(hits: LibraryHit[], max = 5): { hit: LibraryHit; idx: number }[] {
  const seen = new Set<string>();
  const out: { hit: LibraryHit; idx: number }[] = [];
  hits.forEach((hit, idx) => {
    const key = `${hit.episode.id}:${typeof hit.time === "number" ? Math.floor(hit.time / 60) : hit.source}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ hit, idx });
  });
  return out.slice(0, max);
}

export function ResearchView() {
  const settings = useStore((s) => s.settings);
  const hasMini = useStore((s) => !!s.current);
  const { notify, load, openEpisode, openSettings } = useStore(
    useShallow((s) => ({
      notify: s.notify,
      load: s.load,
      openEpisode: s.openEpisode,
      openSettings: s.openSettings,
    })),
  );

  const [stats, setStats] = useState<LibraryStats | null>(null);
  const [threads, setThreads] = useState<ResearchThread[]>(() => loadThreads());
  const [thread, setThread] = useState<ResearchThread>(() => createEmptyThread());
  const [question, setQuestion] = useState("");
  const [running, setRunning] = useState(false);
  const [editTurnIdx, setEditTurnIdx] = useState<number | null>(null);
  const [scopeOpen, setScopeOpen] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [atBottom, setAtBottom] = useState(true);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const abortRef = useRef<AbortController | null>(null);
  const scopeBox = useRef<HTMLDivElement>(null);
  const historyBox = useRef<HTMLDivElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const endRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    void api.libraryStats().then(setStats).catch(() => {});
    return () => abortRef.current?.abort();
  }, []);

  useEffect(() => {
    warmAgent(providerFor(settings, "chat"));
  }, [settings.chatProvider]);

  useEffect(() => {
    if (!scopeOpen) return;
    const onDown = (e: PointerEvent) => { if (!scopeBox.current?.contains(e.target as Node)) setScopeOpen(false); };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") { e.stopPropagation(); setScopeOpen(false); } };
    document.addEventListener("pointerdown", onDown);
    window.addEventListener("keydown", onKey, true);
    return () => { document.removeEventListener("pointerdown", onDown); window.removeEventListener("keydown", onKey, true); };
  }, [scopeOpen]);

  useEffect(() => {
    if (!historyOpen) return;
    const onDown = (e: PointerEvent) => { if (!historyBox.current?.contains(e.target as Node)) setHistoryOpen(false); };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") { e.stopPropagation(); setHistoryOpen(false); } };
    document.addEventListener("pointerdown", onDown);
    window.addEventListener("keydown", onKey, true);
    return () => { document.removeEventListener("pointerdown", onDown); window.removeEventListener("keydown", onKey, true); };
  }, [historyOpen]);

  useEffect(() => {
    if (atBottom) endRef.current?.scrollIntoView({ block: "end" });
  }, [thread.turns.length, thread.turns[thread.turns.length - 1]?.content, thread.turns[thread.turns.length - 1]?.status, atBottom]);

  const onScroll = () => {
    const el = scroller.current;
    if (el) setAtBottom(el.scrollHeight - el.scrollTop - el.clientHeight < 72);
  };

  const toBottom = () => {
    endRef.current?.scrollIntoView({ block: "end", behavior: "smooth" });
    setAtBottom(true);
  };

  const commitThread = (next: ResearchThread) => {
    setThread(next);
    if (!next.turns.length) return;
    setThreads((prev) => {
      const updated = compactThreads([next, ...prev.filter((x) => x.id !== next.id)]);
      saveThreads(updated);
      return updated;
    });
  };

  const jumpToHit = async (hit: LibraryHit, overrideTime?: number) => {
    const ep = await api.getEpisode(hit.episode.id).catch(() => null);
    const target = ep ?? hit.episode;
    load(target);
    openEpisode(target);
    const ts = overrideTime ?? hit.time ?? undefined;
    if (typeof ts === "number") {
      useStore.getState().set({ seekWhenReady: { id: target.id, at: ts } });
      playSoon(target.id);
    }
  };

  const toggleShow = (id: string) => {
    const showIds = thread.showIds.includes(id)
      ? thread.showIds.filter((x) => x !== id)
      : [...thread.showIds, id];
    const next = { ...thread, showIds, updatedAt: Date.now() };
    commitThread(next);
  };

  const setScope = (scope: Scope) => {
    commitThread({ ...thread, scope, updatedAt: Date.now() });
  };

  const runResearch = async (rawQ?: string, baseOverride?: ResearchTurn[]) => {
    const q = (rawQ ?? question).trim();
    if (!q || running) return;
    const provider = providerFor(settings, "chat");
    if (!provider) {
      openSettings("model");
      return;
    }

    const baseTurns = baseOverride ?? (editTurnIdx != null ? thread.turns.slice(0, editTurnIdx) : thread.turns);
    setEditTurnIdx(null);
    if (!rawQ) setQuestion("");

    const userTurn: ResearchTurn = {
      id: `u-${Date.now().toString(36)}`,
      role: "user",
      content: q,
      ts: Date.now(),
    };
    const asstId = `a-${(Date.now() + 1).toString(36)}`;
    const modelLabel = `${t(provider.name)} · ${shortModel(provider.model || "") || t("默认模型")}`;
    const asstStub: ResearchTurn = {
      id: asstId,
      role: "assistant",
      content: "",
      hits: [],
      terms: [],
      model: modelLabel,
      status: "expand",
      ts: Date.now(),
    };

    const title = baseTurns.length ? thread.title : q.slice(0, 48);
    let working: ResearchThread = {
      ...thread,
      title,
      updatedAt: Date.now(),
      turns: [...baseTurns, userTurn, asstStub],
    };
    commitThread(working);
    setAtBottom(true);
    setRunning(true);

    abortRef.current?.abort();
    const ac = new AbortController();
    abortRef.current = ac;

    const patchAssistant = (patch: Partial<ResearchTurn>) => {
      working = {
        ...working,
        updatedAt: Date.now(),
        turns: working.turns.map((item) => (item.id === asstId ? { ...item, ...patch } : item)),
      };
      commitThread(working);
    };

    const contextHint = baseTurns
      .filter((m) => m.role === "user")
      .slice(-2)
      .map((m) => m.content)
      .join("\n");

    const history: ChatMessage[] = baseTurns
      .filter((m) => m.content.trim().length > 0)
      .map((m) => ({ role: m.role, content: m.content }));

    try {
      const extraTerms = await expandResearchTerms({
        provider,
        question: q,
        contextHint: contextHint || undefined,
        signal: ac.signal,
      });
      if (ac.signal.aborted) return;

      patchAssistant({ terms: extraTerms, status: "search" });
      const sinceMs = working.scope === "recent30" ? Date.now() - 30 * 86_400_000 : undefined;
      const found = await api.searchLibrary(q, {
        limit: 16,
        showIds: working.showIds.length ? working.showIds : undefined,
        sinceMs,
        mode: working.scope === "highlights" ? "highlights" : undefined,
        extraTerms,
      });
      if (ac.signal.aborted) return;

      if (!found.length) {
        patchAssistant({
          hits: [],
          status: "done",
          content: t("在当前筛选范围的已收听文字稿、笔记与金句中，没有找到相关片段。可以先将更多单集转写或扩大筛选范围再试。"),
        });
        return;
      }

      patchAssistant({ hits: found, status: "answer" });
      const passages: LibraryPassage[] = found.map((h, idx) => ({
        id: `E${idx + 1}`,
        episodeTitle: h.episode.title,
        showTitle: showName(h.showTitle),
        source: SOURCE_BADGE[h.source] ? t(SOURCE_BADGE[h.source]) : h.source,
        time: h.time,
        snippet: h.snippet,
      }));
      let partial = "";
      const full = await askLibrary({
        provider,
        question: q,
        passages,
        history,
        onDelta: (txt) => {
          partial = txt;
          patchAssistant({ content: txt });
        },
        signal: ac.signal,
      });
      if (ac.signal.aborted) return;
      patchAssistant({
        content: full.trim() ? full : partial || t("模型没有返回内容，请重试或换一个模型"),
        status: "done",
      });
    } catch (e) {
      if (ac.signal.aborted) {
        const curTurn = working.turns.find((x) => x.id === asstId);
        patchAssistant({
          content: curTurn?.content ? `${curTurn.content}\n\n${t("（已停止）")}` : t("（已停止）"),
          status: "done",
        });
      } else {
        patchAssistant({
          content: t("出错了：{error}", { error: errorText(e) }),
          status: "error",
        });
      }
    } finally {
      setRunning(false);
    }
  };

  const retryTurn = (assistantIdx: number) => {
    if (running) return;
    const prevUser = thread.turns[assistantIdx - 1];
    if (!prevUser || prevUser.role !== "user") return;
    void runResearch(prevUser.content, thread.turns.slice(0, assistantIdx - 1));
  };

  const deleteTurnPair = (idx: number) => {
    if (running) return;
    const isAsst = thread.turns[idx]?.role === "assistant";
    const start = isAsst && thread.turns[idx - 1]?.role === "user" ? idx - 1 : idx;
    const count = thread.turns[start + 1]?.role === "assistant" ? 2 : 1;
    const nextTurns = [...thread.turns.slice(0, start), ...thread.turns.slice(start + count)];
    const nextThread = { ...thread, turns: nextTurns, updatedAt: Date.now() };
    setThread(nextThread);
    setThreads((prev) => {
      const updated = nextTurns.length
        ? compactThreads([nextThread, ...prev.filter((x) => x.id !== nextThread.id)])
        : prev.filter((x) => x.id !== nextThread.id);
      saveThreads(updated);
      return updated;
    });
  };

  const startNewThread = () => {
    if (running) abortRef.current?.abort();
    setEditTurnIdx(null);
    setQuestion("");
    setThread(createEmptyThread());
    window.setTimeout(() => inputRef.current?.focus(), 0);
  };

  const deleteHistoryThread = (id: string) => {
    setThreads((prev) => {
      const next = prev.filter((x) => x.id !== id);
      saveThreads(next);
      return next;
    });
    if (thread.id === id) setThread(createEmptyThread());
  };

  const copyText = async (id: string, text: string) => {
    await navigator.clipboard.writeText(text);
    setCopiedId(id);
    window.setTimeout(() => setCopiedId((v) => (v === id ? null : v)), 1500);
    notify(t("已复制回答"));
  };

  const exportTurnMd = async (turn: ResearchTurn, idx: number) => {
    const q = thread.turns[idx - 1]?.role === "user" ? thread.turns[idx - 1].content : thread.title || t("跨播客研究");
    const hits = turn.hits ?? [];
    const refs = hits
      .map((h, i) => `- [E${i + 1}] **${h.episode.title}** (${showName(h.showTitle)}${typeof h.time === "number" ? ` @ ${clock(h.time)}` : ""})\n  > ${h.snippet}`)
      .join("\n");
    const doc = `# ${q}\n\n${turn.content}${refs ? `\n\n## ${t("引用依据")} (${hits.length})\n\n${refs}\n` : ""}`;
    await saveMarkdownFile(q.slice(0, 40) || "SubCast-Research", doc);
  };

  const showsById = useMemo(() => new Map((stats?.shows ?? []).map((s) => [s.id, s])), [stats?.shows]);
  const empty = thread.turns.length === 0;
  const scopeLabel = thread.scope === "highlights" ? t("仅笔记与精读") : thread.scope === "recent30" ? t("近 30 天") : null;
  const filterCount = (thread.scope !== "all" ? 1 : 0) + thread.showIds.length;

  return (
    <div className={`research-chat${hasMini ? " has-mini" : ""}`}>
      <header className="rc-head">
        <div className="rc-head-left">
          <h1 className="rc-title clamp1">{thread.title || t("跨播客研究")}</h1>
          {stats && (
            <Tooltip label={t("跨越所有已转写单集、导读、精选金句与收藏笔记进行综合检索与对比研究")} side="bottom">
              <span className="rc-index-pill">
                {t("{shows} 档节目 · {eps} 期已索引", { shows: stats.indexedShows, eps: stats.indexedEpisodes })}
              </span>
            </Tooltip>
          )}
        </div>
        <div className="rc-head-acts">
          <div className="pop-wrap" ref={historyBox}>
            <Tooltip label={t("历史研究")} side="bottom" disabled={historyOpen}>
              <button
                type="button"
                className={`icon-btn${historyOpen ? " on" : ""}`}
                aria-label={t("历史研究")}
                aria-haspopup="menu"
                aria-expanded={historyOpen}
                disabled={running}
                onClick={() => setHistoryOpen((v) => !v)}
              >
                <History size={16} />
              </button>
            </Tooltip>
            {historyOpen && (
              <div className="pop-card rc-history-pop" role="menu">
                <div className="rc-pop-head">
                  <span>{t("历史研究")}</span>
                  <span className="muted small">{threads.length}</span>
                </div>
                <div className="rc-history-list">
                  {threads.length === 0 ? (
                    <p className="muted small rc-history-empty">{t("还没有历史研究记录")}</p>
                  ) : threads.map((th) => (
                    <div key={th.id} className={`rc-history-row${th.id === thread.id ? " on" : ""}`}>
                      <button
                        type="button"
                        className="rc-history-open"
                        onClick={() => {
                          setThread(th);
                          setEditTurnIdx(null);
                          setHistoryOpen(false);
                        }}
                      >
                        <span className="clamp1 rc-history-title">{th.title || t("未命名研究")}</span>
                        <span className="muted small">{t("{n} 轮", { n: Math.ceil(th.turns.length / 2) })}</span>
                      </button>
                      <Tooltip label={t("删除")}>
                        <button
                          type="button"
                          className="icon-btn sm rc-history-del"
                          aria-label={t("删除")}
                          onClick={() => deleteHistoryThread(th.id)}
                        >
                          <Trash2 size={12} />
                        </button>
                      </Tooltip>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
          <Tooltip label={t("新对话")} side="bottom">
            <button type="button" className="icon-btn" aria-label={t("新对话")} onClick={startNewThread}>
              <SquarePen size={16} />
            </button>
          </Tooltip>
        </div>
      </header>

      <div className="rc-stage">
        <div className="rc-scroll" ref={scroller} onScroll={onScroll}>
          <div className="rc-col">
            {empty ? (
              <div className="rc-empty">
                <AskArt className="rc-empty-art" />
                <h2>{t("向你的播客知识库提问")}</h2>
                <p className="muted">
                  {stats
                    ? t("已索引 {shows} 档节目共 {eps} 期（文稿、导读、金句与收藏笔记）", { shows: stats.indexedShows, eps: stats.indexedEpisodes })
                    : t("跨越所有已转写单集、导读、精选金句与收藏笔记进行综合检索与对比研究")}
                </p>
                <div className="rc-suggestions" role="group" aria-label={t("试试这样问")}>
                  {STARTERS.map((s) => (
                    <button key={s} type="button" onClick={() => void runResearch(t(s))}>
                      <Sparkles size={14} className="rc-sug-ic" />
                      <span>{t(s)}</span>
                    </button>
                  ))}
                </div>
              </div>
            ) : (
              <div className="rc-turns">
                {thread.turns.map((turn, idx) => {
                  if (turn.role === "user") {
                    return (
                      <div key={turn.id} className="msg-wrap user">
                        <div className="msg user"><p>{turn.content}</p></div>
                        {!running && (
                          <div className="msg-acts">
                            <Tooltip label={t("复制")}>
                              <button type="button" className="icon-btn sm" aria-label={t("复制")} onClick={() => void copyText(turn.id, turn.content)}>
                                {copiedId === turn.id ? <Check size={12} /> : <Copy size={12} />}
                              </button>
                            </Tooltip>
                            <Tooltip label={t("编辑并重发")}>
                              <button
                                type="button"
                                className="icon-btn sm"
                                aria-label={t("编辑并重发")}
                                onClick={() => {
                                  setEditTurnIdx(idx);
                                  setQuestion(turn.content);
                                  window.setTimeout(() => inputRef.current?.focus(), 0);
                                }}
                              >
                                <Pencil size={12} />
                              </button>
                            </Tooltip>
                            <Tooltip label={t("删除")}>
                              <button type="button" className="icon-btn sm" aria-label={t("删除")} onClick={() => deleteTurnPair(idx)}>
                                <Trash2 size={12} />
                              </button>
                            </Tooltip>
                          </div>
                        )}
                      </div>
                    );
                  }

                  const hits = turn.hits ?? [];
                  const terms = turn.terms ?? [];
                  const activeRun = turn.status === "expand" || turn.status === "search" || turn.status === "answer";
                  const showCount = new Set(hits.map((h) => h.episode.id)).size;
                  const keySources = uniqueSourceHits(hits, 5);
                  const step1State = turn.status === "expand" ? "active" : "done";
                  const step2State = turn.status === "expand" ? "pending" : turn.status === "search" ? "active" : "done";
                  const step3State = turn.status === "answer" ? "active" : "pending";

                  return (
                    <div key={turn.id} className={`msg-wrap assistant${idx === thread.turns.length - 1 ? " last" : ""}`}>
                      {activeRun ? (
                        <div className="rc-live-card" role="status">
                          <div className={`rc-step is-${step1State}`}>
                            <span className="rc-step-ic">
                              {step1State === "active" ? <Loader2 size={13} className="spin" /> : <Check size={13} />}
                            </span>
                            <div className="rc-step-body">
                              <span>{t("扩展中英文检索词")}</span>
                              {step1State === "done" && terms.length > 0 && (
                                <div className="rc-live-terms">
                                  {terms.map((term) => <span key={term} className="rc-term-chip">{term}</span>)}
                                </div>
                              )}
                            </div>
                          </div>
                          <div className={`rc-step is-${step2State}`}>
                            <span className="rc-step-ic">
                              {step2State === "active" ? <Loader2 size={13} className="spin" /> : step2State === "done" ? <Check size={13} /> : <span className="rc-step-dot" />}
                            </span>
                            <div className="rc-step-body">
                              <span>{t("检索本地播客知识库")}</span>
                              {step2State === "done" && hits.length > 0 && (
                                <span className="rc-step-note">{t("命中 {n} 条 · {m} 期节目", { n: hits.length, m: showCount })}</span>
                              )}
                            </div>
                          </div>
                          <div className={`rc-step is-${step3State}`}>
                            <span className="rc-step-ic">
                              {step3State === "active" ? <Loader2 size={13} className="spin" /> : <span className="rc-step-dot" />}
                            </span>
                            <div className="rc-step-body">
                              <span>{t("综合多期观点撰写回答")}</span>
                            </div>
                          </div>
                        </div>
                      ) : (hits.length > 0 || terms.length > 0) ? (
                        <details className="rc-trace">
                          <summary className="rc-trace-summary">
                            <Sparkles size={13} className="rc-trace-ic" />
                            <span>{t("已参考 {n} 条播客依据 · 涉及 {m} 期节目", { n: hits.length, m: showCount })}</span>
                            <ChevronRight size={13} className="rc-trace-chevron" />
                          </summary>
                          <div className="rc-trace-body">
                            {terms.length > 0 && (
                              <div className="rc-trace-terms">
                                <span className="muted small">{t("检索词")}：</span>
                                {terms.map((term) => <span key={term} className="rc-term-chip">{term}</span>)}
                              </div>
                            )}
                            {hits.length > 0 && (
                              <div className="rc-trace-hits">
                                {hits.map((h, i) => (
                                  <button
                                    key={`${h.episode.id}-${h.source}-${h.time ?? i}`}
                                    type="button"
                                    className="rc-trace-hit"
                                    onClick={() => void jumpToHit(h)}
                                  >
                                    <span className="cite-badge">E{i + 1}</span>
                                    <span className="rc-hit-meta">
                                      <span className="rc-hit-ep clamp1">{h.episode.title}</span>
                                      <span className="rc-hit-snippet clamp2">{h.snippet}</span>
                                    </span>
                                    <span className="rc-hit-right">
                                      <span className="ec-source">{SOURCE_BADGE[h.source] ? t(SOURCE_BADGE[h.source]) : h.source}</span>
                                      {typeof h.time === "number" && (
                                        <span className="ec-time"><Play size={10} fill="currentColor" /> {clock(h.time)}</span>
                                      )}
                                    </span>
                                  </button>
                                ))}
                              </div>
                            )}
                          </div>
                        </details>
                      ) : null}

                      {activeRun && !turn.content && (
                        <div className="rc-skel" aria-hidden="true">
                          <span style={{ width: "86%" }} />
                          <span style={{ width: "72%" }} />
                          <span style={{ width: "54%" }} />
                        </div>
                      )}

                      {turn.content && (
                        <div className="msg assistant">
                          <Markdown
                            text={turn.content}
                            onSeek={(sec) => {
                              const cur = useStore.getState().current;
                              if (cur) useStore.getState().player?.seek(sec);
                            }}
                            renderCite={(id, ts) => {
                              const hi = Number(id.slice(1)) - 1;
                              const hit = hits[hi];
                              if (!hit) return <span className="cite-chip">[{id}]</span>;
                              return (
                                <Tooltip label={`${hit.episode.title}${typeof ts === "number" ? ` · ${clock(ts)}` : ""}`}>
                                  <button type="button" className="cite-chip" onClick={() => void jumpToHit(hit, ts)}>
                                    {id}{typeof ts === "number" ? ` @ ${clock(ts)}` : ""}
                                  </button>
                                </Tooltip>
                              );
                            }}
                          />
                        </div>
                      )}

                      {!activeRun && keySources.length > 0 && (
                        <div className="rc-sources-bar" aria-label={t("主要来源")}>
                          {keySources.map(({ hit, idx: hIdx }) => (
                            <Tooltip key={`${hit.episode.id}-${hIdx}`} label={`${showName(hit.showTitle)} · ${hit.episode.title}`}>
                              <button type="button" className="rc-src-pill" onClick={() => void jumpToHit(hit)}>
                                <span className="cite-badge">E{hIdx + 1}</span>
                                <span className="clamp1 rc-src-title">{hit.episode.title}</span>
                                {typeof hit.time === "number" && <span className="rc-src-ts">{clock(hit.time)}</span>}
                              </button>
                            </Tooltip>
                          ))}
                        </div>
                      )}

                      {!activeRun && turn.content && (
                        <div className="rc-asst-foot">
                          <div className="msg-acts">
                            <ReadAloud text={() => turn.content} title={t("朗读回答")} />
                            <Tooltip label={t("复制")}>
                              <button type="button" className="icon-btn sm" aria-label={t("复制")} onClick={() => void copyText(turn.id, turn.content)}>
                                {copiedId === turn.id ? <Check size={12} /> : <Copy size={12} />}
                              </button>
                            </Tooltip>
                            <Tooltip label={t("导出 .md")}>
                              <button type="button" className="icon-btn sm" aria-label={t("导出 .md")} onClick={() => void exportTurnMd(turn, idx)}>
                                <Download size={12} />
                              </button>
                            </Tooltip>
                            {idx === thread.turns.length - 1 && (
                              <Tooltip label={t("重新生成")}>
                                <button type="button" className="icon-btn sm" aria-label={t("重新生成")} onClick={() => retryTurn(idx)}>
                                  <RotateCcw size={12} />
                                </button>
                              </Tooltip>
                            )}
                            <Tooltip label={t("删除")}>
                              <button type="button" className="icon-btn sm" aria-label={t("删除")} onClick={() => deleteTurnPair(idx)}>
                                <Trash2 size={12} />
                              </button>
                            </Tooltip>
                          </div>
                          {turn.model && <span className="muted small rc-model-tag">{turn.model}</span>}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
            <div ref={endRef} />
          </div>
        </div>
        {!atBottom && thread.turns.length > 0 && (
          <Tooltip label={t("回到底部")}>
            <button type="button" className="to-bottom" aria-label={t("回到底部")} onClick={toBottom}>
              <ArrowDown size={16} />
            </button>
          </Tooltip>
        )}
      </div>

      <div className="rc-composer-wrap">
        {editTurnIdx != null && (
          <div className="edit-banner small rc-edit-banner">
            <span>{t("正在编辑历史提问，发送后将从此处重新生成")}</span>
            <button type="button" className="link-btn small" onClick={() => { setEditTurnIdx(null); setQuestion(""); }}>
              {t("取消")}
            </button>
          </div>
        )}
        <form
          className="composer rc-composer"
          onSubmit={(e) => { e.preventDefault(); void runResearch(); }}
          onClick={(e) => { if (e.target === e.currentTarget) inputRef.current?.focus(); }}
        >
          {(scopeLabel || thread.showIds.length > 0) && (
            <div className="rc-active-filters">
              {scopeLabel && (
                <span className="rc-filter-chip">
                  <span>{scopeLabel}</span>
                  <button type="button" aria-label={t("清除")} onClick={() => setScope("all")}><X size={11} /></button>
                </span>
              )}
              {thread.showIds.map((sid) => (
                <span key={sid} className="rc-filter-chip">
                  <span className="clamp1">{showName(showsById.get(sid)?.title ?? sid)}</span>
                  <button type="button" aria-label={t("移除")} onClick={() => toggleShow(sid)}><X size={11} /></button>
                </span>
              ))}
            </div>
          )}
          <textarea
            ref={inputRef}
            value={question}
            rows={1}
            disabled={running}
            onChange={(e) => setQuestion(e.target.value)}
            placeholder={
              thread.turns.length
                ? t("继续追问，或换个角度对比更多节目…")
                : t("输入跨节目研究问题，例如：各位嘉宾对 Agent 商业化有哪些不同看法？")
            }
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                void runResearch();
              }
            }}
          />
          <div className="composer-bar rc-composer-bar">
            <div className="pop-wrap" ref={scopeBox}>
              <Tooltip label={t("限定检索范围")} disabled={scopeOpen}>
                <button
                  type="button"
                  className={`rc-scope-btn${filterCount ? " on" : ""}`}
                  aria-haspopup="dialog"
                  aria-expanded={scopeOpen}
                  onClick={() => setScopeOpen((v) => !v)}
                >
                  <SlidersHorizontal size={13} />
                  <span>{t("检索范围")}</span>
                  {filterCount > 0 && <span className="rc-scope-badge">{filterCount}</span>}
                  <ChevronDown size={11} className={scopeOpen ? "flip" : ""} />
                </button>
              </Tooltip>
              {scopeOpen && (
                <div className="pop-card rc-scope-pop" role="dialog" aria-label={t("限定检索范围")}>
                  <div className="rc-pop-head">
                    <span>{t("检索范围")}</span>
                    {filterCount > 0 && (
                      <button type="button" className="link-btn small" onClick={() => commitThread({ ...thread, scope: "all", showIds: [], updatedAt: Date.now() })}>
                        {t("重置")}
                      </button>
                    )}
                  </div>
                  <div className="seg-control sm rc-scope-seg">
                    {([
                      ["all", t("全部索引")],
                      ["highlights", t("仅笔记与精读")],
                      ["recent30", t("近 30 天")],
                    ] as const).map(([id, label]) => (
                      <button key={id} type="button" className={thread.scope === id ? "on" : ""} onClick={() => setScope(id)}>
                        {label}
                      </button>
                    ))}
                  </div>
                  {stats && stats.shows.length > 0 && (
                    <>
                      <p className="rc-pop-sub">{t("按节目筛选")}</p>
                      <div className="rsp-list">
                        {stats.shows.map((s) => {
                          const on = thread.showIds.includes(s.id);
                          return (
                            <button key={s.id} type="button" className={`rsp-row${on ? " on" : ""}`} onClick={() => toggleShow(s.id)}>
                              <span className="rsp-check">{on && <Check size={12} />}</span>
                              <span className="clamp1 rsp-name">{showName(s.title)}</span>
                              <span className="muted small">{s.count}</span>
                            </button>
                          );
                        })}
                      </div>
                    </>
                  )}
                </div>
              )}
            </div>
            <span className="spacer" />
            <ModelPicker disabled={running} />
            {running ? (
              <Tooltip label={t("停止")}>
                <button type="button" className="send" aria-label={t("停止")} onClick={() => abortRef.current?.abort()}>
                  <Square size={12} fill="currentColor" />
                </button>
              </Tooltip>
            ) : (
              <Tooltip label={t("发送")} shortcut="Enter">
                <button type="submit" className="send" aria-label={t("发送")} disabled={!question.trim()}>
                  <ArrowUp size={15} />
                </button>
              </Tooltip>
            )}
          </div>
        </form>
      </div>
    </div>
  );
}
