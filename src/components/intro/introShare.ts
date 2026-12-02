import { api } from "../../lib/api";
import { t } from "../../lib/i18n";
import logoUrl from "../../assets/logo-no-shadow.png";

export const INTRO_SITE_URL = "https://subcast.qiaomu.ai";

export function introInviteText(): string {
  return t("推荐一个听海外播客的工具 SubCast：没字幕也能看中英双语，还能直接问 AI。免费下载 {url}", {
    url: INTRO_SITE_URL,
  });
}

let cachedQrSvg: string | null = null;

/** Generates a real crisp QR code SVG for the official website using `qrcode-generator`. */
export async function getIntroQrSvg(): Promise<string> {
  if (cachedQrSvg) return cachedQrSvg;
  try {
    const { default: qrcode } = await import("qrcode-generator");
    const qr = qrcode(0, "M");
    qr.addData(INTRO_SITE_URL);
    qr.make();
    const n = qr.getModuleCount();
    const rects: string[] = [];
    for (let r = 0; r < n; r++) {
      for (let c = 0; c < n; c++) {
        if (qr.isDark(r, c)) rects.push(`M${c} ${r}h1v1h-1z`);
      }
    }
    cachedQrSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="-2 -2 ${n + 4} ${n + 4}" shape-rendering="crispEdges"><rect x="-2" y="-2" width="${n + 4}" height="${n + 4}" fill="#ffffff"/><path d="${rects.join("")}" fill="#111111"/></svg>`;
    return cachedQrSvg;
  } catch {
    return "";
  }
}

function loadImg(src: string): Promise<HTMLImageElement | null> {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => resolve(null);
    img.src = src;
  });
}

/** Renders and saves a branded dark-gold share card PNG to the user's Downloads folder. */
export async function saveIntroShareCard(): Promise<string> {
  const W = 960;
  const H = 1200;
  const canvas = document.createElement("canvas");
  canvas.width = W;
  canvas.height = H;
  const g = canvas.getContext("2d")!;

  const fontStack = '"LXGW WenKai Screen", "Noto Sans SC", -apple-system, "PingFang SC", "Hiragino Sans GB", sans-serif';
  const headline = t("把全世界的好播客，变成听得懂的中文");
  const subline = t("没字幕也能看中英双语，还能直接问 AI");
  const footer = t("扫码下载 SubCast · 声渡");

  try {
    await document.fonts.load(`700 44px "Noto Sans SC"`, headline + subline + footer);
  } catch {
    // Offline fallback uses system sans
  }

  // Dark editorial backdrop + warm orange halo
  g.fillStyle = "#0b0a09";
  g.fillRect(0, 0, W, H);
  const halo = g.createRadialGradient(W / 2, 340, 40, W / 2, 340, 520);
  halo.addColorStop(0, "rgba(232, 88, 42, 0.34)");
  halo.addColorStop(1, "rgba(232, 88, 42, 0)");
  g.fillStyle = halo;
  g.fillRect(0, 0, W, H);

  // Subtle card frame
  g.strokeStyle = "rgba(255, 255, 255, 0.12)";
  g.lineWidth = 2;
  g.beginPath();
  if (g.roundRect) g.roundRect(48, 48, W - 96, H - 96, 28);
  else g.rect(48, 48, W - 96, H - 96);
  g.stroke();

  const logo = await loadImg(logoUrl);
  if (logo) g.drawImage(logo, W / 2 - 56, 130, 112, 112);

  g.textAlign = "center";
  g.fillStyle = "#f3f1ec";
  g.font = `800 58px ${fontStack}`;
  g.fillText("SubCast", W / 2, 314);

  g.fillStyle = "#ff9a6b";
  g.font = `600 22px ${fontStack}`;
  g.fillText(t("听懂 · 学会 · 分享"), W / 2, 366);

  g.fillStyle = "#f3f1ec";
  g.font = `700 36px ${fontStack}`;
  g.fillText(headline, W / 2, 470);

  g.fillStyle = "rgba(243, 241, 236, 0.68)";
  g.font = `400 25px ${fontStack}`;
  g.fillText(subline, W / 2, 526);

  // QR code block
  try {
    const { default: qrcode } = await import("qrcode-generator");
    const qr = qrcode(0, "M");
    qr.addData(INTRO_SITE_URL);
    qr.make();
    const n = qr.getModuleCount();
    const boxSize = 240;
    const pad = 16;
    const cell = (boxSize - pad * 2) / n;
    const qx = (W - boxSize) / 2;
    const qy = 630;
    g.fillStyle = "#ffffff";
    g.beginPath();
    if (g.roundRect) g.roundRect(qx, qy, boxSize, boxSize, 18);
    else g.rect(qx, qy, boxSize, boxSize);
    g.fill();
    g.fillStyle = "#111111";
    for (let r = 0; r < n; r++) {
      for (let c = 0; c < n; c++) {
        if (qr.isDark(r, c)) g.fillRect(qx + pad + c * cell, qy + pad + r * cell, Math.ceil(cell), Math.ceil(cell));
      }
    }
  } catch {
    // QR failed; URL still below
  }

  g.fillStyle = "rgba(243, 241, 236, 0.8)";
  g.font = `500 22px ${fontStack}`;
  g.fillText(footer, W / 2, 932);

  g.fillStyle = "rgba(243, 241, 236, 0.45)";
  g.font = `400 20px ${fontStack}`;
  g.fillText("subcast.qiaomu.ai", W / 2, 976);

  const dataUrl = canvas.toDataURL("image/png");
  return api.saveImage("subcast-share.png", dataUrl);
}
