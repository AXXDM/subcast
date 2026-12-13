// 导入订阅: from YouTube (the browser you're signed in with), from Xiaoyuzhou and other podcast apps (an OPML
// file they export), or from backups (Google Takeout CSV, NewPipe, FreeTube). One list to review, then a single
// "订阅" for everything picked; shows already subscribed are skipped. Nothing starts checked: an account can
// follow hundreds of channels, so the list has a filter and the user picks what they want.
import { useEffect, useRef, useState } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { AlertTriangle, Check, FileUp, Loader2, RotateCw, Search, Youtube } from "lucide-react";
import { TextField } from "./TextField";
import { invoke } from "@tauri-apps/api/core";
import { api, errorText, needsBrowserAccess, rawErrorText, type SearchResult } from "../lib/api";
import { BrowserAccess, browserName } from "./BrowserAccess";
import { useYouTubeSignIn } from "./YouTubeAccount";
import { useStore } from "../store";
import { t, IS_MAC } from "../lib/i18n";
import { scheduleAutoSync } from "../lib/sync";
import { findSubscribedShow, sameFeed, xiaoyuzhouPodcastId, youtubeChannelId } from "../lib/picks";
import { useNameMatch } from "../lib/zh";

export interface ImportItem {
  input: string;
  title: string;
  htmlUrl?: string;
  thumb?: string;
  source: "youtube" | "opml" | "csv" | "newpipe" | "freetube";
}

interface FailedImport {
  item: ImportItem;
  reason: string;
  rawReason: string;
  resolved?: boolean;
}

interface AltSearchState {
  loading?: boolean;
  error?: string;
  results?: SearchResult[];
  subscribing?: string;
  subscribed?: string;
}

const ytChannel = (id: string) => `https://www.youtube.com/channel/${id}`;
const xyzShow = (pid: string) => `https://www.xiaoyuzhoufm.com/podcast/${pid}`;
const sleep = (ms: number) => new Promise<void>((r) => window.setTimeout(r, ms));

const OVERSEAS_HOSTS_RE =
  /(?:youtube\.com|fireside\.fm|anchor\.fm|megaphone\.fm|firstory\.me|typlog\.io|substack\.com|simplecast\.com|libsyn\.com|buzzsprout\.com)/i;

function decodeEntities(raw: string): string {
  return raw
    .replace(/&#(\d+);/g, (m, d) => {
      const code = Number(d);
      return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : m;
    })
    .replace(/&#x([0-9a-f]+);/gi, (m, h) => {
      const code = parseInt(h, 16);
      return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : m;
    })
    .replace(/&quot;/g, "\"")
    .replace(/&apos;|&#0?39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&");
}

