// Share covers: 8 styles at any of 9:16 / 3:4 / 1:1 / 16:9, with `【keyword】` highlighting. Everything is sized
// from the canvas, so a style looks the same at every aspect. No product branding: the footer is the user's own.
import { clock } from "./format";
import { ensureFont, familyOf, type CoverFontId } from "./webfonts";

export type CoverTemplateId = "impact" | "marker" | "split" | "bold" | "quote" | "magazine" | "cinema" | "minimal";
export type CoverAspect = "9:16" | "16:9" | "3:4" | "1:1";
export type CoverSlotId = "kicker" | "title" | "sub" | "footer";
export type CoverOffsets = Partial<Record<CoverSlotId, { x: number; y: number }>>;
export interface CoverBox { x: number; y: number; w: number; h: number }
export type CoverBoxes = Partial<Record<CoverSlotId, CoverBox>>;

export interface CoverConfig {
  template: CoverTemplateId;
  aspect: CoverAspect;
  hookTitle: string;
  subTitle: string;
  kicker: string;
  showName: string;
  durationSec: number;
  backdropUrl?: string | null;
  /** The user's own footer (an account or brand name); nothing when empty. */
  brand?: string;
  /** Share of the picture's bottom to leave out (burned-in subtitles there). */
  cropBottom?: number;
  /** The highlight colour for 【】 words, labels and marks (each style has its own otherwise). */
  accent?: string;
  /** Typeface for the cover's words (each style has its own otherwise); web faces load on demand. */
  font?: CoverFontId;
  /** Title size, relative to what fits (0.8–1.25). */
  titleScale?: number;
  /** Extra space between characters, as a share of the type size (-0.05–0.2). */
  tracking?: number;
  /** Interactive drag offsets normalized to canvas dimensions (-0.45..0.45). */
  offsets?: CoverOffsets;
}

/** Dark ink on a light highlight, white on a dark one. */
const inkOn = (hex: string) => {
  const n = parseInt(hex.replace("#", "").slice(0, 6), 16);
  const [r, g, b] = [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  return 0.299 * r + 0.587 * g + 0.114 * b > 150 ? "#141416" : "#ffffff";
};

const SANS = '-apple-system, "PingFang SC", "Hiragino Sans GB", "Noto Sans SC", "Microsoft YaHei", sans-serif';
const SERIF = '"Noto Serif SC", "Source Han Serif SC", "LXGW WenKai", Georgia, serif';
const NO_START = /^[，。、：；！？）」』》”’,.;:!?)\]…—]/;

export function coverDimensions(aspect: CoverAspect): { width: number; height: number } {
  if (aspect === "16:9") return { width: 1920, height: 1080 };
  if (aspect === "3:4") return { width: 1080, height: 1440 };
  if (aspect === "1:1") return { width: 1080, height: 1080 };
  return { width: 1080, height: 1920 };
}

interface RichToken {
  text: string;
  hi: boolean;
}

