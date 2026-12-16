/**
 * [INPUT]: depends on save from @tauri-apps/plugin-dialog; depends on api, Episode, Segment, Show, ChatMessage from ./api;
 *          depends on Cue, ExportMeta from ./subexport; depends on sanitizeFilename from ./exportMd;
 *          depends on clock, date, duration from ./format; depends on t from ./i18n; depends on useStore from ../store
 * [OUTPUT]: provides markdownToPrintHtml, cleanArticleHtmlForPrint, buildPdfHtml, savePdfDocument,
 *           buildSubtitlePdfHtml, exportEpisodePdf, exportChatPdf
 * [POS]: sole PDF HTML builder and native PDF save pipeline for SubCast desktop reading panels, subtitles, episodes, and Q&A
 * [PROTOCOL]: Update this header on change, then check GEMINI.md
 */
import { save } from "@tauri-apps/plugin-dialog";
import type { AiQuote } from "./ai";
import { api, type ChatMessage, type Episode, type Segment, type Show } from "./api";
import type { Chapter } from "./chapters";
import { sanitizeFilename } from "./exportMd";
import { clock, date, duration } from "./format";
import { t } from "./i18n";
import type { SavedNote } from "./notes";
import { showName } from "./picks";
import type { Cue, ExportMeta } from "./subexport";
import { useStore } from "../store";

export type PdfFont = "sans" | "serif" | "kai";