function sanitizeOpmlXml(raw: string): string {
  return raw.replace(
    /&(?!(?:amp|lt|gt|quot|apos|nbsp|#\d+|#x[0-9a-fA-F]+);)/g,
    "&amp;",
  );
}

function normalizeScheme(raw: string): string {
  const trimmed = raw.trim();
  const m = trimmed.match(/^(?:feeds?|itpc|pcast|podcasts?):\/\/(.*)$/i);
  if (!m) return trimmed;
  const rest = m[1].trim();
  if (/^https?:\/\//i.test(rest)) return rest;
  return `https://${rest}`;
}

function extractYoutubeId(url: string): string | undefined {
  return (
    youtubeChannelId(url) ??
    url.match(/[?&]channel_id=(UC[A-Za-z0-9_-]{22})(?:[&#]|$)/i)?.[1] ??
    url.match(/\/(?:yt-rss|youtube-channel|youtube\/channel)\/(UC[A-Za-z0-9_-]{22})(?:\.xml)?(?:[/?#]|$)/i)?.[1] ??
    url.match(/youtube\.com\/channel\/(UC[A-Za-z0-9_-]{22})(?:[/?#]|$)/i)?.[1]
  );
}

function canonicalizeOpmlUrl(rawXml: string, rawHtml: string): { input: string; htmlUrl?: string } | null {
  const xml = rawXml ? normalizeScheme(rawXml) : "";
  const html = rawHtml ? normalizeScheme(rawHtml) : "";
  const primary = xml || html;
  if (!primary) return null;

  const xyzPid = xiaoyuzhouPodcastId(xml) ?? xiaoyuzhouPodcastId(html);
  const ytId = extractYoutubeId(xml) ?? extractYoutubeId(html);
  const xmMatch = primary.match(/ximalaya\.com\/album\/(\d+)(?:\.xml)?(?:[/?#]|$)/i);

  let input = primary;
  if (xyzPid) {
    input = xyzShow(xyzPid);
  } else if (ytId) {
    input = ytChannel(ytId);
  } else if (xmMatch) {
    input = `https://www.ximalaya.com/album/${xmMatch[1]}.xml`;
  }

  const htmlUrl = html && html !== input ? html : undefined;
  return { input, htmlUrl };
}

function attrMapFromElement(el: Element): Record<string, string> {
  const map: Record<string, string> = {};
  for (let i = 0; i < el.attributes.length; i++) {
    const a = el.attributes[i];
    map[a.name.toLowerCase()] = decodeEntities(a.value).trim();
  }
  return map;
}

function extractOutlinesFromOpml(text: string): Record<string, string>[] {
  const parser = new DOMParser();
  const xmlDoc = parser.parseFromString(text, "text/xml");
  if (!xmlDoc.querySelector("parsererror")) {
    const nodes = [...xmlDoc.querySelectorAll("outline")];
    if (nodes.length) return nodes.map(attrMapFromElement);
  }
  const sanitized = sanitizeOpmlXml(text);
  const retryDoc = parser.parseFromString(sanitized, "text/xml");
  if (!retryDoc.querySelector("parsererror")) {
    const nodes = [...retryDoc.querySelectorAll("outline")];
    if (nodes.length) return nodes.map(attrMapFromElement);
  }
  const htmlDoc = parser.parseFromString(text, "text/html");
  const htmlNodes = [...htmlDoc.querySelectorAll("outline")];
  if (htmlNodes.length) return htmlNodes.map(attrMapFromElement);

  const out: Record<string, string>[] = [];
  const tagRe = /<outline\b([^>]*?)>/gi;
  const attrRe = /([a-zA-Z_:][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  for (const m of text.matchAll(tagRe)) {
    const map: Record<string, string> = {};
    for (const a of m[1].matchAll(attrRe)) {
      map[a[1].toLowerCase()] = decodeEntities(a[2] ?? a[3] ?? "").trim();
    }
    out.push(map);
  }
  return out;
}

function hostOf(input: string): string {
  try {
    const u = input.includes("://") ? input : `https://${input}`;
    return new URL(u).hostname.toLowerCase();
  } catch {
    return "_unknown";
  }
}

function isTransientError(msg: string): boolean {
  const lower = msg.toLowerCase();
  return (
    lower.includes("429") ||
    lower.includes("502") ||
    lower.includes("503") ||
    lower.includes("timeout") ||
    lower.includes("timed out") ||
    lower.includes("network") ||
    lower.includes("econnreset") ||
    lower.includes("connection") ||
    msg.includes("超时") || // i18n-ignore (matches backend error text)
    msg.includes("网络") || // i18n-ignore (matches backend error text)
    msg.includes("连接") // i18n-ignore (matches backend error text)
  );
}

function isTimeoutReason(reason: string): boolean {
  const lower = reason.toLowerCase();
  return (
    lower.includes("timeout") ||
    lower.includes("timed out") ||
    reason.includes("超时") || // i18n-ignore (matches backend error text)
    reason.includes("网络") || // i18n-ignore (matches backend error text)
    reason.includes("连接") // i18n-ignore (matches backend error text)
  );
}

/** Every subscription a file holds, whatever app wrote it. */
export function parseImport(name: string, text: string): ImportItem[] {
  const out: ImportItem[] = [];
  const push = (x: ImportItem) => {
    if (x.input && !out.some((o) => sameFeed(o.input, x.input))) out.push(x);
  };
  const trimmed = text.replace(/^\uFEFF/, "").trim();
  if (trimmed.startsWith("<") || /<opml[\s>]|<outline[\s>]/i.test(trimmed)) {
    // OPML: Xiaoyuzhou, Pocket Casts, Overcast, Apple Podcasts (macOS), Invidious…
    for (const attrs of extractOutlinesFromOpml(trimmed)) {
      const kind = (attrs.type ?? "").toLowerCase();
      const rawXml =
        attrs.xmlurl ||
        attrs.rssurl ||
        attrs.feedurl ||
        (kind === "rss" || kind === "atom" ? attrs.url ?? "" : "");
      const rawHtml = attrs.htmlurl ?? "";
      const resolved = canonicalizeOpmlUrl(rawXml, rawHtml);
      if (!resolved) continue;
      push({
        input: resolved.input,
        htmlUrl: resolved.htmlUrl,
        title: attrs.title || attrs.text || resolved.input,
        source: "opml",
      });
    }
    return out;
  }
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      const v = JSON.parse(trimmed);
      // NewPipe: { subscriptions: [{ service_id, url, name }] }
      for (const s of v?.subscriptions ?? []) if (typeof s?.url === "string") push({ input: s.url, title: s.name ?? s.url, source: "newpipe" });
      // FreeTube profiles: [{ subscriptions: [{ id, name, thumbnail }] }]; Takeout JSON: [{ snippet: { resourceId: { channelId }, title } }]
      for (const p of Array.isArray(v) ? v : v?.profiles ?? []) {
        for (const s of p?.subscriptions ?? []) if (typeof s?.id === "string") push({ input: ytChannel(s.id), title: s.name ?? s.id, thumb: s.thumbnail, source: "freetube" });
        const c = p?.snippet?.resourceId?.channelId;
        if (c) push({ input: ytChannel(c), title: p.snippet.title ?? c, source: "csv" });
      }
    } catch { /* not JSON after all */ }
    return out;
  }
  // FreeTube .db: one JSON profile per line.
  if (/\.db$/i.test(name)) {
    for (const line of trimmed.split("\n")) { try { for (const s of JSON.parse(line)?.subscriptions ?? []) if (s?.id) push({ input: ytChannel(s.id), title: s.name ?? s.id, source: "freetube" }); } catch { /* skip */ } }
    if (out.length) return out;
  }
  // Google Takeout subscriptions.csv: Channel Id,Channel Url,Channel Title
  for (const line of trimmed.split(/\r?\n/)) {
    const id = line.match(/^(UC[\w-]{22})\s*,/)?.[1];
    if (id) { const cols = line.split(","); push({ input: ytChannel(id), title: cols.slice(2).join(",").trim() || id, source: "csv" }); }
  }
  return out;
}

type Browser = "chrome" | "safari" | "edge" | "firefox" | "brave";
const BROWSERS: [Browser, string][] = IS_MAC
  ? [["chrome", "Chrome"], ["safari", "Safari"], ["edge", "Edge"], ["firefox", "Firefox"], ["brave", "Brave"]]
  : [["firefox", "Firefox"], ["chrome", "Chrome"], ["edge", "Edge"], ["brave", "Brave"]];

export function ImportPanel({ onDone }: { onDone?: () => void }) {
  const shows = useStore((s) => s.shows);
  const [items, setItems] = useState<ImportItem[] | null>(null);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState<Browser | "subcast" | "file" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [denied, setDenied] = useState(false);
  const [progress, setProgress] = useState<{ done: number; total: number; ok: number } | null>(null);
  const [failures, setFailures] = useState<FailedImport[]>([]);
  const [altSearch, setAltSearch] = useState<Record<string, AltSearchState>>({});
  const [browser, setBrowser] = useState<Browser>(IS_MAC ? "chrome" : "firefox");
  const [signedIn, setSignedIn] = useState<boolean | null>(null);
  const [browserFailed, setBrowserFailed] = useState(false);
  const [query, setQuery] = useState("");
  const matches = useNameMatch();
  const fileInput = useRef<HTMLInputElement>(null);
  const has = (input: string) => shows.some((s) => sameFeed(s.feedUrl, input) || (input.includes("/channel/") && s.feedUrl.includes(input.split("/channel/")[1].slice(2))));

  useEffect(() => {
    void api.youtubeSignedIn().then(setSignedIn).catch(() => setSignedIn(false));
  }, []);

  const offer = (list: ImportItem[]) => {
    setItems(list);
    setPicked(new Set());
    setFailures([]);
    setAltSearch({});
    setBrowserFailed(false);
    setQuery("");
    if (!list.length) setError(t("文件里没有找到订阅"));
  };
  const fromSubcast = async () => {
    setBusy("subcast"); setError(null); setDenied(false); setBrowserFailed(false); setItems(null); setFailures([]);
    try {
      const ch = await invoke<{ id: string; title: string; thumbnail: string }[]>("youtube_subscriptions", { browser: "subcast" });
      offer(ch.map((c) => ({ input: ytChannel(c.id), title: c.title, thumb: c.thumbnail, source: "youtube" })));
    } catch (e) { setError(errorText(e)); } finally { setBusy(null); }
  };
  const { start: startYtSignIn, waiting: ytWaiting } = useYouTubeSignIn(() => {
    setSignedIn(true);
    void fromSubcast();
  });
  const switchYtAccount = async () => {
    try {
      await api.youtubeSignOut();
      setSignedIn(false);
      await startYtSignIn();
    } catch (e) {
      setError(errorText(e));
    }
  };
  const fromBrowser = async () => {
    setBusy(browser); setError(null); setDenied(false); setBrowserFailed(false); setItems(null); setFailures([]);
    try {
      const ch = await invoke<{ id: string; title: string; thumbnail: string }[]>("youtube_subscriptions", { browser });
      offer(ch.map((c) => ({ input: ytChannel(c.id), title: c.title, thumb: c.thumbnail, source: "youtube" })));
    } catch (e) {
      if (needsBrowserAccess(rawErrorText(e))) setDenied(true);
      else { setError(errorText(e)); setBrowserFailed(true); }
    } finally { setBusy(null); }
  };
  const looksLikeCookiesTxt = (text: string) => {
    if (/^#\s*(?:Netscape )?HTTP Cookie File/im.test(text)) return true;
    return /youtube\.com\t[^\n]*\t(?:LOGIN_INFO|SAPISID|__Secure-3PAPISID)\t/i.test(text);
  };
  const fromFile = async (f: File) => {
    setBusy("file"); setError(null); setBrowserFailed(false); setItems(null); setFailures([]);
    try {
      if (/\.zip$/i.test(f.name)) {
        const buf = new Uint8Array(await f.arrayBuffer());
        let bin = "";
        for (let i = 0; i < buf.length; i += 0x8000) {
          bin += String.fromCharCode(...buf.subarray(i, i + 0x8000));
        }
        const csv = await invoke<string>("extract_takeout_zip", { base64Zip: btoa(bin) });
        offer(parseImport("subscriptions.csv", csv));
        return;
      }
      const text = await f.text();
      if (looksLikeCookiesTxt(text)) {
        const ch = await invoke<{ id: string; title: string; thumbnail: string }[]>("youtube_subscriptions_from_cookies", { cookiesText: text });
        offer(ch.map((c) => ({ input: ytChannel(c.id), title: c.title, thumb: c.thumbnail, source: "youtube" })));
        return;
      }
      offer(parseImport(f.name, text));
    } catch (e) { setError(errorText(e)); } finally { setBusy(null); }
  };

  const runImportBatch = async (list: ImportItem[], fromRetry = false) => {
    if (!list.length) return;
    let done = 0;
    let ok = 0;
    const nextFailures: FailedImport[] = [];
    setProgress({ done: 0, total: list.length, ok: 0 });

    const pending = [...list];
    const hostInFlight = new Map<string, number>();
    const hostLimit = (h: string) => (h.includes("youtube.com") ? 3 : 1);
    const takeNext = (): ImportItem | undefined => {
      const idx = pending.findIndex((item) => {
        const h = hostOf(item.input);
        return (hostInFlight.get(h) ?? 0) < hostLimit(h);
      });
      if (idx < 0) return undefined;
      return pending.splice(idx, 1)[0];
    };

    const workers = Array.from({ length: Math.min(4, list.length) }, async () => {
      while (pending.length > 0) {
        const x = takeNext();
        if (!x) {
          await sleep(120);
          continue;
        }
        const host = hostOf(x.input);
        hostInFlight.set(host, (hostInFlight.get(host) ?? 0) + 1);
        let succeeded = false;
        try {
          try {
            await api.addSubscription(x.input, { htmlUrl: x.htmlUrl, title: x.title });
          } catch (err) {
            if (isTransientError(rawErrorText(err))) {
              await sleep(1200);
              await api.addSubscription(x.input, { htmlUrl: x.htmlUrl, title: x.title });
            } else {
              throw err;
            }
          }
          succeeded = true;
          ok++;
        } catch (err) {
          nextFailures.push({ item: x, reason: errorText(err), rawReason: rawErrorText(err) });
        } finally {
          if (host.includes("ximalaya.com") || host.includes("xiaoyuzhoufm.com")) {
            await sleep(200);
          }
          const cur = hostInFlight.get(host) ?? 1;
          if (cur <= 1) hostInFlight.delete(host);
          else hostInFlight.set(host, cur - 1);
          done++;
          if (succeeded && (ok === 1 || done % 4 === 0)) {
            void useStore.getState().reloadShows();
          }
          setProgress({ done, total: list.length, ok });
        }
      }
    });

    await Promise.all(workers);
    await useStore.getState().reloadShows();
    if (ok > 0) scheduleAutoSync();
    setProgress(null);

    if (!nextFailures.length) {
      setFailures([]);
      setItems(null);
      useStore.getState().notify(t("已导入 {n} 个订阅", { n: ok }));
      onDone?.();
      return;
    }

    if (fromRetry) {
      setFailures((prev) => {
        const failedMap = new Map(nextFailures.map((f) => [f.item.input, f]));
        return prev
          .filter((f) => f.resolved || failedMap.has(f.item.input))
          .map((f) => failedMap.get(f.item.input) ?? f);
      });
    } else {
      setFailures(nextFailures);
      setItems(null);
    }
    if (ok > 0) {
      useStore.getState().notify(t("已导入 {n} 个，{f} 个没有成功", { n: ok, f: nextFailures.length }));
    }
  };

  const go = () => runImportBatch((items ?? []).filter((x) => picked.has(x.input)));

  const retryFailed = () => {
    const list = failures.filter((f) => !f.resolved).map((f) => f.item);
    void runImportBatch(list, true);
  };

  const searchAlternative = async (item: ImportItem) => {
    const key = item.input;
    setAltSearch((prev) => ({ ...prev, [key]: { loading: true } }));
    try {
      const results = (await api.searchPodcasts(item.title, /[\u4e00-\u9fff]/.test(item.title) ? "CN" : "US")).slice(0, 3);
      setAltSearch((prev) => ({ ...prev, [key]: { results } }));
    } catch (e) {
      setAltSearch((prev) => ({ ...prev, [key]: { error: errorText(e) } }));
    }
  };

  const subscribeAlternative = async (failedItem: ImportItem, candidate: SearchResult) => {
    const key = failedItem.input;
    setAltSearch((prev) => ({
      ...prev,
      [key]: { ...prev[key], subscribing: candidate.feedUrl, error: undefined },
    }));
    try {
      await api.addSubscription(candidate.feedUrl, { title: candidate.title });
      await useStore.getState().reloadShows();
      scheduleAutoSync();
      setAltSearch((prev) => ({
        ...prev,
        [key]: { ...prev[key], subscribing: undefined, subscribed: candidate.feedUrl },
      }));
      setFailures((prev) =>
        prev.map((f) => (f.item.input === key ? { ...f, resolved: true } : f)),
      );
      useStore.getState().notify(t("已订阅「{name}」", { name: candidate.title }));
    } catch (e) {
      setAltSearch((prev) => ({
        ...prev,
        [key]: { ...prev[key], subscribing: undefined, error: errorText(e) },
      }));
    }
  };

  const finishFailures = () => {
    setFailures([]);
    setAltSearch({});
    setItems(null);
    onDone?.();
  };

  useEffect(() => { setError(null); setDenied(false); setBrowserFailed(false); }, [browser]);

  if (failures.length > 0) {
    const unresolved = failures.filter((f) => !f.resolved);
    const overseasTimeouts = unresolved.filter(
      (f) => OVERSEAS_HOSTS_RE.test(f.item.input) && isTimeoutReason(f.rawReason),
    ).length;
    return (
      <div className="import">
        <div className="import-list-head">
          <p className="small muted">
            {unresolved.length
              ? t("{n} 个订阅导入失败，可以重试或搜索替代源", { n: unresolved.length })
              : t("所有失败项已处理")}
          </p>
        </div>
        {overseasTimeouts >= 2 && (
          <div className="import-proxy-tip small">
            <AlertTriangle size={14} />
            <span>{t("多个海外播客请求超时，请检查代理设置后重试，或点右侧「搜替代源」寻找镜像源。")}</span>
          </div>
        )}
        <div className="import-list">
          {failures.map(({ item, reason, resolved }) => {
            const alt = altSearch[item.input];
            return (
              <div key={item.input} className={`import-fail-block ${resolved ? "resolved" : ""}`}>
                <div className="import-fail-row">
                  <div className="import-fail-info">
                    <span className="clamp1">{item.title}</span>
                    <span className="small muted clamp1">
                      {resolved ? t("已通过替代源订阅") : reason}
                    </span>
                  </div>
                  {resolved ? (
                    <span className="sub-done"><Check size={12} /> {t("已订阅")}</span>
                  ) : (
                    <button
                      type="button"
                      className="btn sm ghost"
                      disabled={progress != null || alt?.loading}
                      onClick={() => void searchAlternative(item)}
                    >
                      {alt?.loading ? <Loader2 size={12} className="spin" /> : <Search size={12} />}
                      {" "}{t("搜替代源")}
                    </button>
                  )}
                </div>
                {alt?.error && <p className="error-text small import-alt-msg">{alt.error}</p>}
                {alt?.results && !alt.results.length && (
                  <p className="muted small import-alt-msg">{t("没有找到替代源")}</p>
                )}
                {alt?.results && alt.results.length > 0 && (
                  <div className="import-alt-list">
                    {alt.results.map((cand) => {
                      const already = findSubscribedShow(cand, shows) != null || alt.subscribed === cand.feedUrl;
                      const busyCand = alt.subscribing === cand.feedUrl;
                      return (
                        <div key={cand.feedUrl} className="import-alt-item">
                          {cand.cover ? <img src={cand.cover} alt="" loading="lazy" /> : <span className="import-ph">{cand.title.slice(0, 1)}</span>}
                          <div className="import-alt-meta">
                            <span className="clamp1 small">{cand.title}</span>
                            {cand.author && <span className="clamp1 small muted">{cand.author}</span>}
                          </div>
                          <button
                            type="button"
                            className={`btn sm ${already ? "ghost" : "primary"}`}
                            disabled={already || busyCand || !!alt.subscribing}
                            onClick={() => void subscribeAlternative(item, cand)}
                          >
                            {busyCand ? <Loader2 size={12} className="spin" /> : already ? <Check size={12} /> : null}
                            {" "}{already ? t("已订阅") : t("订阅")}
                          </button>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            );
          })}
        </div>
        <div className="modal-foot">
          {progress && (
            <span className="small muted">
              <Loader2 size={13} className="spin" /> {t("正在导入 {done} / {total}（成功 {ok}）", { done: progress.done, total: progress.total, ok: progress.ok })}
            </span>
          )}
          <div className="spacer" />
          <button type="button" className="btn ghost" onClick={finishFailures} disabled={progress != null}>
            {t("完成")}
          </button>
          {unresolved.length > 0 && (
            <button type="button" className="btn primary" onClick={retryFailed} disabled={progress != null}>
              <RotateCw size={13} /> {t("重试失败的 {n} 个", { n: unresolved.length })}
            </button>
          )}
        </div>
      </div>
    );
  }

  if (items?.length) {
    const fresh = items.filter((x) => !has(x.input));
    const shown = items.filter((x) => matches(query, x.title));
    // 全选 / 全不选 act on the rows the filter leaves visible; picks hidden by the filter stay picked.
    const shownFresh = shown.filter((x) => !has(x.input));
    const allShown = shownFresh.length > 0 && shownFresh.every((x) => picked.has(x.input));
    const toggleShown = () => {
      const n = new Set(picked);
      shownFresh.forEach((x) => (allShown ? n.delete(x.input) : n.add(x.input)));
      setPicked(n);
    };
    return (
      <div className="import">
        <div className="import-list-head">
          <p className="small muted">{t("找到 {n} 个，其中 {m} 个还没订阅", { n: items.length, m: fresh.length })}</p>
          <span className="pick-side">
            {picked.size > 0 && <span className="small pick-count">{t("已选 {n} 个", { n: picked.size })}</span>}
            <button className="link-btn small" onClick={toggleShown} disabled={!shownFresh.length || progress != null}>{allShown ? (query ? t("取消选择这些") : t("全不选")) : query ? t("选中这 {n} 个", { n: shownFresh.length }) : t("全选")}</button>
          </span>
        </div>
        {items.length > 6 && (
          <div className="pick-tools">
            <TextField size="sm" value={query} onValue={setQuery} icon={<Search size={14} />} clearable autoFocus placeholder={t("按名字筛选")} aria-label={t("按名字筛选")} />
          </div>
        )}
        <div className="import-list">
          {shown.map((x) => {
            const done = has(x.input);
            return (
              <label key={x.input} className={`import-row ${done ? "done" : ""}`}>
                <input type="checkbox" disabled={done || progress != null} checked={done || picked.has(x.input)} onChange={(e) => { const n = new Set(picked); e.target.checked ? n.add(x.input) : n.delete(x.input); setPicked(n); }} />
                {x.thumb ? <img src={x.thumb} alt="" loading="lazy" /> : <span className="import-ph">{x.title.slice(0, 1)}</span>}
                <span className="clamp1">{x.title}</span>
                {done && <span className="sub-done"><Check size={12} /> {t("已订阅")}</span>}
              </label>
            );
          })}
          {!shown.length && <p className="muted small list-empty">{t("没有名字里带「{q}」的", { q: query.trim() })}</p>}
        </div>
        <div className="modal-foot">
          {progress ? <span className="small muted"><Loader2 size={13} className="spin" /> {t("正在导入 {done} / {total}（成功 {ok}）", { done: progress.done, total: progress.total, ok: progress.ok })}</span>
            : !picked.size && <span className="small muted">{(items.every((x) => x.source === "youtube") ? t("勾选想订阅的频道") : t("勾选想订阅的节目"))}</span>}
          <div className="spacer" />
          <button className="btn ghost" onClick={() => setItems(null)} disabled={progress != null}>{t("返回")}</button>
          <button className="btn primary" onClick={() => void go()} disabled={!picked.size || progress != null}>{picked.size ? t("订阅 {n} 个", { n: picked.size }) : t("订阅")}</button>
        </div>
      </div>
    );
  }

  return (
    <div className="import">
      <div className="import-card">
        <div className="import-card-head"><span className="import-icon yt"><Youtube size={18} /></span><div><p className="import-title">{t("YouTube 订阅")}</p><p className="muted small">{t("读取你登录的 YouTube 账号，一次导入所有订阅的频道。")}</p></div></div>
        <div className="import-row-actions">
          {signedIn ? (
            <>
              <button type="button" className="btn primary sm" onClick={() => void fromSubcast()} disabled={busy != null}>
                {busy === "subcast" ? <><Loader2 size={13} className="spin" /> {t("正在读取…")}</> : t("从已登录的 YouTube 导入")}
              </button>
              <button type="button" className="btn ghost sm" onClick={() => void switchYtAccount()} disabled={busy != null || ytWaiting}>
                {t("切换账号")}
              </button>
            </>
          ) : (
            <button type="button" className={`btn ${IS_MAC ? "" : "primary "}sm`} onClick={() => void startYtSignIn()} disabled={busy != null || ytWaiting}>
              {ytWaiting ? <><Loader2 size={13} className="spin" /> {t("在弹出的窗口里登录…")}</> : t("登录 YouTube 并导入")}
            </button>
          )}
        </div>
        <div className="import-row-actions">
          <select value={browser} onChange={(e) => setBrowser(e.target.value as Browser)} aria-label={t("浏览器")}>
            {BROWSERS.map(([k, label]) => <option key={k} value={k}>{label}</option>)}
          </select>
          <button type="button" className={`btn ${IS_MAC && !signedIn ? "primary " : ""}sm`} onClick={() => void fromBrowser()} disabled={busy != null}>{busy === browser ? <><Loader2 size={13} className="spin" /> {t("正在读取…")}</> : t("从浏览器导入")}</button>
        </div>
        <p className="muted small import-note">
          {!IS_MAC
            ? t("Windows 上 Chrome / Edge 启用了 Cookie 加密无法直接读取，推荐点「登录 YouTube 并导入」或使用 Firefox / Google Takeout CSV。")
            : browser === "safari"
              ? t("Safari 需要先在 系统设置 › 隐私与安全性 › 完全磁盘访问权限 里允许 SubCast。")
              : t("系统会问是否允许 SubCast 读取 {name} 的数据，选「允许」。", { name: browserName(browser) })}
          {t("登录信息只在本机读取，读完就删除，不会上传。")}
        </p>
        <details className="import-how small">
          <summary>{t("Chrome / Edge 读不到？用 Google Takeout 或 cookies.txt 导入")}</summary>
          <ol>
            <li>
              {t("方式一（最稳妥）：打开")}{" "}
              <button type="button" className="link-btn small" onClick={() => void openUrl("https://takeout.google.com/settings/takeout/custom/youtube")}>
                Google Takeout
              </button>{" "}
              {t("仅勾选「YouTube」中的「订阅内容」，导出后的 .zip 压缩包直接点下方「选择文件」导入（无需解压）。")}
            </li>
            <li>{t("方式二：用浏览器扩展导出 Netscape cookies.txt，同样在下方「选择文件」直接读取订阅。")}</li>
          </ol>
        </details>
        {denied && <BrowserAccess browser={browser} onRetry={() => void fromBrowser()} />}
      </div>
      <div className="import-card">
        <div className="import-card-head"><span className="import-icon"><FileUp size={18} /></span><div><p className="import-title">{t("小宇宙和其他播客 App")}</p><p className="muted small">{t("导入订阅文件：OPML（小宇宙、Pocket Casts、Overcast 等），或 Google Takeout（.zip / .csv）、cookies.txt、NewPipe、FreeTube。")}</p></div></div>
        <div className="import-row-actions">
          <button className="btn sm" onClick={() => fileInput.current?.click()} disabled={busy != null}>{busy === "file" ? <Loader2 size={13} className="spin" /> : null} {t("选择文件")}</button>
          <input ref={fileInput} type="file" accept=".opml,.xml,.csv,.json,.db,.txt,.zip" hidden onChange={(e) => { const f = e.target.files?.[0]; if (f) void fromFile(f); e.target.value = ""; }} />
        </div>
        <details className="import-how small">
          <summary>{t("小宇宙怎么导出？")}</summary>
          <ol><li>{t("打开小宇宙 App，进入「我的」→「订阅」")}</li><li>{t("点右上角的分享按钮，选「导出 OPML」")}</li><li>{t("把文件存到电脑上，在这里选择它")}</li></ol>
        </details>
      </div>
      {error && (
        <div className="import-err-wrap">
          <p className="error-text">{error}</p>
          {browserFailed && (
            <button type="button" className="btn primary sm" onClick={() => void (signedIn ? fromSubcast() : startYtSignIn())} disabled={busy != null || ytWaiting}>
              {signedIn ? t("改用已登录的 YouTube 导入") : t("改用 SubCast 登录 YouTube 并导入")}
            </button>
          )}
        </div>
      )}
    </div>
  );
}
