import { useEffect, useMemo, useRef, useState } from "react";
import { SkeletonArticle } from "./Skeleton";
import { ArticleMoreMenu } from "./ArticleActions";
import { CopyMenu } from "./ChatActions";
import { ReadAlongControls, ReadAlongProgress, useReadAlongPage } from "./ReadAlong";
import { ReadPrefsButton } from "./ReadPrefs";
import { saveMarkdownFile } from "../lib/exportMd";
import { cleanArticleHtmlForPrint, savePdfDocument } from "../lib/exportPdf";
import { POSTER_FONTS, loadCss } from "../lib/poster";
import { markSentences } from "../lib/sentences";
import { useReadAlong } from "../lib/readAlong";
import { date, duration } from "../lib/format";
import { episodePlatformLinks } from "../lib/sourceLinks";
import { openUrl } from "@tauri-apps/plugin-opener";
import { api, type Episode } from "../lib/api";
import { seekSoon, useStore } from "../store";
import { t } from "../lib/i18n";

const KEEP = new Set(["P", "H2", "H3", "H4", "BLOCKQUOTE", "UL", "OL", "LI", "STRONG", "EM", "B", "I", "A", "BR", "HR", "SPAN", "ASIDE", "FIGURE", "FIGCAPTION", "CODE", "PRE"]);

/** Keeps the deep-read's structure and nothing executable: unknown elements are unwrapped, attributes dropped
 *  except link targets and the site's timestamp markers (data-t="0:47:55"). */
function sanitize(html: string): string {
  const doc = new DOMParser().parseFromString(`<div>${html}</div>`, "text/html");
  const walk = (el: Element) => {
    for (const c of Array.from(el.children)) {
      walk(c);
      if (["SCRIPT", "STYLE", "IFRAME", "BUTTON", "FORM", "INPUT", "SVG", "IMG", "VIDEO", "AUDIO"].includes(c.tagName)) { c.remove(); continue; }
      if (!KEEP.has(c.tagName)) { c.replaceWith(...Array.from(c.childNodes)); continue; }
      const href = c.getAttribute("href");
      const t = c.getAttribute("data-t");
      for (const a of Array.from(c.attributes)) c.removeAttribute(a.name);
      if (c.tagName === "A" && href && /^https?:/.test(href)) c.setAttribute("href", href);
      if (t && /^[\d:]+$/.test(t)) { c.setAttribute("data-t", t); c.setAttribute("class", "ts"); }
    }
  };
  walk(doc.body.firstElementChild!);
  return doc.body.firstElementChild!.innerHTML;
}

