// Settings › 通用 › 外观: resolves "auto" / "light" / "dark" into `data-theme` on <html> and caches the choice
// in localStorage so index.html can apply it before the first paint (zero FOUC).
import { useEffect } from "react";
import { useStore } from "../store";
import type { ThemeSetting } from "./settings";

const THEME_KEY = "subcast.theme";

export function resolveTheme(pref: ThemeSetting = "auto"): "light" | "dark" {
  if (pref === "light" || pref === "dark") return pref;
  return window.matchMedia?.("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

export function applyTheme(pref: ThemeSetting = "auto") {
  document.documentElement.dataset.theme = resolveTheme(pref);
  try { localStorage.setItem(THEME_KEY, pref); } catch { /* private mode or quota full */ }
}

export function initThemeFromCache() {
  let cached: ThemeSetting = "auto";
  try {
    const raw = localStorage.getItem(THEME_KEY);
    if (raw === "light" || raw === "dark" || raw === "auto") cached = raw;
  } catch { /* ignore */ }
  applyTheme(cached);
}

export function useThemeSetting() {
  const pref = useStore((s) => s.settings.theme ?? "auto");
  useEffect(() => {
    applyTheme(pref);
    if (pref !== "auto" || !window.matchMedia) return;
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const onChange = () => applyTheme("auto");
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, [pref]);
}
