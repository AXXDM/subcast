import { api, llmChat, type Episode, type Provider, type Segment, type Transcript, type WordTiming } from "./api";
import { t } from "./i18n";
import { llmReady } from "./jobs";
import { providerFor, useStore } from "../store";

interface CharSpan {
  ch: string;
  start: number;
  end: number;
  word?: WordTiming;
}

const STRIP_RE = /[\s\p{P}\p{S}]/gu;
const normalizeBare = (s: string) => s.replace(STRIP_RE, "").toLowerCase();

function buildCharSpans(segs: Segment[]): CharSpan[] {
  const spans: CharSpan[] = [];
  for (const seg of segs) {
    if (seg.words && seg.words.length > 0) {
      for (const w of seg.words) {
        const bare = normalizeBare(w.w);
        if (!bare) continue;
        const chars = [...bare];
        const dur = Math.max(0.01, w.e - w.s);
        chars.forEach((ch, idx) => {
          const s = w.s + dur * (idx / chars.length);
          const e = w.s + dur * ((idx + 1) / chars.length);
          spans.push({ ch, start: s, end: e, word: idx === 0 ? w : undefined });
        });
      }
    } else {
      const bare = normalizeBare(seg.text);
      if (!bare) continue;
      const chars = [...bare];
      const dur = Math.max(0.02, seg.end - seg.start);
      chars.forEach((ch, idx) => {
        const s = seg.start + dur * (idx / chars.length);
        const e = seg.start + dur * ((idx + 1) / chars.length);
        spans.push({ ch, start: s, end: e });
      });
    }
  }
  return spans;
}

function mapLinesToSegments(lines: string[], origSegs: Segment[]): Segment[] | null {
  const spans = buildCharSpans(origSegs);
  if (!spans.length) return null;

  const newBares = lines.map((l) => [...normalizeBare(l)]);
  const totalNew = newBares.reduce((n, a) => n + a.length, 0);
  if (!totalNew) return null;

  // Guard against hallucinated or truncated rewrites (> 20% character count drift).
  const ratio = totalNew / spans.length;
  if (ratio < 0.8 || ratio > 1.2) return null;

  const out: Segment[] = [];
  let cursor = 0;
  let lastSpanIdx = 0;
  let lastEnd = origSegs[0].start;

  for (let i = 0; i < lines.length; i++) {
    const text = lines[i].trim();
    if (!text) continue;
    const bareLen = newBares[i].length;
    if (bareLen === 0) continue;

    // Monotonic anchor matching: search within a wider window around proportional position using 3-char prefix/suffix.
    const idealStart = Math.max(lastSpanIdx, Math.min(spans.length - 1, Math.round((cursor / totalNew) * spans.length)));
    const idealEnd = Math.max(
      idealStart,
      Math.min(spans.length - 1, Math.round(((cursor + bareLen) / totalNew) * spans.length) - 1),
    );

    const searchWin = Math.max(12, Math.round(spans.length * 0.08));
    const findAnchor = (ideal: number, minIdx: number, chs: string[], fromEnd: boolean) => {
      const targetLen = Math.min(3, chs.length);
      for (let d = 0; d <= searchWin; d++) {
        for (const dir of d === 0 ? [0] : [1, -1]) {
          const idx = ideal + d * dir;
          if (idx < minIdx || idx >= spans.length) continue;
          if (fromEnd) {
            if (spans[idx].ch !== chs[chs.length - 1]) continue;
            if (targetLen >= 2 && idx >= 1 && spans[idx - 1].ch !== chs[chs.length - 2]) continue;
            return idx;
          } else {
            if (spans[idx].ch !== chs[0]) continue;
            if (targetLen >= 2 && idx + 1 < spans.length && spans[idx + 1].ch !== chs[1]) continue;
            return idx;
          }
        }
      }
      return ideal;
    };

    const startIdx = findAnchor(idealStart, lastSpanIdx, newBares[i], false);
    const endIdx = Math.max(startIdx, findAnchor(Math.max(startIdx, idealEnd), startIdx, newBares[i], true));

    const start = Math.max(lastEnd, spans[startIdx].start);
    const end = Math.max(start + 0.15, spans[endIdx].end);
    const words: WordTiming[] = [];
    for (let k = startIdx; k <= endIdx; k++) {
      if (spans[k].word) words.push(spans[k].word!);
    }
    out.push({
      start,
      end,
      text,
      ...(words.length ? { words } : {}),
    });
    lastSpanIdx = Math.min(spans.length - 1, endIdx + 1);
    lastEnd = end;
    cursor += bareLen;
  }

  return out.length ? out : null;
}

