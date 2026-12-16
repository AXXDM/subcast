import { useEffect, useRef, useState } from "react";
import { getVersion } from "@tauri-apps/api/app";
import { useShallow } from "zustand/react/shallow";
import { X } from "lucide-react";
import { RECENT_HIGHLIGHTS } from "../lib/changelog";
import { t } from "../lib/i18n";
import { anim, SPRING } from "../lib/motion";
import { useStore } from "../store";
import { useVideoDock } from "./VideoDock";

/** Post-upgrade first-launch summary card anchored bottom-right. */
export function WhatsNewCard({ onVisibilityChange }: { onVisibilityChange?: (open: boolean) => void }) {
  const { ready, introOpen, settings, current, view, saveSettings } = useStore(
    useShallow((s) => ({
      ready: s.ready,
      introOpen: s.introOpen,
      settings: s.settings,
      current: s.current,
      view: s.view,
      saveSettings: s.saveSettings,
    })),
  );
  const floatingId = useVideoDock((d) => d.floating?.ep.id);
  const [version, setVersion] = useState<string | null>(null);
  const checkedRef = useRef(false);
  const cardRef = useRef<HTMLDivElement>(null);

  const miniVisible = !!(current && !(view.kind === "episode" && view.id === current.id) && !(current.videoId && floatingId === current.id));

  useEffect(() => {
    if (!ready || introOpen || checkedRef.current) return;
    checkedRef.current = true;
    void getVersion()
      .then((ver) => {
        if (!ver) return;
        const prev = useStore.getState().settings.lastSeenVersion;
        if (!prev) {
          void saveSettings({ lastSeenVersion: ver }, true);
          return;
        }
        if (prev !== ver) {
          setVersion(ver);
          onVisibilityChange?.(true);
        }
      })
      .catch(() => {});
  }, [ready, introOpen, settings.lastSeenVersion, saveSettings, onVisibilityChange]);

  useEffect(() => {
    if (!version || !cardRef.current) return;
    anim(cardRef.current, [{ opacity: 0, transform: "translateY(10px) scale(.92)" }, { opacity: 1, transform: "none" }], {
      duration: 380,
      delay: 250,
      easing: SPRING,
    });
    const items = [...cardRef.current.querySelectorAll("li")];
    items.forEach((li, k) =>
      anim(li, [{ opacity: 0, transform: "translateX(-4px)" }, { opacity: 1, transform: "none" }], {
        duration: 240,
        delay: 480 + k * 50,
      }),
    );
  }, [version]);

  if (!version || introOpen) return null;

  const close = (openLog = false) => {
    const ver = version;
    void saveSettings({ lastSeenVersion: ver });
    const a = anim(cardRef.current, [{ opacity: 1, transform: "none" }, { opacity: 0, transform: "translateY(8px) scale(.96)" }], {
      duration: 180,
    });
    const finish = () => {
      setVersion(null);
      onVisibilityChange?.(false);
      if (openLog) useStore.getState().openChangelog();
    };
    if (a) a.onfinish = finish;
    else finish();
  };

  return (
    <div ref={cardRef} className={`float-card whatsnew-card${miniVisible ? " above-mini" : ""}`} role="status">
      <div className="whatsnew-head">
        <b>{t("已更新到 {version}", { version })}</b>
        <button type="button" className="icon-btn sm" aria-label={t("关闭")} onClick={() => close(false)}>
          <X size={14} />
        </button>
      </div>
      <ul className="whatsnew-list">
        {RECENT_HIGHLIGHTS.map((item) => (
          <li key={item}>{t(item)}</li>
        ))}
      </ul>
      <div className="row-actions">
        <button type="button" className="btn sm primary" onClick={() => close(true)}>
          {t("看看变化")}
        </button>
        <button type="button" className="btn sm ghost" onClick={() => close(false)}>
          {t("知道了")}
        </button>
      </div>
    </div>
  );
}
