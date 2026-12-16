import { useEffect, useMemo, useRef, useState } from "react";
import { t, tk } from "../../lib/i18n";
import { INTRO_BEAT_MS, IntroAudio, type IntroSceneAudioSpec } from "../../lib/introAudio";
import { anim, INOUT, OUT, reducedMotion, SPRING } from "../../lib/motion";
import { useStore } from "../../store";
import logoUrl from "../../assets/logo-no-shadow.png";
import lexCover from "../../assets/intro/lex.jpg";
import zhangCover from "../../assets/intro/zhang.jpg";
import nexttokenCover from "../../assets/intro/nexttoken.png";
import allinCover from "../../assets/intro/allin.jpg";
import cover42 from "../../assets/intro/42.jpg";
import dwarkeshCover from "../../assets/intro/dwarkesh.jpg";
import latentCover from "../../assets/intro/latent.jpg";
import acquiredCover from "../../assets/intro/acquired.jpg";
import { getIntroQrSvg, introInviteText, saveIntroShareCard } from "./introShare";
import "./intro.css";

const b = (beats: number) => beats * INTRO_BEAT_MS;
const AUTO_MS = 3000;

interface ShowMeta {
  key: string;
  name: string;
  deep: boolean;
  news: number;
  fallback: string;
}

const TRAILER_SHOWS: ShowMeta[] = [
  { key: "lex", name: "Lex Fridman", deep: true, news: 3, fallback: "tr-cv1" },
  { key: "zhang", name: "张小珺｜商业访谈录", deep: true, news: 1, fallback: "tr-cv6" }, // i18n-ignore: proper show name
  { key: "nexttoken", name: "Next Token｜词元之外", deep: true, news: 2, fallback: "tr-cv3" }, // i18n-ignore: proper show name
  { key: "allin", name: "All-In", deep: true, news: 0, fallback: "tr-cv4" },
  { key: "42", name: "42章经", deep: true, news: 0, fallback: "tr-cv5" }, // i18n-ignore: proper show name
  { key: "dwarkesh", name: "Dwarkesh", deep: false, news: 0, fallback: "tr-cv2" },
  { key: "latent-space", name: "Latent Space", deep: true, news: 0, fallback: "tr-cv5" },
  { key: "acquired", name: "Acquired", deep: true, news: 0, fallback: "tr-cv1" },
];

const SHOW_COVER: Record<string, string> = {
  lex: lexCover,
  zhang: zhangCover,
  nexttoken: nexttokenCover,
  allin: allinCover,
  "42": cover42,
  dwarkesh: dwarkeshCover,
  "latent-space": latentCover,
  acquired: acquiredCover,
};

function covStyle(key: string): string {
  const url = SHOW_COVER[key];
  return url ? `background-image:url('${url}')` : "";
}

function showFallbackClass(key: string): string {
  return TRAILER_SHOWS.find((s) => s.key === key)?.fallback ?? "tr-cv1";
}

function escHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c] ?? c));
}

function splitChars(s: string): string {
  return [...s].map((c) => `<span class="tr-ch">${c === " " ? "&nbsp;" : escHtml(c)}</span>`).join("");
}

/** Deterministic speech-like waveform heights (0..1) with natural word clusters and pauses. */
function speechWave(n: number, seed: number): number[] {
  let x = seed;
  const rnd = () => ((x = (x * 9301 + 49297) % 233280) / 233280);
  const out: number[] = [];
  let i = 0;
  while (i < n) {
    const words = 3 + Math.floor(rnd() * 4);
    for (let w = 0; w < words && i < n; w++) {
      const len = 3 + Math.floor(rnd() * 6);
      const amp = 0.35 + rnd() * 0.65;
      for (let k = 0; k < len && i < n; k++, i++) {
        const u = (k + 0.5) / len;
        const body = Math.pow(Math.sin(Math.PI * u), 0.7);
        out.push(Math.min(1, 0.06 + amp * body * (0.65 + rnd() * 0.45)));
      }
      const gap = rnd() < 0.7 ? 1 : 2;
      for (let k = 0; k < gap && i < n; k++, i++) out.push(0.04 + rnd() * 0.05);
    }
    const pause = 2 + Math.floor(rnd() * 3);
    for (let k = 0; k < pause && i < n; k++, i++) out.push(0.02 + rnd() * 0.03);
  }
  return out;
}

const WALL_LINES: [string, string][] = [
  ["So the thing about scaling laws is that nobody really expected them to hold this long", tk("关于规模定律，没人想到它能撑这么久")], // i18n-ignore
  ["and I think the honest answer is we're still figuring out what the right abstraction is", tk("坦白说，我们还在找对的抽象层")], // i18n-ignore
  ["you have to understand the incentive structure before you can predict anything", tk("想预测任何事，先得看懂激励结构")], // i18n-ignore
  ["the second-order effects are where most of the value actually ends up", tk("真正的价值大多落在二阶效应里")], // i18n-ignore
  ["which is kind of counterintuitive if you come from a traditional software background", tk("如果你做传统软件，这有点反直觉")], // i18n-ignore
  ["I remember the first time we shipped it, nobody on the team believed it would work", tk("第一次上线时，团队里没人相信它能成")], // i18n-ignore
  ["there's this tension between moving fast and actually understanding what you built", tk("跑得快和真正搞懂之间，一直有张力")], // i18n-ignore
  ["most people quit right before it gets interesting, that's the pattern I keep seeing", tk("大多数人恰好在变有趣之前放弃了")], // i18n-ignore
  ["the bottleneck was never compute, it was taste, it was knowing what to build", tk("瓶颈从来不是算力，是品味")], // i18n-ignore
  ["if you zoom out over ten years the curve looks completely different", tk("把时间拉到十年，曲线完全不一样")], // i18n-ignore
  ["curiosity compounds, just like money, and almost nobody talks about that", tk("好奇心和钱一样，会复利")], // i18n-ignore
  ["the real skill is learning how to learn, everything else follows from that", tk("真正的本事，是学会怎么学习")], // i18n-ignore
  ["we spent two years on something that turned out to be the wrong question", tk("我们花了两年，结果问错了问题")], // i18n-ignore
  ["and that's when it clicked for me, the product is the conversation itself", tk("那一刻我明白了，产品就是对话本身")], // i18n-ignore
  ["you don't need permission to start, you need a reason to keep going", tk("开始不需要许可，坚持需要理由")], // i18n-ignore
  ["the best tools disappear into the work, you stop noticing them", tk("最好的工具，会消失在工作里")], // i18n-ignore
];

const VOL_ON_SVG =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M11 4.7 6.6 8.3H4a1 1 0 0 0-1 1v5.4a1 1 0 0 0 1 1h2.6l4.4 3.6a.6.6 0 0 0 1-.5V5.2a.6.6 0 0 0-1-.5z"/><path d="M15.5 8.5a5 5 0 0 1 0 7"/><path d="M18.4 5.6a9 9 0 0 1 0 12.8"/></svg>';
const VOL_OFF_SVG =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M11 4.7 6.6 8.3H4a1 1 0 0 0-1 1v5.4a1 1 0 0 0 1 1h2.6l4.4 3.6a.6.6 0 0 0 1-.5V5.2a.6.6 0 0 0-1-.5z"/><path d="m16 9.5 5 5"/><path d="m21 9.5-5 5"/></svg>';

type Trackable = { cancel: () => void; pause?: () => void };

interface SceneDef extends IntroSceneAudioSpec {
  root?: boolean;
  pay?: number;
  copy?: [string, string, string];
  isReveal?: boolean;
  build: (el: HTMLElement) => void;
}

