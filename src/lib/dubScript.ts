/**
 * [INPUT]: depends on llmChat and blobs from ./api; providerFor and the store from ../store; sentenceGroups and
 *          PIECE_MARK from ./cueSplit.
 * [OUTPUT]: exports DubLine, ScriptLine, ScriptOpts, dubLines (sentences to voice), loadScript, writeScript, scriptFor.
 * [POS]: the script half of AI 配音. Turns subtitle sentences into what the dub says: spoken Chinese (when
 *        rewriting is on, names said the way 人名读法 picks) and a short delivery note per sentence, by the translation model, a batch at a time
 *        around the playhead. Cached per episode in blob "dub-script". dub.ts schedules and plays.
 * [PROTOCOL]: Update this header on change, then check CLAUDE.md
 */
import { api, llmChat, type Segment } from "./api";
import { providerFor, useStore } from "../store";
import { PIECE_MARK, sentenceGroups } from "./cueSplit";
import type { DubNames } from "./settings";

/** One sentence to voice: the cues it covers, its time on the subtitle clock, the original and the translation. */
export interface DubLine { ids: number[]; start: number; end: number; en: string; zh: string }
/** What the dub says and how. */
export interface ScriptLine { say: string; emo: string }
/** What changes the script: rewriting on or off, and how names are said. */
export interface ScriptOpts { rewrite: boolean; names: DubNames }

const KIND = "dub-script";
/** Bump when the prompt changes: older scripts are made again. */
const VERSION = 1;
// i18n-ignore-start (prompts for the model)
const FALLBACK_EMO = "自然、口语化，像在跟搭档聊天";
/** Chinese spoken at a comfortable pace, characters per second. */
const CPS = 4.5;
// i18n-ignore-end

/** Sentences of the episode (cues joined as translation does), with the translation where it exists. */
export function dubLines(segments: Segment[], items: (string | null)[]): DubLine[] {
  const groups = sentenceGroups(segments, segments.map((_, i) => i));
  return groups.map((ids) => ({
    ids,
    start: segments[ids[0]].start,
    end: segments[ids[ids.length - 1]].end,
    en: ids.map((i) => segments[i].text.replace(/\s+/g, " ").trim()).join(" "),
    zh: ids.map((i) => items[i] ?? "").join("").split(PIECE_MARK).join("").trim(),
  }));
}

/** Script lines are keyed by start time, so they survive a regrouping of cues. */
const keyOf = (l: DubLine) => l.start.toFixed(2);

interface Stored { v: number; rewrite: boolean; names?: DubNames; lines: Record<string, ScriptLine> }

export async function loadScript(episodeId: string, o: ScriptOpts): Promise<Record<string, ScriptLine>> {
  try {
    const s = JSON.parse((await api.getBlob(episodeId, KIND)) ?? "null") as Stored | null;
    if (s && s.v === VERSION && s.rewrite === o.rewrite && (s.names ?? "zh") === o.names) return s.lines;
  } catch { /* none yet, or unreadable: start over */ }
  return {};
}

// i18n-ignore-start (prompts for the model)
const NAMES: Record<DubNames, string> = {
  zh: "人名用中文常用译名（如 黄仁勋），没有通用译名的保留英文；搭档之间互相称呼用名或昵称。",
  en: "人名、公司名、产品名和术语保留英文原文，不要音译。",
};
const SYSTEM = ({ rewrite, names }: ScriptOpts) => `你是中文播客的台词编辑。输入是一档外语播客的逐句原文和现有中文译文，这些句子会用原主持人的声音配成中文播出。
${rewrite ? `为每一句写出中国播客主持人会说的口语台词 say：
- 意思与原文一致，不增删信息，不加原文没有的观点。
- 像中国主持人录节目聊天：短句、口语、自然；语气词适量（啊、呢、吧、嘛），不要书面语和翻译腔。
- ${NAMES[names]}
- 数字、金额、单位按中文习惯说。网址、邮箱写成能读出来的样子。
- 不超过 max 个字。
` : "say 原样使用现有译文。\n"}为每一句写一条表演提示 emo（12–30 字）：结合英文原句的语境，写这句的情绪、语气和节奏，例如「半开玩笑地抱怨，越说越上头」「放慢、压低，交代严重的后果」。
只输出 JSON：{"l":[{"i":编号,"say":"…","emo":"…"}]}，每个待处理的句子都要有，不输出上文。`;
// i18n-ignore-end

function parse(answer: string): Map<number, ScriptLine> {
  const out = new Map<number, ScriptLine>();
  const body = answer.slice(answer.indexOf("{"), answer.lastIndexOf("}") + 1);
  try {
    const v = JSON.parse(body) as { l?: { i: number; say?: string; emo?: string }[] };
    for (const x of v.l ?? []) {
      if (typeof x.i === "number" && x.say?.trim()) out.set(x.i, { say: x.say.trim(), emo: x.emo?.trim() || FALLBACK_EMO });
    }
  } catch { /* the caller falls back to the translation */ }
  return out;
}

/**
 * Writes the script for `want` (indexes into `lines`), saves it and returns the merged script. Lines the model
 * leaves out, or every line when no model is set up, speak the translation with a neutral delivery note.
 */
export async function writeScript(
  episodeId: string, lines: DubLine[], want: number[], script: Record<string, ScriptLine>, o: ScriptOpts,
): Promise<Record<string, ScriptLine>> {
  const { rewrite } = o;
  const next = { ...script };
  const todo = want.filter((i) => lines[i]?.zh && !next[keyOf(lines[i])]);
  if (!todo.length) return next;
  const provider = providerFor(useStore.getState().settings, "translate");
  let got = new Map<number, ScriptLine>();
  if (provider) {
    const before = Math.max(0, todo[0] - 3);
    const context = lines.slice(before, todo[0]).map((l) => `上文|${l.en}`).join("\n"); // i18n-ignore
    const rows = todo.map((i) => {
      const l = lines[i];
      return `${i}|max ${Math.max(6, Math.round((l.end - l.start) * CPS * 1.15))}|${l.en}|${l.zh}`;
    }).join("\n");
    try {
      got = parse(await llmChat({
        provider,
        system: SYSTEM(o),
        messages: [{ role: "user", content: `${context ? `${context}\n\n` : ""}待处理（编号|max|原文|现有译文）：\n${rows}` }], // i18n-ignore
        maxTokens: 6000,
        jsonMode: true,
        quick: true,
      }));
    } catch { /* fall back below */ }
  }
  for (const i of todo) {
    const l = lines[i];
    const g = got.get(i);
    next[keyOf(l)] = { say: rewrite && g ? g.say : l.zh, emo: g?.emo || FALLBACK_EMO };
  }
  void api.setBlob(episodeId, KIND, JSON.stringify({ v: VERSION, rewrite, names: o.names, lines: next } satisfies Stored)).catch(() => {});
  return next;
}

export const scriptFor = (script: Record<string, ScriptLine>, l: DubLine) => script[keyOf(l)];
