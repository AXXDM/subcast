/**
 * [INPUT]: 依赖 ./jobs 的 useJobs（transcript、译文、ASR 状态）与 ./liveTranslate 的 useLive（转写中的行）
 * [OUTPUT]: 导出 CueTrack 类型、cueTrackOf（非 React 读取）、useCueTrack（React hook）、recognizing
 * [POS]: lib 里「屏幕上该放哪些行」的唯一答案。有 transcript 时是它与 items[]；转写中是 useLive 的行。
 *        EpisodeView 的字幕覆盖层、音频字幕与 machinePlaceholder.ts 都从这里取行，转写中与转写后同一套显示代码。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { useMemo } from "react";
import type { Segment } from "./api";
import { needsTranslation, useJobs } from "./jobs";
import { useLive, type LiveTrack } from "./liveTranslate";
import { isLiveGap } from "./liveLines";

export interface CueTrack {
  segs: Segment[];
  items: readonly (string | null)[];
  /** 转写中：行还在增加，播放头越过 heard 时显示「识别中」。 */
  live: boolean;
  heard: number;
  /** 这一轨要中文：外语原文（字幕模式由调用方另判）。 */
  wantsZh: boolean;
}

const NONE: readonly (string | null)[] = [];
const transcribing = (stage?: string) => stage === "download" || stage === "transcribe";

const liveTrack = (l: LiveTrack): CueTrack => ({ segs: l.lines, items: l.items, live: true, heard: l.heard, wantsZh: l.translate });

/** 当前可显示的轨，没有时为 null。 */
export function cueTrackOf(epId: string): CueTrack | null {
  const j = useJobs.getState();
  const tr = j.transcripts[epId];
  if (tr) return { segs: tr.segments, items: j.translations[epId]?.items ?? NONE, live: false, heard: Infinity, wantsZh: needsTranslation(tr) };
  const live = useLive.getState()[epId];
  if (live && transcribing(j.asr[epId]?.stage)) return liveTrack(live);
  return null;
}

export function useCueTrack(epId: string): CueTrack | null {
  const tr = useJobs((s) => s.transcripts[epId]);
  const items = useJobs((s) => s.translations[epId]?.items);
  const running = useJobs((s) => transcribing(s.asr[epId]?.stage));
  const live = useLive((s) => s[epId]);
  return useMemo(() => {
    if (tr) return { segs: tr.segments, items: items ?? NONE, live: false, heard: Infinity, wantsZh: needsTranslation(tr) };
    if (live && running) return liveTrack(live);
    return null;
  }, [tr, items, live, running]);
}

/** 播放已经追上识别，或落进尚未返回的早期并发块空洞：此刻还没有字，显示「识别中」而不是空白。 */
export function recognizing(track: CueTrack | null, time: number): boolean {
  return !!track?.live && isLiveGap(track.segs, track.heard, time);
}