/** Converts sanitized deep-read HTML into Markdown with `[mm:ss]` stamps so CopyMenu's three copy modes work. */
function htmlToMarkdown(cleanHtml: string): string {
  const doc = new DOMParser().parseFromString(`<div>${cleanHtml}</div>`, "text/html");
  const root = doc.body.firstElementChild;
  if (!root) return "";

  const walk = (node: Node, inPre = false): string => {
    if (node.nodeType === Node.TEXT_NODE) {
      const v = node.textContent ?? "";
      return inPre ? v : v.replace(/\s+/g, " ");
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return "";
    const el = node as HTMLElement;
    const stamp = el.getAttribute("data-t");
    if (stamp && /^[\d:]+$/.test(stamp)) return ` [${stamp}] `;

    const tag = el.tagName;
    if (tag === "BR") return "\n";
    if (tag === "HR") return "\n\n---\n\n";
    if (tag === "PRE") {
      const code = el.textContent?.replace(/\n+$/, "") ?? "";
      return `\n\n\`\`\`\n${code}\n\`\`\`\n\n`;
    }
    if (tag === "CODE") {
      return `\`${el.textContent ?? ""}\``;
    }

    const inner = Array.from(el.childNodes).map((c) => walk(c, inPre)).join("");
    switch (tag) {
      case "H2":
      case "H3":
      case "H4": {
        const level = Number(tag[1]);
        const body = inner.trim();
        return body ? `\n\n${"#".repeat(level)} ${body}\n\n` : "";
      }
      case "P":
      case "ASIDE":
      case "FIGURE":
      case "FIGCAPTION": {
        const body = inner.trim();
        return body ? `\n\n${body}\n\n` : "";
      }
      case "BLOCKQUOTE": {
        const body = inner.trim();
        if (!body) return "";
        return `\n\n${body.split("\n").map((l) => `> ${l}`.trimEnd()).join("\n")}\n\n`;
      }
      case "UL":
      case "OL": {
        let idx = 0;
        const items = Array.from(el.children)
          .filter((c) => c.tagName === "LI")
          .map((li) => {
            idx += 1;
            const prefix = tag === "OL" ? `${idx}. ` : "- ";
            const body = Array.from(li.childNodes).map((c) => walk(c, inPre)).join("").trim();
            return body ? `${prefix}${body}` : "";
          })
          .filter(Boolean);
        return items.length ? `\n\n${items.join("\n")}\n\n` : "";
      }
      case "STRONG":
      case "B": {
        const body = inner.trim();
        return body ? `**${body}**` : "";
      }
      case "EM":
      case "I": {
        const body = inner.trim();
        return body ? `*${body}*` : "";
      }
      case "A": {
        const href = el.getAttribute("href");
        const body = inner.trim();
        return href && /^https?:/.test(href) && body ? `[${body}](${href})` : inner;
      }
      default:
        return inner;
    }
  };

  return walk(root)
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n[ \t]+/g, "\n")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

const seconds = (t: string) => t.split(":").reduce((n, p) => n * 60 + Number(p), 0);

/** The 乔木精读 article for an episode, cached after the first fetch. */
/** `onMissing`: the feed promised a deep-read but there is none to fetch. */
export function DeepRead({ ep, children, onMissing }: { ep: Episode; children?: React.ReactNode; onMissing?: () => void }) {
  const [html, setHtml] = useState<string | null | undefined>(undefined);
  useEffect(() => {
    for (const id of ["serif", "kai"] as const) {
      const f = POSTER_FONTS.find((x) => x.id === id);
      if (f?.css) void loadCss(f.css).catch(() => {});
    }
  }, []);
  useEffect(() => {
    let live = true;
    setHtml(undefined);
    api.getBlob(ep.id, "deep-read").then(async (cached) => {
      if (cached) { if (live) setHtml(cached); return; }
      try { const d = await api.qiaomuDetail(ep.id); if (live) setHtml(d.deepRead ?? null); } catch { if (live) setHtml(null); }
    });
    return () => { live = false; };
  }, [ep.id]);
  useEffect(() => { if (html === null) onMissing?.(); }, [html]);
  const cleanHtml = useMemo(() => (html ? sanitize(html) : ""), [html]);
  // Each sentence marked, so 朗读 can highlight it and a click can read from it.
  const marked = useMemo(() => (cleanHtml ? markSentences(cleanHtml) : { html: "", sentences: [] }), [cleanHtml]);
  const markdown = useMemo(() => (cleanHtml ? htmlToMarkdown(cleanHtml) : ""), [cleanHtml]);
  const owner = `deep:${ep.id}`;
  const article = useRef<HTMLElement>(null);
  const reading = useReadAlongPage(owner, article);
  // While reading, the badge shrinks to its icon so the player fits on the header's one line.
  const readingHere = useReadAlong((s) => s.owner === owner);
  const externalUrl = ep.link || episodePlatformLinks(ep)[0]?.url;
  const exportPdf = async () => {
    const bodyHtml = cleanArticleHtmlForPrint(cleanHtml);
    const meta = [ep.showTitle ?? "", ep.published ? date(ep.published) : "", ep.duration ? duration(ep.duration) : ""].filter(Boolean);
    await savePdfDocument({
      defaultName: `${ep.title} - ${t("精读")}`,
      title: ep.title,
      meta,
      sourceUrl: externalUrl,
      bodyHtml,
    });
  };
  if (html === undefined) return <SkeletonArticle />;
  if (!html) return <>{children}</>;
  return (
    <div className="deep-read">
      <div className={`deep-head ${readingHere ? "ra-on" : ""}`}>
        <ReadAlongControls owner={owner} sentences={marked.sentences} />
        <span className="spacer" />
        <ReadPrefsButton />
        {!readingHere && markdown && <CopyMenu text={markdown} ep={ep} />}
        <ArticleMoreMenu
          onExportPdf={exportPdf}
          onExportMd={markdown ? () => void saveMarkdownFile(`${ep.title} - ${t("精读")}`, markdown).catch((e) => useStore.getState().notify(String(e))) : undefined}
          externalUrl={externalUrl}
        />
        <ReadAlongProgress owner={owner} sentences={marked.sentences} />
      </div>
      <article
        ref={article}
        className="deep-body editorial read-surface"
        dangerouslySetInnerHTML={{ __html: marked.html }}
        onClick={(e) => {
          if (reading.onClick(e)) return;
          const el = e.target as HTMLElement;
          const ts = el.closest<HTMLElement>("[data-t]");
          if (ts) {
            const sec = seconds(ts.dataset.t!);
            const s = useStore.getState();
            if (s.current?.id === ep.id) s.player?.seek(sec);
            else { s.load({ ...ep, progress: sec }); seekSoon(sec); }
            return;
          }
          const a = el.closest("a");
          if (a?.href) { e.preventDefault(); void openUrl(a.href); }
        }}
      />
      {reading.backToReading}
    </div>
  );
}
