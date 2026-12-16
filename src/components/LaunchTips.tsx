import { useEffect, useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { t } from "../lib/i18n";
import { pickStartupTip, runTipAction, STARTUP_TIPS, type StartupTipDef } from "../lib/launchTips";
import { anim, reducedMotion, SPRING } from "../lib/motion";
import { useStore } from "../store";
import { useVideoDock } from "./VideoDock";
import lexCover from "../assets/intro/lex.jpg";
import "./intro/launchTips.css";

function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c] ?? c));
}

function playDemo(el: HTMLElement, id: StartupTipDef["id"]): () => void {
  const timers: number[] = [];
  const after = (fn: () => void, ms: number) => {
    timers.push(window.setTimeout(fn, reducedMotion() ? 0 : ms));
  };
  const $ = <T extends Element = HTMLElement>(s: string) => el.querySelector<T>(s);

  if (id === "searchSubscribe") {
    el.innerHTML = `<div class="ltip-search">⌕ <span class="ltip-tx">Lex Fridman</span></div><div class="ltip-res"><span class="ltip-cv" style="background-image:url('${lexCover}')"></span><span class="ltip-nm">Lex Fridman Podcast</span><span class="ltip-go">${esc(t("订阅"))}</span></div>`;
    anim($(".ltip-tx"), [{ clipPath: "inset(0 100% 0 0)" }, { clipPath: "inset(0 0% 0 0)" }], { duration: 500, easing: "steps(11, end)" });
    anim($(".ltip-res"), [{ opacity: 0, transform: "translateY(-4px)" }, { opacity: 1, transform: "none" }], { duration: 220, delay: 600 });
    anim($(".ltip-search"), [{ transform: "translateY(0)" }, { transform: "translateY(-13px)" }], { duration: 220, delay: 600, fill: "forwards" });
    after(() => {
      const go = $(".ltip-go");
      if (!go) return;
      go.textContent = `✓ ${t("已订阅")}`;
      go.style.background = "var(--accent)";
      go.style.color = "#fff";
      anim(go, [{ transform: "scale(.85)" }, { transform: "none" }], { duration: 240, easing: SPRING, fill: "none" });
    }, 1100);
  } else if (id === "bilingualSub") {
    // i18n-ignore-next-line: sample English subtitle
    el.innerHTML = `<div class="ltip-cap"><div class="ltip-en"><span class="ltip-ts">12:40</span>The real skill is learning how to learn.</div><div class="ltip-zh">${esc(t("真正的本事，是学会怎么学习。"))}</div></div>`;
    anim($(".ltip-en"), [{ opacity: 0, transform: "translateY(4px)" }, { opacity: 1, transform: "none" }], { duration: 260 });
    anim($(".ltip-zh"), [{ opacity: 0, transform: "translateY(4px)", filter: "blur(3px)" }, { opacity: 1, transform: "none", filter: "blur(0)" }], { duration: 360, delay: 550 });
  } else if (id === "aiQa") {
    el.innerHTML = `<div class="ltip-qa"><div class="ltip-q">${esc(t("最反直觉的观点？"))}</div><div class="ltip-a">${esc(t("好奇心会复利"))} <span class="ltip-chip">▶ 71:02</span></div></div>`;
    anim($(".ltip-q"), [{ opacity: 0, transform: "translateY(4px)" }, { opacity: 1, transform: "none" }], { duration: 240 });
    anim($(".ltip-a"), [{ opacity: 0, transform: "translateY(4px)" }, { opacity: 1, transform: "none" }], { duration: 260, delay: 500 });
    anim($(".ltip-chip"), [{ boxShadow: "0 0 0 0 color-mix(in srgb, var(--accent) 60%, transparent)" }, { boxShadow: "0 0 0 6px transparent" }], { duration: 500, delay: 1000, fill: "none" });
  } else if (id === "saveWord") {
    // i18n-ignore-next-line: sample English subtitle sentence
    el.innerHTML = `<div class="ltip-word">Fame is <span class="ltip-w">ephemeral</span>.</div><span class="ltip-plus">+1</span><span class="ltip-book">${esc(t("生词本"))} <b>12</b></span>`;
    const w = $(".ltip-w");
    const plus = $(".ltip-plus");
    const bk = $(".ltip-book b");
    if (w && plus && bk) {
      const er = el.getBoundingClientRect();
      const wr = w.getBoundingClientRect();
      const br = bk.getBoundingClientRect();
      const x0 = wr.left - er.left + wr.width / 2 - 8;
      const y0 = wr.top - er.top - 6;
      const x1 = br.left - er.left;
      const y1 = br.top - er.top;
      anim(w, [{ background: "transparent" }, { background: "var(--mark)" }], { duration: 200, delay: 200 });
      anim(
        plus,
        [
          { opacity: 0, transform: `translate(${x0}px, ${y0}px)` },
          { opacity: 1, transform: `translate(${x0}px, ${y0 - 8}px)`, offset: 0.25 },
          { opacity: 0, transform: `translate(${x1}px, ${y1}px) scale(.6)` },
        ],
        { duration: 650, delay: 500, easing: "cubic-bezier(.45,0,.25,1)" },
      );
      after(() => {
        bk.textContent = "13";
        anim(bk, [{ transform: "scale(1.3)" }, { transform: "none" }], { duration: 260, easing: SPRING, fill: "none" });
      }, 1150);
    }
  } else if (id === "exportClip") {
    el.innerHTML = `<div class="ltip-clip" style="background-image:url('${lexCover}')"><i></i><i></i></div><span class="ltip-ok">✓ ${esc(t("已导出"))}</span>`;
    anim($(".ltip-clip"), [{ width: "80px", height: "45px" }, { width: "32px", height: "57px" }], { duration: 380, delay: 450, easing: SPRING });
    anim($(".ltip-ok"), [{ opacity: 0, transform: "translateY(4px)" }, { opacity: 1, transform: "none" }], { duration: 240, delay: 950 });
  }

  return () => timers.forEach((id) => window.clearTimeout(id));
}

