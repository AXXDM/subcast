// 朗读 for an article whose sentences are marked (see markSentences): a start button, then a small player
// (previous / play-pause / next, position, speed, voice settings), the sentence being read tinted, the words
// already spoken coloured, the page following along, and a click on any sentence reading from there.
import { useEffect, useMemo, useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { ChevronDown, Loader2, LocateFixed, Pause, Play, RotateCcw, SkipBack, SkipForward, Volume2, X } from "lucide-react";
import { useReadAlong, resumeIndex, seekReading, startReading, stopReading, toggleReading } from "../lib/readAlong";
import { isKeyError } from "../lib/tts";
import { useStore } from "../store";
import { t, tr } from "../lib/i18n";
import { RatePicker } from "./RatePicker";
import { ReadAloudSettings } from "./ReadAloud";
import { Tooltip } from "./Tooltip";

/** The header controls. `owner` names the article; `sentences` are its marked sentences. */
export function ReadAlongControls({ owner, sentences }: { owner: string; sentences: string[] }) {
  const { active, index, state, error } = useReadAlong(useShallow((s) => ({ active: s.owner === owner, index: s.index, state: s.state, error: s.error })));
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  // A key problem opens the engine popover, as the old 朗读 button did.
  useEffect(() => {
    if (!active || state !== "error" || !error) return;
    useStore.getState().notify(tr(error));
    if (isKeyError(error)) setOpen(true);
  }, [active, state, error]);
  const resume = active ? 0 : resumeIndex(owner, sentences.length);
  const total = sentences.length;
  const busy = state === "loading";
  const playing = state === "playing" || busy;

  return (
    <div className="read-aloud read-along" ref={box}>
      {!active ? (
        <>
          <Tooltip label={t("朗读全文，点任意一句可从那里读")}>
            <button className="btn sm" disabled={!total} onClick={() => startReading(owner, sentences, resume)}>
              <Volume2 size={13} /> {resume ? t("继续朗读") : t("朗读")}
            </button>
          </Tooltip>
          {resume > 0 && (
            <Tooltip label={t("从头读")}>
              <button className="icon-btn sm" aria-label={t("从头读")} onClick={() => startReading(owner, sentences, 0)}><RotateCcw size={13} /></button>
            </Tooltip>
          )}
        </>
      ) : (
        <div className="ra-bar" role="group" aria-label={t("朗读控制")}>
          <Tooltip label={t("上一句")} disabled={index <= 0}>
            <button className="icon-btn sm ra-skip" aria-label={t("上一句")} disabled={index <= 0} onClick={() => seekReading(index - 1)}><SkipBack size={13} /></button>
          </Tooltip>
          <Tooltip label={state === "ended" ? t("重新朗读") : playing ? t("暂停") : t("继续")}>
            <button className={`ra-play ${busy ? "busy" : ""}`} aria-label={state === "ended" ? t("重新朗读") : playing ? t("暂停") : t("继续")} onClick={toggleReading}>
              {busy ? <Loader2 size={14} className="spin" /> : state === "ended" ? <RotateCcw size={13} /> : playing ? <Pause size={13} fill="currentColor" /> : <Play size={13} fill="currentColor" />}
            </button>
          </Tooltip>
          <Tooltip label={t("下一句")} disabled={index >= total - 1}>
            <button className="icon-btn sm ra-skip" aria-label={t("下一句")} disabled={index >= total - 1} onClick={() => seekReading(index + 1)}><SkipForward size={13} /></button>
          </Tooltip>
          <Tooltip label={t("停止朗读")}>
            <button className="icon-btn sm" aria-label={t("停止朗读")} onClick={stopReading}><X size={13} /></button>
          </Tooltip>
        </div>
      )}
      <RatePicker />
      <Tooltip label={t("朗读设置")} disabled={open}>
        <button className="icon-btn sm" aria-label={t("朗读设置")} aria-expanded={open} onClick={() => setOpen(!open)}><ChevronDown size={13} /></button>
      </Tooltip>
      <ReadAloudSettings open={open} anchorRef={box} align="left" onClose={() => setOpen(false)} />
    </div>
  );
}

/** A 2px hairline progress bar pinned along the bottom edge of `.deep-head` while read-along is active. */
export function ReadAlongProgress({ owner, sentences }: { owner: string; sentences: string[] }) {
  const { active, index, state, spoken } = useReadAlong(
    useShallow((s) => ({ active: s.owner === owner, index: s.index, state: s.state, spoken: s.spoken })),
  );
  const cum = useMemo(() => {
    const out = new Array<number>(sentences.length + 1);
    out[0] = 0;
    for (let i = 0; i < sentences.length; i++) out[i + 1] = out[i] + sentences[i].length;
    return out;
  }, [sentences]);
  const total = cum[sentences.length] ?? 0;
  if (!active || total <= 0) return null;
  const done = state === "ended"
    ? total
    : (cum[index] ?? 0) + Math.min(spoken, sentences[index]?.length ?? 0);
  const pct = Math.min(100, Math.max(0, (done / total) * 100));
  return (
    <div className="ra-progress" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(pct)}>
      <div className="ra-progress-fill" style={{ width: `${pct}%` }} />
    </div>
  );
}

