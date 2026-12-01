// Dedicated desktop view for browsing, searching, editing memos, jumping to audio, and exporting all saved highlights.
import { useMemo, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { Copy, Download, Image, MessageSquareText, Pencil, Play, Search, Trash2, X } from "lucide-react";
import { api } from "../lib/api";
import { saveMarkdownFile } from "../lib/exportMd";
import { clock, date } from "../lib/format";
import { t } from "../lib/i18n";
import { exportAllNotesMarkdown, removeNote, restoreNote, updateNoteMemo, useNotes, type SavedNote } from "../lib/notes";
import { playSoon } from "./Players";
import { EmptyState, QuoteArt } from "./Illustrations";
import { Tooltip } from "./Tooltip";
import { showName } from "../lib/picks";
import { useStore } from "../store";

export function NotesView() {
  const notes = useNotes((s) => s.items);
  const { openEpisode, load, notify } = useStore(
    useShallow((s) => ({ openEpisode: s.openEpisode, load: s.load, notify: s.notify })),
  );
  const [query, setQuery] = useState("");
  const [editingId, setEditingId] = useState<string | null>(null);
  const [memoDraft, setMemoDraft] = useState("");

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return notes;
    return notes.filter((n) =>
      [n.zh, n.orig, n.summary, n.episodeTitle, n.showTitle].some((f) => f?.toLowerCase().includes(q)),
    );
  }, [notes, query]);

  const groups = useMemo(() => {
    const map = new Map<string, { episodeId: string; title: string; showTitle?: string; cover?: string; items: SavedNote[] }>();
    for (const n of filtered) {
      let g = map.get(n.episodeId);
      if (!g) {
        g = { episodeId: n.episodeId, title: n.episodeTitle, showTitle: n.showTitle, cover: n.cover, items: [] };
        map.set(n.episodeId, g);
      }
      g.items.push(n);
    }
    return [...map.values()];
  }, [filtered]);

  const jumpTo = async (n: SavedNote) => {
    const ep = await api.getEpisode(n.episodeId).catch(() => null);
    if (!ep) { notify(t("未找到对应单集")); return; }
    load(ep);
    openEpisode(ep);
    if (typeof n.time === "number") {
      useStore.getState().set({ seekWhenReady: { id: ep.id, at: n.time } });
      playSoon(ep.id);
    }
  };

  const askNote = async (n: SavedNote) => {
    await jumpTo(n);
    window.setTimeout(() => {
      window.dispatchEvent(new CustomEvent("subcast-ask-selection", { detail: { text: n.zh, orig: n.orig, ts: n.time } }));
    }, 80);
  };

  const openPoster = async (n: SavedNote) => {
    const ep = await api.getEpisode(n.episodeId).catch(() => null);
    const text = n.orig ? `${n.zh}\n${n.orig}` : n.zh;
    window.dispatchEvent(new CustomEvent("subcast-poster", { detail: { text, ts: n.time, episode: ep ?? undefined } }));
  };

  const exportAll = async () => {
    if (!notes.length) return;
    await saveMarkdownFile("SubCast-Notes", exportAllNotesMarkdown(notes));
  };

  return (
    <div className="page notes-page">
      <div className="notes-head">
        <div>
          <h1 className="page-title">{t("收藏的句子")}</h1>
          <p className="muted small">{t("跨节目收藏的原话、金句卡片与个人笔记，支持时间点回跳和 Markdown 导出。")}</p>
        </div>
        <div className="notes-head-acts">
          <button type="button" className="btn sm" disabled={!notes.length} onClick={() => void exportAll()}>
            <Download size={14} /> {t("导出全部 Markdown")}
          </button>
        </div>
      </div>

      <div className="notes-search-bar">
        <Search size={15} />
        <input
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder={t("搜索收藏的句子、感想或节目名…")}
          spellCheck={false}
        />
        {query && (
          <button type="button" className="icon-btn sm" aria-label={t("清除搜索")} onClick={() => setQuery("")}>
            <X size={13} />
          </button>
        )}
      </div>

      {notes.length === 0 ? (
        <EmptyState
          art={<QuoteArt />}
          title={t("还没有收藏的句子")}
          note={t("听节目时按 S 抓一句，或在字幕行/划词工具条上点收藏，就会汇聚到这里。")}
        />
      ) : groups.length === 0 ? (
        <EmptyState
          art={<Search size={24} className="muted" />}
          title={t("没有匹配的收藏内容")}
        />
      ) : (
        <div className="notes-groups">
          {groups.map((g) => (
            <section key={g.episodeId} className="notes-group">
              <header className="ng-head">
                {g.cover ? <img src={g.cover} alt="" /> : <div className="cover-fallback" />}
                <div className="ng-title-box">
                  <button
                    type="button"
                    className="ng-title"
                    onClick={() => void jumpTo(g.items[0])}
                  >
                    {g.title}
                  </button>
                  {g.showTitle && <p className="muted small">{showName(g.showTitle)}</p>}
                </div>
                <span className="ng-count">{t("{n} 条", { n: g.items.length })}</span>
              </header>
              <div className="ng-cards">
                {g.items.map((n) => (
                  <div key={n.id} className="note-card">
                    <div className="nc-body">
                      <p className="nc-zh">{n.zh}</p>
                      {n.orig && <p className="nc-orig">{n.orig}</p>}
                      {editingId === n.id ? (
                        <div className="nc-memo-edit">
                          <input
                            value={memoDraft}
                            autoFocus
                            placeholder={t("写下你的想法或关联问题…")}
                            onChange={(e) => setMemoDraft(e.target.value)}
                            onKeyDown={(e) => {
                              if (e.key === "Enter") {
                                void updateNoteMemo(n.id, memoDraft);
                                setEditingId(null);
                              } else if (e.key === "Escape") {
                                setEditingId(null);
                              }
                            }}
                          />
                          <button type="button" className="btn primary sm" onClick={() => { void updateNoteMemo(n.id, memoDraft); setEditingId(null); }}>{t("保存")}</button>
                          <button type="button" className="btn ghost sm" onClick={() => setEditingId(null)}>{t("取消")}</button>
                        </div>
                      ) : n.summary ? (
                        <p className="nc-memo" onClick={() => { setEditingId(n.id); setMemoDraft(n.summary ?? ""); }}>{n.summary}</p>
                      ) : null}
                    </div>
                    <div className="nc-foot">
                      <div className="nc-meta">
                        {typeof n.time === "number" && (
                          <Tooltip label={t("跳到这里播放")}>
                            <button type="button" className="stamp" onClick={() => void jumpTo(n)}>
                              <Play size={10} fill="currentColor" /> {clock(n.time)}
                            </button>
                          </Tooltip>
                        )}
                        {date(n.createdAt) && <span className="muted small">{date(n.createdAt)}</span>}
                      </div>
                      <div className="nc-acts">
                        <Tooltip label={t("写感想")}>
                          <button type="button" className="icon-btn sm" aria-label={t("写感想")} onClick={() => { setEditingId(n.id); setMemoDraft(n.summary ?? ""); }}>
                            <Pencil size={13} />
                          </button>
                        </Tooltip>
                        <Tooltip label={t("生成海报卡片")}>
                          <button type="button" className="icon-btn sm" aria-label={t("生成海报卡片")} onClick={() => void openPoster(n)}>
                            <Image size={13} />
                          </button>
                        </Tooltip>
                        <Tooltip label={t("复制")}>
                          <button
                            type="button"
                            className="icon-btn sm"
                            aria-label={t("复制")}
                            onClick={() => void navigator.clipboard.writeText(n.orig ? `${n.zh}\n${n.orig}` : n.zh).then(() => notify(t("已复制")))}
                          >
                            <Copy size={13} />
                          </button>
                        </Tooltip>
                        <Tooltip label={t("在单集中追问 AI")}>
                          <button type="button" className="icon-btn sm" aria-label={t("在单集中追问 AI")} onClick={() => void askNote(n)}>
                            <MessageSquareText size={13} />
                          </button>
                        </Tooltip>
                        <Tooltip label={t("删除")}>
                          <button
                            type="button"
                            className="icon-btn sm"
                            aria-label={t("删除")}
                            onClick={() => void removeNote(n.id).then((old) => old && notify(t("已删除笔记"), { label: t("撤销"), run: () => void restoreNote(old) }))}
                          >
                            <Trash2 size={13} />
                          </button>
                        </Tooltip>
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            </section>
          ))}
        </div>
      )}
    </div>
  );
}
