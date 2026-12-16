/**
 * [INPUT]: depends on qrcode-generator (loaded on first use, so the settings bundle stays small) and react.
 * [OUTPUT]: exports QrCode, a crisp SVG QR code for any text, with an accessible label.
 * [POS]: the one QR renderer of the desktop app. SyncSettings draws the Cloud Sync pairing code with it;
 *        MobileAppCard draws the phone download page link.
 * [PROTOCOL]: Update this header on change, then check CLAUDE.md
 */
import { useEffect, useState } from "react";

export function QrCode({ value, label, className = "sync-qr" }: { value: string; label: string; className?: string }) {
  const [svg, setSvg] = useState<{ count: number; path: string } | null>(null);
  useEffect(() => {
    let alive = true;
    void import("qrcode-generator").then(({ default: qrcode }) => {
      if (!alive || !value) return;
      const qr = qrcode(0, "M");
      qr.addData(value);
      qr.make();
      const n = qr.getModuleCount();
      let d = "";
      for (let r = 0; r < n; r++) {
        for (let c = 0; c < n; c++) {
          if (qr.isDark(r, c)) d += `M${c} ${r}h1v1h-1z`;
        }
      }
      setSvg({ count: n, path: d });
    }).catch(() => {});
    return () => { alive = false; };
  }, [value]);

  if (!svg) return <div className={`${className} sync-qr-empty`} aria-hidden />;
  const pad = 2;
  const size = svg.count + pad * 2;
  return (
    <svg className={className} viewBox={`${-pad} ${-pad} ${size} ${size}`} shapeRendering="crispEdges" role="img" aria-label={label}>
      <rect x={-pad} y={-pad} width={size} height={size} fill="#ffffff" />
      <path d={svg.path} fill="#111111" />
    </svg>
  );
}