/** Tints the sentence being read, colours its spoken words, keeps it in view and makes sentences clickable.
 *  `article`: the element holding the marked sentences; its nearest scrolling ancestor is followed. */
export function useReadAlongPage(owner: string, article: React.RefObject<HTMLElement | null>) {
  const { active, index, state } = useReadAlong(useShallow((s) => ({ active: s.owner === owner, index: s.index, state: s.state })));
  const [follow, setFollow] = useState(true);
  const programmatic = useRef(0);
  const scroller = () => article.current?.closest<HTMLElement>(".deep-read") ?? null;

  // The sentence's tint, and following it.
  useEffect(() => {
    const root = article.current;
    if (!root) return;
    root.querySelectorAll(".ra-s.on").forEach((n) => n.classList.remove("on"));
    root.classList.toggle("ra-on", active);
    if (!active || state === "ended") return;
    const spans = root.querySelectorAll<HTMLElement>(`.ra-s[data-s="${index}"]`);
    spans.forEach((n) => n.classList.add("on"));
    const box = scroller();
    if (follow && box && spans[0]) {
      const top = spans[0].getBoundingClientRect().top - box.getBoundingClientRect().top + box.scrollTop;
      const visible = top > box.scrollTop + 60 && top < box.scrollTop + box.clientHeight - 100;
      if (!visible) {
        programmatic.current = performance.now() + 700;
        box.scrollTo({ top: Math.max(0, top - box.clientHeight / 3), behavior: "smooth" });
      }
    }
  }, [active, index, state, follow]);

  // Scrolling by hand stops following until 回到朗读位置.
  useEffect(() => {
    const box = scroller();
    if (!box || !active) return;
    const away = () => { if (performance.now() > programmatic.current) setFollow(false); };
    box.addEventListener("wheel", away, { passive: true });
    box.addEventListener("touchmove", away, { passive: true });
    return () => { box.removeEventListener("wheel", away); box.removeEventListener("touchmove", away); };
  }, [active]);
  useEffect(() => { if (!active) setFollow(true); }, [active]);

  // Spoken words: a CSS highlight over the start of the sentence (no DOM changes; WebKit 17.2+, else tint only).
  useEffect(() => {
    const H = (window as any).Highlight, reg = (globalThis.CSS as any)?.highlights;
    if (!H || !reg || !active) return;
    const hl = new H();
    reg.set("ra-spoken", hl);
    const paint = (spoken: number, i: number) => {
      hl.clear();
      const root = article.current;
      if (!root || spoken <= 0) return;
      const range = document.createRange();
      let left = spoken, started = false;
      for (const span of Array.from(root.querySelectorAll<HTMLElement>(`.ra-s[data-s="${i}"]`))) {
        const node = span.firstChild as Text | null;
        if (!node) continue;
        if (!started) { range.setStart(node, 0); started = true; }
        if (left <= node.length) { range.setEnd(node, left); hl.add(range); return; }
        left -= node.length;
        range.setEnd(node, node.length);
      }
      if (started) hl.add(range);
    };
    const s0 = useReadAlong.getState();
    paint(s0.spoken, s0.index);
    const un = useReadAlong.subscribe((s, p) => { if (s.spoken !== p.spoken || s.index !== p.index) paint(s.state === "ended" ? 0 : s.spoken, s.index); });
    return () => { un(); hl.clear(); reg.delete("ra-spoken"); };
  }, [active]);

  /** Click handler for the article: reads from the clicked sentence while reading is on. */
  const onClick = (e: React.MouseEvent): boolean => {
    if (!active) return false;
    const el = e.target as HTMLElement;
    if (el.closest("a, button, [data-t]")) return false;
    if (!window.getSelection()?.isCollapsed) return false; // selecting text, not jumping
    const s = el.closest<HTMLElement>(".ra-s");
    if (!s) return false;
    setFollow(true);
    seekReading(Number(s.dataset.s));
    return true;
  };
  const backToReading = !active || follow || state === "ended" ? null : (
    <button className="ra-return" onClick={() => setFollow(true)}><LocateFixed size={13} /> {t("回到朗读位置")}</button>
  );
  return { onClick, backToReading };
}