/** Parses `未来三年，【会提问的人】将淘汰写代码的人` into wrapping-ready highlighted tokens (preserves horizontal spacing only; newlines split upstream). */
export function parseHighlightTokens(input: string): RichToken[] {
  const clean = input.replace(/[ \t]+/g, " ").trim();
  if (!clean) return [];
  const tokens: RichToken[] = [];
  const re = /【([^】]+)】/g;
  let last = 0;
  let m: RegExpExecArray | null;
  const pushUnits = (str: string, hi: boolean) => {
    const units = str.match(/[A-Za-z0-9'’\-.,;:!?%$]+\s*|\s+|./gu) || [];
    for (const u of units) tokens.push({ text: u, hi });
  };
  while ((m = re.exec(clean)) !== null) {
    if (m.index > last) pushUnits(clean.slice(last, m.index), false);
    pushUnits(m[1], true);
    last = re.lastIndex;
  }
  if (last < clean.length) pushUnits(clean.slice(last), false);
  return tokens;
}

function wrapRichLines(
  g: CanvasRenderingContext2D,
  text: string,
  maxW: number,
  maxLines: number,
): RichToken[][] {
  const toks = parseHighlightTokens(text);
  if (!toks.length) return [];
  const lines: RichToken[][] = [];
  let cur: RichToken[] = [];
  let curW = 0;

  for (const tok of toks) {
    if (!cur.length && /^\s+$/.test(tok.text)) continue;
    const w = g.measureText(tok.text).width;
    if (curW + w > maxW && cur.length) {
      if (NO_START.test(tok.text) && cur.length > 1) {
        const popped = cur.pop()!;
        lines.push(cur);
        cur = [popped, tok];
        curW = g.measureText(popped.text).width + w;
      } else {
        lines.push(cur);
        cur = /^\s+$/.test(tok.text) ? [] : [tok];
        curW = cur.length ? w : 0;
      }
      if (lines.length === maxLines) {
        cur = [];
        break;
      }
    } else {
      cur.push(tok);
      curW += w;
    }
  }
  if (cur.length && lines.length < maxLines) lines.push(cur);
  // Trim trailing whitespace on each line
  return lines.map((ln) => {
    const out = [...ln];
    while (out.length && /^\s+$/.test(out[out.length - 1].text)) out.pop();
    return out;
  });
}

function wrapPlain(g: CanvasRenderingContext2D, text: string, maxW: number, maxLines: number): string[] {
  const manual = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (manual.length > 1) {
    const cap = Math.min(4, Math.max(maxLines, manual.length));
    const out: string[] = [];
    for (const ln of manual) {
      if (out.length >= cap) break;
      const wrapped = wrapRichLines(g, ln.replace(/[【】]/g, ""), maxW, cap - out.length).map((r) => r.map((t) => t.text).join(""));
      out.push(...wrapped);
    }
    return out.slice(0, cap);
  }
  return wrapRichLines(g, text.replace(/[【】]/g, ""), maxW, maxLines).map((ln) => ln.map((t) => t.text).join(""));
}

function roundRect(g: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
  g.beginPath();
  if (g.roundRect) g.roundRect(x, y, w, h, r);
  else g.rect(x, y, w, h);
}

/** Draws `img` scaled to cover `(dx, dy, dw, dh)` cleanly from the center (slightly higher on portraits for faces). */
function drawCoverImage(
  g: CanvasRenderingContext2D,
  img: HTMLImageElement,
  dx: number,
  dy: number,
  dw: number,
  dh: number,
  focusY = 0.42,
  cropBottom = 0,
  focusX = 0.5,
) {
  const sw = img.naturalWidth || 1280;
  const sh = (img.naturalHeight || 720) * (1 - cropBottom);
  const scale = Math.max(dw / sw, dh / sh);
  const rw = sw * scale;
  const rh = sh * scale;
  // Centred on the subject when the picture is wider than the box, without showing past its edges.
  const ox = rw > dw ? Math.min(dx, Math.max(dx + dw - rw, dx + dw / 2 - rw * focusX)) : dx + (dw - rw) / 2;
  const oy = dy + (dh - rh) * focusY;
  g.save();
  g.beginPath();
  g.rect(dx, dy, dw, dh);
  g.clip();
  g.drawImage(img, 0, 0, sw, sh, ox, oy, rw, rh);
  g.restore();
}

function drawRichLine(
  g: CanvasRenderingContext2D,
  tokens: RichToken[],
  x: number,
  y: number,
  fontSize: number,
  baseColor: string,
  hiColor: string,
  markerBg?: string,
  markerText?: string,
) {
  let cx = x;
  let i = 0;
  while (i < tokens.length) {
    if (tokens[i].hi && markerBg) {
      let j = i;
      let run = "";
      while (j < tokens.length && tokens[j].hi) { run += tokens[j].text; j++; }
      const rw = g.measureText(run).width;
      const padX = Math.round(fontSize * 0.16);
      const padY = Math.round(fontSize * 0.10);
      g.save();
      g.shadowColor = "transparent";
      g.shadowBlur = 0;
      g.fillStyle = markerBg;
      roundRect(g, cx + 2, y - fontSize * 0.88 - padY * 0.3, rw + padX * 2 - 4, fontSize * 1.14 + padY, 14);
      g.fill();
      g.fillStyle = markerText ?? "#141416";
      g.fillText(run, cx + padX, y);
      g.restore();
      cx += rw + padX * 2;
      i = j;
    } else {
      const tok = tokens[i];
      g.fillStyle = tok.hi ? hiColor : baseColor;
      g.fillText(tok.text, cx, y);
      cx += g.measureText(tok.text).width;
      i++;
    }
  }
}

function measureRichLine(g: CanvasRenderingContext2D, tokens: RichToken[], fontSize: number, hasMarkerBg: boolean): number {
  let w = 0;
  let i = 0;
  while (i < tokens.length) {
    if (tokens[i].hi && hasMarkerBg) {
      let run = "";
      while (i < tokens.length && tokens[i].hi) { run += tokens[i].text; i++; }
      w += g.measureText(run).width + Math.round(fontSize * 0.16) * 2;
    } else {
      w += g.measureText(tokens[i].text).width;
      i++;
    }
  }
  return w;
}

async function loadImageSafe(url?: string | null): Promise<HTMLImageElement | null> {
  if (!url) return null;
  return new Promise((resolve) => {
    const img = new Image();
    if (!url.startsWith("data:") && !url.startsWith("blob:")) img.crossOrigin = "anonymous";
    img.onload = () => resolve(img);
    img.onerror = () => resolve(null);
    img.src = url;
  });
}

function drawFallbackBackdrop(g: CanvasRenderingContext2D, W: number, H: number) {
  const grad = g.createLinearGradient(0, 0, W, H);
  grad.addColorStop(0, "#1c1b20");
  grad.addColorStop(0.55, "#131317");
  grad.addColorStop(1, "#0b0b0e");
  g.fillStyle = grad;
  g.fillRect(0, 0, W, H);

  const glow = g.createRadialGradient(W * 0.25, H * 0.25, 20, W * 0.25, H * 0.25, W * 0.7);
  glow.addColorStop(0, "rgba(232, 88, 42, 0.16)");
  glow.addColorStop(1, "rgba(232, 88, 42, 0)");
  g.fillStyle = glow;
  g.fillRect(0, 0, W, H);
}


/** Chinese system fonts stop at semibold: a same-colour outline gives poster weight. */
function heavy(g: CanvasRenderingContext2D, size: number) {
  g.lineJoin = "round";
  g.lineWidth = Math.max(1, size * 0.045);
}

/** A rich line drawn heavy: fill plus a same-colour stroke per run, optional dark outline under it. */
function drawHeavyLine(
  g: CanvasRenderingContext2D, tokens: RichToken[], x: number, y: number, size: number,
  ink: string, hot: string, opts: { outline?: string; outlineW?: number; marker?: string; markerInk?: string } = {},
) {
  let cx = x;
  let i = 0;
  while (i < tokens.length) {
    let j = i, run = "";
    const hi = tokens[i].hi;
    while (j < tokens.length && tokens[j].hi === hi) { run += tokens[j].text; j++; }
    const w = g.measureText(run).width;
    if (hi && opts.marker) {
      const px = Math.round(size * 0.16);
      g.save();
      g.shadowColor = "transparent";
      g.fillStyle = opts.marker;
      roundRect(g, cx, y - size * 0.92, w + px * 2, size * 1.16, size * 0.14);
      g.fill();
      g.fillStyle = opts.markerInk ?? "#141416";
      g.strokeStyle = opts.markerInk ?? "#141416";
      heavy(g, size);
      g.strokeText(run, cx + px, y);
      g.fillText(run, cx + px, y);
      g.restore();
      cx += w + px * 2;
    } else {
      const color = hi ? hot : ink;
      if (opts.outline) {
        g.save();
        g.shadowColor = "transparent";
        g.lineJoin = "round";
        g.lineWidth = opts.outlineW ?? size * 0.16;
        g.strokeStyle = opts.outline;
        g.strokeText(run, cx, y);
        g.restore();
      }
      g.fillStyle = color;
      g.strokeStyle = color;
      heavy(g, size);
      g.strokeText(run, cx, y);
      g.fillText(run, cx, y);
      cx += w;
    }
    i = j;
  }
}

/** The biggest size (from `max` down) at which `text` fits in `lines` lines of `maxW`. */
function fitTitle(g: CanvasRenderingContext2D, text: string, font: (s: number) => string, maxW: number, lines: number, max: number, min: number): { size: number; rows: RichToken[][] } {
  const manualLines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (manualLines.length > 1) {
    const maxRows = Math.min(6, Math.max(lines, manualLines.length));
    const wrapManual = (size: number, capPerLine: number) => {
      g.font = font(size);
      const out: RichToken[][] = [];
      let extraWrap = false;
      for (const ln of manualLines) {
        const part = wrapRichLines(g, ln, maxW, capPerLine);
        if (part.length > 1) extraWrap = true;
        out.push(...part);
      }
      return { rows: out, extraWrap };
    };
    for (let size = max; size >= Math.max(min, Math.round(max * 0.68)); size -= 2) {
      const { rows, extraWrap } = wrapManual(size, maxRows);
      if (!extraWrap && rows.length <= maxRows) return { size, rows };
    }
    for (let size = max; size >= min; size -= 2) {
      const { rows } = wrapManual(size, maxRows);
      if (rows.length <= maxRows) return { size, rows };
    }
    const { rows } = wrapManual(min, maxRows);
    return { size: min, rows: rows.slice(0, maxRows) };
  }

  // Phrases (split after punctuation outside 【】) each start a line when that still fits: titles read in
  // sense groups instead of breaking wherever the width runs out.
  const single = manualLines[0] ?? text.trim();
  const phrases: string[] = [];
  let cur = "", depth = 0;
  for (const ch of single) {
    cur += ch;
    if (ch === "【") depth++;
    if (ch === "】") depth = Math.max(0, depth - 1);
    if (!depth && /[，、：；！？,:;!?]/.test(ch)) { phrases.push(cur); cur = ""; }
  }
  if (cur.trim()) phrases.push(cur);
  // A line of one or two characters (an orphaned "后，") reads as a mistake: a smaller size is better.
  const ok = (rows: RichToken[][]) => rows.length <= lines && rows.every((r) => r.map((t) => t.text).join("").replace(/[\s，。、：；！？,.:;!?]/g, "").length >= 3);
  // Sense groups are worth some size: they win down to 70% of the largest size before width-only breaking.
  const byPhrase = (size: number) => { g.font = font(size); return phrases.flatMap((p) => wrapRichLines(g, p.trim(), maxW, lines + 1)); };
  if (phrases.length > 1) {
    for (let size = max; size >= Math.max(min, max * 0.7); size -= 2) { const rows = byPhrase(size); if (ok(rows)) return { size, rows }; }
  }
  for (let size = max; size >= min; size -= 2) {
    g.font = font(size);
    const rows = wrapRichLines(g, single, maxW, lines + 1);
    if (ok(rows)) return { size, rows };
  }
  g.font = font(min);
  return { size: min, rows: wrapRichLines(g, single, maxW, lines) };
}

function pill(g: CanvasRenderingContext2D, text: string, x: number, y: number, size: number, bg: string, ink: string, align: "left" | "right" = "left", family = SANS) {
  g.font = `600 ${size}px ${family}`;
  const padH = size * 0.65;
  const w = g.measureText(text).width + padH * 2;
  const h = size * 1.92;
  const px = align === "right" ? x - w : x;
  g.save();
  g.fillStyle = bg;
  roundRect(g, px, y, w, h, h / 2);
  g.fill();
  g.strokeStyle = ink === "#ffffff" || ink === "#fff" ? "rgba(255,255,255,0.16)" : "rgba(0,0,0,0.08)";
  g.lineWidth = Math.max(1, size * 0.04);
  g.stroke();
  g.textBaseline = "middle";
  g.fillStyle = ink;
  g.fillText(text, px + padH, y + h * 0.52);
  g.restore();
  return { x: px, y, w, h };
}

let cachedGrainCanvas: HTMLCanvasElement | null = null;
function applySubtleGrain(g: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, alpha = 0.032) {
  if (!cachedGrainCanvas) {
    const gc = document.createElement("canvas");
    gc.width = 128; gc.height = 128;
    const gg = gc.getContext("2d");
    if (gg) {
      const imgData = gg.createImageData(128, 128);
      const d = imgData.data;
      let seed = 1337;
      for (let i = 0; i < d.length; i += 4) {
        seed = (seed * 1664525 + 1013904223) >>> 0;
        const v = (seed >>> 24) & 255;
        d[i] = v; d[i + 1] = v; d[i + 2] = v; d[i + 3] = 255;
      }
      gg.putImageData(imgData, 0, 0);
      cachedGrainCanvas = gc;
    }
  }
  if (!cachedGrainCanvas) return;
  const pat = g.createPattern(cachedGrainCanvas, "repeat");
  if (!pat) return;
  g.save();
  g.globalAlpha = alpha;
  g.fillStyle = pat;
  g.fillRect(x, y, w, h);
  g.restore();
}

/** 5-stop eased vertical scrim to avoid harsh gradient banding on photos. */
function easeShade(g: CanvasRenderingContext2D, W: number, y0: number, y1: number, rgb: string, a0: number, a1: number) {
  const gr = g.createLinearGradient(0, y0, 0, y1);
  for (let i = 0; i <= 4; i++) {
    const t = i / 4;
    const e = t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2;
    const a = a0 + (a1 - a0) * e;
    gr.addColorStop(t, `rgba(${rgb},${a.toFixed(3)})`);
  }
  g.fillStyle = gr;
  g.fillRect(0, y0, W, y1 - y0);
}

const subjectCache = new Map<string, number>();

/** Where the person is, left to right (0–1): the middle of skin-toned pixels in a small copy of the picture.
 *  Talk shows put the speaker off centre, and a vertical crop of the middle would cut them in half. */
export function subjectCenterX(img: HTMLImageElement, cropBottom = 0): number {
  const key = `${img.src.slice(-64)}|${cropBottom}`;
  const hit = subjectCache.get(key);
  if (hit != null) return hit;
  const w = 96, h = 54;
  const c = document.createElement("canvas");
  c.width = w; c.height = h;
  const g = c.getContext("2d", { willReadFrequently: true })!;
  g.drawImage(img, 0, 0, img.naturalWidth, img.naturalHeight * (1 - cropBottom), 0, 0, w, h);
  let data: Uint8ClampedArray;
  try { data = g.getImageData(0, 0, w, h).data; } catch { return 0.5; }
  const cols = new Float64Array(w);
  let total = 0;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      const r = data[i], gr = data[i + 1], b = data[i + 2];
      // Skin in YCbCr (works across skin tones and most studio lighting).
      const cb = 128 - 0.168736 * r - 0.331264 * gr + 0.5 * b;
      const cr = 128 + 0.5 * r - 0.418688 * gr - 0.081312 * b;
      const yy = 0.299 * r + 0.587 * gr + 0.114 * b;
      if (yy > 50 && cb >= 77 && cb <= 127 && cr >= 135 && cr <= 173) { cols[x] += 1; total++; }
    }
  }
  let res = 0.5;
  if (total > w * h * 0.004) {
    // The densest stretch of columns, not the mean (two people would average to the empty middle).
    const win = Math.round(w * 0.22);
    let best = -1, at = 0, run = 0;
    for (let x = 0; x < w; x++) {
      run += cols[x] - (x >= win ? cols[x - win] : 0);
      if (x >= win - 1 && run > best) { best = run; at = x - win / 2 + 0.5; }
    }
    res = Math.min(0.95, Math.max(0.05, at / w));
  }
  subjectCache.set(key, res);
  return res;
}

