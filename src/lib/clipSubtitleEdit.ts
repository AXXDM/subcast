import { llmChat, type Episode } from "./api";
import { t } from "./i18n";
import { llmReady } from "./jobs";
import { providerFor, useStore } from "../store";

const EN_FILLERS = /\b(?:you know|i mean|sort of|kind of|um+|uh+|er+|ah+|hmm+)\b/gi;
const ZH_EDGE_FILLERS = /^(?:嗯+|啊+|呃+|额+|哦+|唉+|哎+|那个+|就是说+|怎么说呢|然后的话|其实的话|对吧|是吧)[，,、。\s]*/gm;
const ZH_MID_FILLERS = /([，,、。]\s*)(?:嗯+|啊+|呃+|额+|那个+|就是说+|怎么说呢|对吧|是吧)(?=[，,、。\s]|$)/g;

/** Cleans awkward punctuation & duplicate whitespace left after word removal. */
export function tidySubtitlePunctuation(raw: string): string {
  return raw
    .replace(/\s{2,}/g, " ")
    .replace(/([，,、])\s*[，,、]+/g, "$1")
    .replace(/^[，,、\s]+|[，,、\s]+$/g, "")
    .trim();
}

/** Rule-based spoken filler removal for both Chinese and English subtitle lines. */
export function stripFillerWords(raw: string): { text: string; removed: number } {
  let removed = 0;
  let s = raw.replace(EN_FILLERS, () => { removed++; return ""; });
  s = s.replace(ZH_EDGE_FILLERS, () => { removed++; return ""; });
  s = s.replace(ZH_MID_FILLERS, (_, sep: string) => { removed++; return sep; });
  if (removed === 0) return { text: raw, removed: 0 };
  const cleaned = tidySubtitlePunctuation(s);
  return { text: cleaned || raw.trim(), removed };
}

/** Escapes literal search text for case-insensitive global matching. */
function escapeRegExp(q: string): string {
  return q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Replaces or deletes every occurrence of `find` in `raw` and tidies punctuation when deleting. */
export function replaceInText(raw: string, find: string, replacement: string): { text: string; count: number } {
  const q = find.trim();
  if (!q) return { text: raw, count: 0 };
  const re = new RegExp(escapeRegExp(q), "gi");
  let count = 0;
  const replaced = raw.replace(re, () => { count++; return replacement; });
  if (count === 0) return { text: raw, count: 0 };
  return {
    text: replacement === "" ? tidySubtitlePunctuation(replaced) : replaced.replace(/\s{2,}/g, " ").trim(),
    count,
  };
}

/** Uses the connected LLM to polish spoken subtitles (remove fillers, fix ASR typos) while keeping line indices intact. */
export async function polishSubtitlesWithAi(opts: {
  ep: Pick<Episode, "title" | "showTitle">;
  lines: { idx: number; text: string; zh?: string | null }[];
  signal?: AbortSignal;
}): Promise<Record<number, { orig?: string; zh?: string }>> {
  const ready = await llmReady("default");
  const provider = providerFor(useStore.getState().settings, "default");
  if (!ready || !provider?.model) {
    throw Object.assign(new Error(t("请先在设置里连接 AI 模型")), { setup: true });
  }
  const hasZh = opts.lines.some((l) => !!l.zh?.trim());
  const payload = opts.lines.map((l) => ({ i: l.idx, text: l.text, ...(l.zh?.trim() ? { zh: l.zh.trim() } : {}) }));
  // i18n-ignore-start (prompt sent to LLM)
  const system = `你是播客视频字幕精修编辑。请清理下面每条字幕里的口水词/语气词/口吃重复（如嗯、啊、就是说、那个、um、uh、you know 等），并顺便修正明显的同音错别字/专有名词拼写（如把识别错的“Cloud”按上下文改回“Claude”），让断句自然但不要合并或删除条目。
节目：${opts.ep.showTitle || ""} · ${opts.ep.title}
规则：
1. 必须保留原有的条目编号 i，不可新增或拆分。
2. 仅返回需要修改的条目 JSON：{"edits":[{"i":12,"text":"精修后原文"${hasZh ? ',"zh":"精修后中文"' : ""}}]}。无需改动可不放进 edits。`;
  // i18n-ignore-end
  const raw = await llmChat({
    provider,
    system,
    messages: [{ role: "user", content: JSON.stringify(payload) }],
    maxTokens: 3500,
    jsonMode: provider.protocol === "openai",
    quick: true,
    signal: opts.signal,
  });
  const clean = raw.replace(/^```(?:json)?\s*|\s*```$/gm, "").trim();
  const a = clean.indexOf("{");
  const b = clean.lastIndexOf("}");
  if (a < 0 || b < a) throw new Error(t("模型没有返回有效 JSON"));
  const parsed = JSON.parse(clean.slice(a, b + 1)) as { edits?: { i?: number; text?: string; zh?: string }[] };
  const out: Record<number, { orig?: string; zh?: string }> = {};
  for (const item of parsed.edits ?? []) {
    if (typeof item.i !== "number") continue;
    const orig = item.text?.trim();
    const zh = item.zh?.trim();
    if (orig || zh) out[item.i] = { ...(orig ? { orig } : {}), ...(zh ? { zh } : {}) };
  }
  return out;
}
