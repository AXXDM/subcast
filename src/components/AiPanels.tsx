import { create } from "zustand";
import { useShallow } from "zustand/react/shallow";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ArrowDown, ArrowUp, Check, ChevronDown, Copy, Loader2, Settings2, Square, SquarePen } from "lucide-react";
import { api, errorText, rawErrorText, type ChatMessage, type Episode } from "../lib/api";
import { clock, date, duration } from "../lib/format";
import { askEpisode, summaryPrompt, transcriptForModel, withShowNotes, writeArticle } from "../lib/ai";
import { resolveEpisodeAiContext, type EpisodeAiContext } from "../lib/episodeContext";
import { saveMarkdownFile } from "../lib/exportMd";
import { markdownToPrintHtml, savePdfDocument } from "../lib/exportPdf";
import { episodePlatformLinks } from "../lib/sourceLinks";
import { recordFeatureUsed } from "../lib/launchTips";
import { t, tk, useLang } from "../lib/i18n";
import { quickPrompts, type AiTask } from "../lib/settings";
import { ChatPrefsDialog, ModelPicker, PromptMenu, promptIcon, shortModel } from "./ChatTools";
import { llmReady, useJobs } from "../lib/jobs";
import { warmAgent } from "../lib/agents";
import { defaultProviderId, providerFor, seekSoon, useStore } from "../store";
import { useClipTools } from "../lib/clipTools";
import { Markdown } from "./Markdown";
import { ArticleMoreMenu } from "./ArticleActions";
import { AnswerActions, CopyMenu, HistoryMenu, QuestionActions, exportChat, type ArchivedChat } from "./ChatActions";
import { ReadAloud } from "./ReadAloud";
import { ReadAlongControls, ReadAlongProgress, useReadAlongPage } from "./ReadAlong";
import { ReadPrefsButton } from "./ReadPrefs";
import { useReadAlong } from "../lib/readAlong";
import { markElementSentences } from "../lib/sentences";
import { Tooltip } from "./Tooltip";
import { POSTER_FONTS, loadCss } from "../lib/poster";
import { AskArt, NightNote, PageArt, PlugArt } from "./Illustrations";
import { createManualClip, rangeFromClock } from "../lib/highlights";
import { openVideoClipDialog } from "./VideoClipDialog";

/** Whether a model is connected for the requested AI use; re-checked whenever settings change or the settings window closes. */
export function useConnected(use: AiTask = "chat") {
  const { defaultProvider, defaultModel, chatProvider, chatModel, articleProvider, articleModel, guideProvider, guideModel, chaptersProvider, chaptersModel, providers } = useStore(useShallow((s) => ({
    defaultProvider: s.settings.defaultProvider,
    defaultModel: s.settings.defaultModel,
    chatProvider: s.settings.chatProvider,
    chatModel: s.settings.chatModel,
    articleProvider: s.settings.articleProvider,
    articleModel: s.settings.articleModel,
    guideProvider: s.settings.guideProvider,
    guideModel: s.settings.guideModel,
    chaptersProvider: s.settings.chaptersProvider,
    chaptersModel: s.settings.chaptersModel,
    providers: s.settings.providers,
  })));
  const open = useStore((s) => s.settingsOpen);
  const [ok, setOk] = useState<boolean | null>(null);
  useEffect(() => {
    if (!open) void llmReady(use).then(setOk);
  }, [use, defaultProvider, defaultModel, chatProvider, chatModel, articleProvider, articleModel, guideProvider, guideModel, chaptersProvider, chaptersModel, providers, open]);
  return ok;
}

export function ConnectCard({ what }: { what: string }) {
  const [later, setLater] = useState(false);
  const connect = () => {
    const s = useStore.getState();
    void s.saveSettings({ defaultProvider: defaultProviderId(s.settings) });
    s.openSettings("ai");
  };
  if (later) {
    return (
      <div className="setup-note">
        <span>{t("{what}还差一个模型", { what: t(what) })}</span>
        <button className="btn primary sm" onClick={connect}>{t("连接模型")}</button>
      </div>
    );
  }
  return (
    <div className="connect-card">
      <PlugArt className="cc-art" />
      <p className="es-title">{t("{what}还差一个模型", { what: t(what) })}</p>
      <p className="muted">{t("推荐 DeepSeek，国内直连，一集约 ¥0.1。Key 只保存在本机。")}</p>
      <div className="row-actions center">
        <button className="btn primary" onClick={connect}>{t("连接模型")}</button>
        <button className="btn ghost" onClick={() => setLater(true)}>{t("稍后")}</button>
      </div>
    </div>
  );
}

