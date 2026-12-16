/**
 * [INPUT]: 依赖 ./sentencing 的 sentenceSegments（成句引擎）；依赖 ./api 的 llmChat、saveTranscript、sharePolished、getBlob；
 *          依赖 ./jobs 的 llmReady 与 ../store 的 providerFor 选模型
 * [OUTPUT]: 导出 polishTranscriptPunctuation(ep, transcript, onProgress?, signal?) → 成句后存盘的 Transcript；
 *           sentencingAsk() → 成句模型的 Ask（liveTranslate.ts 流式成句用）
 * [POS]: lib 里成句的应用层外壳。jobs.ts::polishTranscript（手动按钮与自动成句共用）调用它；
 *        规则与协议全在 sentencing.ts，这里只负责选模型、读术语表、存盘与共享。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { api, llmChat, type Episode, type Provider, type Transcript } from "./api";
import { t } from "./i18n";
import { llmReady } from "./jobs";
import { normalize, sentenceSegments, type Ask, type GlossaryEntry } from "./sentencing";
import { providerFor, useStore } from "../store";

async function pickProvider(): Promise<Provider> {
  const settings = useStore.getState().settings;
  if (await llmReady("default")) {
    const p = providerFor(settings, "default");
    if (p) return p;
  }
  if (await llmReady("translate")) {
    const p = providerFor(settings, "translate");
    if (p) return p;
  }
  throw new Error(t("请先在设置里配置可用的 AI 模型"));
}

const askOf = (provider: Provider): Ask => (system, user, sig) => llmChat({
  provider,
  system,
  messages: [{ role: "user", content: user }],
  maxTokens: 4000,
  jsonMode: provider.protocol === "openai",
  quick: true,
  signal: sig,
});

/** 成句用的模型调用（先聊天模型，再翻译模型）。liveTranslate.ts 的流式成句与整期成句用同一个模型。 */
export async function sentencingAsk(): Promise<Ask> {
  return askOf(await pickProvider());
}

/**
 * ctx 术语表里的误写更正：只有这些替换允许出现在成句结果里。两种来源：
 * - 现有 ctx 约定：src 是 transcript 的误写、zh 是不含中文的正确写法（"cloud code" → "Claude Code"）；
 * - 显式的 variants 字段（src 为正确写法），留给节目级术语库。
 */
async function glossaryOf(ep: Episode): Promise<GlossaryEntry[]> {
  try {
    const raw = await api.getBlob(ep.id, "ctx");
    const terms = (raw ? (JSON.parse(raw) as { terms?: { src?: unknown; zh?: unknown; variants?: unknown }[] }).terms : null) ?? [];
    return terms.flatMap((x): GlossaryEntry[] => {
      if (typeof x.src !== "string" || !x.src.trim()) return [];
      const variants = Array.isArray(x.variants) ? x.variants.filter((v): v is string => typeof v === "string" && !!v.trim()) : [];
      if (variants.length) return [{ src: x.src, variants }];
      const zh = typeof x.zh === "string" ? x.zh.trim() : "";
      return zh && !/[\u3400-\u9fff]/.test(zh) && normalize(zh) !== normalize(x.src) ? [{ src: zh, variants: [x.src] }] : [];
    });
  } catch {
    return [];
  }
}

/** 成句：模型补标点、定边界，文本与时间由 sentencing.ts 从原数据重建，然后存盘并（几乎全成时）共享。 */
export async function polishTranscriptPunctuation(
  ep: Episode,
  transcript: Transcript,
  onProgress?: (p: number) => void,
  signal?: AbortSignal,
): Promise<Transcript> {
  const provider = await pickProvider();
  const ask = askOf(provider);
  const parallel = provider.group === "local" || provider.protocol === "cli" ? 2 : 6;
  let result;
  try {
    result = await sentenceSegments(transcript.segments, ask, { glossary: await glossaryOf(ep), parallel, signal, onProgress });
  } catch (e) {
    if (signal?.aborted) throw new Error(t("已取消"));
    throw e;
  }
  if (signal?.aborted) throw new Error(t("已取消"));
  const { segments, stats } = result;
  // 模型一组都没给对：别把规则切分的结果当成句存下来。
  if (stats.modelUnits === 0) throw new Error(t("模型没有返回内容"));

  const nextSource = transcript.source === "youtube-auto" ? "youtube-auto-polished" : transcript.source;
  const saved = await api.saveTranscript(ep.id, nextSource, transcript.language, segments);
  // Share it, so the next listener of this video gets readable lines without spending tokens: only when nearly
  // every window was sentenced by the model (a half-done copy would rank above the raw captions for everyone).
  if (nextSource === "youtube-auto-polished" && stats.polishedWindows >= stats.windows * 0.9) {
    void api.sharePolished(ep.id, provider.model).catch(() => {});
  }
  return saved;
}
