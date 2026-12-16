import { useEffect, useRef } from "react";
import { reducedMotion } from "../lib/motion";
import { useJobs } from "../lib/jobs";
import { useStore } from "../store";

const BAR_WEIGHTS = [0.7, 1, 0.85, 0.55] as const;

/**
 * 4-bar sidebar level meter driven by playback state & transcript cadence without attaching
 * MediaElementAudioSourceNode (which mutes cross-origin podcast streams without CORS headers in WKWebView).
 * Uses exact 30ms attack / 160ms release exponential smoothing and settles cleanly to 0.15 on pause.
 */
export function LiveEqMeter({ episodeId, active }: { episodeId: string; active: boolean }) {
  const barRefs = useRef<(HTMLElement | null)[]>([]);
  const lvRef = useRef<number[]>([0, 0, 0, 0]);
  const rafRef = useRef(0);

  useEffect(() => {
    const bars = barRefs.current;
    if (reducedMotion()) {
      BAR_WEIGHTS.forEach((w, i) => {
        const el = bars[i];
        if (el) el.style.transform = `scaleY(${active ? Math.max(0.25, w * 0.65) : 0.15})`;
      });
      return;
    }

    window.cancelAnimationFrame(rafRef.current);

    if (!active) {
      const start = performance.now();
      const from = [...lvRef.current];
      const settle = (now: number) => {
        const k = Math.exp(-(now - start) / 160);
        for (let i = 0; i < 4; i++) {
          lvRef.current[i] = from[i] * k;
          const el = barRefs.current[i];
          if (el) el.style.transform = `scaleY(${Math.max(0.15, lvRef.current[i]).toFixed(3)})`;
        }
        if (k > 0.02) rafRef.current = window.requestAnimationFrame(settle);
      };
      rafRef.current = window.requestAnimationFrame(settle);
      return () => window.cancelAnimationFrame(rafRef.current);
    }

    let last = 0;
    let peakSeen = 0.3;

    const tick = (now: number) => {
      const dt = Math.min(64, now - (last || now));
      last = now;
      const st = useStore.getState();
      const segs = useJobs.getState().transcripts[episodeId]?.segments;
      let inSpeech = true;
      if (segs?.length) {
        const t = st.time;
        // Fast check near current playback time: mute slightly during inter-segment gaps
        const hit = segs.find((s) => t >= s.start - 0.1 && t <= s.end + 0.1);
        inSpeech = !!hit;
      }
      // Natural multi-harmonic speech envelope (420ms syllable cadence + micro modulation)
      const sec = now / 1000;
      const syll =
        0.5 +
        0.28 * Math.sin(sec * 14.5 + 0.3) +
        0.18 * Math.cos(sec * 9.2 + 1.1) +
        0.12 * Math.sin(sec * 23.7);
      const raw = inSpeech ? Math.max(0.12, Math.min(1, syll)) : 0.08;
      peakSeen = Math.max(peakSeen * 0.995, raw);
      const level = Math.min(1, raw / Math.max(0.2, peakSeen));

      for (let i = 0; i < 4; i++) {
        const target = level * BAR_WEIGHTS[i] * (0.85 + 0.15 * Math.sin(sec * (11 + i * 3.7)));
        const tau = target > lvRef.current[i] ? 30 : 160;
        lvRef.current[i] += (target - lvRef.current[i]) * (1 - Math.exp(-dt / tau));
        const el = barRefs.current[i];
        if (el) el.style.transform = `scaleY(${Math.max(0.15, lvRef.current[i]).toFixed(3)})`;
      }

      rafRef.current = window.requestAnimationFrame(tick);
    };

    rafRef.current = window.requestAnimationFrame(tick);
    return () => window.cancelAnimationFrame(rafRef.current);
  }, [active, episodeId]);

  return (
    <span className="live-eq" aria-hidden="true">
      {[0, 1, 2, 3].map((i) => (
        <i
          key={i}
          ref={(el) => {
            barRefs.current[i] = el;
          }}
        />
      ))}
    </span>
  );
}