const INLINE = /(\*\*[^*]+\*\*|\*(?!\s)[^*]+(?<!\s)\*|`[^`]+`|\[[^\]]+\]\(https?:\/\/[^)\s]+\)|\[E\d+(?:\s*@\s*\d{1,2}:\d{2}(?::\d{2})?)?\]|\[\d{1,2}:\d{2}(?::\d{2})?(?:\s*[-–~至]\s*\d{1,2}:\d{2}(?::\d{2})?)?\](?:\s*[-–~至]\s*\[\d{1,2}:\d{2}(?::\d{2})?\])?)/g;

export function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (ch) => (
    ch === "&" ? "&amp;"
      : ch === "<" ? "&lt;"
        : ch === ">" ? "&gt;"
          : ch === '"' ? "&quot;"
            : "&#39;"
  ));
}

function validClock(text: string): boolean {
  const parts = text.split(":").map(Number);
  return parts.length >= 2 && parts.length <= 3 && parts.every((p) => Number.isFinite(p));
}

function formatInlineHtml(text: string): string {
  return text.split(INLINE).map((part) => {
    if (part.startsWith("**") && part.endsWith("**")) return `<strong>${escapeHtml(part.slice(2, -2))}</strong>`;
    if (part.startsWith("*") && part.endsWith("*") && part.length > 2) return `<em>${escapeHtml(part.slice(1, -1))}</em>`;
    if (part.startsWith("`") && part.endsWith("`")) return `<code>${escapeHtml(part.slice(1, -1))}</code>`;
    const linkMatch = part.match(/^\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)$/);
    if (linkMatch) {
      return `<a href="${escapeHtml(linkMatch[2])}">${escapeHtml(linkMatch[1])}</a>`;
    }
    if (part.startsWith("[")) {
      const stamps = [...part.matchAll(/\b(\d{1,2}:\d{2}(?::\d{2})?)\b/g)]
        .map((m) => m[1])
        .filter(validClock);
      if (stamps.length >= 2) {
        return `<span class="ts-range"><span class="ts">${stamps[0]}</span><span class="ts-dash">–</span><span class="ts">${stamps[1]}</span></span>`;
      }
      if (stamps.length === 1) {
        return `<span class="ts">${stamps[0]}</span>`;
      }
    }
    return escapeHtml(part);
  }).join("");
}

/** Converts Markdown into safe print HTML matching Markdown.tsx structure with non-interactive timestamp badges. */
export function markdownToPrintHtml(
  md: string,
  opts: { editorial?: boolean; stripFirstH1?: boolean } = {},
): string {
  const { editorial = false, stripFirstH1 = false } = opts;
  const blocks: string[] = [];
  let list: string[] = [];
  let ordered = false;
  let timeline = true;
  let rows: string[][] = [];
  let quoteLines: string[] = [];
  let sawTitle = false;
  let deckUsed = false;
  let strippedH1 = false;
  let inCode = false;
  let codeLines: string[] = [];

  const flushCode = () => {
    if (!codeLines.length && !inCode) return;
    blocks.push(`<pre><code>${escapeHtml(codeLines.join("\n"))}</code></pre>`);
    codeLines = [];
  };

  const flushQuote = () => {
    if (!quoteLines.length) return;
    const isDeck = editorial && sawTitle && !deckUsed;
    if (isDeck) deckUsed = true;
    const body: string[] = [];
    let by: string | null = null;
    for (let j = 0; j < quoteLines.length; j++) {
      const q = quoteLines[j].trim();
      if (!q) continue;
      if (j === quoteLines.length - 1 && quoteLines.length > 1 && /^(?:——|—|--)\s*\S/.test(q)) {
        by = q.replace(/^(?:——|—|--)\s*/, "");
      } else {
        body.push(q);
      }
    }
    if (body.length || by) {
      const cls = isDeck ? ' class="ed-deck"' : "";
      const ps = body.map((q) => `<p>${formatInlineHtml(q)}</p>`).join("");
      const foot = by ? `<footer class="ed-quote-by">— ${formatInlineHtml(by)}</footer>` : "";
      blocks.push(`<blockquote${cls}>${ps}${foot}</blockquote>`);
    }
    quoteLines = [];
  };

  const flushTable = () => {
    if (!rows.length) return;
    const [head, ...body] = rows;
    const ths = head.map((c) => `<th>${formatInlineHtml(c)}</th>`).join("");
    const trs = body.map((r) => `<tr>${r.map((c) => `<td>${formatInlineHtml(c)}</td>`).join("")}</tr>`).join("");
    blocks.push(`<table><thead><tr>${ths}</tr></thead><tbody>${trs}</tbody></table>`);
    rows = [];
  };

  const flush = () => {
    flushTable();
    flushQuote();
    if (list.length) {
      const tag = ordered ? "ol" : "ul";
      const cls = timeline ? ' class="timeline"' : "";
      blocks.push(`<${tag}${cls}>${list.join("")}</${tag}>`);
    }
    list = [];
    timeline = true;
  };

  for (const raw of md.split("\n")) {
    const line = raw.trimEnd();
    if (line.trim().startsWith("```")) {
      if (inCode) {
        flushCode();
        inCode = false;
      } else {
        flush();
        inCode = true;
      }
      continue;
    }
    if (inCode) {
      codeLines.push(raw);
      continue;
    }
    if (line.trim().startsWith(">")) {
      flushTable();
      if (list.length) flush();
      quoteLines.push(line.trim().replace(/^>\s?/, ""));
      continue;
    }
    flushQuote();

    const cells = line.trim().match(/^\|(.*)\|$/);
    if (cells) {
      if (list.length) flush();
      if (!/^[\s|:-]+$/.test(cells[1])) rows.push(cells[1].split("|").map((c) => c.trim()));
      continue;
    }
    flushTable();

    const bullet = line.match(/^\s*(?:[-*•]|(\d+)[.)、])\s+(.*)$/);
    if (bullet) {
      const isOrdered = Boolean(bullet[1]);
      if (list.length && isOrdered !== ordered) flush();
      ordered = isOrdered;
      const stamped = /^\[\d{1,2}:\d{2}/.test(bullet[2]);
      timeline &&= stamped;
      list.push(`<li${stamped ? ' class="ts-item"' : ""}>${formatInlineHtml(bullet[2])}</li>`);
      continue;
    }

    flush();
    const heading = line.match(/^(#{1,4})\s+(.*)$/);
    if (heading) {
      const level = heading[1].length;
      if (level === 1 && stripFirstH1 && !strippedH1) {
        sawTitle = true;
        strippedH1 = true;
        continue;
      }
      const content = formatInlineHtml(heading[2]);
      if (level === 1) {
        sawTitle = true;
        blocks.push(`<h2 class="ed-section-h1">${content}</h2>`);
      } else {
        if (editorial) deckUsed = true;
        const tag = level === 2 ? "h2" : level === 3 ? "h3" : "h4";
        blocks.push(`<${tag}>${content}</${tag}>`);
      }
    } else if (line.trim() === "---") {
      blocks.push("<hr>");
    } else if (line.trim()) {
      if (editorial && sawTitle) deckUsed = true;
      blocks.push(`<p>${formatInlineHtml(line)}</p>`);
    }
  }
  if (inCode) flushCode();
  flush();
  return blocks.join("\n");
}

/** Sanitizes rendered DeepRead HTML for clean A4 printing (strips controls, unwraps read-along spans). */
export function cleanArticleHtmlForPrint(rawHtml: string): string {
  const doc = new DOMParser().parseFromString(`<div>${rawHtml}</div>`, "text/html");
  const root = doc.body.firstElementChild;
  if (!root) return "";

  for (const el of Array.from(root.querySelectorAll("script, style, iframe, form, input, svg, button.stamp-clip"))) {
    el.remove();
  }
  for (const span of Array.from(root.querySelectorAll(".ra-s"))) {
    span.replaceWith(...Array.from(span.childNodes));
  }
  for (const stamp of Array.from(root.querySelectorAll("button.stamp, [data-t]"))) {
    const label = (stamp.getAttribute("data-t") || stamp.textContent || "").replace(/^▶\s*/, "").trim();
    const span = doc.createElement("span");
    span.className = "ts";
    span.textContent = label;
    stamp.replaceWith(span);
  }
  return root.innerHTML;
}

function fontStackFor(font: PdfFont = "sans"): string {
  if (font === "kai") {
    return '"LXGW WenKai", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif';
  }
  if (font === "serif") {
    return '"Noto Serif SC", "Source Han Serif SC", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", serif';
  }
  return '"Noto Sans SC", -apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif';
}

/** Builds a self-contained, CSP-locked HTML document formatted for paginated A4 PDF export. */
export function buildPdfHtml(opts: {
  title: string;
  meta?: string[];
  sourceUrl?: string;
  bodyHtml: string;
  font?: PdfFont;
}): string {
  const { title, meta = [], sourceUrl, bodyHtml, font = "sans" } = opts;
  const cleanMeta = meta.map((m) => m.trim()).filter(Boolean);
  const metaHtml = cleanMeta.length
    ? `<div class="pdf-meta">${cleanMeta.map((m) => `<span>${escapeHtml(m)}</span>`).join("")}</div>`
    : "";
  const footSource = sourceUrl
    ? `<div class="pdf-foot"><span>SubCast</span><span class="pdf-foot-url">${escapeHtml(sourceUrl)}</span></div>`
    : `<div class="pdf-foot"><span>SubCast</span></div>`;

  return `<!doctype html>
<html>
<head>
  <meta charset="utf-8">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
  <title>${escapeHtml(title)}</title>
  <style>
    @page { size: A4; margin: 15.5mm; }
    * { box-sizing: border-box; }
    html {
      color: #18181b;
      background: #ffffff;
      font: 10.6pt/1.72 ${fontStackFor(font)};
      -webkit-print-color-adjust: exact;
      print-color-adjust: exact;
    }
    body {
      margin: 0;
      overflow-wrap: anywhere;
      word-break: break-word;
    }
    .pdf-head {
      padding-bottom: 12pt;
      margin-bottom: 16pt;
      border-bottom: 0.75pt solid #e4e4e7;
    }
    .pdf-head h1 {
      margin: 0 0 6pt;
      font-size: 19pt;
      font-weight: 700;
      line-height: 1.32;
      letter-spacing: -0.01em;
      color: #111827;
    }
    .pdf-meta {
      display: flex;
      flex-wrap: wrap;
      gap: 4pt 10pt;
      font-size: 9pt;
      color: #71717a;
      font-variant-numeric: tabular-nums;
    }
    .pdf-meta > span + span::before {
      content: "·";
      margin-right: 10pt;
      color: #d4d4d8;
    }
    h2, h3, h4 {
      color: #111827;
      line-height: 1.38;
      break-after: avoid;
      page-break-after: avoid;
      margin: 15pt 0 6pt;
    }
    h2 { font-size: 13.5pt; font-weight: 700; }
    h3 { font-size: 11.8pt; font-weight: 650; }
    h4 { font-size: 10.8pt; font-weight: 650; }
    p {
      margin: 0 0 8.5pt;
      orphans: 2;
      widows: 2;
    }
    blockquote {
      margin: 10pt 0;
      padding: 8.5pt 12pt;
      border-radius: 6pt;
      background: #f6f5f2;
      color: #3f3f46;
      break-inside: avoid;
    }
    blockquote p:last-child { margin-bottom: 0; }
    blockquote.ed-deck {
      background: #f8f7f4;
      color: #27272a;
      font-size: 11pt;
    }
    .ed-quote-by {
      margin-top: 5pt;
      font-size: 9.2pt;
      color: #71717a;
      text-align: right;
    }
    ul, ol {
      margin: 6pt 0 10pt;
      padding-left: 16pt;
    }
    li { margin: 3pt 0; }
    ul.timeline, ol.timeline {
      list-style: none;
      padding-left: 0;
    }
    li.ts-item {
      margin: 5pt 0;
      break-inside: avoid;
    }
    .ts {
      display: inline-block;
      padding: 0.5pt 4.5pt;
      margin: 0 2pt;
      border-radius: 3pt;
      background: #f4ece7;
      color: #9a4a2b;
      font-size: 8.5pt;
      font-weight: 600;
      font-variant-numeric: tabular-nums;
      vertical-align: baseline;
    }
    .ts-range { display: inline-flex; align-items: center; gap: 1pt; }
    .ts-dash { color: #a1a1aa; font-size: 8.5pt; }
    code {
      padding: 1pt 4pt;
      border-radius: 3pt;
      background: #f4f4f5;
      font-size: 9.2pt;
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    }
    pre {
      margin: 8pt 0 10pt;
      padding: 8pt 10pt;
      border-radius: 5pt;
      background: #f4f4f5;
      white-space: pre-wrap;
      break-inside: avoid;
      font-size: 9pt;
      line-height: 1.5;
    }
    pre code { padding: 0; background: none; font-size: inherit; }
    hr {
      border: 0;
      border-top: 0.75pt solid #e4e4e7;
      margin: 14pt 0;
    }
    a {
      color: #1d4ed8;
      text-decoration: none;
    }
    table {
      width: 100%;
      border-collapse: collapse;
      table-layout: fixed;
      margin: 10pt 0;
      font-size: 9.4pt;
    }
    thead { display: table-header-group; }
    tr { break-inside: avoid; }
    th, td {
      border: 0.75pt solid #d4d4d8;
      padding: 5pt 6pt;
      text-align: left;
      vertical-align: top;
    }
    th {
      background: #f4f4f5;
      font-weight: 600;
    }
    .sub-block {
      display: flex;
      gap: 10pt;
      align-items: flex-start;
      padding: 0 0 7pt;
      margin: 0 0 7pt;
      border-bottom: 0.5pt solid #efefef;
      break-inside: avoid;
    }
    .sub-t {
      flex: none;
      width: 44pt;
      padding-top: 1.5pt;
      font-size: 8.5pt;
      font-weight: 600;
      color: #71717a;
      font-variant-numeric: tabular-nums;
    }
    .sub-lines { flex: 1; min-width: 0; }
    .sub-primary {
      font-size: 10.4pt;
      line-height: 1.62;
      color: #18181b;
    }
    .sub-secondary {
      margin-top: 2pt;
      font-size: 9.4pt;
      line-height: 1.55;
      color: #52525b;
    }
    .chat-turn {
      margin: 0 0 12pt;
      break-inside: avoid-page;
    }
    .chat-q {
      padding: 7pt 10pt;
      border-radius: 6pt;
      background: #f4f4f5;
      font-weight: 600;
      color: #18181b;
      margin-bottom: 6pt;
      break-after: avoid;
    }
    .chat-a { padding-left: 2pt; }
    .pdf-section-rule {
      margin-top: 18pt;
      padding-top: 6pt;
      border-top: 0.75pt solid #e4e4e7;
    }
    .pdf-foot {
      display: flex;
      justify-content: space-between;
      gap: 12pt;
      margin-top: 22pt;
      padding-top: 8pt;
      border-top: 0.75pt solid #e4e4e7;
      font-size: 8pt;
      color: #a1a1aa;
    }
    .pdf-foot-url {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      max-width: 75%;
    }
  </style>
</head>
<body>
  <header class="pdf-head">
    <h1>${escapeHtml(title)}</h1>
    ${metaHtml}
  </header>
  <main>${bodyHtml}</main>
  ${footSource}
</body>
</html>`;
}

/** Prompts for a destination `.pdf` file, renders via the native WebView print engine, and pops a reveal toast. */
export async function savePdfDocument(opts: {
  defaultName: string;
  title: string;
  meta?: string[];
  sourceUrl?: string;
  bodyHtml: string;
}): Promise<string | null> {
  const path = await save({
    defaultPath: `${sanitizeFilename(opts.defaultName)}.pdf`,
    filters: [{ name: "PDF", extensions: ["pdf"] }],
  }).catch(() => null);
  if (!path) return null;

  const font = useStore.getState().settings.readFont ?? "sans";
  const html = buildPdfHtml({
    title: opts.title,
    meta: opts.meta,
    sourceUrl: opts.sourceUrl,
    bodyHtml: opts.bodyHtml,
    font,
  });
  await api.exportPdf(path, opts.title, html);
  useStore.getState().notify(t("已导出 PDF"), {
    label: t("显示文件"),
    run: () => void api.revealFile(path),
  });
  return path;
}

function clockOf(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  const h = Math.floor(s / 3600);
  const m = Math.floor(s / 60) % 60;
  const x = s % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  return h ? `${h}:${pad(m)}:${pad(x)}` : `${pad(m)}:${pad(x)}`;
}

/** Builds clean paragraph-formatted HTML for subtitle/transcript A4 PDF export. */
export function buildSubtitlePdfHtml(
  blocks: Cue[],
  meta: ExportMeta & { contentLabel?: string; dateText?: string; durationText?: string },
  origFirst: boolean,
  font: PdfFont = "sans",
): string {
  const rows = blocks.map((b) => {
    const lines = (origFirst ? [b.orig, b.zh] : [b.zh, b.orig]).filter((x): x is string => !!x?.trim());
    const primary = lines[0] ?? "";
    const secondary = lines[1] ?? "";
    return `<div class="sub-block">
      <div class="sub-t">${clockOf(b.start)}</div>
      <div class="sub-lines">
        <div class="sub-primary">${escapeHtml(primary)}</div>
        ${secondary ? `<div class="sub-secondary">${escapeHtml(secondary)}</div>` : ""}
      </div>
    </div>`;
  }).join("\n");

  const metaItems = [meta.show, meta.contentLabel, meta.dateText, meta.durationText].filter((x): x is string => !!x);
  return buildPdfHtml({
    title: meta.title,
    meta: metaItems,
    sourceUrl: meta.url,
    bodyHtml: rows,
    font,
  });
}

/** Collects episode guide, chapters, saved notes, AI quotes, deep read, and transcript into one A4 PDF. */
export async function exportEpisodePdf(
  ep: Episode,
  opts: {
    show?: Show | null;
    notes?: SavedNote[];
    quotes?: AiQuote[];
    chapters?: Chapter[];
    segments?: Segment[];
    translation?: (string | null)[];
  },
): Promise<boolean> {
  const [summary, deepRead, article] = await Promise.all([
    api.getBlob(ep.id, "summary").catch(() => null),
    api.getBlob(ep.id, "deep-read").catch(() => null),
    api.getBlob(ep.id, "article").catch(() => null),
  ]);

  const sections: string[] = [];

  if (summary?.trim()) {
    sections.push(`<h2>${escapeHtml(t("AI 导读"))}</h2>\n${markdownToPrintHtml(summary.trim())}`);
  }

  if (opts.chapters?.length) {
    const items = opts.chapters
      .map((ch) => `<li class="ts-item"><span class="ts">${clock(ch.start)}</span> ${escapeHtml(ch.title || t("开场"))}</li>`)
      .join("");
    sections.push(`<h2>${escapeHtml(t("章节"))}</h2>\n<ul class="timeline">${items}</ul>`);
  }

  if (opts.notes?.length) {
    const cards = opts.notes.map((n) => {
      const ts = typeof n.time === "number" ? `<span class="ts">${clock(n.time)}</span> ` : "";
      const orig = n.orig && n.orig !== n.zh ? `<p>${escapeHtml(n.orig)}</p>` : "";
      const memo = n.summary ? `<footer class="ed-quote-by">${escapeHtml(n.summary)}</footer>` : "";
      return `<blockquote><p>${ts}${escapeHtml(n.zh)}</p>${orig}${memo}</blockquote>`;
    }).join("\n");
    sections.push(`<h2>${escapeHtml(t("收藏的句子"))}</h2>\n${cards}`);
  }

  if (opts.quotes?.length) {
    const cards = opts.quotes.map((q) => {
      const ts = typeof q.start === "number" ? `<span class="ts">${clock(q.start)}</span> ` : "";
      const primary = escapeHtml(q.zh || q.orig);
      const orig = q.orig && q.zh && q.orig !== q.zh ? `<p>${escapeHtml(q.orig)}</p>` : "";
      const by = [q.speaker, q.note].filter(Boolean).join(" · ");
      const memo = by ? `<footer class="ed-quote-by">— ${escapeHtml(by)}</footer>` : "";
      return `<blockquote><p>${ts}${primary}</p>${orig}${memo}</blockquote>`;
    }).join("\n");
    sections.push(`<h2>${escapeHtml(t("精选金句"))}</h2>\n${cards}`);
  }

  if (article?.trim()) {
    sections.push(`<div class="pdf-section-rule"><h2>${escapeHtml(t("AI 精读"))}</h2>\n${markdownToPrintHtml(article.trim(), { editorial: true })}</div>`);
  } else if (deepRead?.trim()) {
    const clean = cleanArticleHtmlForPrint(deepRead);
    if (clean.trim()) {
      sections.push(`<div class="pdf-section-rule"><h2>${escapeHtml(t("乔木精读"))}</h2>\n${clean}</div>`);
    }
  }

  if (opts.segments?.length) {
    const origFirst = useStore.getState().settings.subtitleOrder === "orig-first";
    const rows = opts.segments.map((seg, i) => {
      const orig = seg.text.replace(/\s+/g, " ").trim();
      const zh = opts.translation?.[i]?.trim() || "";
      const lines = origFirst ? [orig, zh] : [zh, orig];
      const filtered = lines.filter(Boolean);
      return `<div class="sub-block">
        <div class="sub-t">${clock(seg.start)}</div>
        <div class="sub-lines">
          <div class="sub-primary">${escapeHtml(filtered[0] ?? orig)}</div>
          ${filtered[1] ? `<div class="sub-secondary">${escapeHtml(filtered[1])}</div>` : ""}
        </div>
      </div>`;
    }).join("\n");
    sections.push(`<div class="pdf-section-rule"><h2>${escapeHtml(t("双语文稿"))}</h2>\n${rows}</div>`);
  }

  if (!sections.length) {
    throw new Error(t("这一集还没有可导出的内容"));
  }

  const showLabel = ep.showTitle && ep.showId !== "single"
    ? showName(ep.showTitle)
    : (opts.show?.title ?? "");
  const sourceUrl = ep.videoId ? `https://www.youtube.com/watch?v=${ep.videoId}` : (ep.link || "");
  const meta = [
    showLabel,
    ep.published ? date(ep.published) : "",
    ep.duration ? duration(ep.duration) : "",
  ].filter(Boolean);

  const saved = await savePdfDocument({
    defaultName: ep.title,
    title: ep.title,
    meta,
    sourceUrl,
    bodyHtml: sections.join("\n"),
  });
  return !!saved;
}

/** Exports an AI Q&A conversation for an episode as an A4 PDF. */
export async function exportChatPdf(messages: ChatMessage[], ep: Episode): Promise<boolean> {
  if (!messages.length) return false;
  const turns = messages.map((m) => {
    if (m.role === "user") {
      return `<div class="chat-q">${escapeHtml(t("问"))}：${escapeHtml(m.content.trim())}</div>`;
    }
    return `<div class="chat-a">${markdownToPrintHtml(m.content.trim())}</div>`;
  });

  const showLabel = ep.showTitle && ep.showId !== "single" ? showName(ep.showTitle) : "";
  const sourceUrl = ep.videoId ? `https://www.youtube.com/watch?v=${ep.videoId}` : (ep.link || "");
  const saved = await savePdfDocument({
    defaultName: `${ep.title} - ${t("AI 问答")}`,
    title: ep.title,
    meta: [showLabel, t("AI 问答")].filter(Boolean),
    sourceUrl,
    bodyHtml: turns.join("\n"),
  });
  return !!saved;
}
