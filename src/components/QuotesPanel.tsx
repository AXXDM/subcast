// Episode quotes workbench tab: serene empty state matching Summary/DeepRead,
// two-pass AI quote mining with live progress, and personal saved highlights.
import { useEffect, useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { Bookmark, BookmarkCheck, Check, Copy, Image as ImageIcon, Loader2, MessageSquareText, Play, Plus, RefreshCw, Sparkles, Square, Trash2 } from "lucide-react";
import { errorText, type Episode, type Segment } from "../lib/api";
import { clock } from "../lib/format";
import { t, tk } from "../lib/i18n";
import { addNote, isTextNoted, removeNote, restoreNote, useNotes } from "../lib/notes";
import { loadEpisodeQuotes, runEpisodeQuotes, useQuotes } from "../lib/quotes";
import { providerFor, useStore } from "../store";
import { ConnectCard, useConnected } from "./AiPanels";
import { NightNote, QuoteArt } from "./Illustrations";
import { Tooltip } from "./Tooltip";

export function QuotesPanel({
  ep,
  segments,
  translation,
  hasContext,
  onSeek,
  onAsk,
}: {
  ep: Episode;
  segments?: Segment[];
  translation?: (string | null)[];
  hasContext: boolean;
  onSeek: (sec: number) => void;
  onAsk: (text: string, ts?: number) => void;
}) {
  const settings = useStore((s) => s.settings);
  const { notify, openSettings } = useStore(useShallow((s) => ({ notify: s.notify, openSettings: s.openSettings })));
  const connected = useConnected();
  const qState = useQuotes((s) => s.byEpisode[ep.id]);
  const allNotes = useNotes((s) => s.items);
  const epNotes = allNotes.filter((n) => n.episodeId === ep.id);
  const [langView, setLangView] = useState<"both" | "zh" | "orig">("both");
  const [copiedAll, setCopiedAll] = useState(false);
  const [copiedNotes, setCopiedNotes] = useState(false);
  const copiedAllTimer = useRef<number | null>(null);
  const copiedNotesTimer = useRef<number | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => () => {
    if (copiedAllTimer.current != null) window.clearTimeout(copiedAllTimer.current);
    if (copiedNotesTimer.current != null) window.clearTimeout(copiedNotesTimer.current);
  }, []);

  useEffect(() => {
    setCopiedAll(false);
    setCopiedNotes(false);
    void loadEpisodeQuotes(ep.id);
    return () => abortRef.current?.abort();
  }, [ep.id]);

  const quotes = qState?.quotes ?? [];
  const busy = !!qState?.busy;
  const hasBilingual = quotes.some((q) => q.orig && q.orig !== q.zh);

  const generate = async (more = false) => {
    const provider = providerFor(settings, "default");
    if (!provider?.model) {
      openSettings("ai");
      return;
    }
    abortRef.current?.abort();
    const ac = new AbortController();
    abortRef.current = ac;
    try {
      await runEpisodeQuotes({
        ep,
        provider,
        segments,
        translation,
        more,
        signal: ac.signal,
      });
    } catch (e) {
      if (!ac.signal.aborted) notify(errorText(e));
    }
  };

  const toggleSave = async (zh: string, orig?: string, ts?: number, speaker?: string, note?: string) => {
    const existing = epNotes.find((n) => n.zh === zh || (orig && n.orig === orig));
    if (existing) {
      const removed = await removeNote(existing.id);
      if (removed) {
        notify(t("已从笔记中移除"), { label: t("撤销"), run: () => void restoreNote(removed) });
      }
      return;
    }
    const memo = [speaker, note].filter(Boolean).join(" · ") || undefined;
    await addNote({ ep, zh, orig, time: ts, summary: memo, source: "quote" });
    notify(t("已收藏到笔记"));
  };

  const openPoster = (zh: string, orig?: string, ts?: number) => {
    const text = orig && zh !== orig ? `${zh}\n${orig}` : zh;
    window.dispatchEvent(new CustomEvent("subcast-poster", { detail: { text, ts, episode: ep } }));
  };

  const copyQuote = async (zh: string, orig?: string, ts?: number) => {
    const parts = [zh, orig && orig !== zh ? orig : "", typeof ts === "number" ? `[${clock(ts)}]` : ""].filter(Boolean);
    try {
      await navigator.clipboard.writeText(parts.join("\n"));
      notify(t("已复制金句"));
    } catch {
      notify(t("复制失败，请重试"));
    }
  };

  const copyAllQuotes = () => {
    if (!quotes.length) return;
    const blocks = quotes.map((q) => {
      const showZh = langView !== "orig" || !q.orig;
      const showOrig = !!(q.orig && q.orig !== q.zh && langView !== "zh");
      const first = `${showZh ? q.zh : q.orig!}${typeof q.start === "number" ? ` [${clock(q.start)}]` : ""}`;
      const meta = [q.speaker, q.note].filter(Boolean).join(" · ");
      return [first, showZh && showOrig ? q.orig : "", meta ? `— ${meta}` : ""].filter(Boolean).join("\n");
    });
    void navigator.clipboard.writeText(`# ${ep.title}\n\n${blocks.join("\n\n")}`).then(() => {
      setCopiedAll(true);
      if (copiedAllTimer.current != null) window.clearTimeout(copiedAllTimer.current);
      copiedAllTimer.current = window.setTimeout(() => setCopiedAll(false), 1400);
      notify(t("已复制全部金句"));
    }).catch(() => notify(t("复制失败，请重试")));
  };

  const copyAllNotes = () => {
    if (!epNotes.length) return;
    const blocks = epNotes.map((n) => {
      const first = `${n.zh}${typeof n.time === "number" ? ` [${clock(n.time)}]` : ""}`;
      return [first, n.orig && n.orig !== n.zh ? n.orig : "", n.summary ? `— ${n.summary}` : ""].filter(Boolean).join("\n");
    });
    void navigator.clipboard.writeText(`# ${ep.title}\n\n${blocks.join("\n\n")}`).then(() => {
      setCopiedNotes(true);
      if (copiedNotesTimer.current != null) window.clearTimeout(copiedNotesTimer.current);
      copiedNotesTimer.current = window.setTimeout(() => setCopiedNotes(false), 1400);
      notify(t("已复制收藏金句"));
    }).catch(() => notify(t("复制失败，请重试")));
  };

  if (!quotes.length && !epNotes.length && connected === false) {
    return (
      <div className="panel-empty">
        <ConnectCard what={tk("金句提炼")} />
      </div>
    );
  }

  if (busy && !quotes.length) {
    return (
      <div className="panel-empty guide-wait" role="status">
        <QuoteArt mining />
        <p className="es-title">{t("正在通读全集提炼金句")}</p>
        <p className="wait-steps" aria-hidden>
          <span>{t("分段扫描高密度观点")}</span>
          <span>{t("筛选最有画面感的原话")}</span>
          <span>{t("去重排序并标出精选")}</span>
        </p>
        <p className="muted small">
          {qState?.stage === "curating"
            ? t("精挑细选中…")
            : t("提炼金句 {done}/{total}", { done: qState?.done ?? 0, total: qState?.total ?? 1 })}
        </p>
        <button type="button" className="btn ghost sm" onClick={() => abortRef.current?.abort()}>
          <Square size={12} fill="currentColor" /> {t("停止")}
        </button>
      </div>
    );
  }

  if (!quotes.length && !epNotes.length) {
    return (
      <div className="panel-empty">
        <QuoteArt />
        <p className="es-title">{t("一键提炼全集金句")}</p>
        <p className="muted">{t("通读整期文稿，两轮去重精选 8–12 句高密度原话，附时间戳与语境解读。")}</p>
        {qState?.error && <p className="error-text">{errorText(qState.error)}</p>}
        <button type="button" className="btn primary" disabled={!hasContext} onClick={() => void generate(false)}>
          <Sparkles size={14} /> {t("开始提炼金句")}
        </button>
        <p className="muted small">
          {!hasContext
            ? t("字幕或精读文稿准备好后即可提炼。")
            : t("听节目时按 S 也可随时抓下当前一句。")}
        </p>
        <NightNote />
      </div>
    );
  }

  return (
    <div className="quotes-scroll">
      {!quotes.length ? (
        <div className="qp-invite">
          <div className="qp-invite-text">
            <p className="qp-invite-title">{t("AI 提炼全集金句")}</p>
            <p className="muted small">{t("两轮精选 8–12 句高密度原话与语境注解")}</p>
          </div>
          <button type="button" className="btn primary sm" disabled={busy || !hasContext} onClick={() => void generate(false)}>
            <Sparkles size={13} /> {t("开始提炼金句")}
          </button>
        </div>
      ) : (
        <>
          <div className="qp-head">
            {hasBilingual ? (
              <div className="seg-control sm" role="radiogroup" aria-label={t("金句语言显示")}>
                {([
                  ["both", t("双语")],
                  ["zh", t("仅中文")],
                  ["orig", t("仅原文")],
                ] as const).map(([id, label]) => (
                  <button
                    key={id}
                    type="button"
                    role="radio"
                    aria-checked={langView === id}
                    className={langView === id ? "on" : ""}
                    onClick={() => setLangView(id)}
                  >
                    {label}
                  </button>
                ))}
              </div>
            ) : (
              <span className="muted small">{t("精选 {n} 句", { n: quotes.length })}</span>
            )}
            <div className="qp-head-right">
              <Tooltip label={copiedAll ? t("已复制") : t("复制全部金句")}>
                <button type="button" className="icon-btn sm" aria-label={t("复制全部金句")} onClick={copyAllQuotes}>
                  {copiedAll ? <Check size={13} className="copy-check-svg" /> : <Copy size={13} />}
                </button>
              </Tooltip>
              <button type="button" className="btn ghost sm" disabled={busy || !hasContext} onClick={() => void generate(true)}>
                {busy ? <Loader2 size={13} className="spin" /> : <Plus size={13} />} {t("再挖一批")}
              </button>
              <Tooltip label={t("重新提炼")}>
                <button
                  type="button"
                  className="icon-btn sm"
                  aria-label={t("重新提炼")}
                  disabled={busy || !hasContext}
                  onClick={() => void generate(false)}
                >
                  <RefreshCw size={13} className={busy ? "spin" : ""} />
                </button>
              </Tooltip>
            </div>
          </div>

          {qState?.error && <p className="error-text small">{errorText(qState.error)}</p>}

          <div className="qp-list">
            {quotes.map((q) => {
              const saved = isTextNoted(ep.id, q.zh, q.orig);
              const showZh = langView !== "orig" || !q.orig;
              const showOrig = q.orig && langView !== "zh";
              return (
                <article key={q.id} className={`quote-card ${q.featured ? "featured" : ""}`}>
                  <div className="qc-top">
                    <span className="qc-glyph" aria-hidden>“</span>
                    {q.featured && <span className="qc-badge">{t("精选")}</span>}
                    {q.speaker && <span className="qc-speaker clamp1">{q.speaker}</span>}
                    <span className="spacer" />
                    {typeof q.start === "number" && (
                      <Tooltip label={t("跳到这里播放")}>
                        <button type="button" className="stamp" onClick={() => onSeek(q.start!)}>
                          <Play size={10} fill="currentColor" /> {clock(q.start)}
                        </button>
                      </Tooltip>
                    )}
                  </div>
                  {showZh && <p className="qc-zh">{q.zh}</p>}
                  {showOrig && <p className="qc-orig">{q.orig}</p>}
                  {q.note && <p className="qc-note">{q.note}</p>}
                  <div className="qc-foot">
                    <div className="qc-acts">
                      <Tooltip label={saved ? t("取消收藏") : t("收藏到笔记")}>
                        <button
                          type="button"
                          className={`icon-btn sm ${saved ? "on" : ""}`}
                          aria-label={saved ? t("取消收藏") : t("收藏到笔记")}
                          onClick={() => void toggleSave(q.zh, q.orig, q.start, q.speaker, q.note)}
                        >
                          {saved ? <BookmarkCheck size={14} /> : <Bookmark size={14} />}
                        </button>
                      </Tooltip>
                      <Tooltip label={t("生成海报卡片")}>
                        <button type="button" className="icon-btn sm" aria-label={t("生成海报卡片")} onClick={() => openPoster(q.zh, q.orig, q.start)}>
                          <ImageIcon size={14} />
                        </button>
                      </Tooltip>
                      <Tooltip label={t("复制")}>
                        <button type="button" className="icon-btn sm" aria-label={t("复制")} onClick={() => void copyQuote(q.zh, q.orig, q.start)}>
                          <Copy size={14} />
                        </button>
                      </Tooltip>
                      <Tooltip label={t("向 AI 追问这句")}>
                        <button type="button" className="icon-btn sm" aria-label={t("向 AI 追问这句")} onClick={() => onAsk(q.zh, q.start)}>
                          <MessageSquareText size={14} />
                        </button>
                      </Tooltip>
                    </div>
                  </div>
                </article>
              );
            })}
          </div>
        </>
      )}

      {epNotes.length > 0 && (
        <div className="qp-saved-sec">
          <div className="qp-subhead-row">
            <h4 className="qp-subhead">{t("本集已收藏 ({n})", { n: epNotes.length })}</h4>
            <Tooltip label={copiedNotes ? t("已复制") : t("复制已收藏金句")}>
              <button type="button" className="icon-btn sm" aria-label={t("复制已收藏金句")} onClick={copyAllNotes}>
                {copiedNotes ? <Check size={13} className="copy-check-svg" /> : <Copy size={13} />}
              </button>
            </Tooltip>
          </div>
          <div className="qp-list">
            {epNotes.map((n) => (
              <article key={n.id} className="quote-card saved">
                <div className="qc-top">
                  <span className="qc-glyph" aria-hidden>“</span>
                  <span className="muted small">{new Date(n.createdAt).toLocaleDateString()}</span>
                  <span className="spacer" />
                  {typeof n.time === "number" && (
                    <Tooltip label={t("跳到这里播放")}>
                      <button type="button" className="stamp" onClick={() => onSeek(n.time!)}>
                        <Play size={10} fill="currentColor" /> {clock(n.time)}
                      </button>
                    </Tooltip>
                  )}
                </div>
                <p className="qc-zh">{n.zh}</p>
                {n.orig && <p className="qc-orig">{n.orig}</p>}
                {n.summary && <p className="qc-note">{n.summary}</p>}
                <div className="qc-foot">
                  <div className="qc-acts">
                    <Tooltip label={t("生成海报卡片")}>
                      <button type="button" className="icon-btn sm" aria-label={t("生成海报卡片")} onClick={() => openPoster(n.zh, n.orig, n.time)}>
                        <ImageIcon size={14} />
                      </button>
                    </Tooltip>
                    <Tooltip label={t("复制")}>
                      <button type="button" className="icon-btn sm" aria-label={t("复制")} onClick={() => void copyQuote(n.zh, n.orig, n.time)}>
                        <Copy size={14} />
                      </button>
                    </Tooltip>
                    <Tooltip label={t("向 AI 追问这句")}>
                      <button type="button" className="icon-btn sm" aria-label={t("向 AI 追问这句")} onClick={() => onAsk(n.zh, n.time)}>
                        <MessageSquareText size={14} />
                      </button>
                    </Tooltip>
                    <Tooltip label={t("删除")}>
                      <button
                        type="button"
                        className="icon-btn sm"
                        aria-label={t("删除")}
                        onClick={() => void removeNote(n.id).then((old) => old && notify(t("已删除笔记"), { label: t("撤销"), run: () => void restoreNote(old) }))}
                      >
                        <Trash2 size={14} />
                      </button>
                    </Tooltip>
                  </div>
                </div>
              </article>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