export function IntroTrailer() {
  const closeIntro = useStore((s) => s.closeIntro);
  const stageRef = useRef<HTMLDivElement>(null);
  const glowRef = useRef<HTMLDivElement>(null);
  const pulseRef = useRef<HTMLDivElement>(null);
  const flashRef = useRef<HTMLDivElement>(null);
  const barRef = useRef<HTMLDivElement>(null);
  const countRef = useRef<HTMLSpanElement>(null);
  const [soundOn, setSoundOn] = useState(true);
  const [sceneIdx, setSceneIdx] = useState(-1);

  const audio = useMemo(() => new IntroAudio(), []);

  useEffect(() => {
    const stage = stageRef.current;
    const glow = glowRef.current;
    const pulse = pulseRef.current;
    const flashEl = flashRef.current;
    const bar = barRef.current;
    const countEl = countRef.current;
    if (!stage || !glow || !pulse || !flashEl || !bar || !countEl) return;

    let disposed = false;
    let currentScene = -1;
    let sceneTimer = 0;
    let autoTimer = 0;
    let activeAnims: Trackable[] = [];
    let qrSvgPromise: Promise<string> | null = getIntroQrSvg();
    Object.values(SHOW_COVER).forEach((src) => {
      if (!src) return;
      const img = new Image();
      img.src = src;
    });

    const $ = <T extends Element = HTMLElement>(sel: string, root: ParentNode = stage) => root.querySelector<T>(sel);
    const $$ = <T extends Element = HTMLElement>(sel: string, root: ParentNode = stage) => [...root.querySelectorAll<T>(sel)];

    const track = (a: Trackable | null): Trackable | null => {
      if (a) activeAnims.push(a);
      return a;
    };
    const A = (el: Element | null | undefined, frames: Keyframe[] | PropertyIndexedKeyframes, opts?: KeyframeAnimationOptions) =>
      track(anim(el, frames, opts));
    const T = (fn: () => void, ms: number) => {
      const id = window.setTimeout(() => {
        if (!disposed) fn();
      }, reducedMotion() ? 0 : ms);
      return track({ cancel: () => window.clearTimeout(id) });
    };
    const bump = (el: HTMLElement | null, val: string | number, s = 1.18) => {
      if (!el) return;
      el.textContent = String(val);
      anim(el, [{ transform: `scale(${s})` }, { transform: "scale(1)" }], { duration: 300, easing: SPRING, fill: "none" });
    };
    const shake = (el: Element | null, at: number, px = 5) =>
      A(
        el,
        [
          { translate: "0 0" },
          { translate: `${-px}px ${px * 0.6}px` },
          { translate: `${px * 0.8}px ${-px * 0.4}px` },
          { translate: `${-px * 0.4}px 0` },
          { translate: "0 0" },
        ],
        { duration: 260, delay: at, fill: "none", easing: "linear" },
      );
    const flash = (at: number, peak = 0.7) =>
      A(flashEl, [{ opacity: peak }, { opacity: 0 }], { duration: 260, delay: at, fill: "none", easing: "ease-out" });

    const wallHTML = () =>
      `<div class="tr-hook-wall">${[...WALL_LINES, ...WALL_LINES]
        .map(([en, zh]) => `<div class="tr-hl">${escHtml(en)}<span class="tr-hz">${escHtml(t(zh))}</span></div>`)
        .join("")}</div>`;

    const sHook = (s: HTMLElement) => {
      s.innerHTML =
        wallHTML() +
        `<div class="tr-hook-veil"></div><div class="tr-hook-q"><div class="tr-q1">${escHtml(t("一期 3 小时的英文播客"))}</div><div class="tr-q2">${splitChars(t("你能听懂多少？"))}</div></div>`;
      const wall = $(".tr-hook-wall", s);
      A(wall, [{ transform: "translateY(0)", opacity: 0 }, { opacity: 1, offset: 0.15 }, { transform: "translateY(-160px)", opacity: 1 }], {
        duration: b(3.25),
        easing: "linear",
      });
      A($(".tr-q1", s), [{ opacity: 0, transform: "translateY(6px)" }, { opacity: 1, transform: "none" }], { duration: 400, delay: b(0.25) });
      $$(".tr-q2 .tr-ch", s).forEach((c, k) =>
        A(c, [{ opacity: 0, transform: "scale(1.6)", filter: "blur(6px)" }, { opacity: 1, transform: "none", filter: "blur(0)" }], {
          duration: 220,
          delay: b(1) + k * 70,
          easing: OUT,
        }),
      );
      A(
        $(".tr-q2", s),
        [
          { textShadow: "none", translate: "0 0" },
          { textShadow: "-4px 0 rgba(255,40,80,.85), 4px 0 rgba(40,220,255,.85)", translate: "3px -1px", offset: 0.2 },
          { textShadow: "3px 0 rgba(255,40,80,.85), -3px 0 rgba(40,220,255,.85)", translate: "-4px 1px", offset: 0.5 },
          { textShadow: "-2px 0 rgba(255,40,80,.6), 2px 0 rgba(40,220,255,.6)", translate: "2px 0", offset: 0.8 },
          { textShadow: "none", translate: "0 0" },
        ],
        { duration: 260, delay: b(2.75), easing: "steps(5, end)", fill: "none" },
      );
      shake(wall, b(2.75), 4);
      A(s, [{ filter: "brightness(1)", transform: "scale(1)" }, { filter: "brightness(.45) saturate(0)", transform: "scale(.985)" }], {
        duration: 260,
        delay: b(3),
        easing: "steps(3, end)",
      });
    };

    const sReveal = (s: HTMLElement) => {
      const subText = t("把全世界的好播客，变成{em}的中文", { em: "__EM__" }).split("__EM__");
      const subHtml =
        subText.length === 2
          ? `${escHtml(subText[0])}<b>${escHtml(t("听得懂"))}</b>${escHtml(subText[1])}`
          : escHtml(t("把全世界的好播客，变成听得懂的中文"));
      s.innerHTML =
        wallHTML() +
        `<div class="tr-rv-veil"></div><div class="tr-shock"></div>
        <div class="tr-rv-logo"><div class="tr-lg-wrap">${Array.from({ length: 10 }, (_, k) => `<i class="tr-petal" style="--r:${k * 36}deg"></i>`).join("")}<img class="tr-lg-img" src="${logoUrl}" alt="SubCast"></div><div class="tr-wm">SubCast<span class="tr-scan"></span></div><div class="tr-rv-sub">${subHtml}</div></div>`;
      flash(0, 0.9);
      const wall = $(".tr-hook-wall", s);
      const rows = $$(".tr-hl", wall ?? s);
      const mid = rows.length / 4;
      A(wall, [{ transform: "translateY(-160px) scale(1.04)", color: "rgba(243,241,236,.6)" }, { transform: "translateY(-200px) scale(1)", color: "rgba(243,241,236,.35)" }], {
        duration: b(4),
        easing: OUT,
      });
      rows.forEach((r, k) => {
        const z = $(".tr-hz", r);
        A(z, [{ opacity: 0, height: "0px" }, { opacity: 1, height: "20px" }], {
          duration: 260,
          delay: Math.abs(k - mid) * 14,
          easing: OUT,
        });
      });
      A($(".tr-rv-veil", s), [{ opacity: 0 }, { opacity: 1 }], { duration: 400, delay: b(0.8) });
      const lg = $(".tr-lg-img", s);
      const wrap = $(".tr-lg-wrap", s);
      $$<HTMLElement>(".tr-petal", s).forEach((pt, k) =>
        A(
          pt,
          [
            { opacity: 0, transform: `rotate(${k * 36}deg) translateY(0) scaleY(.3)` },
            { opacity: 0.95, transform: `rotate(${k * 36}deg) translateY(-34px) scaleY(1)`, offset: 0.45 },
            { opacity: 0, transform: `rotate(${k * 36 + 40}deg) translateY(-70px) scaleY(.6)` },
          ],
          { duration: 700, delay: b(0.8) + k * 18, easing: OUT },
        ),
      );
      A(
        lg,
        [
          { opacity: 0, transform: "rotate(-140deg) scale(.2)", filter: "blur(8px)" },
          { opacity: 1, transform: "rotate(10deg) scale(1.12)", filter: "blur(0)", offset: 0.7 },
          { opacity: 1, transform: "rotate(0) scale(1)" },
        ],
        { duration: 760, delay: b(0.85), easing: OUT },
      );
      A(
        wrap,
        [
          { filter: "drop-shadow(0 0 0 rgba(255,122,69,0))" },
          { filter: "drop-shadow(0 0 28px rgba(255,122,69,.75))", offset: 0.4 },
          { filter: "drop-shadow(0 0 10px rgba(255,122,69,.25))" },
        ],
        { duration: 1200, delay: b(1.2) },
      );
      const wm = $(".tr-wm", s);
      const scan = $(".tr-scan", s);
      A(
        wm,
        [
          { clipPath: "inset(0 100% 0 0)", transform: "scale(1.04)" },
          { clipPath: "inset(0 0% 0 0)", transform: "scale(1.04)", offset: 0.8 },
          { clipPath: "inset(0 0% 0 0)", transform: "scale(1)" },
        ],
        { duration: b(0.9), delay: b(1.5), easing: "cubic-bezier(.6,0,.2,1)" },
      );
      A(
        scan,
        [
          { left: "0%", opacity: 0 },
          { opacity: 1, offset: 0.1 },
          { left: "100%", opacity: 1, offset: 0.85 },
          { left: "100%", opacity: 0 },
        ],
        { duration: b(0.8), delay: b(1.5), easing: "cubic-bezier(.6,0,.2,1)" },
      );
      A($(".tr-shock", s), [{ opacity: 0.8, transform: "scale(.3)", borderWidth: "5px" }, { opacity: 0, transform: "scale(4.5)", borderWidth: "1px" }], {
        duration: 800,
        delay: b(0.95),
        easing: OUT,
      });
      flash(b(0.95), 0.25);
      A($(".tr-rv-sub", s), [{ opacity: 0, transform: "translateY(10px)", letterSpacing: ".5em" }, { opacity: 1, transform: "none", letterSpacing: ".18em" }], {
        duration: 600,
        delay: b(2.5),
      });
    };

    const sSubscribe = (v: HTMLElement) => {
      const RES: [string, string, string][] = [
        ["lex", "Lex Fridman Podcast", t("播客 · 450+ 期")],
        ["lex", "Lex Fridman", t("YouTube 频道")],
        ["dwarkesh", "Dwarkesh Podcast", t("播客 · 相关推荐")],
      ];
      const deepTag = t("乔木精读");
      v.innerHTML = `<div class="tr-sub-v"><div class="tr-search-bar tr-dk"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg><span class="tr-tx">Lex Fridman</span><span class="tr-caret"></span></div>
        <div class="tr-ways"><span class="tr-way on">${escHtml(t("关键词搜索"))}</span><span class="tr-way">${escHtml(t("YouTube 链接"))}</span><span class="tr-way">Apple Podcasts</span><span class="tr-way">${escHtml(t("小宇宙"))}</span><span class="tr-way">RSS</span></div>
        <div class="tr-cov-grid">${TRAILER_SHOWS.map(
          (sh) =>
            `<div class="tr-cov"><div class="tr-cvr ${sh.fallback}" style="${covStyle(sh.key)}"></div>${sh.deep ? `<span class="tr-tagq">${escHtml(deepTag)}</span>` : ""}${sh.news ? `<span class="tr-newn">${sh.news}</span>` : ""}<span>${escHtml(sh.name)}</span></div>`,
        ).join("")}</div>
        <div class="tr-results tr-dk">${RES.map(
          ([k, n, m], idx) =>
            `<div class="tr-res${idx ? "" : " hit"}"><div class="tr-cvr ${showFallbackClass(k)}" style="${covStyle(k)}"></div><div><b>${escHtml(n)}</b><small>${escHtml(m)}</small></div><span class="tr-sub-go">${escHtml(t("订阅"))}</span></div>`,
        ).join("")}</div></div>`;

      const tx = $(".tr-search-bar .tr-tx", v);
      const res = $(".tr-results", v);
      const first = $(".tr-res.hit .tr-sub-go", v);
      A($(".tr-search-bar", v), [{ opacity: 0, transform: "translateY(-8px)" }, { opacity: 1, transform: "none" }], { duration: 260 });
      A(tx, [{ clipPath: "inset(0 100% 0 0)" }, { clipPath: "inset(0 0% 0 0)" }], { duration: b(0.7), easing: "steps(11, end)" });
      A(res, [{ opacity: 0, transform: "translateY(-6px) scale(.98)" }, { opacity: 1, transform: "none" }], { duration: 260, delay: b(0.75), easing: OUT });
      $$(".tr-res", v).forEach((r, k) => A(r, [{ opacity: 0, transform: "translateY(4px)" }, { opacity: 1, transform: "none" }], { duration: 220, delay: b(0.75) + k * 60 }));
      A(first, [{ transform: "scale(1)" }, { transform: "scale(.88)", offset: 0.3 }, { transform: "scale(1)" }], { duration: 260, delay: b(1.5), fill: "none" });
      T(() => {
        if (!first) return;
        first.textContent = `✓ ${t("已订阅")}`;
        first.classList.add("done");
      }, b(1.5));
      A(res, [{ opacity: 1, transform: "none" }, { opacity: 0, transform: "translateY(-6px) scale(.98)" }], { duration: 240, delay: b(1.9), fill: "forwards" });
      $$(".tr-way", v).forEach((w, k) => A(w, [{ opacity: 0, transform: "translateY(6px)" }, { opacity: 1, transform: "none" }], { duration: 260, delay: b(1.9 + k * 0.15), easing: SPRING }));
      $$(".tr-cov", v).forEach((c, k) => {
        const r = (k % 2 ? 1 : -1) * (3 + (k % 3) * 2);
        A(c, [{ opacity: 0, transform: `translateY(-30px) rotate(${r}deg) scale(.85)` }, { opacity: 1, transform: "none" }], {
          duration: 440,
          delay: b(2.75 + k * 0.2),
          easing: SPRING,
        });
      });
      $$(".tr-tagq", v).forEach((tg, k) => A(tg, [{ opacity: 0 }, { opacity: 1 }], { duration: 260, delay: b(4.5) + k * 35 }));
      $$(".tr-newn", v).forEach((nw, k) => A(nw, [{ transform: "scale(0)" }, { transform: "scale(1)" }], { duration: 320, delay: b(4.75 + k * 0.25), easing: SPRING }));
    };

    const sCaption = (v: HTMLElement) => {
      const L: [string, string, string][] = [
        ["12:40", "The real skill is learning how to learn.", tk("真正的本事，是学会怎么学习。")], // i18n-ignore
        ["12:44", "Most people quit right before it gets interesting.", tk("大多数人恰好在变有趣之前放弃了。")], // i18n-ignore
        ["12:49", "Curiosity compounds, just like money.", tk("好奇心和钱一样，会复利。")], // i18n-ignore
      ];
      const N = 110;
      const hs = speechWave(N, 7);
      v.innerHTML = `<div class="tr-cap-v"><div class="tr-player tr-dk"><div class="tr-cvr tr-cv1" style="${covStyle("lex")}"></div><div><b>Lex Fridman Podcast</b><small>${escHtml(t("第 452 期 · 3 小时 12 分 · 没有官方字幕"))}</small></div><span class="tr-local-badge">${escHtml(t("音频不出本机"))}</span></div>
        <div class="tr-steps"><span class="tr-step">${escHtml(t("检测字幕"))}</span><span class="tr-arr">→</span><span class="tr-step">${escHtml(t("本机识别"))}</span><span class="tr-arr">→</span><span class="tr-step">${escHtml(t("逐句翻译"))}</span><span class="tr-arr">→</span><span class="tr-step">${escHtml(t("双语对照"))}</span></div>
        <div class="tr-mini-wave">${hs.map((h) => `<i style="height:${Math.max(2, h * 34).toFixed(1)}px"></i>`).join("")}<span class="tr-wv-head"></span></div>
        <div class="tr-lines2">${L.map(([tm, en, zh]) => `<div class="tr-cap-l"><div class="tr-en"><span class="tr-ts-t">${tm}</span>${en}</div><div class="tr-cz">${splitChars(t(zh))}</div></div>`).join("")}</div></div>`;
      A($(".tr-player", v), [{ opacity: 0, transform: "translateY(-8px)" }, { opacity: 1, transform: "none" }], { duration: 300 });
      $$(".tr-step", v).forEach((s, k) =>
        T(() => {
          s.classList.add("on");
          anim(s, [{ transform: "scale(1.12)" }, { transform: "none" }], { duration: 260, easing: SPRING, fill: "none" });
        }, b(0.5 + k * 0.5)),
      );
      A($(".tr-local-badge", v), [{ opacity: 0, transform: "translateX(8px)" }, { opacity: 1, transform: "none" }], { duration: 300, delay: b(1) });
      $$(".tr-mini-wave i", v).forEach((x, k) => {
        A(x, [{ transform: "scaleY(0)" }, { transform: "scaleY(1)" }], { duration: 260, delay: k * 3, easing: OUT });
        T(() => x.classList.add("lit"), b(0.5) + k * (b(5.4) / N));
      });
      A($(".tr-wv-head", v), [{ left: "0%", opacity: 0 }, { opacity: 1, offset: 0.03 }, { left: "100%", opacity: 1 }], { duration: b(5.4), delay: b(0.5), easing: "linear" });
      const ls = $$(".tr-cap-l", v);
      ls.forEach((l, k) => A(l, [{ opacity: 0 }, { opacity: 0.38 }], { duration: 300, delay: b(1.5) + k * 60, fill: "backwards" }));
      ls.forEach((l, k) =>
        T(() => {
          ls.forEach((x) => x.classList.remove("on"));
          l.classList.add("on");
          $$(".tr-cz .tr-ch", l).forEach((c, j) => anim(c, [{ opacity: 0, transform: "translateY(6px)" }, { opacity: 1, transform: "none" }], { duration: 240, delay: j * 22 }));
        }, b(2 + k)),
      );
    };

    const sQA = (v: HTMLElement) => {
      v.innerHTML = `<div class="tr-qa-v"><div class="tr-bq"><span class="tr-tx">${escHtml(t("这一期最反直觉的观点是什么？"))}</span></div>
        <div class="tr-read-chip"><span class="tr-spin2"></span>${escHtml(t("读完全文"))} <b class="tr-num" id="tr-qa-t">0:00:00</b> · ${escHtml(t("用时 4 秒"))}</div>
        <div class="tr-ba tr-dk">${escHtml(t("他给了三个答案："))}
          <div class="tr-pt"><b>①</b>${escHtml(t("学东西，比聪明更重要"))}<span class="tr-ts-chip">▶ 12:40</span></div>
          <div class="tr-pt"><b>②</b>${escHtml(t("先动手，边做边想清楚"))}<span class="tr-ts-chip">▶ 38:15</span></div>
          <div class="tr-pt"><b>③</b>${escHtml(t("好奇心会像钱一样复利"))}<span class="tr-ts-chip">▶ 71:02</span></div></div>
        <div class="tr-jump tr-dk"><div class="tr-jump-h"><span class="tr-eq"><i></i><i></i><i></i><i></i></span>${escHtml(t("已跳到 71:02，正在播放原话"))}</div>
          <div class="tr-src-line">“Curiosity compounds, just like money.”<small>${escHtml(t("好奇心和钱一样，会复利。"))}</small></div>
          <div class="tr-qa-seek"><div class="tr-fill"></div><div class="tr-knob"></div></div><div class="tr-seek-t"><span>71:02</span><span>3:12:08</span></div></div></div>
        <svg class="tr-cursor" viewBox="0 0 18 22"><path d="M1 1l15 9.5-6.5 1.5L13 20l-3 1.4-3.6-8L1 17z" fill="#f3f1ec" stroke="#0b0a09" stroke-width="1.2" stroke-linejoin="round"/></svg>`;
      A($(".tr-bq", v), [{ opacity: 0, transform: "translateY(8px)" }, { opacity: 1, transform: "none" }], { duration: 240 });
      A($(".tr-bq .tr-tx", v), [{ clipPath: "inset(0 100% 0 0)" }, { clipPath: "inset(0 0% 0 0)" }], { duration: b(0.9), easing: "steps(14, end)" });
      A($(".tr-read-chip", v), [{ opacity: 0, transform: "translateY(6px)" }, { opacity: 1, transform: "none" }], { duration: 240, delay: b(1) });
      A($(".tr-spin2", v), [{ transform: "rotate(0)" }, { transform: "rotate(720deg)" }], { duration: b(1), delay: b(1), easing: "linear" });
      ["0:41:10", "1:28:33", "2:15:47", "3:12:08"].forEach((x, k) => T(() => bump($("#tr-qa-t", v), x, 1.08), b(1) + k * 110));
      A($(".tr-ba", v), [{ opacity: 0, transform: "translateY(10px)" }, { opacity: 1, transform: "none" }], { duration: 300, delay: b(1.6) });
      $$(".tr-pt", v).forEach((p, k) => A(p, [{ opacity: 0, transform: "translateX(-8px)" }, { opacity: 1, transform: "none" }], { duration: 300, delay: b(2 + k * 0.5), easing: SPRING }));
      const vr = v.getBoundingClientRect();
      const chip = $$(".tr-ts-chip", v)[2];
      const cr = chip.getBoundingClientRect();
      const cx = cr.left - vr.left + cr.width * 0.45;
      const cy = cr.top - vr.top + cr.height * 0.6;
      const cur = $(".tr-cursor", v);
      A(cur, [{ opacity: 0, transform: `translate(${cx + 40}px, ${cy + 60}px)` }, { opacity: 1, transform: `translate(${cx}px, ${cy}px)` }], {
        duration: b(0.5),
        delay: b(3.2),
        easing: INOUT,
        fill: "forwards",
      });
      A(
        cur,
        [{ transform: `translate(${cx}px, ${cy}px) scale(1)` }, { transform: `translate(${cx}px, ${cy}px) scale(.8)` }, { transform: `translate(${cx}px, ${cy}px) scale(1)` }],
        { duration: 200, delay: b(3.75), fill: "none" },
      );
      A(cur, [{ opacity: 1 }, { opacity: 0 }], { duration: 250, delay: b(4.3), fill: "forwards" });
      A(
        chip,
        [
          { transform: "scale(1)", boxShadow: "0 0 0 0 rgba(255,122,69,.7)" },
          { transform: "scale(.86)", offset: 0.3 },
          { transform: "scale(1)", boxShadow: "0 0 0 10px rgba(255,122,69,0)" },
        ],
        { duration: 420, delay: b(3.75), fill: "none" },
      );
      A($(".tr-jump", v), [{ opacity: 0, transform: "translateY(16px)" }, { opacity: 1, transform: "none" }], { duration: 320, delay: b(4), easing: SPRING });
      A($(".tr-jump .tr-fill", v), [{ width: "6%" }, { width: "37%" }], { duration: 420, delay: b(4), easing: SPRING });
      A($(".tr-jump .tr-knob", v), [{ left: "6%" }, { left: "37%" }], { duration: 420, delay: b(4), easing: SPRING });
      $$(".tr-jump .tr-eq i", v).forEach((x, k) =>
        A(
          x,
          [0.3, 1, 0.5, 0.9, 0.35, 0.8, 0.45, 1].map((h) => ({ transform: `scaleY(${((h + k * 0.13) % 1) + 0.2})` })),
          { duration: b(2), delay: b(4.1) + k * 40, easing: "linear" },
        ),
      );
    };

    const sLearn = (v: HTMLElement) => {
      // i18n-ignore-next-line: sample English sentence paired with translated card
      v.innerHTML = `<div class="tr-learn-v"><div class="tr-learn-line">Fame is <span class="tr-w" id="tr-lw">ephemeral</span>, but craft compounds.</div><div class="tr-learn-zh">${escHtml(t("名气转瞬即逝，手艺却会复利。"))}</div>
        <div class="tr-wcard tr-dk"><div class="tr-hw"><b>ephemeral</b><span>/ɪˈfem(ə)rəl/</span></div>
          <div class="tr-sense"><i>adj.</i>${escHtml(t("短暂的；转瞬即逝的"))}</div><div class="tr-ctx">${escHtml(t("本句：名气来得快，去得也快"))}</div>
          <div class="tr-row"><span class="tr-voice"><span class="tr-vw">${"<i></i>".repeat(7)}</span>${escHtml(t("说话人原声"))}</span><span class="tr-save-btn">＋ ${escHtml(t("收藏"))}</span></div></div>
        <div class="tr-lr-today tr-dk"><svg viewBox="0 0 40 40"><circle cx="20" cy="20" r="16" fill="none" stroke="#2c2a27" stroke-width="4"/><circle class="tr-ring" cx="20" cy="20" r="16" fill="none" stroke="#ff7a45" stroke-width="4" stroke-linecap="round" transform="rotate(-90 20 20)" stroke-dasharray="100.5" stroke-dashoffset="100.5"/></svg>
          <div><div class="tr-bigv">+<span class="tr-num" id="tr-today-n">0</span> ${escHtml(t("词"))}</div><div class="tr-lbl">${escHtml(t("今天这一期"))}</div></div><span class="tr-sep"></span>
          <div><div class="tr-bigv">${escHtml(t("7 天"))}</div><div class="tr-lbl">${escHtml(t("连续在学"))}</div></div><span class="tr-sep"></span>
          <div class="tr-wbook"><div class="tr-bigv"><span class="tr-wb-n">12</span></div><div class="tr-lbl">${escHtml(t("生词本"))}</div></div></div></div>
        <span class="tr-lvl-up"><span class="tr-lu-t">LEVEL UP</span><span class="tr-lu-shine"></span></span><div class="tr-confetti"></div>
        <svg class="tr-cursor" viewBox="0 0 18 22"><path d="M1 1l15 9.5-6.5 1.5L13 20l-3 1.4-3.6-8L1 17z" fill="#f3f1ec" stroke="#0b0a09" stroke-width="1.2" stroke-linejoin="round"/></svg>`;
      const vr = v.getBoundingClientRect();
      const rel = (el: Element, fx = 0.5, fy = 0.6): [number, number] => {
        const r = el.getBoundingClientRect();
        return [r.left - vr.left + r.width * fx, r.top - vr.top + r.height * fy];
      };
      const cur = $(".tr-cursor", v);
      const w = $("#tr-lw", v)!;
      const save = $(".tr-save-btn", v)!;
      A($(".tr-learn-line", v), [{ opacity: 0, transform: "translateY(8px)" }, { opacity: 1, transform: "none" }], { duration: 300 });
      A($(".tr-learn-zh", v), [{ opacity: 0 }, { opacity: 1 }], { duration: 300, delay: 120 });
      A($(".tr-lr-today", v), [{ opacity: 0, transform: "translateY(14px)" }, { opacity: 1, transform: "none" }], { duration: 360, delay: b(0.5), easing: SPRING });
      const [wx, wy] = rel(w);
      const [sx, sy] = rel(save, 0.45, 0.6);
      A(
        cur,
        [
          { opacity: 0, transform: `translate(${wx + 120}px, ${wy + 140}px)` },
          { opacity: 1, transform: `translate(${wx + 80}px, ${wy + 90}px)`, offset: 0.2 },
          { opacity: 1, transform: `translate(${wx}px, ${wy}px)` },
        ],
        { duration: b(0.9), delay: b(0.1), easing: INOUT, fill: "forwards" },
      );
      A(
        cur,
        [{ transform: `translate(${wx}px, ${wy}px) scale(1)` }, { transform: `translate(${wx}px, ${wy}px) scale(.8)` }, { transform: `translate(${wx}px, ${wy}px) scale(1)` }],
        { duration: 200, delay: b(1), fill: "none" },
      );
      T(() => w.classList.add("hit"), b(1));
      A($(".tr-wcard", v), [{ opacity: 0, transform: "translateY(-8px) scale(.92)" }, { opacity: 1, transform: "none" }], { duration: 380, delay: b(1.15), easing: SPRING });
      $$(".tr-vw i", v).forEach((x, k) =>
        A(
          x,
          [0.25, 0.9, 0.4, 1, 0.3, 0.8, 0.5, 0.25].map((h) => ({ transform: `scaleY(${((h + k * 0.07) % 1) + 0.2})` })),
          { duration: b(1), delay: b(1.75), easing: "linear" },
        ),
      );
      A(cur, [{ transform: `translate(${wx}px, ${wy}px)` }, { transform: `translate(${sx}px, ${sy}px)` }], { duration: b(0.45), delay: b(2.75), easing: INOUT, fill: "forwards" });
      A(
        cur,
        [{ transform: `translate(${sx}px, ${sy}px) scale(1)` }, { transform: `translate(${sx}px, ${sy}px) scale(.8)` }, { transform: `translate(${sx}px, ${sy}px) scale(1)` }],
        { duration: 200, delay: b(3.25), fill: "none" },
      );
      A(cur, [{ opacity: 1 }, { opacity: 0 }], { duration: 300, delay: b(3.6), fill: "forwards" });
      T(() => {
        save.textContent = `✓ ${t("已收藏")}`;
        save.style.background = "#ff7a45";
        save.style.color = "#fff";
      }, b(3.25));

      const wr = w.getBoundingClientRect();
      const fl = document.createElement("span");
      fl.className = "tr-flyw";
      fl.textContent = w.textContent;
      v.appendChild(fl);
      Object.assign(fl.style, {
        left: `${wr.left - vr.left}px`,
        top: `${wr.top - vr.top}px`,
        width: `${wr.width}px`,
        height: `${wr.height}px`,
      });
      const [nx, ny] = rel($(".tr-wbook .tr-wb-n", v)!, 0.5, 0.5);
      const ox = wr.left - vr.left + wr.width / 2;
      const oy = wr.top - vr.top + wr.height / 2;
      const N = 14;
      const fr: Keyframe[] = [];
      for (let k = 0; k <= N; k++) {
        const u = k / N;
        const cx = Math.max(ox, nx) + 60;
        const cy = (oy + ny) / 2;
        const x = (1 - u) ** 2 * ox + 2 * (1 - u) * u * cx + u * u * nx - ox;
        const y = (1 - u) ** 2 * oy + 2 * (1 - u) * u * cy + u * u * ny - oy;
        fr.push({
          opacity: u > 0.88 ? (1 - u) / 0.12 : 1,
          transform: `translate(${x}px, ${y}px) scale(${1 - 0.78 * u}) rotate(${-10 * Math.sin(u * Math.PI)}deg)`,
        });
      }
      A(fl, [{ opacity: 0 }, { opacity: 1 }], { duration: 1, delay: b(3.25), fill: "forwards" });
      A(fl, fr, { duration: b(1), delay: b(3.25), easing: "cubic-bezier(.45,0,.25,1)", fill: "forwards" });
      T(() => w.classList.add("saved"), b(3.3));
      T(() => bump($(".tr-wbook .tr-wb-n", v), 13, 1.3), b(4.25));
      A($(".tr-ring", v), [{ strokeDashoffset: 100.5 }, { strokeDashoffset: 0 }], { duration: b(1.3), delay: b(4.1), easing: INOUT });
      [2, 4, 6, 8].forEach((n, k) => T(() => bump($("#tr-today-n", v), n), b(4.42 + k * 0.22)));
      A($(".tr-lr-today", v), [{ boxShadow: "0 0 0 0 rgba(255,122,69,.6)" }, { boxShadow: "0 0 0 14px rgba(255,122,69,0)" }], {
        duration: 700,
        delay: b(5),
        fill: "none",
      });

      const lu = $(".tr-lvl-up", v)!;
      const LU = b(5.25);
      A(
        lu,
        [
          { opacity: 0, transform: "translateY(18px) scale(.3) rotate(-14deg)" },
          { opacity: 1, transform: "translateY(-4px) scale(1.25) rotate(2deg)", offset: 0.55 },
          { opacity: 1, transform: "scale(1) rotate(-4deg)" },
        ],
        { duration: 520, delay: LU, easing: OUT },
      );
      A(lu, [{ translate: "0 0" }, { translate: "0 -4px" }, { translate: "0 0" }], {
        duration: 900,
        delay: LU + 520,
        iterations: 3,
        easing: "ease-in-out",
        fill: "none",
      });
      A($(".tr-lu-shine", v), [{ left: "-40%" }, { left: "130%" }], { duration: 600, delay: LU + 250, easing: "ease-in-out" });
      A(
        lu,
        [
          { boxShadow: "0 0 0 0 rgba(255,122,69,.0)" },
          { boxShadow: "0 0 30px 6px rgba(255,180,90,.65)", offset: 0.3 },
          { boxShadow: "0 8px 24px rgba(255,122,69,.45)" },
        ],
        { duration: 900, delay: LU },
      );
      T(() => {
        const box = $(".tr-confetti", v);
        if (!box || reducedMotion()) return;
        const vr2 = v.getBoundingClientRect();
        const r = lu.getBoundingClientRect();
        const cx = r.left - vr2.left + r.width / 2;
        const cy = r.top - vr2.top + r.height / 2;
        const COL = ["#ff7a45", "#ffd166", "#ffb08a", "#8ce0b6", "#f3f1ec", "#ff5d8f"];
        for (let k = 0; k < 26; k++) {
          const c = document.createElement("i");
          box.appendChild(c);
          const ang = -Math.PI / 2 + (Math.random() - 0.5) * Math.PI * 1.5;
          const dist = 50 + Math.random() * 70;
          const rot = (Math.random() - 0.5) * 720;
          c.style.background = COL[k % COL.length];
          c.style.left = `${cx}px`;
          c.style.top = `${cy}px`;
          if (k % 3 === 0) c.style.borderRadius = "50%";
          anim(
            c,
            [
              { transform: "translate(-50%,-50%) scale(.4)", opacity: 1 },
              { transform: `translate(calc(-50% + ${Math.cos(ang) * dist}px), calc(-50% + ${Math.sin(ang) * dist}px)) rotate(${rot / 2}deg) scale(1)`, opacity: 1, offset: 0.45 },
              { transform: `translate(calc(-50% + ${Math.cos(ang) * dist * 1.15}px), calc(-50% + ${Math.sin(ang) * dist + 70}px)) rotate(${rot}deg) scale(.8)`, opacity: 0 },
            ],
            { duration: 1100 + Math.random() * 400, easing: "cubic-bezier(.2,.7,.4,1)" },
          );
        }
      }, LU + 80);
    };

    const sClip = (v: HTMLElement) => {
      const M = [8, 23, 41, 63, 84];
      const STEP: [string, string][] = [
        ["1", t("AI 读完整期，标出 5 段高光")],
        ["2", t("一键剪成横屏、竖屏两个版本")],
        ["3", t("文案写好了，选平台发出去")],
      ];
      const chips = (list: [string, string][]) => list.map(([n, c]) => `<span class="tr-plat"><i style="background:${c}"></i>${escHtml(n)}</span>`).join("");
      const expSvg =
        '<svg class="tr-exp" viewBox="0 0 34 34"><circle cx="17" cy="17" r="14" fill="rgba(0,0,0,.45)"/><path class="tr-ek" d="M11 17.5l4 4 8-9" fill="none" stroke="#fff" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" stroke-dasharray="20" stroke-dashoffset="20"/></svg>';
      v.innerHTML = `<div class="tr-clip-v"><div class="tr-cl-step"><span class="tr-sn">1</span><span class="tr-st">${escHtml(STEP[0][1])}</span></div>
        <div class="tr-hl-track"><div class="tr-hl-bar"></div>${M.map((x) => `<i class="tr-mk" style="left:${x}%"></i>`).join("")}<div class="tr-rng"></div></div>
        <div class="tr-hl-meta">${escHtml(t("Lex Fridman #452 · 选中 41:20 – 42:05 · 45 秒"))}</div>
        <div class="tr-fmt-row">
          <div class="tr-fmt"><div class="tr-clip tr-c169"><div class="tr-bg tr-cv1" style="${covStyle("lex")}"></div>${expSvg}<div class="tr-band"><div class="tr-z">${escHtml(t("好奇心和钱一样，会复利。"))}</div><div class="tr-e">Curiosity compounds, just like money.</div></div></div>
            <div class="tr-fmt-l">${escHtml(t("横屏 16:9"))}</div><div class="tr-plats">${chips([["YouTube", "#ff3b30"], [t("B 站"), "#00a1d6"]])}</div></div>
          <div class="tr-fmt"><div class="tr-clip tr-c916"><div class="tr-bg tr-cv1" style="${covStyle("lex")}"></div><div class="tr-ttl">${escHtml(t("好奇心，是最被低估的复利"))}</div>${expSvg}<div class="tr-band"><div class="tr-z">${escHtml(t("好奇心和钱一样，会复利。"))}</div><div class="tr-e">Curiosity compounds…</div></div></div>
            <div class="tr-fmt-l">${escHtml(t("竖屏 9:16"))}</div><div class="tr-plats">${chips([[t("抖音"), "#25f4ee"], [t("小红书"), "#ff2442"], [t("视频号"), "#fa9d3b"]])}</div></div>
        </div>
        <div class="tr-sent">✓ ${escHtml(t("文案已复制"))}</div></div>`;

      const stepEl = $(".tr-cl-step", v)!;
      STEP.forEach(([n, s], k) => {
        if (!k) return;
        T(() => {
          $(".tr-sn", stepEl)!.textContent = n;
          $(".tr-st", stepEl)!.textContent = s;
          anim(stepEl, [{ opacity: 0, transform: "translateY(6px)" }, { opacity: 1, transform: "none" }], { duration: 300, fill: "none" });
        }, b(k === 1 ? 2.25 : 4.75));
      });
      A(stepEl, [{ opacity: 0, transform: "translateY(6px)" }, { opacity: 1, transform: "none" }], { duration: 300 });
      A($(".tr-hl-track .tr-hl-bar", v), [{ transform: "scaleX(0)" }, { transform: "scaleX(1)" }], { duration: 400, easing: INOUT });
      $$(".tr-mk", v).forEach((m, k) => A(m, [{ transform: "scaleY(0)" }, { transform: "scaleY(1.6)", offset: 0.45 }, { transform: "scaleY(1)" }], { duration: 300, delay: b(0.5 + k * 0.25) }));
      A($(".tr-rng", v), [{ opacity: 0, left: "28%", width: "34%" }, { opacity: 1, left: "38%", width: "8%" }], { duration: 420, delay: b(2), easing: SPRING });
      A($(".tr-hl-meta", v), [{ opacity: 0, transform: "translateY(4px)" }, { opacity: 1, transform: "none" }], { duration: 260, delay: b(2.25) });
      const [f1, f2] = $$(".tr-fmt", v);
      const c1 = $(".tr-c169", v);
      const c2 = $(".tr-c916", v);
      A(c1, [{ opacity: 0, transform: "translateY(16px) scale(.92)" }, { opacity: 1, transform: "none" }], { duration: 380, delay: b(2.5), easing: SPRING });
      const dx = f1.getBoundingClientRect().left - f2.getBoundingClientRect().left + 48;
      A(c2, [{ opacity: 0, transform: `translateX(${dx}px) scale(.6)` }, { opacity: 1, transform: `translateX(${dx * 0.4}px) scale(.9)`, offset: 0.4 }, { opacity: 1, transform: "none" }], {
        duration: 520,
        delay: b(3.25),
        easing: OUT,
      });
      A($(".tr-c916 .tr-ttl", v), [{ opacity: 0 }, { opacity: 1 }], { duration: 300, delay: b(3.75) });
      $$(".tr-fmt-l", v).forEach((l, k) => A(l, [{ opacity: 0, transform: "translateY(4px)" }, { opacity: 1, transform: "none" }], { duration: 260, delay: b(k ? 3.75 : 3) }));
      $$(".tr-exp", v).forEach((e, k) => {
        A(e, [{ opacity: 0, transform: "scale(.6)" }, { opacity: 1, transform: "none" }], { duration: 260, delay: b(4.25 + k * 0.1), easing: SPRING });
        A($(".tr-ek", e), [{ strokeDashoffset: 20 }, { strokeDashoffset: 0 }], { duration: 220, delay: b(4.35 + k * 0.1) });
      });
      const ps = $$(".tr-plat", v);
      ps.forEach((p, k) => A(p, [{ opacity: 0, transform: "translateY(8px) scale(.9)" }, { opacity: 1, transform: "none" }], { duration: 300, delay: b(5 + k * 0.25), easing: SPRING }));
      const dy = ps[2];
      if (dy) {
        T(() => dy.classList.add("on"), b(6.5));
        A(dy, [{ transform: "scale(1)" }, { transform: "scale(.9)", offset: 0.3 }, { transform: "scale(1)" }], { duration: 260, delay: b(6.5), fill: "none" });
      }
      A($(".tr-sent", v), [{ opacity: 0, transform: "translateY(6px)" }, { opacity: 1, transform: "none" }], { duration: 320, delay: b(6.75), easing: SPRING });
    };

    const sOutro = (s: HTMLElement) => {
      const tiles = [...TRAILER_SHOWS, ...TRAILER_SHOWS, ...TRAILER_SHOWS, ...TRAILER_SHOWS]
        .map((sh) => `<i class="${sh.fallback}" style="${covStyle(sh.key)}"></i>`)
        .join("");
      s.innerHTML = `<div class="tr-wall">${tiles}</div>
        <div class="tr-slams"><span>${escHtml(t("听懂。"))}</span><span>${escHtml(t("学会。"))}</span><span>${escHtml(t("分享。"))}</span></div>
        <div class="tr-iris"></div>
        <div class="tr-endcard"><div class="tr-end-lg"><img class="tr-end-logo" src="${logoUrl}" alt="">SUBCAST · ${escHtml(t("声渡"))}</div><button type="button" class="tr-cta" id="tr-go">${escHtml(t("开始收听"))}</button></div>
        <button type="button" class="tr-share-link" id="tr-share">${escHtml(t("或者，把它分享给朋友 →"))}</button>
        <div class="tr-share-pop tr-dk"><button type="button" class="tr-sp-x" aria-label="${escHtml(t("关闭"))}">✕</button>
          <div class="tr-sp-qr" id="tr-qr-box"></div>
          <div class="tr-sp-main"><div class="tr-sp-ok"><span class="tr-sp-check">✓</span>${escHtml(t("邀请链接已复制"))}</div>
            <div class="tr-sp-sub">${escHtml(t("粘贴发给朋友，或让 TA 扫码下载"))}</div>
            <div class="tr-sp-url">subcast.qiaomu.ai</div>
            <button type="button" class="tr-sp-save" id="tr-sp-img">${escHtml(t("保存分享图"))}</button></div></div>`;

      const qrBox = $("#tr-qr-box", s);
      if (qrSvgPromise && qrBox) {
        void qrSvgPromise.then((svg) => {
          if (!disposed && qrBox.isConnected && svg) qrBox.innerHTML = svg;
        });
      }

      A($(".tr-wall", s), [{ opacity: 0, transform: "rotate(-10deg) translateX(0)" }, { opacity: 0.3, transform: "rotate(-10deg) translateX(-30px)", offset: 0.35 }, { opacity: 0.2, transform: "rotate(-10deg) translateX(-80px)" }], {
        duration: b(6),
        easing: "linear",
      });
      $$(".tr-slams span", s).forEach((x, k) => A(x, [{ opacity: 0, transform: "translateY(16px)", filter: "blur(6px)" }, { opacity: 1, transform: "none", filter: "blur(0)" }], { duration: 520, delay: b(k), easing: OUT }));
      A($(".tr-slams", s), [{ transform: "translate(-50%, -50%) scale(1)" }, { transform: "translate(-50%, -62%) scale(.86)" }], { duration: 700, delay: b(3), easing: OUT });
      A($(".tr-endcard", s), [{ opacity: 0, transform: "translateX(-50%) translateY(12px)" }, { opacity: 1, transform: "translateX(-50%)" }], { duration: 500, delay: b(2.6), easing: OUT });

      const go = $<HTMLButtonElement>("#tr-go", s)!;
      const sr = s.getBoundingClientRect();
      T(() => {
        const r = go.getBoundingClientRect();
        const x = r.left - sr.left;
        const y = r.top - sr.top;
        const pad = 3;
        const iris = $(".tr-iris", s);
        A(
          iris,
          [
            { left: "-60px", top: "-60px", width: `${sr.width + 120}px`, height: `${sr.height + 120}px`, borderRadius: "60px", opacity: 0 },
            { opacity: 1, offset: 0.15 },
            { left: `${x - pad}px`, top: `${y - pad}px`, width: `${r.width + pad * 2}px`, height: `${r.height + pad * 2}px`, borderRadius: "13px", opacity: 1 },
          ],
          { duration: b(1.2), easing: "cubic-bezier(.7,0,.2,1)", fill: "forwards" },
        );
      }, b(3.7));

      const GLOW = "0 0 0 1px rgba(255,150,100,.95), 0 0 18px 2px rgba(255,122,69,.55), 0 0 42px 6px rgba(255,122,69,.25)";
      const DIM = "0 0 0 1px rgba(255,150,100,.7), 0 0 12px 1px rgba(255,122,69,.3), 0 0 30px 4px rgba(255,122,69,.12)";
      const BRIGHT = "0 0 0 1px rgba(255,170,125,1), 0 0 28px 6px rgba(255,122,69,.7), 0 0 70px 16px rgba(255,122,69,.32)";
      A(
        go,
        [
          { boxShadow: "0 0 0 0 rgba(255,122,69,0), 0 0 0 0 rgba(255,122,69,0), 0 0 0 0 rgba(255,122,69,0)" },
          { boxShadow: GLOW.replace(".55", ".85").replace(".25", ".45"), offset: 0.4 },
          { boxShadow: GLOW },
        ],
        { duration: 700, delay: b(4.9), easing: OUT, fill: "forwards" },
      );
      A(go, [{ boxShadow: GLOW }, { boxShadow: BRIGHT, offset: 0.25 }, { boxShadow: DIM, offset: 0.75 }, { boxShadow: GLOW }], {
        duration: 2400,
        delay: b(5.3),
        iterations: Infinity,
        easing: "ease-in-out",
        fill: "none",
      });
      A(go, [{ transform: "scale(1)" }, { transform: "scale(1.05)", offset: 0.5 }, { transform: "scale(1)" }], { duration: 500, delay: b(4.9), easing: OUT, fill: "none" });
      A($(".tr-share-link", s), [{ opacity: 0, transform: "translateX(-50%) translateY(6px)" }, { opacity: 0.85, transform: "translateX(-50%)" }], {
        duration: 500,
        delay: b(5.25),
        easing: OUT,
      });

      go.onclick = (e) => {
        e.stopPropagation();
        closeIntro(true);
      };

      const pop = $(".tr-share-pop", s)!;
      const closePop = () => {
        if (!pop.classList.contains("open")) return;
        const a = anim(pop, [{ opacity: 1 }, { opacity: 0, transform: "translate(-50%, 8px)" }], { duration: 180 });
        if (a) a.onfinish = () => pop.classList.remove("open");
        else pop.classList.remove("open");
      };
      $("#tr-share", s)!.onclick = (e) => {
        e.stopPropagation();
        try {
          void navigator.clipboard.writeText(introInviteText());
        } catch {
          // clipboard unavailable
        }
        pop.classList.add("open");
        anim(pop, [{ opacity: 0, transform: "translate(-50%, 12px) scale(.97)" }, { opacity: 1, transform: "translate(-50%, 0)" }], { duration: 320, easing: SPRING });
        anim($(".tr-sp-check", pop), [{ transform: "scale(0)" }, { transform: "scale(1)" }], { duration: 320, delay: 120, easing: SPRING });
      };
      $(".tr-sp-x", pop)!.onclick = (e) => {
        e.stopPropagation();
        closePop();
      };
      const saveBtn = $<HTMLButtonElement>("#tr-sp-img", s)!;
      saveBtn.onclick = (e) => {
        e.stopPropagation();
        saveBtn.disabled = true;
        void saveIntroShareCard()
          .then(() => {
            saveBtn.textContent = `✓ ${t("已保存到「下载」")}`;
          })
          .catch(() => {
            saveBtn.disabled = false;
          });
      };
      s.addEventListener("click", closePop);
      pop.onclick = (e) => e.stopPropagation();
    };

    const SCENES: SceneDef[] = [
      { beats: 4, build: sHook, sfx: [[0, "heart"], [0, "murmur", 3], [2, "heart"], [3, "scratch"]] },
      { beats: 4, isReveal: true, build: sReveal, sfx: [[0, "impact"], [0.95, "chime", 784]] },
      {
        beats: 6,
        root: true,
        copy: [t("订阅"), t("搜名字就能订：全球播客、YouTube 频道都能找到；也支持贴链接、小宇宙和 RSS。"), t("搜一下就订上 · 新节目自动送到")],
        build: sSubscribe,
        sfx: [
          [0, "key"],
          [0.17, "key"],
          [0.36, "key"],
          [0.52, "key"],
          [0.75, "bub", 520],
          [1.5, "tick", 2400],
          [1.5, "mar", 830.6, 0.8],
          [1.62, "mar", 987.8, 0.9],
          ...[659.3, 740, 830.6, 987.8, 1108.7, 1318.5, 1480, 1661.2].map<[number, string, number, number]>((f, k) => [
            2.75 + k * 0.2 + (k % 2 ? 0.015 : 0),
            "mar",
            f,
            0.55 + k * 0.05,
          ]),
          [4.75, "mar", 1975.5, 0.4],
          [5, "mar", 2217.5, 0.35],
          [5.25, "mar", 2637, 0.45],
        ],
      },
      {
        beats: 6,
        root: true,
        copy: [t("双语字幕"), t("没有字幕也不怕：本机识别，逐句翻成中文，音频不出本机。"), t("英文播客，像看中文一样轻松")],
        build: sCaption,
        sfx: [[2, "ding", 1568]],
      },
      {
        beats: 6,
        root: true,
        mute: [3.5, 4],
        copy: [t("AI 问答"), t("直接问这一期。答案带时间戳，点一下就跳回原话。"), t("三小时访谈，三十秒抓住重点")],
        build: sQA,
        sfx: [[3.75, "tick", 2400], [4, "ding", 1568]],
      },
      {
        beats: 8,
        root: true,
        copy: [t("边听边学"), t("点一下生词：释义、本句含义、说话人原声，一键收藏，第二天自动复习。"), t("听完一期，多会 8 个词")],
        build: sLearn,
        sfx: [[1, "tick", 2400], [3.25, "tick", 2400], [3.27, "swoop"], [4.25, "collect"], [5.25, "levelup"]],
      },
      {
        beats: 8,
        pay: 7,
        root: true,
        copy: [t("高光剪辑"), t("AI 找出最精彩的 45 秒，一键剪成横屏和竖屏两个版本，自带双语字幕和文案。"), t("听到的好内容，一键做成短视频")],
        build: sClip,
        sfx: [[3.25, "whoosh", 0.25], [4.25, "shutter"]],
      },
      { beats: 7, build: sOutro, sfx: [[0, "chime", 659.3], [1, "chime", 830.6], [2, "chime", 987.8], [4.9, "chime", 1318.5]] },
    ];

    bar.innerHTML = SCENES.map((s) => `<i style="flex:${s.beats}"><b></b></i>`).join("");

    const playScene = (i: number, resync: boolean) => {
      if (disposed) return;
      window.clearTimeout(sceneTimer);
      const prev = activeAnims;
      activeAnims = [];
      prev.forEach((a) => (a.pause ? a.pause() : a.cancel()));
      currentScene = i;
      setSceneIdx(i);
      const sc = SCENES[i];
      if (resync && audio.isSoundOn()) audio.scheduleFrom(i, SCENES);
      countEl.textContent = `${String(i + 1).padStart(2, "0")} / ${String(SCENES.length).padStart(2, "0")}`;
      $$<HTMLElement>("b", bar).forEach((x, k) => {
        x.getAnimations().forEach((a) => a.cancel());
        x.style.transform = k < i ? "scaleX(1)" : "scaleX(0)";
      });
      const fillBar = $$("b", bar)[i];
      if (fillBar) {
        track(
          fillBar.animate([{ transform: "scaleX(0)" }, { transform: "scaleX(1)" }], {
            duration: reducedMotion() ? 0 : b(sc.beats),
            fill: "both",
            easing: "linear",
          }),
        );
      }

      const old = $(".tr-scene", stage);
      $$(".tr-scene, .tr-poster-frame", stage).forEach((o) => {
        if (o !== old) o.remove();
      });
      const clean = () => {
        old?.remove();
        prev.forEach((a) => a.cancel());
      };
      if (old && !sc.isReveal) {
        old
          .animate(
            [
              { opacity: 1, transform: "scale(1)", filter: "blur(0)" },
              { opacity: 0, transform: "scale(1.04)", filter: "blur(8px)" },
            ],
            { duration: reducedMotion() ? 0 : 200, fill: "both" },
          )
          .onfinish = clean;
      } else {
        clean();
      }

      const el = document.createElement("div");
      el.className = "tr-scene" + (sc.copy ? "" : " tr-full");
      if (sc.copy) {
        const n = SCENES.filter((s) => s.copy).indexOf(sc) + 1;
        el.innerHTML = `<div class="tr-copy"><div class="tr-no">${String(n).padStart(2, "0")} / 05</div><h3>${splitChars(sc.copy[0])}</h3><p>${escHtml(sc.copy[1])}</p><div class="tr-pay">${escHtml(sc.copy[2])}</div></div><div class="tr-vis"></div>`;
        $$(".tr-copy h3 .tr-ch", el).forEach((c, k) =>
          A(c, [{ opacity: 0, transform: "translateY(28px) scale(1.3)", filter: "blur(8px)" }, { opacity: 1, transform: "none", filter: "blur(0)" }], {
            duration: 360,
            delay: k * 50,
          }),
        );
        A($(".tr-no", el), [{ opacity: 0, transform: "translateX(-10px)" }, { opacity: 1, transform: "none" }], { duration: 300 });
        A($(".tr-copy p", el), [{ opacity: 0, transform: "translateY(8px)" }, { opacity: 1, transform: "none" }], { duration: 400, delay: b(0.5) });
        A($(".tr-pay", el), [{ opacity: 0, transform: "translateY(10px) scale(.9)" }, { opacity: 1, transform: "none" }], {
          duration: 420,
          delay: b(sc.pay || 4.5),
          easing: SPRING,
        });
      }
      stage.appendChild(el);
      sc.build(sc.copy ? $(".tr-vis", el)! : el);

      if (sc.root) {
        A(pulse, [{ opacity: 0.4 }, { opacity: 0 }], {
          duration: INTRO_BEAT_MS,
          iterations: sc.beats,
          easing: "cubic-bezier(.2,.8,.4,1)",
          fill: "none",
        });
      }
      const gx = [0, 0, 140, -80, 150, -120, 90, 0][i];
      const gy = [0, 0, -40, 30, -30, 40, -20, 0][i];
      const gl = anim(glow, [{ transform: `translate(${gx}px, ${gy}px) scale(${i === 0 ? 0.5 : sc.copy ? 0.9 : 1.2})`, opacity: i === 0 ? 0.3 : 1 }], {
        duration: 900,
        fill: "forwards",
      });
      if (gl) {
        gl.onfinish = () => {
          try {
            gl.commitStyles();
          } catch {
            // ignored when disconnected
          }
          gl.cancel();
        };
      }

      if (i < SCENES.length - 1) {
        sceneTimer = window.setTimeout(() => playScene(i + 1, false), reducedMotion() ? 0 : b(sc.beats));
      }
    };

    const trStart = () => {
      window.clearTimeout(autoTimer);
      if (audio.isSoundOn()) {
        void audio.init();
        if (!audio.isRunning()) audio.armUnlock(() => { if (currentScene >= 0) playScene(currentScene, true); });
      }
      if (reducedMotion()) return playScene(SCENES.length - 1, false);
      playScene(0, true);
    };

    const showPoster = () => {
      window.clearTimeout(sceneTimer);
      window.clearTimeout(autoTimer);
      audio.stopAll();
      activeAnims.forEach((a) => a.cancel());
      activeAnims = [];
      currentScene = -1;
      setSceneIdx(-1);
      countEl.textContent = "";
      $$<HTMLElement>("b", bar).forEach((x) => {
        x.getAnimations().forEach((a) => a.cancel());
        x.style.transform = "scaleX(0)";
      });
      const canAuto = audio.canAutoplay();
      const wallTiles = [...TRAILER_SHOWS, ...TRAILER_SHOWS, ...TRAILER_SHOWS]
        .map((sh) => `<i class="${sh.fallback}" style="${covStyle(sh.key)}"></i>`)
        .join("");
      stage.innerHTML = `<div class="tr-poster-frame"><div class="tr-poster-wall">${wallTiles}</div>
        <img class="tr-pf-logo" src="${logoUrl}" alt=""><div class="tr-pf-t1">${escHtml(t("欢迎来到 SubCast"))}</div>
        ${
          canAuto
            ? `<div class="tr-pf-t2"><svg class="tr-pf-ring" viewBox="0 0 20 20"><circle cx="10" cy="10" r="8" fill="none" stroke="rgba(255,255,255,.18)" stroke-width="2"/><circle class="tr-pf-arc" cx="10" cy="10" r="8" fill="none" stroke="#ff7a45" stroke-width="2" stroke-linecap="round" transform="rotate(-90 10 10)" stroke-dasharray="50.3" stroke-dashoffset="50.3"/></svg>${escHtml(t("马上开始 · 点任意处立即播放"))}</div>`
            : `<button type="button" class="tr-cta tr-pf-go"><svg viewBox="0 0 24 24" fill="currentColor"><path d="M7 4.5v15a1 1 0 0 0 1.5.86l12-7.5a1 1 0 0 0 0-1.72l-12-7.5A1 1 0 0 0 7 4.5z"/></svg>${escHtml(t("马上启动"))}</button>`
        }</div>`;
      const pf = $(".tr-poster-frame", stage)!;
      anim($(".tr-pf-logo", pf), [{ opacity: 0, transform: "scale(.8)" }, { opacity: 1, transform: "none" }], { duration: 500, easing: SPRING });
      const arc = $(".tr-pf-arc", pf);
      const btn = $(".tr-pf-go", pf);
      if (arc) anim(arc, [{ strokeDashoffset: 50.3 }, { strokeDashoffset: 0 }], { duration: AUTO_MS, easing: "linear" });
      if (btn) {
        anim(btn, [{ opacity: 0, transform: "translateY(8px)" }, { opacity: 1, transform: "none" }], { duration: 400, delay: 200, easing: OUT });
        anim(
          btn,
          [
            { boxShadow: "0 0 0 1px rgba(255,150,100,.6), 0 0 10px 1px rgba(255,122,69,.25)" },
            { boxShadow: "0 0 0 1px rgba(255,170,125,1), 0 0 26px 6px rgba(255,122,69,.6)" },
            { boxShadow: "0 0 0 1px rgba(255,150,100,.6), 0 0 10px 1px rgba(255,122,69,.25)" },
          ],
          { duration: 2400, delay: 600, iterations: Infinity, easing: "ease-in-out", fill: "none" },
        );
      }
      pf.onclick = (e) => {
        e.stopPropagation();
        trStart();
      };
      if (arc && !reducedMotion()) autoTimer = window.setTimeout(trStart, AUTO_MS);
    };

    const next = () => {
      if (currentScene >= 0 && currentScene < SCENES.length - 1) playScene(currentScene + 1, true);
    };
    const prev = () => {
      if (currentScene > 0) playScene(currentScene - 1, true);
    };
    const skipToEnd = () => {
      if (currentScene >= SCENES.length - 1) {
        closeIntro(true);
        return;
      }
      audio.stopAll();
      playScene(SCENES.length - 1, true);
    };

    const onStageClick = (e: MouseEvent) => {
      if ((e.target as HTMLElement).closest("button, .tr-share-pop") || currentScene < 0) return;
      const r = stage.getBoundingClientRect();
      if (e.clientX - r.left < r.width / 3) prev();
      else next();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopImmediatePropagation();
        if (currentScene < 0) closeIntro(true);
        else skipToEnd();
        return;
      }
      if (currentScene < 0) return;
      if (e.key === "ArrowRight") {
        e.preventDefault();
        e.stopImmediatePropagation();
        next();
      } else if (e.key === "ArrowLeft") {
        e.preventDefault();
        e.stopImmediatePropagation();
        prev();
      }
    };

    stage.addEventListener("click", onStageClick);
    window.addEventListener("keydown", onKeyDown, true);

    (stage as unknown as { __skip?: () => void; __resync?: () => void }).__skip = skipToEnd;
    (stage as unknown as { __skip?: () => void; __resync?: () => void }).__resync = () => {
      if (currentScene >= 0) playScene(currentScene, true);
    };

    if (reducedMotion()) {
      playScene(SCENES.length - 1, false);
    } else {
      showPoster();
    }

    return () => {
      disposed = true;
      window.clearTimeout(sceneTimer);
      window.clearTimeout(autoTimer);
      activeAnims.forEach((a) => a.cancel());
      activeAnims = [];
      stage.removeEventListener("click", onStageClick);
      window.removeEventListener("keydown", onKeyDown, true);
      audio.dispose();
    };
  }, [audio, closeIntro]);

  const toggleSound = (e: React.MouseEvent) => {
    e.stopPropagation();
    const next = !soundOn;
    setSoundOn(next);
    audio.setSound(next);
    if (next) {
      const hook = stageRef.current as (HTMLDivElement & { __resync?: () => void }) | null;
      hook?.__resync?.();
    }
  };

  const handleSkip = (e: React.MouseEvent) => {
    e.stopPropagation();
    const hook = stageRef.current as (HTMLDivElement & { __skip?: () => void }) | null;
    if (hook?.__skip) hook.__skip();
    else closeIntro(true);
  };

  return (
    <div className="tr-overlay" role="dialog" aria-modal="true" aria-label={t("欢迎来到 SubCast")}>
      <div className="tr-trailer">
        <div className="tr-glow" ref={glowRef} />
        <div className="tr-pulse" ref={pulseRef} />
        <div className="tr-grain" />
        <div className="tr-flash" ref={flashRef} />
        <div className="tr-top" data-tauri-drag-region>
          <span ref={countRef} />
          <span className="tr-keys">{t("← → 切换")}</span>
          <span className="tr-sp" data-tauri-drag-region />
          <button
            type="button"
            className={`tr-btn tr-ico${soundOn ? "" : " off"}`}
            aria-label={soundOn ? t("关闭声音") : t("打开声音")}
            title={soundOn ? t("关闭声音") : t("打开声音")}
            onClick={toggleSound}
            dangerouslySetInnerHTML={{ __html: soundOn ? VOL_ON_SVG : VOL_OFF_SVG }}
          />
          <button type="button" className="tr-btn" onClick={handleSkip}>
            {sceneIdx === 7 ? t("进入应用 Esc") : t("跳过 Esc")}
          </button>
        </div>
        <div className="tr-stage" ref={stageRef} />
        <div className="tr-bar" ref={barRef} />
      </div>
    </div>
  );
}
