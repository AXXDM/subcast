import { api, type Episode } from "./api";
import { t, tk } from "./i18n";
import type { LaunchTipFeature, Settings } from "./settings";
import { useStore } from "../store";

export interface StartupTipDef {
  id: LaunchTipFeature;
  order: number;
  title: string;
  body: string;
}

export const STARTUP_TIPS: StartupTipDef[] = [
  {
    id: "searchSubscribe",
    order: 1,
    title: tk("搜名字就能订阅"),
    body: tk("播客、YouTube 频道搜名字就有，贴链接也行"),
  },
  {
    id: "bilingualSub",
    order: 2,
    title: tk("没有字幕也能看双语"),
    body: tk("本机识别音频，逐句翻成中文，音频不出本机"),
  },
  {
    id: "aiQa",
    order: 3,
    title: tk("直接问这一期"),
    body: tk("整期内容直接问 AI，答案带时间戳，点一下跳回原话"),
  },
  {
    id: "saveWord",
    order: 4,
    title: tk("点一下生词就收藏"),
    body: tk("释义、原声例句一起存进生词本，明天自动复习"),
  },
  {
    id: "exportClip",
    order: 5,
    title: tk("把高光剪成短视频"),
    body: tk("AI 标出最精彩的片段，一键出横竖两版，自带双语字幕"),
  },
];

const todayStr = () => new Date().toLocaleDateString("sv");

/** Records that the listener used one of the core features so startup tips skip it in future launches. */
export function recordFeatureUsed(feature: LaunchTipFeature): void {
  const st = useStore.getState();
  const prev = st.settings.launchTips ?? { index: 0, used: [], dismissed: 0 };
  if (prev.used.includes(feature)) return;
  void st.saveSettings({ launchTips: { ...prev, used: [...prev.used, feature] } }, true);
}

/** Selects the next rotating startup tip, skipping used features and stopping permanently once dismissed 3 times or all 5 used. */
export function pickStartupTip(settings: Settings): { tip: StartupTipDef; nextIndex: number } | null {
  const lt = settings.launchTips ?? { index: 0, used: [], dismissed: 0 };
  if ((lt.dismissed ?? 0) >= 3) return null;
  if (lt.lastIntroDay === todayStr()) return null;
  const used = new Set(lt.used ?? []);
  if (used.size >= STARTUP_TIPS.length) return null;

  const start = ((lt.index ?? 0) % STARTUP_TIPS.length + STARTUP_TIPS.length) % STARTUP_TIPS.length;
  for (let offset = 0; offset < STARTUP_TIPS.length; offset++) {
    const idx = (start + offset) % STARTUP_TIPS.length;
    const tip = STARTUP_TIPS[idx];
    if (!used.has(tip.id)) {
      return { tip, nextIndex: (idx + 1) % STARTUP_TIPS.length };
    }
  }
  return null;
}

/** Navigates directly to a place where the user can try the highlighted tip. */
export async function runTipAction(id: LaunchTipFeature): Promise<void> {
  const st = useStore.getState();
  if (id === "searchSubscribe") {
    if (st.view.kind === "episode" || st.view.kind === "settings") st.go({ kind: "latest" });
    window.setTimeout(() => {
      const inp = document.querySelector<HTMLInputElement>(".top-search input");
      inp?.focus();
      inp?.select();
    }, 60);
    return;
  }
  if (id === "saveWord") {
    st.openSettings("learn");
    return;
  }
  if (st.current) {
    st.openEpisode(st.current);
    return;
  }
  try {
    const recent = await api.recentEpisodes();
    const first: Episode | undefined = recent[0];
    if (first) {
      st.openEpisode(first);
      return;
    }
  } catch {
    // Fallback below
  }
  st.go({ kind: "discover" });
  st.notify(t("先选一档想听的节目吧"));
}
