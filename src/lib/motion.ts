/** Shared motion primitives honoring `prefers-reduced-motion`. */

export const OUT = "cubic-bezier(.22, 1, .36, 1)";
export const SPRING = "cubic-bezier(.34, 1.56, .64, 1)";
export const INOUT = "cubic-bezier(.65, 0, .35, 1)";

const rmQuery = typeof window !== "undefined" ? window.matchMedia("(prefers-reduced-motion: reduce)") : null;

export function reducedMotion(): boolean {
  return !!rmQuery?.matches;
}

/** Unified WAAPI wrapper: collapses duration/delay to 0ms under reduced-motion so elements land cleanly on their final frame. */
export function anim(
  el: Element | null | undefined,
  frames: Keyframe[] | PropertyIndexedKeyframes,
  opts: KeyframeAnimationOptions = {},
): Animation | null {
  if (!el || typeof el.animate !== "function") return null;
  const o: KeyframeAnimationOptions = reducedMotion() ? { ...opts, duration: 0, delay: 0 } : opts;
  return el.animate(frames, { fill: "both", easing: OUT, ...o });
}

/** Rolling number flip: pushes old digit out the top while scrolling the new value up from below. */
export function rollNumber(box: HTMLElement | null | undefined, to: string | number): void {
  if (!box) return;
  const old = box.lastElementChild as HTMLElement | null;
  const next = document.createElement("span");
  next.textContent = String(to);
  box.appendChild(next);
  if (reducedMotion() || !old) {
    old?.remove();
    return;
  }
  const h = box.getBoundingClientRect().height || 18;
  const a = anim(old, [{ transform: "translateY(0)" }, { transform: `translateY(-${h}px)` }], { duration: 260 });
  anim(next, [{ transform: "translateY(0)" }, { transform: `translateY(-${h}px)` }], { duration: 260 });
  if (a) {
    a.onfinish = () => {
      old.remove();
      next.getAnimations().forEach((x) => x.cancel());
    };
  } else {
    old.remove();
  }
}

/** Positive favorite feedback: squash-pop on icon, ring wave, and 8 radial sparks (never runs on un-favorite). */
export function burstFavorite(btn: HTMLElement | null | undefined): void {
  if (!btn) return;
  const svg = btn.querySelector("svg");
  if (svg) {
    anim(
      svg,
      [
        { transform: "scale(1)" },
        { transform: "scale(.82, .9)", offset: 0.25 },
        { transform: "scale(1.18)", offset: 0.6 },
        { transform: "scale(1)" },
      ],
      { duration: 360, easing: "ease-out", fill: "none" },
    );
  }
  if (reducedMotion()) return;
  const wave = document.createElement("span");
  wave.className = "fav-ringwave";
  btn.appendChild(wave);
  const wAnim = anim(wave, [{ opacity: 0.7, transform: "scale(.4)" }, { opacity: 0, transform: "scale(1.5)" }], {
    duration: 420,
    delay: 60,
  });
  if (wAnim) wAnim.onfinish = () => wave.remove();
  else wave.remove();

  for (let i = 0; i < 8; i++) {
    const dot = document.createElement("span");
    dot.className = "fav-burst";
    if (i % 2) dot.classList.add("alt");
    btn.appendChild(dot);
    const ang = (i / 8) * Math.PI * 2 - Math.PI / 2 + (i % 2) * 0.2;
    const r = i % 2 ? 17 : 23;
    const sz = i % 2 ? 0.7 : 1;
    const dAnim = anim(
      dot,
      [
        { opacity: 0, transform: "translate(0,0) scale(0)" },
        { opacity: 1, transform: `translate(${Math.cos(ang) * r * 0.6}px, ${Math.sin(ang) * r * 0.6}px) scale(${sz})`, offset: 0.35 },
        { opacity: 0, transform: `translate(${Math.cos(ang) * r}px, ${Math.sin(ang) * r}px) scale(0)` },
      ],
      { duration: 520, delay: 90 },
    );
    if (dAnim) dAnim.onfinish = () => dot.remove();
    else dot.remove();
  }
}

/** Bezier arc flight when saving a word from subtitles to the sidebar wordbook badge. */
export function flyWordToNav(fromEl: HTMLElement | null | undefined, text: string): void {
  if (!fromEl || reducedMotion()) return;
  const target =
    document.querySelector<HTMLElement>('[data-nav="words"] .nav-badge') ??
    document.querySelector<HTMLElement>('[data-nav="words"]');
  if (!target) return;
  const from = fromEl.getBoundingClientRect();
  const to = target.getBoundingClientRect();
  if (!from.width || !to.width) return;

  const flyer = document.createElement("span");
  flyer.className = "flyer-word";
  flyer.textContent = text;
  flyer.style.left = `${from.left}px`;
  flyer.style.top = `${from.top}px`;
  document.body.appendChild(flyer);

  const dx = to.left + to.width / 2 - (from.left + from.width / 2);
  const dy = to.top + to.height / 2 - (from.top + from.height / 2);
  const cx = dx * 0.35;
  const cy = Math.min(0, dy) - 46;
  const steps = 14;
  const frames: Keyframe[] = [];
  for (let k = 0; k <= steps; k++) {
    const t = k / steps;
    const x = 2 * (1 - t) * t * cx + t * t * dx;
    const y = 2 * (1 - t) * t * cy + t * t * dy;
    frames.push({
      transform: `translate(${x}px, ${y}px) scale(${1 - 0.72 * t}) rotate(${-8 * Math.sin(t * Math.PI)}deg)`,
      opacity: t > 0.85 ? (1 - t) / 0.15 : 1,
    });
  }
  const a = anim(flyer, frames, { duration: 420, easing: "cubic-bezier(.45,0,.25,1)" });
  const finish = () => {
    flyer.remove();
    anim(
      target,
      [{ transform: "scale(1)" }, { transform: "scale(1.25)", offset: 0.4 }, { transform: "scale(1)" }],
      { duration: 320, easing: SPRING, fill: "none" },
    );
  };
  if (a) a.onfinish = finish;
  else finish();
}
