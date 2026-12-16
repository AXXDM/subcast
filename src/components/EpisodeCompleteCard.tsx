import { useEffect, useRef } from "react";
import { useShallow } from "zustand/react/shallow";
import { t } from "../lib/i18n";
import { anim, INOUT, reducedMotion, rollNumber, SPRING } from "../lib/motion";
import { useStore } from "../store";
import { useVideoDock } from "./VideoDock";

const R = 24;
const CIRC = 2 * Math.PI * R;

/** Celebratory ring-closing toast triggered only when an episode finishes playing naturally. */
export function EpisodeCompleteCard() {
  const { card, current, view, introOpen } = useStore(
    useShallow((s) => ({
      card: s.finishedCard,
      current: s.current,
      view: s.view,
      introOpen: s.introOpen,
    })),
  );
  const floatingId = useVideoDock((d) => d.floating?.ep.id);
  const boxRef = useRef<HTMLDivElement>(null);
  const ringRef = useRef<SVGSVGElement>(null);
  const fgRef = useRef<SVGCircleElement>(null);
  const haloRef = useRef<SVGCircleElement>(null);
  const ckRef = useRef<SVGPathElement>(null);
  const noteRef = useRef<HTMLDivElement>(null);
  const weekNumRef = useRef<HTMLSpanElement>(null);

  const miniVisible = !!(current && !(view.kind === "episode" && view.id === current.id) && !(current.videoId && floatingId === current.id));

  useEffect(() => {
    if (!card || introOpen) return;
    const box = boxRef.current;
    const fg = fgRef.current;
    const halo = haloRef.current;
    const ck = ckRef.current;
    const ring = ringRef.current;
    const note = noteRef.current;
    const wn = weekNumRef.current;
    if (!box || !fg || !halo || !ck || !ring || !note || !wn) return;

    anim(box, [{ opacity: 0, transform: "translateY(12px) scale(.95)" }, { opacity: 1, transform: "none" }], {
      duration: 280,
      easing: SPRING,
    });
    fg.style.strokeDasharray = String(CIRC);
    if (reducedMotion()) {
      fg.style.strokeDashoffset = "0";
      ck.style.strokeDashoffset = "0";
      note.style.opacity = "1";
      wn.innerHTML = `<span>${card.count}</span>`;
    } else {
      wn.innerHTML = `<span>${card.prevCount}</span>`;
      anim(fg, [{ strokeDashoffset: CIRC * 0.28 }, { strokeDashoffset: 0 }], { duration: 600, delay: 220, easing: INOUT });
      anim(halo, [{ opacity: 0, transform: "scale(1)" }, { opacity: 0.6, transform: "scale(1)", offset: 0.1 }, { opacity: 0, transform: "scale(1.35)" }], {
        duration: 520,
        delay: 800,
      });
      anim(ring, [{ transform: "scale(1)" }, { transform: "scale(1.06)", offset: 0.4 }, { transform: "scale(1)" }], {
        duration: 360,
        delay: 800,
        easing: SPRING,
        fill: "none",
      });
      anim(ck, [{ strokeDashoffset: 30 }, { strokeDashoffset: 0 }], { duration: 260, delay: 880 });
      anim(note, [{ opacity: 0, transform: "translateY(4px)" }, { opacity: 1, transform: "none" }], { duration: 220, delay: 1050 });
    }

    const rollTimer =
      !reducedMotion() && card.count > card.prevCount
        ? window.setTimeout(() => rollNumber(wn, card.count), 1300)
        : undefined;

    const dismiss = () => {
      const a = anim(box, [{ opacity: 1, transform: "none" }, { opacity: 0, transform: "translateY(8px)" }], { duration: 200 });
      if (a) a.onfinish = () => useStore.setState({ finishedCard: null });
      else useStore.setState({ finishedCard: null });
    };
    const autoTimer = window.setTimeout(dismiss, 4500);

    return () => {
      if (rollTimer) window.clearTimeout(rollTimer);
      window.clearTimeout(autoTimer);
    };
  }, [card?.nonce, introOpen]);

  if (!card || introOpen) return null;

  return (
    <div
      ref={boxRef}
      className={`float-card ep-done-card${miniVisible ? " above-mini" : ""}`}
      role="status"
      onClick={() => useStore.setState({ finishedCard: null })}
      title={t("点击关闭")}
    >
      <svg ref={ringRef} className="ep-done-ring" viewBox="0 0 64 64" aria-hidden="true">
        <circle ref={haloRef} className="halo" cx="32" cy="32" r={R} />
        <circle className="bg" cx="32" cy="32" r={R} />
        <circle ref={fgRef} className="fg" cx="32" cy="32" r={R} />
        <path ref={ckRef} className="ck" d="M22 33l7 7 13-15" />
      </svg>
      <div ref={noteRef} className="ep-done-note">
        {t("听完了")} ·{" "}
        {(() => {
          const parts = t("本周第 {n} 集", { n: "\u0000" }).split("\u0000");
          return (
            <>
              {parts[0]}
              <span className="roll" ref={weekNumRef}>
                <span>{card.prevCount}</span>
              </span>
              {parts[1]}
            </>
          );
        })()}
      </div>
      <div className="ep-done-sub">{card.title}</div>
    </div>
  );
}
