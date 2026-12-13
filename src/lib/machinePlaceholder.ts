/**
 * [INPUT]: 依赖 ./cueTrack 的 cueTrackOf（屏幕上的行）；./translateQueue 的 dueForPlaceholder（占位窗口）；
 *          api.translateTexts（谷歌 gtx 单行）；./translationMemory 的 sourceKey；./translationCheck 的 isUntranslated；
 *          ../store 的播放头与字幕模式
 * [OUTPUT]: 导出 startPlaceholders（启动一次）、usePlaceholders、machineFor
 * [POS]: lib 的机翻占位（方案 §4.7）。某行 1.5s × 倍速内要上屏仍无译文时，单独机翻这一行，界面用灰色显示，
 *        LLM 译文一到就被 items[] / useLive 的译文盖过。占位只存在本进程内存：不写 items[]、翻译记忆与共享库。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { create } from "zustand";
import { api } from "./api";
import { cueTrackOf } from "./cueTrack";
import { targetZh } from "./i18n";
import { subtitleModeFor } from "./settings";
import { sourceKey } from "./translationMemory";
import { isUntranslated } from "./translationCheck";
import { dueForPlaceholder } from "./translateQueue";
import { useStore } from "../store";

/** 单集 → 占位键 → 机翻。键含目标语言，切换简繁不会串。 */
export const usePlaceholders = create<Record<string, Record<string, string> | undefined>>(() => ({}));

/** 同时最多这么多个机翻请求。 */
const MAX_IN_FLIGHT = 2;
/** 失败的行这么久后才再试（read-frog FAILED_BATCH_RETRY_MS）。 */
const RETRY_AFTER_MS = 10_000;

const placeholderKey = (text: string) => `${targetZh()}|${sourceKey(text) ?? text}`;
const inFlight = new Set<string>();
const failedAt = new Map<string, number>();

/** 这一行的机翻占位，没有时 undefined。 */
export function machineFor(map: Record<string, string> | undefined, text: string): string | undefined {
  return map ? map[placeholderKey(text)] : undefined;
}

function tick() {
  const s = useStore.getState();
  const ep = s.current;
  if (!ep || subtitleModeFor(s.settings, ep) === "original") return;
  const track = cueTrackOf(ep.id);
  if (!track?.segs.length || !track.wantsZh) return;
  const known = usePlaceholders.getState()[ep.id];
  const has = (i: number) => {
    const seg = track.segs[i], zh = track.items[i];
    return (!!zh && !isUntranslated(seg.text, zh)) || !!known?.[placeholderKey(seg.text)];
  };
  for (const i of dueForPlaceholder(track.segs, has, s.time, s.settings.playbackRate)) {
    if (inFlight.size >= MAX_IN_FLIGHT) return;
    const text = track.segs[i].text;
    const key = placeholderKey(text);
    if (inFlight.has(key) || Date.now() - (failedAt.get(key) ?? -Infinity) < RETRY_AFTER_MS) continue;
    void fetchOne(ep.id, key, text);
  }
}

async function fetchOne(epId: string, key: string, text: string) {
  inFlight.add(key);
  try {
    const [zh] = await api.translateTexts([text], targetZh());
    if (!zh || isUntranslated(text, zh)) { failedAt.set(key, Date.now()); return; }
    usePlaceholders.setState((st) => ({ ...st, [epId]: { ...st[epId], [key]: zh } }));
  } catch {
    failedAt.set(key, Date.now());
  } finally {
    inFlight.delete(key);
    tick();
  }
}

let started = false;
/** 跟着播放头补占位。startJobListeners 调用一次。 */
export function startPlaceholders() {
  if (started) return;
  started = true;
  useStore.subscribe((s, prev) => {
    if (s.time !== prev.time || s.current !== prev.current) tick();
  });
}