function useReady(ep: Episode, use: AiTask = "chat") {
  const transcript = useJobs((s) => s.transcripts[ep.id]);
  const translation = useJobs((s) => s.translations[ep.id]);
  const aiSettings = useStore(useShallow((s) => ({
    defaultProvider: s.settings.defaultProvider,
    defaultModel: s.settings.defaultModel,
    chatProvider: s.settings.chatProvider,
    chatModel: s.settings.chatModel,
    articleProvider: s.settings.articleProvider,
    articleModel: s.settings.articleModel,
    guideProvider: s.settings.guideProvider,
    guideModel: s.settings.guideModel,
    chaptersProvider: s.settings.chaptersProvider,
    chaptersModel: s.settings.chaptersModel,
    translateProvider: s.settings.translateProvider,
    translateModel: s.settings.translateModel,
    providers: s.settings.providers,
  })));
  const provider = useMemo(
    () => providerFor({ ...useStore.getState().settings, ...aiSettings }, use),
    [use, aiSettings],
  );
  const [fallbackCtx, setFallbackCtx] = useState<EpisodeAiContext | null>(null);
  useEffect(() => {
    let live = true;
    if (transcript?.segments.length) { setFallbackCtx(null); return; }
    void resolveEpisodeAiContext(ep).then((c) => { if (live) setFallbackCtx(c); }).catch(() => {});
    return () => { live = false; };
  }, [ep.id, ep.deep, ep.notes, transcript]);

  // Show notes name the hosts and guests: the transcript has no speaker labels and often misspells names.
  const useNotes = useStore((s) => s.settings.useShowNotes);
  const [notes, setNotes] = useState("");
  useEffect(() => {
    let live = true;
    setNotes("");
    if (!useNotes) return;
    void api.fullNotes(ep.id).catch(() => null).then((n) => { if (live) setNotes(n ?? ep.notes ?? ""); });
    return () => { live = false; };
  }, [ep.id, ep.notes, useNotes]);

  const hasContext = !!(transcript?.segments.length || (fallbackCtx?.contextBlock && fallbackCtx.contextBlock.length > 0));
  const isOfficial = !transcript?.segments.length && !!fallbackCtx?.isOfficial;
  const context = () =>
    transcript?.segments.length
      ? withShowNotes(notes, transcriptForModel(transcript.segments, translation?.items))
      : (fallbackCtx?.contextBlock ?? "");
  // Errors that the settings window fixes carry `setup`, so the panel can offer a way there whatever the language.
  const setupError = (message: string) => Object.assign(new Error(message), { setup: true });
  const check = async () => {
    if (!hasContext) throw new Error(t("需要先有字幕或文稿才能提问"));
    if (!provider?.model) throw setupError(t("请先在设置里选择模型"));
    if (provider.needsKey && !(await api.hasApiKey(provider.id))) throw setupError(t("请先在设置里填写「{name}」的 API Key", { name: t(provider.name) }));
  };
  return { transcript, hasContext, isOfficial, provider, context, check };
}

/** Stable per episode, so memoised answers don't re-render when the player changes. */
function useSeek(ep: Episode) {
  return useCallback((t: number) => {
    const s = useStore.getState();
    if (s.current?.id === ep.id) s.player?.seek(t);
    else { s.load({ ...ep, progress: t }); seekSoon(t); }
  }, [ep.id]);
}


// How often each quick question was used, on this computer; the most used come first.
const USE_KEY = "subcast-prompt-use";
function readUse(): Record<string, number> { try { return JSON.parse(localStorage.getItem(USE_KEY) || "{}"); } catch { return {}; } }
function countUse(id: string) { try { const u = readUse(); u[id] = (u[id] ?? 0) + 1; localStorage.setItem(USE_KEY, JSON.stringify(u)); } catch { /* storage off */ } }
/** Stable: unused prompts keep their configured order behind the used ones. */
function byUse<T extends { id: string }>(list: T[]): T[] {
  const u = readUse();
  return list.map((p, i) => ({ p, i })).sort((a, b) => (u[b.p.id] ?? 0) - (u[a.p.id] ?? 0) || a.i - b.i).map((x) => x.p);
}

/** Each episode's conversation and the answer being written, kept outside the panel: switching tabs or episodes
 *  mid-answer neither drops the streamed text nor shows a stale copy when the panel comes back. */
interface ChatState { messages: ChatMessage[]; streaming: string | null; loaded: boolean }
const useChats = create<Record<string, ChatState>>(() => ({}));
const chatAborts = new Map<string, AbortController>();
const putChat = (id: string, p: Partial<ChatState>) => useChats.setState((s) => ({ [id]: { ...(s[id] ?? { messages: [], streaming: null, loaded: false }), ...p } }));
const NO_MESSAGES: ChatMessage[] = [];