/** Renders a share-ready cover for the style and aspect, returning normalized slot hitboxes for interactive dragging. */
export async function renderCoverWithLayout(config: CoverConfig): Promise<{ canvas: HTMLCanvasElement; boxes: CoverBoxes }> {
  const { width: W, height: H } = coverDimensions(config.aspect);
  const c = document.createElement("canvas");
  c.width = W;
  c.height = H;
  const g = c.getContext("2d")!;
  g.textBaseline = "alphabetic";
  const img = await loadImageSafe(config.backdropUrl);
  // A web face is fetched (only the characters used) before drawing; on failure the system face is used.
  const face = config.font ?? "";
  const faceReady = await ensureFont(face, [config.hookTitle, config.subTitle, config.kicker, config.showName, config.brand ?? ""].join(""));
  const subjectX = img ? subjectCenterX(img, config.cropBottom ?? 0) : 0.5;
  const u = Math.min(W, H) / 1080;
  const land = W > H * 1.2;
  const tall = H > W * 1.5;
  const dur = config.durationSec > 0 ? `▶ ${clock(config.durationSec)}` : "";
  const kicker = (config.kicker || config.showName || "").trim();
  const title = (config.hookTitle || "").trim() || " ";
  const sub = config.subTitle.trim();
  const brand = (config.brand ?? "").trim();
  const padX = Math.round((land ? 110 : 76) * u);
  const maxW = W - padX * 2;
  const titleLines = land ? 2 : tall ? 4 : 3;
  // The user's quick overrides (cover toolbar): highlight colour, title face, title size.
  const HOT = (fallback: string) => config.accent || fallback;
  const TF = (fallback: string) => {
    if (face === "serif") return SERIF;
    if (face === "sans") return SANS;
    if (face && faceReady) return familyOf(face, fallback);
    return fallback;
  };
  if (config.tracking) (g as CanvasRenderingContext2D & { letterSpacing?: string }).letterSpacing = `${Math.round(config.tracking * 64 * u)}px`;
  const ts = Math.min(1.25, Math.max(0.8, config.titleScale ?? 1));
  const fit = (text: string, font: (s: number) => string, width: number, lines: number, max: number, min: number) =>
    fitTitle(g, text, font, width, lines, Math.round(max * ts * (land ? 1.3 : 1)), Math.round(min * ts * (land ? 1.2 : 1)));
  const photo = (x: number, y: number, w: number, h: number, focus = 0.4) => {
    if (img) drawCoverImage(g, img, x, y, w, h, focus, config.cropBottom ?? 0, subjectX);
    else { g.save(); g.translate(x, y); drawFallbackBackdrop(g, w, h); g.restore(); }
  };

  const boxes: CoverBoxes = {};
  const clampN = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
  const off = (slot: CoverSlotId) => {
    const o = config.offsets?.[slot];
    return {
      dx: clampN(o?.x ?? 0, -0.45, 0.45) * W,
      dy: clampN(o?.y ?? 0, -0.45, 0.45) * H,
    };
  };
  const recordBox = (slot: CoverSlotId, x: number, y: number, w: number, h: number) => {
    const pad = 8 * u;
    const bx = clampN(x - pad, 0, W - 24 * u);
    const by = clampN(y - pad, 0, H - 24 * u);
    const bw = clampN(w + pad * 2, 48 * u, W - bx);
    const bh = clampN(h + pad * 2, 32 * u, H - by);
    boxes[slot] = { x: bx / W, y: by / H, w: bw / W, h: bh / H };
  };

  const footer = (color: string, y: number, align: "center" | "left" = "center") => {
    const text = [brand, !brand ? config.showName : ""].filter(Boolean).join(" · ");
    if (!text) return;
    const fSize = Math.round(28 * u);
    const fo = off("footer");
    g.font = `600 ${fSize}px ${TF(SANS)}`;
    g.fillStyle = color;
    g.save();
    if (color.startsWith("rgba(255")) { g.shadowColor = "rgba(0,0,0,0.6)"; g.shadowBlur = 8 * u; }
    const w = g.measureText(text).width;
    const fx = (align === "center" ? (W - w) / 2 : padX) + fo.dx;
    const fy = y + fo.dy;
    g.fillText(text, fx, fy);
    g.restore();
    recordBox("footer", fx, fy - fSize, w, fSize * 1.3);
  };
  const subLines = (font: string, width: number) => { g.font = font; return sub ? wrapPlain(g, sub, width, 2) : []; };

  const ko = off("kicker");
  const to = off("title");
  const so = off("sub");

  switch (config.template) {
    case "split": {
      const ph = Math.round(H * (land ? 1 : tall ? 0.5 : 0.52));
      const bx = land ? Math.round(W * 0.5) : 0;
      if (land) photo(0, 0, bx, H, 0.4); else photo(0, 0, W, ph, 0.38);
      g.fillStyle = "#111114";
      if (land) {
        g.fillRect(bx, 0, W - bx, H);
        const gr = g.createLinearGradient(bx - 72 * u, 0, bx, 0);
        gr.addColorStop(0, "rgba(17,17,20,0)");
        gr.addColorStop(1, "#111114");
        g.fillStyle = gr;
        g.fillRect(bx - 72 * u, 0, 72 * u, H);
        applySubtleGrain(g, bx, 0, W - bx, H, 0.025);
      } else {
        g.fillRect(0, ph, W, H - ph);
        easeShade(g, W, ph - 88 * u, ph, "17,17,20", 0, 1);
        applySubtleGrain(g, 0, ph, W, H - ph, 0.025);
      }
      const left = (land ? bx : 0) + padX;
      const width = (land ? W - bx : W) - padX * 2;
      const { size, rows } = fit(title, (s) => `700 ${s}px ${TF(SANS)}`, width, land ? 3 : 4, Math.round((tall ? 112 : 96) * u), Math.round(52 * u));
      const slPre = subLines(`600 ${Math.round(40 * u)}px ${TF(SANS)}`, width);
      const lh = Math.round(size * 1.24);
      const blockH = (kicker ? Math.round(86 * u) : 0) + rows.length * lh + (slPre.length ? Math.round(28 * u) + slPre.length * Math.round(56 * u) : 0);
      const areaTop = land ? 0 : ph, areaH = (land ? H : H - ph) - Math.round(90 * u);
      let y = areaTop + Math.max(Math.round(50 * u), Math.round((areaH - blockH) / 2));
      if (kicker) {
        const pb = pill(g, kicker, left + ko.dx, y + ko.dy, Math.round(28 * u), HOT("#ffd23f"), inkOn(HOT("#ffd23f")));
        recordBox("kicker", pb.x, pb.y, pb.w, pb.h);
        y += Math.round(86 * u);
      }
      g.font = `700 ${size}px ${TF(SANS)}`;
      const tTop = y + to.dy;
      let tMaxW = 0;
      rows.forEach((r) => {
        y += lh;
        tMaxW = Math.max(tMaxW, measureRichLine(g, r, size, false));
        drawHeavyLine(g, r, left + to.dx, y + to.dy, size, "#ffffff", HOT("#ffd23f"));
      });
      if (rows.length) recordBox("title", left + to.dx, tTop + lh - size, tMaxW, rows.length * lh);
      const sl = subLines(`600 ${Math.round(40 * u)}px ${TF(SANS)}`, width);
      if (sl.length) {
        y += Math.round(28 * u);
        const sTop = y + so.dy;
        let sMaxW = 0;
        g.fillStyle = "rgba(255,255,255,0.86)";
        sl.forEach((l) => {
          y += Math.round(56 * u);
          sMaxW = Math.max(sMaxW, g.measureText(l).width);
          g.fillText(l, left + so.dx, y + so.dy);
        });
        recordBox("sub", left + so.dx, sTop + 16 * u, sMaxW, sl.length * Math.round(56 * u));
      }
      if (dur) pill(g, dur, W - padX, Math.round(40 * u), Math.round(26 * u), "rgba(0,0,0,0.62)", "#fff", "right");
      footer("rgba(255,255,255,0.62)", H - Math.round(48 * u), land ? "left" : "center");
      return { canvas: c, boxes };
    }
    case "bold": {
      photo(0, 0, W, H, 0.38);
      easeShade(g, W, 0, H * 0.25, "0,0,0", 0.36, 0);
      easeShade(g, W, H * 0.28, H, "0,0,0", 0.04, 0.56);
      const { size, rows } = fit(title, (s) => `700 ${s}px ${TF(SANS)}`, maxW, titleLines, Math.round((land ? 120 : 118) * u), Math.round(56 * u));
      g.font = `700 ${size}px ${TF(SANS)}`;
      const lh = Math.round(size * 1.18);
      let y = Math.round(H * (land ? 0.52 : tall ? 0.64 : 0.6) - (rows.length * lh) / 2);
      const tStartY = y;
      let tMinX = W, tMaxX = 0;
      rows.forEach((r) => {
        y += lh;
        const w = measureRichLine(g, r, size, false);
        const rx = (W - w) / 2 + to.dx;
        tMinX = Math.min(tMinX, rx);
        tMaxX = Math.max(tMaxX, rx + w);
        drawHeavyLine(g, r, rx, y + to.dy, size, "#ffffff", HOT("#ffe14d"), { outline: "#111", outlineW: size * 0.14 });
      });
      if (rows.length) recordBox("title", tMinX, tStartY + lh - size + to.dy, tMaxX - tMinX, rows.length * lh);
      const sl = subLines(`600 ${Math.round(44 * u)}px ${TF(SANS)}`, maxW);
      if (sl.length) {
        y += Math.round(30 * u);
        const sTop = y + so.dy;
        let sMinX = W, sMaxX = 0;
        sl.forEach((l) => {
          g.font = `600 ${Math.round(44 * u)}px ${TF(SANS)}`;
          const w = g.measureText(l).width + 44 * u;
          y += Math.round(72 * u);
          const bx = (W - w) / 2 + so.dx;
          sMinX = Math.min(sMinX, bx);
          sMaxX = Math.max(sMaxX, bx + w);
          g.fillStyle = "rgba(12,12,15,0.82)";
          roundRect(g, bx, y + so.dy - 52 * u, w, 68 * u, 12 * u);
          g.fill();
          g.fillStyle = "#fff";
          g.fillText(l, bx + 22 * u, y + so.dy);
        });
        recordBox("sub", sMinX, sTop + 20 * u, sMaxX - sMinX, sl.length * Math.round(72 * u));
      }
      if (kicker) {
        const pb = pill(g, kicker, padX + ko.dx, Math.round(56 * u) + ko.dy, Math.round(28 * u), "rgba(12,12,15,0.7)", HOT("#ffe14d"));
        recordBox("kicker", pb.x, pb.y, pb.w, pb.h);
      }
      footer("rgba(255,255,255,0.82)", H - Math.round(60 * u));
      return { canvas: c, boxes };
    }
    case "quote": {
      const bg = g.createRadialGradient(W * 0.3, H * 0.25, 0, W * 0.5, H * 0.5, Math.max(W, H) * 0.85);
      bg.addColorStop(0, "#f7f2e9");
      bg.addColorStop(1, "#ede4d5");
      g.fillStyle = bg;
      g.fillRect(0, 0, W, H);
      applySubtleGrain(g, 0, 0, W, H, 0.032);
      const r = Math.round((land ? 170 : tall ? 120 : 96) * u);
      const left = padX;
      const width = land ? W - padX * 3 - r * 2 : maxW;
      const { size, rows } = fit(title, (s) => `700 ${s}px ${TF(SERIF)}`, width, titleLines, Math.round((tall ? 96 : 80) * u), Math.round(46 * u));
      const lh = Math.round(size * 1.38);
      const sl = subLines(`500 ${Math.round(38 * u)}px ${TF(SANS)}`, width);
      const markH = Math.round(110 * u);
      const blockH = (land ? 0 : r * 2 + Math.round(60 * u)) + markH + rows.length * lh + (sl.length ? Math.round(30 * u) + sl.length * Math.round(54 * u) : 0);
      let y = Math.max(Math.round(60 * u), Math.round((H - Math.round(140 * u) - blockH) / 2));
      const cx = land ? W - padX - r : W / 2;
      const cy = land ? H / 2 : y + r;
      if (img) {
        g.save();
        g.beginPath();
        g.arc(cx, cy, r + 6 * u, 0, Math.PI * 2);
        g.strokeStyle = "rgba(24,24,27,0.12)";
        g.lineWidth = Math.max(1.5, 2 * u);
        g.stroke();
        g.beginPath();
        g.arc(cx, cy, r, 0, Math.PI * 2);
        g.clip();
        drawCoverImage(g, img, cx - r, cy - r, r * 2, r * 2, 0.25, config.cropBottom ?? 0, subjectX);
        g.restore();
      }
      if (!land) y += r * 2 + Math.round(60 * u);
      g.save();
      g.font = `700 ${Math.round(160 * u)}px ${TF(SERIF)}`;
      g.fillStyle = HOT("#d9480f");
      g.globalAlpha = 0.24;
      g.fillText("“", left - 8 * u + to.dx, y + Math.round(120 * u) + to.dy);
      g.restore();
      y += markH;
      g.font = `700 ${size}px ${TF(SERIF)}`;
      const tTop = y + to.dy;
      let tMaxW = 0;
      rows.forEach((row) => {
        y += lh;
        tMaxW = Math.max(tMaxW, measureRichLine(g, row, size, false));
        drawRichLine(g, row, left + to.dx, y - lh * 0.2 + to.dy, size, "#18181b", HOT("#d9480f"));
      });
      if (rows.length) recordBox("title", left + to.dx, tTop - size * 0.15, tMaxW, rows.length * lh);
      if (sl.length) {
        y += Math.round(30 * u);
        const sTop = y + so.dy;
        let sMaxW = 0;
        g.font = `500 ${Math.round(38 * u)}px ${TF(SANS)}`;
        g.fillStyle = "#44403c";
        sl.forEach((l) => {
          y += Math.round(54 * u);
          sMaxW = Math.max(sMaxW, g.measureText(l).width);
          g.fillText(l, left + so.dx, y + so.dy);
        });
        recordBox("sub", left + so.dx, sTop + 14 * u, sMaxW, sl.length * Math.round(54 * u));
      }
      g.fillStyle = "rgba(24,24,27,0.16)";
      g.fillRect(left + ko.dx, H - Math.round(118 * u) + ko.dy, Math.round(80 * u), Math.max(2, 3 * u));
      if (kicker) {
        const kSize = Math.round(30 * u);
        g.font = `600 ${kSize}px ${TF(SANS)}`;
        g.fillStyle = "#3f3f46";
        g.fillText(kicker, left + ko.dx, H - Math.round(70 * u) + ko.dy);
        recordBox("kicker", left + ko.dx, H - Math.round(70 * u) + ko.dy - kSize, g.measureText(kicker).width, kSize * 1.3);
      }
      if (brand) {
        const fSize = Math.round(28 * u);
        const fo = off("footer");
        g.font = `600 ${fSize}px ${TF(SANS)}`;
        g.fillStyle = "#57534e";
        const w = g.measureText(brand).width;
        const fx = W - padX - w + fo.dx;
        const fy = H - Math.round(70 * u) + fo.dy;
        g.fillText(brand, fx, fy);
        recordBox("footer", fx, fy - fSize, w, fSize * 1.3);
      }
      return { canvas: c, boxes };
    }
    case "magazine": {
      const ph = Math.round(H * (land ? 0.6 : 0.52));
      g.fillStyle = "#f8f4ec";
      g.fillRect(0, 0, W, H);
      applySubtleGrain(g, 0, 0, W, H, 0.028);
      photo(0, 0, W, ph, 0.36);
      easeShade(g, W, ph - 110 * u, ph, "248,244,236", 0, 1);
      if (dur) pill(g, dur, W - padX, Math.round(44 * u), Math.round(26 * u), "rgba(18,18,22,0.72)", "#fff", "right");
      let y = ph + Math.round((land ? 40 : 64) * u);
      const kSize = Math.round(30 * u);
      g.font = `700 ${kSize}px ${TF(SANS)}`;
      g.fillStyle = HOT("#d9481a");
      if (kicker) {
        g.fillText(kicker, padX + ko.dx, y + ko.dy);
        recordBox("kicker", padX + ko.dx, y + ko.dy - kSize, g.measureText(kicker).width, kSize * 1.3);
        y += Math.round(20 * u);
      }
      const { size, rows } = fit(title, (s) => `700 ${s}px ${TF(SANS)}`, maxW, land ? 2 : 3, Math.round(82 * u), Math.round(48 * u));
      g.font = `700 ${size}px ${TF(SANS)}`;
      const lh = Math.round(size * 1.24);
      const tTop = y + to.dy;
      let tMaxW = 0;
      rows.forEach((r) => {
        y += lh;
        tMaxW = Math.max(tMaxW, measureRichLine(g, r, size, false));
        drawHeavyLine(g, r, padX + to.dx, y + to.dy, size, "#18181b", HOT("#d9481a"));
      });
      if (rows.length) recordBox("title", padX + to.dx, tTop + lh - size, tMaxW, rows.length * lh);
      const sl = subLines(`500 ${Math.round(38 * u)}px ${TF(SANS)}`, maxW);
      if (sl.length) {
        y += Math.round(20 * u);
        const sTop = y + so.dy;
        let sMaxW = 0;
        g.fillStyle = "#44403c";
        sl.forEach((l) => {
          y += Math.round(54 * u);
          sMaxW = Math.max(sMaxW, g.measureText(l).width);
          g.fillText(l, padX + so.dx, y + so.dy);
        });
        recordBox("sub", padX + so.dx, sTop + 14 * u, sMaxW, sl.length * Math.round(54 * u));
      }
      g.fillStyle = "#e4ddd2";
      g.fillRect(padX, H - Math.round(100 * u), maxW, Math.max(1.5, 2 * u));
      footer("#57534e", H - Math.round(54 * u), "left");
      return { canvas: c, boxes };
    }
    case "cinema": {
      g.fillStyle = "#111013";
      g.fillRect(0, 0, W, H);
      const glow = g.createRadialGradient(W * 0.5, H * 0.36, 10, W * 0.5, H * 0.36, W * 0.72);
      glow.addColorStop(0, "rgba(255,255,255,0.06)");
      glow.addColorStop(1, "rgba(255,255,255,0)");
      g.fillStyle = glow;
      g.fillRect(0, 0, W, H);
      applySubtleGrain(g, 0, 0, W, H, 0.025);
      const fw = W - padX * 2;
      const fh = Math.round(land ? H * 0.52 : (fw * 9) / 16);
      const top = Math.round(land ? 96 * u : H * (tall ? 0.16 : 0.12));
      const kSize = Math.round(28 * u);
      g.font = `600 ${kSize}px ${TF(SANS)}`;
      g.fillStyle = "rgba(255,255,255,0.82)";
      if (kicker) {
        g.fillText(kicker, padX + ko.dx, top - 26 * u + ko.dy);
        recordBox("kicker", padX + ko.dx, top - 26 * u + ko.dy - kSize, g.measureText(kicker).width, kSize * 1.3);
      }
      if (dur) { const dw = g.measureText(dur).width; g.fillStyle = HOT("#f5a623"); g.fillText(dur, W - padX - dw, top - 26 * u); }
      g.save();
      g.shadowColor = "rgba(0,0,0,0.55)"; g.shadowBlur = 32 * u; g.shadowOffsetY = 12 * u;
      roundRect(g, padX, top, fw, fh, 14 * u);
      g.fillStyle = "#1a191d";
      g.fill();
      g.restore();
      g.save();
      roundRect(g, padX, top, fw, fh, 14 * u);
      g.clip();
      photo(padX, top, fw, fh, 0.42);
      g.restore();
      g.save();
      roundRect(g, padX, top, fw, fh, 14 * u);
      g.strokeStyle = "rgba(255,255,255,0.16)";
      g.lineWidth = Math.max(1, 1.5 * u);
      g.stroke();
      g.restore();
      const { size, rows } = fit(title, (s) => `700 ${s}px ${TF(SERIF)}`, fw, titleLines, Math.round((tall ? 92 : 80) * u), Math.round(46 * u));
      const slPre = subLines(`500 ${Math.round(38 * u)}px ${TF(SANS)}`, fw);
      const lh = Math.round(size * 1.32);
      const blockH = rows.length * lh + (slPre.length ? Math.round(18 * u) + slPre.length * Math.round(54 * u) : 0);
      const below = H - (top + fh) - Math.round(100 * u);
      let y = top + fh + Math.max(Math.round((land ? 20 : 50) * u), Math.round((below - blockH) / 2));
      g.font = `700 ${size}px ${TF(SERIF)}`;
      const tTop = y + to.dy;
      let tMinX = W, tMaxX = 0;
      rows.forEach((r) => {
        y += lh;
        const w = measureRichLine(g, r, size, false);
        const rx = (W - w) / 2 + to.dx;
        tMinX = Math.min(tMinX, rx);
        tMaxX = Math.max(tMaxX, rx + w);
        drawRichLine(g, r, rx, y + to.dy, size, "#f5f2eb", HOT("#fbbf24"));
      });
      if (rows.length) recordBox("title", tMinX, tTop + lh - size, tMaxX - tMinX, rows.length * lh);
      const sl = subLines(`500 ${Math.round(38 * u)}px ${TF(SANS)}`, fw);
      if (sl.length) {
        y += Math.round(18 * u);
        const sTop = y + so.dy;
        let sMinX = W, sMaxX = 0;
        g.fillStyle = "rgba(245,242,235,0.88)";
        sl.forEach((l) => {
          y += Math.round(54 * u);
          const w = g.measureText(l).width;
          const sx = (W - w) / 2 + so.dx;
          sMinX = Math.min(sMinX, sx);
          sMaxX = Math.max(sMaxX, sx + w);
          g.fillText(l, sx, y + so.dy);
        });
        recordBox("sub", sMinX, sTop + 14 * u, sMaxX - sMinX, sl.length * Math.round(54 * u));
      }
      footer("rgba(255,255,255,0.6)", H - Math.round(54 * u));
      return { canvas: c, boxes };
    }
    case "minimal": {
      photo(0, 0, W, H, 0.4);
      easeShade(g, W, 0, H * 0.22, "0,0,0", 0.34, 0);
      easeShade(g, W, H * 0.36, H, "0,0,0", 0, 0.88);
      const { size, rows } = fit(title, (s) => `600 ${s}px ${TF(SERIF)}`, maxW, land ? 2 : 3, Math.round(84 * u), Math.round(46 * u));
      g.font = `600 ${size}px ${TF(SERIF)}`;
      const sl = subLines(`500 ${Math.round(36 * u)}px ${TF(SANS)}`, maxW);
      const lh = Math.round(size * 1.34);
      let y = H - Math.round((brand || config.showName ? 130 : 90) * u) - rows.length * lh - sl.length * Math.round(52 * u);
      g.shadowColor = "rgba(0,0,0,0.5)"; g.shadowBlur = 12 * u;
      g.font = `600 ${size}px ${TF(SERIF)}`;
      const tTop = y + to.dy;
      let tMaxW = 0;
      rows.forEach((r) => {
        y += lh;
        tMaxW = Math.max(tMaxW, measureRichLine(g, r, size, false));
        drawRichLine(g, r, padX + to.dx, y + to.dy, size, "#ffffff", HOT("#ffd27a"));
      });
      if (rows.length) recordBox("title", padX + to.dx, tTop + lh - size, tMaxW, rows.length * lh);
      if (sl.length) {
        g.font = `500 ${Math.round(36 * u)}px ${TF(SANS)}`;
        g.fillStyle = "rgba(255,255,255,0.9)";
        y += Math.round(10 * u);
        const sTop = y + so.dy;
        let sMaxW = 0;
        sl.forEach((l) => {
          y += Math.round(52 * u);
          sMaxW = Math.max(sMaxW, g.measureText(l).width);
          g.fillText(l, padX + so.dx, y + so.dy);
        });
        recordBox("sub", padX + so.dx, sTop + 14 * u, sMaxW, sl.length * Math.round(52 * u));
      }
      g.shadowColor = "transparent"; g.shadowBlur = 0;
      if (kicker) {
        const kSize = Math.round(28 * u);
        const kText = kicker.toUpperCase();
        g.font = `600 ${kSize}px ${TF(SANS)}`;
        g.fillStyle = "rgba(255,255,255,0.88)";
        g.fillText(kText, padX + ko.dx, Math.round(80 * u) + ko.dy);
        recordBox("kicker", padX + ko.dx, Math.round(80 * u) + ko.dy - kSize, g.measureText(kText).width, kSize * 1.3);
      }
      footer("rgba(255,255,255,0.78)", H - Math.round(56 * u), "left");
      return { canvas: c, boxes };
    }
    default: {
      // impact / marker: full picture, smooth bottom scrim, big centred headline.
      const marker = config.template === "marker";
      photo(0, 0, W, H, 0.38);
      easeShade(g, W, 0, H * 0.28, "8,8,12", 0.56, 0);
      easeShade(g, W, H * 0.34, H, "8,8,12", 0, 0.92);
      const top = Math.round(56 * u);
      if (kicker) {
        const pb = pill(g, kicker, padX + ko.dx, top + ko.dy, Math.round(28 * u), "rgba(18,18,22,0.74)", HOT("#ffd23f"));
        recordBox("kicker", pb.x, pb.y, pb.w, pb.h);
      }
      if (dur) pill(g, dur, W - padX, top, Math.round(28 * u), "rgba(18,18,22,0.74)", "#fff", "right");
      const { size, rows } = fit(title, (s) => `700 ${s}px ${TF(SANS)}`, maxW, titleLines, Math.round((land ? 96 : 100) * u), Math.round(52 * u));
      const sl = subLines(`600 ${Math.round(44 * u)}px ${TF(SANS)}`, maxW);
      const lh = Math.round(size * 1.26);
      const subH = sl.length ? sl.length * Math.round(60 * u) + Math.round(26 * u) : 0;
      let y = H - Math.round((land ? 100 : tall ? 220 : 130) * u) - rows.length * lh - subH;
      g.font = `700 ${size}px ${TF(SANS)}`;
      g.shadowColor = "rgba(0,0,0,0.6)"; g.shadowBlur = 20 * u; g.shadowOffsetY = 3 * u;
      const tTop = y + to.dy;
      let tMinX = W, tMaxX = 0;
      rows.forEach((r) => {
        y += lh;
        const w = measureRichLine(g, r, size, marker);
        const rx = (W - w) / 2 + to.dx;
        tMinX = Math.min(tMinX, rx);
        tMaxX = Math.max(tMaxX, rx + w);
        drawHeavyLine(g, r, rx, y + to.dy, size, "#ffffff", HOT("#ffd23f"), marker ? { marker: HOT("#ffd23f"), markerInk: inkOn(HOT("#ffd23f")) } : {});
      });
      if (rows.length) recordBox("title", tMinX, tTop + lh - size, tMaxX - tMinX, rows.length * lh);
      if (sl.length) {
        g.font = `600 ${Math.round(44 * u)}px ${TF(SANS)}`;
        g.fillStyle = "rgba(255,255,255,0.94)";
        g.shadowBlur = 12 * u; g.shadowOffsetY = 2 * u;
        y += Math.round(26 * u);
        const sTop = y + so.dy;
        let sMinX = W, sMaxX = 0;
        sl.forEach((l) => {
          y += Math.round(60 * u);
          const w = g.measureText(l).width;
          const sx = (W - w) / 2 + so.dx;
          sMinX = Math.min(sMinX, sx);
          sMaxX = Math.max(sMaxX, sx + w);
          g.fillText(l, sx, y + so.dy);
        });
        recordBox("sub", sMinX, sTop + 16 * u, sMaxX - sMinX, sl.length * Math.round(60 * u));
      }
      g.shadowColor = "transparent"; g.shadowBlur = 0; g.shadowOffsetY = 0;
      footer("rgba(255,255,255,0.75)", H - Math.round((land ? 40 : 70) * u));
      return { canvas: c, boxes };
    }
  }
}

/** Renders a share-ready cover for the style and aspect. */
export async function renderCoverCanvas(config: CoverConfig): Promise<HTMLCanvasElement> {
  return (await renderCoverWithLayout(config)).canvas;
}
