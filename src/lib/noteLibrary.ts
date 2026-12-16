// Saving AI output (answers, guides) into the listener's own Markdown library: a plain folder they pick,
// so it works with Obsidian, Logseq, or anything that reads Markdown files.
// (Not `lib/library.ts` — that one is the favorites/queue store.)
import { api, rawErrorText, type Episode } from "./api";
import { t } from "./i18n";
import { showName } from "./picks";
import { useStore } from "../store";

const pad = (n: number) => String(n).padStart(2, "0");
const day = (d = new Date()) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

/** A filename that reads well in a file browser: date, show, then the note's own title. */
export function noteFileName(ep: Episode, title: string): string {
  const show = ep.showTitle ? showName(ep.showTitle) : "";
  const name = (title || ep.title).replace(/\s+/g, " ").replace(/[\\/:*?"<>|]/g, "").trim().slice(0, 48);
  return [day(), show, name].filter(Boolean).join(" ").replace(/\s+/g, " ");
}

/** YAML front matter (so Obsidian/Dataview can index it) plus the answer as written. */
export function noteMarkdown(ep: Episode, title: string, body: string): string {
  const src = ep.videoId ? `https://youtu.be/${ep.videoId}` : ep.link ?? "";
  const q = (v: string) => JSON.stringify(v);
  return [
    "---",
    `title: ${q(title || ep.title)}`,
    `show: ${q(ep.showTitle ? showName(ep.showTitle) : "")}`,
    `episode: ${q(ep.title)}`,
    `source: ${q(src)}`,
    `created: ${q(new Date().toISOString())}`,
    `tags: ["SubCast", ${q(t("播客笔记"))}]`,
    "---",
    "",
    `# ${title || ep.title}`,
    "",
    body.trim(),
    "",
  ].join("\n");
}

export async function saveToLibrary(ep: Episode, title: string, body: string): Promise<boolean> {
  const store = useStore.getState();
  const dir = store.settings.libraryPath?.trim();
  if (!dir) {
    store.notify(t("先在设置 › 存储里选择「AI 笔记存入」的文件夹"));
    store.openSettings("storage");
    return false;
  }
  try {
    const path = await api.saveToLibrary(dir, noteFileName(ep, title), noteMarkdown(ep, title, body));
    store.notify(t("已存入资料库：{name}", { name: path.split("/").pop() ?? "" }));
    return true;
  } catch (e) {
    store.notify(t("存入资料库失败：{error}", { error: rawErrorText(e) }));
    return false;
  }
}

/** The title a note gets from an answer: its first heading or sentence, without Markdown noise. */
export function noteTitle(text: string): string {
  const line = text
    .split("\n")
    .map((l) => l.replace(/^#+\s*/, "").replace(/[*`>]/g, "").trim())
    .find((l) => l.length > 1);
  return (line ?? "").slice(0, 40);
}