export function ChatPanel({ ep }: { ep: Episode }) {
  const { transcript, hasContext, isOfficial, provider, context, check } = useReady(ep);
  const connected = useConnected();
  // A local agent (Claude Code…) is started in the background as the panel opens, so the first answer is quicker.
  const { chatProvider, chatPromptOn, chatPrompt, savedPrompts } = useStore(useShallow((s) => ({
    chatProvider: s.settings.chatProvider,
    chatPromptOn: s.settings.chatPromptOn,
    chatPrompt: s.settings.chatPrompt,
    savedPrompts: s.settings.quickPrompts,
  })));
  useEffect(() => { warmAgent(providerFor(useStore.getState().settings, "chat")); }, [chatProvider]);
  const seek = useSeek(ep);
  const translation = useJobs((s) => s.translations[ep.id]);
  const clipTools = useClipTools();
  const clipRange = useMemo(() => {
    if (!clipTools || !ep.videoId || !transcript?.segments.length) return undefined;
    return (start: number, end?: number) => {
      const { startIdx, endIdx } = rangeFromClock(transcript.segments, start, end);
      const clip = createManualClip(transcript.segments, translation?.items, startIdx, endIdx, ep);
      openVideoClipDialog({ ep, segments: transcript.segments, zh: translation?.items, clip });
    };
  }, [ep, transcript, translation?.items, clipTools]);
  const messages = useChats((s) => s[ep.id]?.messages ?? NO_MESSAGES);
  const streaming = useChats((s) => s[ep.id]?.streaming ?? null);
  const [input, setInput] = useState("");
  const [setupError, setSetupError] = useState<string | null>(null);
  const [prefsOpen, setPrefsOpen] = useState(false);
  const [archive, setArchive] = useState<ArchivedChat[]>([]);
  const [atBottom, setAtBottom] = useState(true);
  const [copiedChat, setCopiedChat] = useState(false);
  const copyChatTimer = useRef<number | null>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const end = useRef<HTMLDivElement>(null);
  const box = useRef<HTMLTextAreaElement>(null);
  useEffect(() => () => { if (copyChatTimer.current != null) window.clearTimeout(copyChatTimer.current); }, []);
  useEffect(() => { setCopiedChat(false); }, [ep.id]);
  const copyChat = () => {
    if (!messages.length) return;
    void navigator.clipboard.writeText(exportChat(messages, ep)).then(() => {
      setCopiedChat(true);
      if (copyChatTimer.current != null) window.clearTimeout(copyChatTimer.current);
      copyChatTimer.current = window.setTimeout(() => setCopiedChat(false), 1400);
      useStore.getState().notify(t("已复制对话"));
    }).catch(() => useStore.getState().notify(t("复制失败，请重试")));
  };
  // The four the listener uses most (the first four by default) are shown; the rest open with "More".
  const [allPrompts, setAllPrompts] = useState(false);
  const prompts = useMemo(() => byUse(quickPrompts({ quickPrompts: savedPrompts }).filter((p) => p.enabled)), [savedPrompts]);
  const shownPrompts = allPrompts ? prompts : prompts.slice(0, 4);

  useEffect(() => {
    setArchive([]);
    if (!useChats.getState()[ep.id]?.loaded) {
      api.getBlob(ep.id, "chat").then((raw) => {
        if (useChats.getState()[ep.id]?.loaded) return;
        let list: ChatMessage[] = [];
        try { list = raw ? JSON.parse(raw) : []; } catch { /* ignore */ }
        putChat(ep.id, { messages: list, loaded: true });
      });
    }
    api.getBlob(ep.id, "chat-archive").then((raw) => { if (raw) try { setArchive(JSON.parse(raw)); } catch { /* ignore */ } });
  }, [ep.id]);
  // Follow new text only while the reader is at the bottom; scrolling up to reread is never interrupted.
  useEffect(() => { if (atBottom) end.current?.scrollIntoView({ block: "end" }); }, [messages.length, streaming]);
  const onScroll = () => { const el = scroller.current; if (el) setAtBottom(el.scrollHeight - el.scrollTop - el.clientHeight < 60); };
  const toBottom = () => { end.current?.scrollIntoView({ block: "end", behavior: "smooth" }); setAtBottom(true); };

  // Every change is written to the episode's record in the library database right away.
  const save = (next: ChatMessage[]) => { putChat(ep.id, { messages: next, loaded: true }); void api.setBlob(ep.id, "chat", JSON.stringify(next)); };
  const saveArchive = (next: ArchivedChat[]) => { setArchive(next); void api.setBlob(ep.id, "chat-archive", JSON.stringify(next)); };

  const ask = async (history: ChatMessage[]) => {
    try { await check(); } catch (e) { setSetupError(errorText(e)); return; }
    recordFeatureUsed("aiQa");
    setSetupError(null);
    const model = `${t(provider!.name)} · ${shortModel(provider!.model)}`;
    save(history);
    putChat(ep.id, { streaming: "" });
    setAtBottom(true);
    const ctl = new AbortController();
    chatAborts.set(ep.id, ctl);
    let partial = "";
    try {
      const answer = await askEpisode({ provider: provider!, title: ep.title, show: ep.showTitle ?? "", contextBlock: context(), isOfficial, history, instruction: chatPromptOn ? chatPrompt : "", onDelta: (d) => { partial = d; putChat(ep.id, { streaming: d }); }, signal: ctl.signal });
      // Some agents only stream and return an empty final answer: keep what was shown.
      const content = answer.trim() ? answer : partial;
      save([...history, { role: "assistant", content: content.trim() ? content : t("出错了：{error}", { error: t("模型没有返回内容，请重试或换一个模型") }), model }]);
    } catch (e) {
      const note = ctl.signal.aborted ? t("（已停止）") : t("出错了：{error}", { error: errorText(e) });
      save([...history, { role: "assistant", content: partial ? `${partial}\n\n${note}` : note, model }]);
    } finally {
      putChat(ep.id, { streaming: null });
      chatAborts.delete(ep.id);
    }
  };
  const [editAt, setEditAt] = useState<number | null>(null);
  const send = (text: string) => {
    const q = text.trim();
    if (!q || streaming != null) return;
    const base = editAt != null ? messages.slice(0, editAt) : messages;
    setEditAt(null);
    setInput("");
    void ask([...base, { role: "user", content: q }]);
  };
  /** Index of the question an answer belongs to (the user message right before it). */
  const pairStart = (i: number) => (messages[i]?.role === "assistant" && messages[i - 1]?.role === "user" ? i - 1 : i);
  const removePair = (i: number) => {
    const prev = messages;
    const a = pairStart(i);
    const b = messages[a + 1]?.role === "assistant" ? a + 2 : a + 1;
    if (editAt != null && a <= editAt) setEditAt(null);
    save([...messages.slice(0, a), ...messages.slice(b)]);
    useStore.getState().notify(t("已删除"), { label: t("撤销"), run: () => save(prev) });
  };
  const retry = () => { const i = messages.length - 1; if (messages[i]?.role === "assistant" && streaming == null) void ask(messages.slice(0, i)); };
  const edit = (i: number) => { setEditAt(i); setInput(messages[i].content); window.setTimeout(() => box.current?.focus(), 0); };
  const newChat = () => {
    if (!messages.length) return;
    saveArchive([{ id: `${Date.now()}`, at: Date.now(), messages }, ...archive].slice(0, 30));
    save([]); setInput(""); box.current?.focus();
  };
  const restore = (id: string) => {
    const c = archive.find((x) => x.id === id);
    if (!c) return;
    const rest = archive.filter((x) => x.id !== id);
    saveArchive(messages.length ? [{ id: `${Date.now()}`, at: Date.now(), messages }, ...rest] : rest);
    save(c.messages);
  };
  const blocked = !hasContext || connected === false;
  const empty = !messages.length && streaming == null;

  useEffect(() => {
    const onAskSel = (ev: Event) => {
      const detail = (ev as CustomEvent<{ text?: string; ts?: number }>).detail;
      if (!detail?.text) return;
      const stamp = typeof detail.ts === "number" ? ` [${Math.floor(detail.ts / 60)}:${String(Math.floor(detail.ts % 60)).padStart(2, "0")}]` : "";
      setInput(t("结合这段内容进一步解析一下：{text}{stamp}", { text: `“${detail.text}”`, stamp }));
      window.setTimeout(() => box.current?.focus(), 60);
    };
    window.addEventListener("subcast-ask-selection", onAskSel);
    return () => window.removeEventListener("subcast-ask-selection", onAskSel);
  }, []);

  return (
    <div className="chat">
      <div className="chat-stage">
      <div className="chat-scroll" ref={scroller} onScroll={onScroll}>
        {empty && connected === false && <ConnectCard what={tk("问答")} />}
        {empty && connected !== false && (
          <div className="chat-intro">
            <div className="intro-head">
              <AskArt className="intro-art" />
              <div>
                <p className="lead">{t("问问这期节目")}</p>
                <p className="muted small">{t("回答依据整期文字稿，引用处带时间戳，点一下就跳过去听。")}</p>
              </div>
            </div>
            {!hasContext && <p className="setup-note wait-note"><span className="wait-dots" aria-hidden><i /><i /><i /></span><span>{t("字幕准备好后就可以提问。")}</span></p>}
            <div className="prompt-list">
              {shownPrompts.map((p) => {
                const Icon = promptIcon(p.id);
                return (
                  <button key={p.id} type="button" className="prompt-row" title={p.body} disabled={blocked} onClick={() => { countUse(p.id); send(p.body); }}>
                    <Icon size={15} className="pr-icon" />
                    <span className="pr-text"><span className="pr-title">{p.title}</span><span className="pr-sub">{p.body}</span></span>
                  </button>
                );
              })}
            </div>
            <div className="prompt-foot">
              {prompts.length > 4 && <button type="button" className="link-btn" aria-expanded={allPrompts} onClick={() => setAllPrompts(!allPrompts)}>{allPrompts ? t("收起") : t("更多 {n} 个", { n: prompts.length - 4 })}<ChevronDown size={12} className={allPrompts ? "flip" : ""} /></button>}
              <span className="spacer" />
            <button type="button" className="link-btn" onClick={() => setPrefsOpen(true)}><Settings2 size={13} /> {t("自定义提示词和回答偏好")}</button>
            </div>
            <NightNote />
          </div>
        )}
        {messages.map((m, i) => m.role === "user" ? (
          <div key={i} className="msg-wrap user">
            <div className="msg user"><p>{m.content}</p></div>
            {streaming == null && <QuestionActions text={m.content} onEdit={() => edit(i)} onDelete={() => removePair(i)} />}
          </div>
        ) : (
          <div key={i} className={`msg-wrap assistant ${i === messages.length - 1 ? "last" : ""}`}>
            <div className="msg assistant"><Markdown text={m.content} onSeek={seek} onClip={clipRange} /></div>
            {streaming == null && <AnswerActions text={m.content} ep={ep} model={m.model} onRetry={i === messages.length - 1 && !blocked ? retry : undefined} onDelete={() => removePair(i)} />}
          </div>
        ))}
        {streaming != null && (
          <div className="msg assistant">
            {streaming ? <Markdown text={streaming} onSeek={seek} onClip={clipRange} /> : <p className="muted"><Loader2 size={14} className="spin" /> {t("正在阅读文字稿…")}</p>}
          </div>
        )}
        {setupError && (
          <div className="setup-note"><span>{setupError}</span><button className="btn primary sm" onClick={() => useStore.getState().openSettings("model")}>{t("去设置")}</button></div>
        )}
        <div ref={end} />
      </div>
      {!atBottom && (messages.length > 0 || streaming != null) && <button type="button" className="to-bottom" title={t("回到底部")} aria-label={t("回到底部")} onClick={toBottom}><ArrowDown size={16} /></button>}
      </div>
      {editAt != null && (
        <div className="edit-banner small">
          <span>{t("正在编辑历史提问，发送后将从此处重新生成")}</span>
          <button type="button" className="link-btn small" onClick={() => { setEditAt(null); setInput(""); }}>{t("取消")}</button>
        </div>
      )}
      <form className="composer" onSubmit={(e) => { e.preventDefault(); void send(input); }} onClick={(e) => { if (e.target === e.currentTarget) box.current?.focus(); }}>
        <textarea
          ref={box}
          value={input}
          rows={1}
          placeholder={connected === false ? t("连接模型后可以提问") : transcript ? t("问点什么，Enter 发送，Shift+Enter 换行") : t("字幕准备好后可以提问")}
          disabled={blocked}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); void send(input); } }}
        />
        <div className="composer-bar">
          <ModelPicker disabled={connected === false} />
          <PromptMenu onPick={(b) => void send(b)} onManage={() => setPrefsOpen(true)} disabled={blocked || streaming != null} />
          <span className="spacer" />
          {messages.length > 0 && streaming == null && (
            <Tooltip label={copiedChat ? t("已复制") : t("复制当前对话")}>
              <button type="button" className="icon-btn sm" aria-label={t("复制当前对话")} onClick={copyChat}>
                {copiedChat ? <Check size={14} className="copy-check-svg" /> : <Copy size={14} />}
              </button>
            </Tooltip>
          )}
          <HistoryMenu archive={archive} ep={ep} current={messages} onRestore={restore} onDelete={(id) => saveArchive(archive.filter((x) => x.id !== id))} />
          {messages.length > 0 && streaming == null && <button type="button" className="btn ghost sm new-chat" title={t("开始新对话，当前对话存进历史")} onClick={newChat}><SquarePen size={14} /> {t("新对话")}</button>}
          {streaming != null
            ? <button type="button" className="send" title={t("停止")} onClick={() => chatAborts.get(ep.id)?.abort()}><Square size={13} fill="currentColor" /></button>
            : <button type="submit" className="send" title={t("发送")} disabled={!input.trim() || blocked}><ArrowUp size={16} /></button>}
        </div>
      </form>
      <p className="model-note">{t("回答由 AI 生成，可能有误，重要信息请回到原文核对")}</p>
      {prefsOpen && <ChatPrefsDialog onClose={() => setPrefsOpen(false)} />}
    </div>
  );
}
/** 导读 runs per episode outside the panel, so switching tabs or episodes mid-run neither loses the result
 *  nor offers to start (and pay for) the same run again. */
