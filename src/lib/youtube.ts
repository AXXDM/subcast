// Loads YouTube's IFrame Player API once.
import { t } from "./i18n";

declare global {
  interface Window { YT?: any; onYouTubeIframeAPIReady?: () => void }
}

let loading: Promise<any> | null = null;
let embedBlockedUntil = 0;
let embedFailCount = 0;
const EMBED_BLOCK_TTL_MS = 5 * 60_000;

/** The proxy changed in SubCast since launch: the web view still has the old one until a restart, so the
 *  embedded player would wait 20 s on a route that is gone. Videos go straight to SubCast's own stream instead,
 *  which follows the new proxy at once. */
let proxyChangedSinceLaunch = false;
export const markProxyChangedSinceLaunch = () => { proxyChangedSinceLaunch = true; };
export const hasProxyChangedSinceLaunch = () => proxyChangedSinceLaunch;
export const isYouTubeEmbedUnreachable = () => proxyChangedSinceLaunch || Date.now() < embedBlockedUntil;
export const markYouTubeEmbedUnreachable = (hard = false) => {
  embedFailCount += 1;
  if (hard || embedFailCount >= 2) {
    embedBlockedUntil = Date.now() + EMBED_BLOCK_TTL_MS;
  }
};
export const resetYouTubeEmbedState = () => {
  embedBlockedUntil = 0;
  embedFailCount = 0;
  loading = null;
};

export function loadYouTube(): Promise<any> {
  if (window.YT?.Player) return Promise.resolve(window.YT);
  if (loading) return loading;
  loading = new Promise((resolve, reject) => {
    const previous = window.onYouTubeIframeAPIReady;
    const script = document.createElement("script");
    script.src = "https://www.youtube.com/iframe_api";
    const fail = () => { window.clearTimeout(timer); loading = null; script.remove(); reject(new Error(t("无法加载 YouTube 播放器，请检查网络或代理"))); };
    script.onerror = fail;
    // Without a route to youtube.com the script can hang instead of failing: give up after 12 s.
    const timer = window.setTimeout(() => { if (!window.YT?.Player) fail(); }, 12000);
    window.onYouTubeIframeAPIReady = () => { window.clearTimeout(timer); previous?.(); resolve(window.YT); };
    document.head.appendChild(script);
  });
  return loading;
}
