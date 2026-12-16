/**
 * [INPUT]: depends on QrCode from ./QrCode, openUrl from @tauri-apps/plugin-opener, t from ../lib/i18n.
 * [OUTPUT]: exports MOBILE_APP_URL and MobileAppCard, the "get the phone app" QR card.
 * [POS]: the desktop's way to the phone app. Settings › About shows it as a card; Sync settings shows it as the
 *        step before scanning the pairing code. The QR points at one web page (subcast-website /app/) that
 *        picks TestFlight or the Android APK for the phone that opens it, so new links never need an app release.
 * [PROTOCOL]: Update this header on change, then check CLAUDE.md
 */
import { ExternalLink, Smartphone } from "lucide-react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { t } from "../lib/i18n";
import { QrCode } from "./QrCode";

export const MOBILE_APP_URL = "https://subcast.qiaomu.ai/app/";

export function MobileAppCard({ hint }: { hint?: string }) {
  return (
    <div className="mobile-app-card">
      <QrCode value={MOBILE_APP_URL} label={t("手机版下载二维码")} className="mobile-app-qr" />
      <div className="mobile-app-text">
        <p className="mobile-app-title"><Smartphone size={15} />{t("手机版")}</p>
        <p className="muted small">{hint ?? t("用手机相机扫码，iPhone 和 Android 都能装")}</p>
        <button type="button" className="link-btn small mobile-app-link" onClick={() => void openUrl(MOBILE_APP_URL)}>
          subcast.qiaomu.ai/app <ExternalLink size={12} />
        </button>
      </div>
    </div>
  );
}