/** Non-blocking rotating feature tip shown 400ms after launch UI settles. Never alters page layout. */
export function LaunchTips({ yieldToOther }: { yieldToOther?: boolean }) {
  const { ready, introOpen, settings, current, view, saveSettings } = useStore(
    useShallow((s) => ({
      ready: s.ready,
      introOpen: s.introOpen,
      settings: s.settings,
      current: s.current,
      view: s.view,
      saveSettings: s.saveSettings,
    })),
  );
  const floatingId = useVideoDock((d) => d.floating?.ep.id);
  const [tip, setTip] = useState<StartupTipDef | null>(null);
  const pickedForLaunch = useRef(false);
  const cardRef = useRef<HTMLDivElement>(null);
  const demoRef = useRef<HTMLDivElement>(null);
  const lifeRef = useRef<HTMLElement>(null);
  const lifeAnimRef = useRef<Animation | null>(null);
  const hideTimerRef = useRef<number | undefined>(undefined);
  const closingRef = useRef(false);

  const miniVisible = !!(current && !(view.kind === "episode" && view.id === current.id) && !(current.videoId && floatingId === current.id));

  useEffect(() => {
    if (!ready || introOpen || yieldToOther || pickedForLaunch.current) return;
    pickedForLaunch.current = true;
    const picked = pickStartupTip(settings);
    if (!picked) return;
    const prev = settings.launchTips ?? { index: 0, used: [], dismissed: 0 };
    void saveSettings({ launchTips: { ...prev, index: picked.nextIndex } }, true);
    const delayTimer = window.setTimeout(() => {
      setTip(picked.tip);
    }, 400);
    return () => window.clearTimeout(delayTimer);
  }, [ready, introOpen, yieldToOther, settings, saveSettings]);

  const dismissCard = (countAsDismiss: boolean) => {
    if (closingRef.current) return;
    closingRef.current = true;
    window.clearTimeout(hideTimerRef.current);
    if (countAsDismiss) {
      const cur = useStore.getState();
      const prev = cur.settings.launchTips ?? { index: 0, used: [], dismissed: 0 };
      void cur.saveSettings({ launchTips: { ...prev, dismissed: (prev.dismissed ?? 0) + 1 } });
    }
    const card = cardRef.current;
    const a = anim(card, [{ opacity: 1, transform: "none" }, { opacity: 0, transform: "translateY(8px)" }], { duration: 200 });
    if (a) a.onfinish = () => setTip(null);
    else setTip(null);
  };

  useEffect(() => {
    if (!tip) return;
    closingRef.current = false;
    anim(cardRef.current, [{ opacity: 0, transform: "translateY(12px) scale(.97)" }, { opacity: 1, transform: "none" }], {
      duration: 320,
      easing: SPRING,
    });
    const cleanDemo = demoRef.current ? playDemo(demoRef.current, tip.id) : () => {};
    if (lifeRef.current && !reducedMotion()) {
      lifeAnimRef.current = lifeRef.current.animate([{ transform: "scaleX(1)" }, { transform: "scaleX(0)" }], {
        duration: 8000,
        delay: 320,
        fill: "forwards",
        easing: "linear",
      });
    }
    hideTimerRef.current = window.setTimeout(() => dismissCard(false), 8320);
    return () => {
      cleanDemo();
      lifeAnimRef.current?.cancel();
      window.clearTimeout(hideTimerRef.current);
    };
  }, [tip]);

  if (!tip || introOpen) return null;

  const pauseLife = () => {
    lifeAnimRef.current?.pause();
    window.clearTimeout(hideTimerRef.current);
  };
  const resumeLife = () => {
    const a = lifeAnimRef.current;
    if (a && a.playState === "paused") {
      a.play();
      const rem = 8000 - Number(a.currentTime ?? 0);
      hideTimerRef.current = window.setTimeout(() => dismissCard(false), Math.max(800, rem));
    }
  };

  return (
    <div
      ref={cardRef}
      className={`ltip-card${miniVisible ? " above-mini" : ""}`}
      role="status"
      onMouseEnter={pauseLife}
      onMouseLeave={resumeLife}
    >
      <div className="ltip-k">
        <span>{t("小技巧 · {n}/{total}", { n: tip.order, total: STARTUP_TIPS.length })}</span>
        <button type="button" className="ltip-x" title={t("知道了")} aria-label={t("关闭")} onClick={() => dismissCard(true)}>
          ✕
        </button>
      </div>
      <div className="ltip-t">{t(tip.title)}</div>
      <div className="ltip-s">{t(tip.body)}</div>
      <div className="ltip-demo" ref={demoRef} />
      <div className="ltip-row">
        <button
          type="button"
          className="btn sm primary"
          onClick={() => {
            dismissCard(false);
            void runTipAction(tip.id);
          }}
        >
          {t("试试看")}
        </button>
        <button type="button" className="btn sm" onClick={() => dismissCard(true)}>
          {t("知道了")}
        </button>
      </div>
      <i className="ltip-life" ref={lifeRef} />
    </div>
  );
}