function buildWindows(segments: Segment[]): Segment[][] {
  const out: Segment[][] = [];
  let cur: Segment[] = [];
  let chars = 0;
  for (const seg of segments) {
    if (cur.length && (cur.length >= 28 || chars + seg.text.length > 2200)) {
      out.push(cur);
      cur = [];
      chars = 0;
    }
    cur.push(seg);
    chars += seg.text.length;
  }
  if (cur.length) out.push(cur);
  return out;
}

// i18n-ignore-start (prompt sent to the model)
function polishSystem(ep: Episode): string {
  const notes = (ep.notes ?? "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().slice(0, 600);
  return `你是专业字幕校对编辑。用户会提供一段自动生成、缺乏标点且可能被机械拆断的播客/视频字幕片段。
请在不改变原意、不删减内容、不总结改写的前提下：
1. 补全准确自然的标点符号；
2. 将原本被腰斩的碎句按完整语义重新断行（每行 1 个完整句子或自然分句，不要把同一句话劈开，也不要把多句堆成超长一段）；
3. 仅修正非常明显的同音专有名词错别字（参考节目信息），绝对不要增删改写其他字词。

节目：${ep.showTitle ? `${ep.showTitle} — ` : ""}${ep.title}
${notes ? `简介参考：${notes}` : ""}

输出格式：只返回 JSON {"lines":["句子1","句子2",...]}，不要 Markdown 代码块，不要解释。`;
}
// i18n-ignore-end

async function pickProvider(): Promise<Provider> {
  const settings = useStore.getState().settings;
  if (await llmReady("chat")) {
    const p = providerFor(settings, "chat");
    if (p) return p;
  }
  if (await llmReady("translate")) {
    const p = providerFor(settings, "translate");
    if (p) return p;
  }
  throw new Error(t("请先在设置里配置可用的 AI 模型"));
}

function parseLines(raw: string): string[] | null {
  const clean = raw.replace(/^```(?:json)?\s*|\s*```$/gm, "").trim();
  const a = clean.indexOf("{");
  const b = clean.lastIndexOf("}");
  if (a < 0 || b < a) return null;
  try {
    const parsed = JSON.parse(clean.slice(a, b + 1)) as { lines?: unknown };
    if (!Array.isArray(parsed.lines)) return null;
    const lines = parsed.lines.map((x) => String(x ?? "").trim()).filter(Boolean);
    return lines.length ? lines : null;
  } catch {
    return null;
  }
}

/** Fast tier-1 subtitle polish: adds punctuation, merges broken lines, and preserves timestamps via character/word mapping. */
export async function polishTranscriptPunctuation(
  ep: Episode,
  transcript: Transcript,
  onProgress?: (p: number) => void,
  signal?: AbortSignal,
): Promise<Transcript> {
  const provider = await pickProvider();
  const windows = buildWindows(transcript.segments);
  const sys = polishSystem(ep);
  const results: Segment[][] = windows.map((w) => w);
  let next = 0;
  let done = 0;
  /** Windows the model actually rewrote (a failed one keeps its original lines). */
  let polishedWindows = 0;
  const parallel = provider.group === "local" || provider.protocol === "cli" ? 2 : 6;

  const worker = async () => {
    while (next < windows.length) {
      if (signal?.aborted) throw new Error(t("已取消"));
      const idx = next++;
      const win = windows[idx];
      const joined = win.map((s) => s.text.trim()).filter(Boolean).join(" ");
      try {
        const raw = await llmChat({
          provider,
          system: sys,
          messages: [{ role: "user", content: joined }],
          maxTokens: 6000,
          jsonMode: provider.protocol === "openai",
          quick: true,
          signal,
        });
        const lines = parseLines(raw);
        if (lines) {
          const mapped = mapLinesToSegments(lines, win);
          if (mapped) { results[idx] = mapped; polishedWindows++; }
        }
      } catch (e) {
        if (signal?.aborted) throw e;
        // Keep original window on per-window error so one glitch never fails the episode.
      } finally {
        done++;
        onProgress?.(done / Math.max(1, windows.length));
      }
    }
  };

  await Promise.all(Array.from({ length: Math.min(parallel, windows.length) }, worker));
  if (signal?.aborted) throw new Error(t("已取消"));

  const merged = results.flat();
  const nextSource = transcript.source === "youtube-auto" ? "youtube-auto-polished" : transcript.source;
  const saved = await api.saveTranscript(ep.id, nextSource, transcript.language, merged);
  // Share it, so the next listener of this video gets readable lines without spending tokens: only when nearly
  // every window was rewritten (a half-polished copy would rank above the raw captions for everyone).
  if (nextSource === "youtube-auto-polished" && polishedWindows >= windows.length * 0.9) {
    void api.sharePolished(ep.id, provider.model).catch(() => {});
  }
  return saved;
}
