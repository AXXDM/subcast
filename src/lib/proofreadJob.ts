/**
 * [INPUT]: 依赖 ./proofread 的 proofreadSegments（纠错引擎）；内置 AI 词表 crates/subcast-core/src/ai_lexicon.json；./api 的 llmChat、saveTranscript、getBlob/setBlob；
 *          ./jobs 的 episodeContext（术语与误写）；./ai 的 PROMPT_VERSION；../store 的 providerFor
 * [OUTPUT]: 导出 PROOFREAD_SOURCES、runProofread(ep, transcript, signal?) → { transcript, changed } | null
 * [POS]: ASR 纠错的应用层外壳。jobs.ts::proofreadInBackground 调用它；规则与协议全在 proofread.ts。
 *        这里负责：只纠机器转写、每份文本只纠一次（标记存在 `pf:<episode>` 行，存盘删不掉它）、选翻译模型、存盘。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { api, llmChat, type Episode, type Transcript } from "./api";
import { PROMPT_VERSION } from "./ai";
import { episodeContext } from "./jobs";
import { proofreadSegments, type Ask, type ProofreadTerm } from "./proofread";
import { providerFor, useStore } from "../store";
import lexiconJson from "../../crates/subcast-core/src/ai_lexicon.json";

/** 内置 AI 词表（与 Rust ASR 热词共用一份 JSON），写成一行一组：「正确写法 <- 误写 / 误写」。 */
const LEXICON = (lexiconJson.terms as { t: string; v?: string[] }[])
  .map((x) => (x.v?.length ? `${x.t} <- ${x.v.join(" / ")}` : x.t))
  .join("; ");

/** 机器转写的来源（共享库的副本带 "shared:" 前缀）。节目方与 YouTube 人工字幕不纠。 */
export const PROOFREAD_SOURCES = new Set(["whisper", "cloud", "youtube-auto", "youtube-auto-polished"]);
const MARK_KIND = "proofread";
const markId = (epId: string) => `pf:${epId}`;

/** 文本指纹（FNV-1a）：文本或提示词版本一变，就再纠一次。 */
function fingerprint(tr: Transcript): string {
  let h = 0x811c9dc5;
  const s = `p${PROMPT_VERSION}\n${tr.segments.map((x) => x.text).join("\n")}`;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return (h >>> 0).toString(36) + ":" + tr.segments.length;
}

/**
 * 纠一期：没有改动或已纠过时返回 null（并记下指纹）；有改动时存盘，返回新 transcript 与被改的行号。
 * 存盘会删掉译文 blob，但翻译记忆按原文存：没改的行由 translateEpisode 从记忆补回，只有改过的行重译。
 */
export async function runProofread(ep: Episode, tr: Transcript, signal?: AbortSignal): Promise<{ transcript: Transcript; changed: number[] } | null> {
  // 共享库来的识别稿带 "shared:" 前缀（如 "shared:cloud"），同样是机器转写。
  if (!PROOFREAD_SOURCES.has(tr.source.replace(/^shared:/, "")) || !tr.segments.length) return null;
  const mark = fingerprint(tr);
  if ((await api.getBlob(markId(ep.id), MARK_KIND).catch(() => null)) === mark) return null;
  const provider = providerFor(useStore.getState().settings, "translate");
  if (!provider) return null;

  const ctx = await episodeContext(ep, tr, provider, signal);
  const terms: ProofreadTerm[] = [
    ...(ctx?.terms ?? []).map((x) => ({ src: x.src, ...(x.variants?.length ? { variants: x.variants } : {}) })),
    ...(ctx?.speakers ?? []).map((p) => ({ src: p.name })),
  ];
  const header = [`EPISODE: ${ep.showTitle ? `${ep.showTitle} — ` : ""}${ep.title}`, ...(ctx?.summary ? [`SUMMARY: ${ctx.summary}`] : [])].join("\n");
  const ask: Ask = (system, user, sig) => llmChat({
    provider,
    system,
    messages: [{ role: "user", content: user }],
    maxTokens: 4000,
    jsonMode: false,
    quick: true,
    signal: sig,
  });
  const parallel = provider.group === "local" || provider.protocol === "cli" ? 1 : 3;
  const res = await proofreadSegments(tr.segments, ask, { header, terms, lexicon: LEXICON, parallel, signal });
  if (signal?.aborted) return null;
  // 一半以上的窗口失败：不记指纹，下次再试。
  if (res.stats.failedWindows * 2 > res.stats.windows) return null;
  if (!res.changed.length) {
    await api.setBlob(markId(ep.id), MARK_KIND, mark).catch(() => {});
    return null;
  }
  const meta = await api.getBlob(ep.id, "asr-meta").catch(() => null);
  const saved = await api.saveTranscript(ep.id, tr.source, tr.language, res.segments);
  if (meta) await api.setBlob(ep.id, "asr-meta", meta).catch(() => {});
  await api.setBlob(markId(ep.id), MARK_KIND, fingerprint(saved)).catch(() => {});
  return { transcript: saved, changed: res.changed };
}
