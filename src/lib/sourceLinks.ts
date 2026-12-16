// Derives original platform links (YouTube, Xiaoyuzhou, Apple Podcasts / show website) for opening episodes or comments externally.
import { openUrl } from "@tauri-apps/plugin-opener";
import type { Episode, Show } from "./api";
import { t } from "./i18n";

export interface PlatformLink {
  kind: "youtube" | "xiaoyuzhou" | "web";
  label: string;
  url: string;
}

/** Builds platform links for an episode (optionally jumping to `atSeconds` on YouTube). */
export function episodePlatformLinks(ep: Episode, show?: Show | null, atSeconds?: number): PlatformLink[] {
  const links: PlatformLink[] = [];
  const timeSuffix = atSeconds && atSeconds > 3 ? `&t=${Math.floor(atSeconds)}s` : "";

  if (ep.videoId) {
    links.push({
      kind: "youtube",
      label: t("在 YouTube 打开（看评论/原片）"),
      url: `https://www.youtube.com/watch?v=${encodeURIComponent(ep.videoId)}${timeSuffix}`,
    });
  }

  const raw = ep.link || (show?.feedUrl?.includes("xiaoyuzhoufm.com") ? show.feedUrl : "");
  if (ep.link?.includes("xiaoyuzhoufm.com") || show?.kind === "xiaoyuzhou") {
    const url = ep.link?.includes("xiaoyuzhoufm.com")
      ? ep.link
      : `https://www.xiaoyuzhoufm.com/search?q=${encodeURIComponent(ep.title)}`;
    links.push({
      kind: "xiaoyuzhou",
      label: t("在小宇宙查看评论"),
      url,
    });
  } else if (raw && /^https?:\/\//i.test(raw) && !raw.includes("youtube.com")) {
    links.push({
      kind: "web",
      label: t("打开单集网页"),
      url: raw,
    });
  }

  return links;
}

/** Opens the primary external platform discussion / source page for the episode. */
export async function openPrimaryPlatformLink(ep: Episode, show?: Show | null, atSeconds?: number): Promise<boolean> {
  const first = episodePlatformLinks(ep, show, atSeconds)[0];
  if (!first) return false;
  await openUrl(first.url);
  return true;
}