interface GuideJob { summary?: string | null; streaming: string | null; error: string | null; needsSetup: boolean; shared?: boolean; checking?: boolean; model?: string }
const useGuides = create<Record<string, GuideJob>>(() => ({}));
const guideAborts = new Map<string, AbortController>();
const putGuide = (id: string, p: Partial<GuideJob>) => useGuides.setState((s) => ({ [id]: { ...(s[id] ?? { streaming: null, error: null, needsSetup: false }), ...p } }));

export function SummaryPanel({ ep }: { ep: Episode }) {
  const { transcript, hasContext, isOfficial, provider, context, check } = useReady(ep, "guide");
  const translation = useJobs((s) => s.translations[ep.id]);
  const connected = useConnected("guide");
  const seek = useSeek(ep);
  const clipTools = useClipTools();
  const clipRange = useMemo(() => {
    if (!clipTools || !ep.videoId || !transcript?.segments.length) return undefined;
    return (start: number, end?: number) => {
      const { startIdx, endIdx } = rangeFromClock(transcript.segments, start, end);
      const clip = createManualClip(transcript.segments, translation?.items, startIdx, endIdx, ep);
      openVideoClipDialog({ ep, segments: transcript.segments, zh: translation?.items, clip });
    };
  }, [ep, transcript, translation?.items, clipTools]);
  const job = useGuides((s) => s[ep.id]);
  const summary = job?.summary ?? null;
  const streaming = job?.streaming ?? null;
  const error = job?.error ?? null;
  const needsSetup = !!job?.needsSetup;
  const checking = !!job?.checking;
  const uiLang = useLang((s) => s.lang);

  useEffect(() => {
    if (useGuides.getState()[ep.id]?.streaming != null) return;
    void (async () => {
      const [v, from, model, savedLang] = await Promise.all([
        api.getBlob(ep.id, "summary"),
        api.getBlob(ep.id, "summary-from"),
        api.getBlob(ep.id, "summary-model"),
        api.getBlob(ep.id, "summary-lang"),
      ]);
      if (useGuides.getState()[ep.id]?.streaming != null) return;
      const TC_HINT = /[這為們會時說對學機產經實現點從進過還邊開關體業動問題應該與並將讓給]/g; // i18n-ignore
      const SC_HINT = /[这为们会时说对学机产经实现点从进过还边开关体业动问题应该与并将让给]/g; // i18n-ignore
      const legacyWrongScript = (() => {
        if (savedLang || from !== "shared" || !v) return false;
        const tc = v.match(TC_HINT)?.length ?? 0;
        const sc = v.match(SC_HINT)?.length ?? 0;
        return (uiLang === "zh-CN" && tc >= 5 && tc >= sc * 2) || (uiLang === "zh-TW" && sc >= 5 && sc >= tc * 2);
      })();
      const langMatches = savedLang ? savedLang === uiLang : !legacyWrongScript;
      if (v && (from !== "shared" || langMatches)) {
        putGuide(ep.id, { summary: v, shared: from === "shared", model: model || undefined });
        return;
      }
      // Someone may have shared one: checked before offering to generate (and pay for) it.
      putGuide(ep.id, { summary: null, checking: true });
      const hit = await api.sharedGuide(ep.id, uiLang).catch(() => null);
      if (useGuides.getState()[ep.id]?.streaming != null) return;
      putGuide(ep.id, { checking: false, ...(hit ? { summary: hit, shared: true } : {}) });
    })();
  }, [ep.id, transcript, uiLang]);

  const run = async () => {
    if (useGuides.getState()[ep.id]?.streaming != null) return;
    putGuide(ep.id, { error: null, needsSetup: false });
    const ctl = new AbortController();
    guideAborts.set(ep.id, ctl);
    try {
      await check();
      const modelLabel = [provider ? t(provider.name) : "", provider?.model ? shortModel(provider.model) : ""].filter(Boolean).join(" · ");
      putGuide(ep.id, { streaming: "" });
      const text = await askEpisode({ provider: provider!, title: ep.title, show: ep.showTitle ?? "", contextBlock: context(), isOfficial, history: [{ role: "user", content: summaryPrompt(transcript?.segments[transcript.segments.length - 1]?.end ?? ep.duration) }], onDelta: (d) => putGuide(ep.id, { streaming: d }), signal: ctl.signal });
      // Some agents only stream: keep what arrived if the final answer comes back empty.
      const out = text.trim() ? text : (useGuides.getState()[ep.id]?.streaming ?? "");
      if (!out.trim()) throw new Error(t("模型没有返回内容，请重试或换一个模型"));
      putGuide(ep.id, { summary: out, shared: false, model: modelLabel });
      await api.setBlob(ep.id, "summary", out);
      if (modelLabel) void api.setBlob(ep.id, "summary-model", modelLabel);
      void api.setBlob(ep.id, "summary-from", "local");
      void api.setBlob(ep.id, "summary-lang", uiLang);
      void api.shareGuide(ep.id, out, `${provider!.name} · ${provider!.model}`, uiLang).catch(() => {});
    } catch (e) {
      if (!ctl.signal.aborted) {
        putGuide(ep.id, { error: errorText(e), needsSetup: Boolean((e as { setup?: boolean })?.setup) || /设置|API Key/.test(rawErrorText(e)) });
      }
    }
    finally {
      guideAborts.delete(ep.id);
      putGuide(ep.id, { streaming: null });
    }
  };
  const stop = () => { guideAborts.get(ep.id)?.abort(); };

  const text = streaming ?? summary;
  if (!text && connected === false) return <div className="panel-empty"><ConnectCard what={tk("导读")} /></div>;
  if (!text && streaming != null) {
    return (
      <div className="panel-empty guide-wait" role="status">
        <PageArt writing />
        <p className="es-title">{t("正在通读整期文字稿")}</p>
        <p className="wait-steps" aria-hidden><span>{t("先划出重点")}</span><span>{t("再理一条时间线")}</span><span>{t("挑几句值得记住的原话")}</span></p>
        <button className="btn ghost sm" onClick={stop}><Square size={12} fill="currentColor" /> {t("停止")}</button>
        <span className="sr-only">{t("正在生成…")}</span>
      </div>
    );
  }
  if (!text && checking) return <div className="panel-empty" role="status"><PageArt /><p className="muted"><Loader2 size={14} className="spin" /> {t("正在查找别人分享的导读…")}</p></div>;
  const activeModelLabel = [provider ? t(provider.name) : "", provider?.model ? shortModel(provider.model) : ""].filter(Boolean).join(" · ");
  if (!text) {
    return (
      <div className="panel-empty">
        <PageArt />
        <p className="es-title">{t("一键中文导读")}</p>
        <p className="muted">{t("一句话总结、时间线、核心观点、原话和推荐片段，都带时间戳。")}</p>
        {error && <p className="error-text">{error}</p>}
        {error && needsSetup && <button className="btn" onClick={() => useStore.getState().openSettings("ai")}>{t("去设置")}</button>}
        <button className="btn primary" onClick={run} disabled={!hasContext || streaming != null}>{streaming != null ? t("正在生成…") : t("生成导读")}</button>
        {activeModelLabel && (
          <button type="button" className="link-btn small" onClick={() => useStore.getState().openSettings("ai")}>
            {t("当前模型：{model} · 更换", { model: activeModelLabel })}
          </button>
        )}
        {!hasContext && <p className="muted small">{t("字幕准备好后可以生成。")}</p>}
      </div>
    );
  }
  const byLabel = job?.shared ? t("来自共享导读，没有花你的额度") : (job?.model || activeModelLabel);
  const readGuideText = () => text.replace(/\[\d{1,2}:\d{2}(?::\d{2})?(?:\s*[-–~至]\s*\d{1,2}:\d{2}(?::\d{2})?)?\]/g, "").replace(/[#*`>]/g, "").trim();
  const sourceUrl = ep.videoId ? `https://www.youtube.com/watch?v=${ep.videoId}` : (ep.link || episodePlatformLinks(ep)[0]?.url);
  const exportGuidePdf = async () => {
    const meta = [ep.showTitle ?? "", ep.published ? date(ep.published) : "", ep.duration ? duration(ep.duration) : "", t("AI 导读")].filter(Boolean);
    await savePdfDocument({
      defaultName: `${ep.title} - ${t("导读")}`,
      title: ep.title,
      meta,
      sourceUrl,
      bodyHtml: markdownToPrintHtml(text),
    });
  };
  const exportGuideMd = () => {
    void saveMarkdownFile(`${ep.title} - ${t("导读")}`, `# ${ep.title}\n\n${text}`).catch((e) => useStore.getState().notify(errorText(e)));
  };
  return (
    <div className="summary">
      <div className="summary-head">
        {streaming != null ? (
          <>
            <span className="muted small summary-by live"><Loader2 size={12} className="spin" /> {t("正在生成…")}</span>
            <button type="button" className="btn ghost sm" onClick={stop}><Square size={12} fill="currentColor" /> {t("停止")}</button>
          </>
        ) : (
          <>
            <span className="muted small summary-by">{byLabel}</span>
            <ReadAloud text={readGuideText} title={t("朗读导读")} />
            <CopyMenu text={text} ep={ep} />
            <ArticleMoreMenu
              onExportPdf={exportGuidePdf}
              onExportMd={exportGuideMd}
              onRewrite={run}
              rewriteLabel={t("重写")}
              rewriteHint={activeModelLabel || undefined}
            />
          </>
        )}
      </div>
      <Markdown text={text} onSeek={seek} onClip={clipRange} />
      {error && (
        <div className="row-actions">
          <p className="error-text">{error}</p>
          {needsSetup && <button className="btn sm" onClick={() => useStore.getState().openSettings("model")}>{t("去设置")}</button>}
        </div>
      )}
    </div>
  );
}

type ArticleStage = "shared" | "preparing" | "thinking" | "writing";
interface ArticleJob {
  article?: string | null;
  streaming: string | null;
  error: string | null;
  needsSetup: boolean;
  model?: string;
  stage?: ArticleStage;
  startedAt?: number;
  inputChars?: number;
}
const useArticles = create<Record<string, ArticleJob>>(() => ({}));
const articleAborts = new Map<string, AbortController>();
const putArticle = (id: string, p: Partial<ArticleJob>) => useArticles.setState((s) => ({ [id]: { ...(s[id] ?? { streaming: null, error: null, needsSetup: false }), ...p } }));

function useElapsedSec(active: boolean, startedAt?: number): number {
  const [sec, setSec] = useState(() => (active && startedAt ? Math.max(0, Math.floor((Date.now() - startedAt) / 1000)) : 0));
  useEffect(() => {
    if (!active || !startedAt) { setSec(0); return; }
    const update = () => setSec(Math.max(0, Math.floor((Date.now() - startedAt) / 1000)));
    update();
    const id = window.setInterval(update, 1000);
    return () => window.clearInterval(id);
  }, [active, startedAt]);
  return sec;
}

function formatInputChars(n: number): string {
  if (n <= 0) return "";
  if (n >= 10000) return t("约 {n} 万字", { n: (n / 10000).toFixed(1) });
  return t("约 {n} 字", { n: n.toLocaleString() });
}

function ArticleWaitCard({
  stage,
  modelLabel,
  inputChars,
  startedAt,
  onStop,
}: {
  stage: ArticleStage;
  modelLabel: string;
  inputChars: number;
  startedAt: number;
  onStop: () => void;
}) {
  const elapsedSec = useElapsedSec(true, startedAt);
  const inputLabel = formatInputChars(inputChars);
  const headline = stage === "shared"
    ? t("先翻翻社区书架，看看有没有现成精读…")
    : stage === "preparing"
      ? t("正在打包整期文稿，装订成编辑部案卷…")
      : elapsedSec < 8
        ? t("主编已接稿，正在通读整期内容…")
        : elapsedSec < 18
          ? t("正在划重点、拧干口水话，搭文章骨架…")
          : elapsedSec < 32
            ? t("正在打捞嘉宾金句，核对双语与时间戳…")
            : t("长文正在深度推敲中，首字很快落纸…");

  const activeStep = stage === "shared" || stage === "preparing"
    ? 0
    : elapsedSec < 6
      ? 0
      : elapsedSec < 15
        ? 1
        : elapsedSec < 26
          ? 2
          : 3;

  const steps = [
    inputLabel ? t("通读 {chars} 文稿，筛出真正有含金量的段落", { chars: inputLabel }) : t("通读整期文稿，筛出真正有含金量的段落"),
    t("提炼核心论点与反直觉转折，理清叙事主线"),
    t("精选高光原话，补齐中英对照与跳转时间戳"),
    t("打磨标题与开篇钩子，准备逐段成稿"),
  ];

  const tip = elapsedSec >= 25
    ? t("素材较长或模型正在深度思考，放心切回字幕继续听，写好随时来看。")
    : t("可以先切去听节目或看字幕，后台写完会自动保存。");

  return (
    <div className="panel-empty guide-wait article-wait" role="status">
      <PageArt writing />
      <p className="es-title">{headline}</p>
      <div className="aw-meta">
        {modelLabel && <span className="aw-chip">{modelLabel}</span>}
        {inputLabel && <span className="aw-chip">{t("读入 {chars}", { chars: inputLabel })}</span>}
        <span className="aw-chip">{t("已用时 {time}", { time: clock(elapsedSec) })}</span>
      </div>
      <div className="aw-steps" aria-hidden>
        {steps.map((label, idx) => {
          const state = idx < activeStep ? "done" : idx === activeStep ? "active" : "pending";
          return (
            <div key={idx} className={`aw-step ${state}`}>
              <span className="aw-step-mark">
                {state === "done" ? <Check size={12} strokeWidth={2.5} /> : <span className="aw-dot" />}
              </span>
              <span>{label}</span>
            </div>
          );
        })}
      </div>
      <p className="muted aw-tip">{tip}</p>
      <button className="btn ghost sm" onClick={onStop}><Square size={12} fill="currentColor" /> {t("停止")}</button>
    </div>
  );
}

function ArticleLiveBadge({ chars, startedAt }: { chars: number; startedAt?: number }) {
  const elapsedSec = useElapsedSec(true, startedAt);
  return (
    <span className="aw-live-badge" role="status">
      <span className="aw-dot" aria-hidden />
      <span>{t("正在落笔 · {n} 字 · {time}", { n: chars.toLocaleString(), time: clock(elapsedSec) })}</span>
    </span>
  );
}

/** Generates or displays an AI long-form deep-read article when the episode lacks a curated 乔木精读 article. */
export function ArticlePanel({ ep }: { ep: Episode }) {
  const { hasContext, isOfficial, provider, context, check } = useReady(ep, "article");
  const connected = useConnected("article");
  const seek = useSeek(ep);
  const job = useArticles((s) => s[ep.id]);
  const article = job?.article ?? null;
  const streaming = job?.streaming ?? null;
  const error = job?.error ?? null;
  const needsSetup = !!job?.needsSetup;
  const uiLang = useLang((s) => s.lang);
  const owner = `article:${ep.id}`;
  const articleRef = useRef<HTMLElement>(null);
  const mdHostRef = useRef<HTMLDivElement>(null);
  const [sentences, setSentences] = useState<string[]>([]);
  const reading = useReadAlongPage(owner, articleRef);
  const readingHere = useReadAlong((s) => s.owner === owner);
  const text = streaming ?? article;
  const mdKey = streaming != null ? `live:${ep.id}` : `done:${ep.id}:${uiLang}:${text ?? ""}`;

  useEffect(() => {
    for (const id of ["serif", "kai"] as const) {
      const f = POSTER_FONTS.find((x) => x.id === id);
      if (f?.css) void loadCss(f.css).catch(() => {});
    }
  }, []);

  useEffect(() => {
    if (useArticles.getState()[ep.id]?.streaming != null) return;
    void (async () => {
      const [v, from, savedLang] = await Promise.all([
        api.getBlob(ep.id, "article"),
        api.getBlob(ep.id, "article-from"),
        api.getBlob(ep.id, "article-lang"),
      ]);
      if (useArticles.getState()[ep.id]?.streaming != null) return;
      if (v && (from !== "shared" || !savedLang || savedLang === uiLang)) {
        putArticle(ep.id, { article: v });
        return;
      }
      putArticle(ep.id, { article: null });
      const hit = await api.sharedArticle(ep.id, uiLang).catch(() => null);
      if (useArticles.getState()[ep.id]?.streaming != null) return;
      if (hit) putArticle(ep.id, { article: hit });
    })();
  }, [ep.id, uiLang]);

  useLayoutEffect(() => {
    if (streaming != null || !text || !mdHostRef.current) {
      setSentences([]);
      return;
    }
    setSentences(markElementSentences(mdHostRef.current));
  }, [streaming, text, ep.id, uiLang]);

  const run = async () => {
    if (useArticles.getState()[ep.id]?.streaming != null) return;
    const startedAt = Date.now();
    const modelLabel = [provider ? t(provider.name) : "", provider?.model ? shortModel(provider.model) : ""].filter(Boolean).join(" · ");
    putArticle(ep.id, {
      error: null,
      needsSetup: false,
      streaming: "",
      stage: !article ? "shared" : "preparing",
      startedAt,
      model: modelLabel,
    });
    const ctl = new AbortController();
    articleAborts.set(ep.id, ctl);
    try {
      if (!article) {
        const hit = await api.sharedArticle(ep.id, uiLang).catch(() => null);
        if (ctl.signal.aborted) return;
        if (hit) {
          putArticle(ep.id, { article: hit });
          return;
        }
      }
      putArticle(ep.id, { stage: "preparing" });
      await check();
      const ctxText = context();
      const inputChars = Math.min(ctxText.length, 300_000);
      putArticle(ep.id, { stage: "thinking", inputChars, model: modelLabel });
      const text = await writeArticle({
        provider: provider!,
        title: ep.title,
        show: ep.showTitle ?? "",
        contextBlock: ctxText,
        isOfficial,
        onDelta: (d) => putArticle(ep.id, { streaming: d, stage: d ? "writing" : "thinking" }),
        signal: ctl.signal,
      });
      const out = text.trim() ? text : (useArticles.getState()[ep.id]?.streaming ?? "");
      if (!out.trim()) throw new Error(t("模型没有返回内容，请重试或换一个模型"));
      putArticle(ep.id, { article: out, model: modelLabel });
      await api.setBlob(ep.id, "article", out);
      void api.setBlob(ep.id, "article-from", "local");
      void api.setBlob(ep.id, "article-lang", uiLang);
      void api.shareArticle(ep.id, out, `${provider!.name} · ${provider!.model}`, uiLang).catch(() => {});
    } catch (e) {
      if (!ctl.signal.aborted) {
        putArticle(ep.id, { error: errorText(e), needsSetup: Boolean((e as { setup?: boolean })?.setup) || /设置|API Key/.test(rawErrorText(e)) });
      }
    } finally {
      articleAborts.delete(ep.id);
      putArticle(ep.id, { streaming: null, stage: undefined, startedAt: undefined });
    }
  };
  const stop = () => articleAborts.get(ep.id)?.abort();
  const activeModelLabel = [provider ? t(provider.name) : "", provider?.model ? shortModel(provider.model) : ""].filter(Boolean).join(" · ");
  const readClean = () => (text ?? "").replace(/\[\d{1,2}:\d{2}(?::\d{2})?\]/g, "").replace(/[#*`>]/g, "").trim();
  const chars = text ? readClean().replace(/\s+/g, "").length : 0;
  const mins = Math.max(1, Math.round(chars / 420));

  if (!text && connected === false) return <div className="panel-empty"><ConnectCard what={tk("AI 精读长文")} /></div>;
  if (!text && streaming != null) {
    return (
      <ArticleWaitCard
        stage={job?.stage ?? "thinking"}
        modelLabel={job?.model || activeModelLabel}
        inputChars={job?.inputChars ?? 0}
        startedAt={job?.startedAt ?? Date.now()}
        onStop={stop}
      />
    );
  }
  if (!text) {
    return (
      <div className="panel-empty">
        <PageArt />
        <p className="es-title">{t("AI 深度解读长文")}</p>
        <p className="muted">{t("把整期对话改写成杂志级深度长文，适合沉浸阅读。")}</p>
        {error && <p className="error-text">{error}</p>}
        {error && needsSetup && <button className="btn" onClick={() => useStore.getState().openSettings("ai")}>{t("去设置")}</button>}
        <button className="btn primary" onClick={run} disabled={!hasContext}>{t("生成精读长文")}</button>
        {activeModelLabel && (
          <button type="button" className="link-btn small" onClick={() => useStore.getState().openSettings("ai")}>
            {t("当前模型：{model} · 更换", { model: activeModelLabel })}
          </button>
        )}
        {!hasContext && <p className="muted small">{t("字幕或官方文稿准备好后可以生成。")}</p>}
      </div>
    );
  }

  const firstLine = (text ?? "").split("\n")[0] ?? "";
  const h1Title = /^#\s+/.test(firstLine) ? firstLine.replace(/^#\s+/, "").trim() : "";
  const sourceUrl = ep.videoId ? `https://www.youtube.com/watch?v=${ep.videoId}` : (ep.link || episodePlatformLinks(ep)[0]?.url);
  const exportArticlePdf = async () => {
    if (!text) return;
    const meta = [
      ep.showTitle ?? "",
      ep.published ? date(ep.published) : "",
      chars > 0 ? t("约 {m} 分钟阅读", { m: mins }) : "",
      chars > 0 ? t("{n} 字", { n: chars.toLocaleString() }) : "",
    ].filter(Boolean);
    await savePdfDocument({
      defaultName: h1Title || `${ep.title} - ${t("精读")}`,
      title: h1Title || ep.title,
      meta,
      sourceUrl,
      bodyHtml: markdownToPrintHtml(text, { editorial: true, stripFirstH1: !!h1Title }),
    });
  };
  const exportArticleMd = () => {
    if (!text) return;
    void saveMarkdownFile(h1Title || `${ep.title} - ${t("精读")}`, text).catch((e) => useStore.getState().notify(errorText(e)));
  };

  return (
    <div className="deep-read">
      <div className={`deep-head ${readingHere ? "ra-on" : ""}`}>
        {streaming != null ? (
          <>
            <ArticleLiveBadge chars={chars} startedAt={job?.startedAt} />
            <span className="spacer" />
            <ReadPrefsButton />
            <button className="btn ghost sm" onClick={stop}><Square size={12} fill="currentColor" /> {t("停止")}</button>
          </>
        ) : (
          <>
            <ReadAlongControls owner={owner} sentences={sentences} />
            <span className="spacer" />
            <ReadPrefsButton />
            {!readingHere && <CopyMenu text={text} ep={ep} />}
            <ArticleMoreMenu
              onExportPdf={exportArticlePdf}
              onExportMd={exportArticleMd}
              onRewrite={run}
              rewriteLabel={t("重写")}
              rewriteHint={activeModelLabel || undefined}
            />
            <ReadAlongProgress owner={owner} sentences={sentences} />
          </>
        )}
      </div>
      <article ref={articleRef} className="deep-body editorial read-surface" onClick={(e) => { reading.onClick(e); }}>
        {chars > 0 && (
          <div className="ed-masthead">
            {ep.showTitle && <span>{ep.showTitle}</span>}
            <span>{t("约 {m} 分钟阅读", { m: mins })}</span>
            <span>{t("{n} 字", { n: chars.toLocaleString() })}</span>
          </div>
        )}
        <div ref={mdHostRef} key={mdKey}>
          <Markdown editorial text={text} onSeek={seek} />
        </div>
        {streaming != null && (
          <div className="aw-live-foot" role="status">
            <span className="aw-dot" aria-hidden />
            <span>{t("正在继续撰写中，可边读边等，切走标签页也会在后台完成…")}</span>
          </div>
        )}
      </article>
      {reading.backToReading}
      {error && (
        <div className="row-actions">
          <p className="error-text">{error}</p>
          {needsSetup && <button className="btn sm" onClick={() => useStore.getState().openSettings("ai")}>{t("去设置")}</button>}
        </div>
      )}
    </div>
  );
}
