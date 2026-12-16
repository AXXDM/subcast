// PKM-ready Markdown exporter (Obsidian / Notion / Logseq friendly) with native macOS/desktop file save dialog.
import { save } from "@tauri-apps/plugin-dialog";
import type { AiQuote } from "./ai";
import { api, type Episode, type Segment, type Show } from "./api";
import type { Chapter } from "./chapters";
import { clock, duration } from "./format";
import { t } from "./i18n";
import type { SavedNote } from "./notes";
import { useStore } from "../store";

export function sanitizeFilename(name: string): string {
  return name.replace(/[/\\:*?"<>|]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 80) || "subcast-export";
}

/** Saves arbitrary Markdown text via native desktop save dialog and pops a reveal-in-Finder toast. */
export async function saveMarkdownFile(defaultName: string, markdown: string): Promise<string | null> {
  const path = await save({
    defaultPath: `${sanitizeFilename(defaultName)}.md`,
    filters: [{ name: "Markdown", extensions: ["md"] }],
  });
  if (!path) return null;
  await api.saveText(path, markdown);
  useStore.getState().notify(t("已导出 Markdown"), {
    label: t("显示文件"),
    run: () => void api.revealFile(path),
  });
  return path;
}

export interface EpisodeMarkdownInput {
  ep: Episode;
  show?: Show | null;
  summary?: string | null;
  deepRead?: string | null;
  article?: string | null;
  chapters?: Chapter[];
  notes?: SavedNote[];
  quotes?: AiQuote[];
  segments?: Segment[];
  translation?: (string | null)[];
  includeTranscript?: boolean;
}

/** Builds a structured Markdown document with YAML frontmatter suitable for PKM tools. */
export function buildEpisodeMarkdown(input: EpisodeMarkdownInput): string {
  const { ep, show, summary, deepRead, article, chapters, notes, quotes, segments, translation, includeTranscript = true } = input;
  const showName = ep.showTitle || show?.title || "";
  const published = ep.published ? new Date(ep.published).toISOString().slice(0, 10) : "";
  const sourceUrl = ep.videoId ? `https://www.youtube.com/watch?v=${ep.videoId}` : (ep.link || "");
  const esc = (s: string) => s.replace(/"/g, '\\"');

  const lines: string[] = [
    "---",
    `title: "${esc(ep.title)}"`,
    ...(showName ? [`show: "${esc(showName)}"`] : []),
    ...(published ? [`date: ${published}`] : []),
    ...(ep.duration ? [`duration: "${duration(ep.duration)}"`] : []),
    ...(sourceUrl ? [`url: "${esc(sourceUrl)}"`] : []),
    `tags: [podcast, subcast]`,
    "---",
    "",
    `# ${ep.title}`,
    "",
  ];

  const metaParts: string[] = [];
  if (showName) metaParts.push(`**${t("节目")}**：${showName}`);
  if (published) metaParts.push(`**${t("日期")}**：${published}`);
  if (ep.duration) metaParts.push(`**${t("时长")}**：${duration(ep.duration)}`);
  if (sourceUrl) metaParts.push(`**${t("原链接")}**：${sourceUrl}`);
  if (metaParts.length) lines.push(metaParts.join(" · "), "");

  if (summary?.trim()) {
    lines.push(`## ${t("内容导读")}`, "", summary.trim(), "");
  }

  if (chapters && chapters.length > 0) {
    lines.push(`## ${t("章节目录")}`, "");
    for (const ch of chapters) {
      lines.push(`- \`${clock(ch.start)}\` ${ch.title}`);
    }
    lines.push("");
  }

  if (notes && notes.length > 0) {
    lines.push(`## ${t("收藏的句子与笔记")}`, "");
    for (const n of notes) {
      const ts = typeof n.time === "number" ? `\`[${clock(n.time)}]\` ` : "";
      lines.push(`> ${ts}${n.zh}`);
      if (n.orig) lines.push(`> \n> ${n.orig}`);
      if (n.summary) lines.push("", `${t("笔记")}：${n.summary}`);
      lines.push("");
    }
  }

  if (quotes && quotes.length > 0) {
    lines.push(`## ${t("精选金句")}`, "");
    for (const q of quotes) {
      const ts = typeof q.start === "number" ? `\`[${clock(q.start)}]\` ` : "";
      lines.push(`> ${ts}${q.zh || q.orig}`);
      if (q.orig && q.zh && q.orig !== q.zh) lines.push(`> \n> ${q.orig}`);
      if (q.note) lines.push("", `${q.speaker ? `**${q.speaker}**：` : ""}${q.note}`);
      lines.push("");
    }
  }

  const longform = article?.trim() || deepRead?.trim();
  if (longform) {
    lines.push(`## ${t("深度解读")}`, "", longform, "");
  }

  if (includeTranscript && segments && segments.length > 0) {
    lines.push(`## ${t("双语文稿")}`, "");
    segments.forEach((seg, i) => {
      const clean = seg.text.replace(/\s+/g, " ").trim();
      const zh = translation?.[i]?.trim();
      lines.push(`- \`[${clock(seg.start)}]\` ${zh ? `${zh}\n  ${clean}` : clean}`);
    });
    lines.push("");
  }

  return lines.join("\n").trim() + "\n";
}

/** Collects saved episode artifacts from SQLite and exports as a single Markdown file. */
export async function exportEpisodeMarkdown(
  ep: Episode,
  opts: {
    show?: Show | null;
    notes?: SavedNote[];
    quotes?: AiQuote[];
    chapters?: Chapter[];
    segments?: Segment[];
    translation?: (string | null)[];
    mode: "save" | "copy";
  },
): Promise<boolean> {
  const [summary, deepRead, article] = await Promise.all([
    api.getBlob(ep.id, "summary").catch(() => null),
    api.getBlob(ep.id, "deep-read").catch(() => null),
    api.getBlob(ep.id, "article").catch(() => null),
  ]);
  const md = buildEpisodeMarkdown({
    ep,
    show: opts.show,
    summary,
    deepRead,
    article,
    chapters: opts.chapters,
    notes: opts.notes,
    quotes: opts.quotes,
    segments: opts.segments,
    translation: opts.translation,
  });
  if (opts.mode === "copy") {
    await navigator.clipboard.writeText(md);
    useStore.getState().notify(t("已复制完整 Markdown 笔记"));
    return true;
  }
  const saved = await saveMarkdownFile(ep.title, md);
  return !!saved;
}
