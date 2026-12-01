// Desktop typography popover (`Aa`) for long-form reading surfaces (DeepRead & AI Article).
import { useEffect, useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { Type } from "lucide-react";
import { t } from "../lib/i18n";
import { useStore } from "../store";
import { Tooltip } from "./Tooltip";

export function ReadPrefsButton() {
  const { readFont, readSize, readLeading, readPaper, saveSettings } = useStore(
    useShallow((s) => ({
      readFont: s.settings.readFont ?? "sans",
      readSize: s.settings.readSize ?? "md",
      readLeading: s.settings.readLeading ?? "normal",
      readPaper: s.settings.readPaper ?? "default",
      saveSettings: s.saveSettings,
    })),
  );
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (!box.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") { e.stopPropagation(); setOpen(false); }
    };
    document.addEventListener("pointerdown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  return (
    <div className="pop-wrap" ref={box}>
      <Tooltip label={t("阅读排版")} disabled={open}>
        <button
          type="button"
          className={`btn ghost sm ${open ? "on" : ""}`}
          aria-haspopup="dialog"
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
        >
          <Type size={13} /> Aa
        </button>
      </Tooltip>
      {open && (
        <div className="pop-card read-prefs-pop" role="dialog" aria-label={t("阅读排版")}>
          <div className="rp-row">
            <span className="rp-label">{t("字体")}</span>
            <div className="seg-control sm">
              {([
                ["sans", t("黑体")],
                ["serif", t("思源宋体")],
                ["kai", t("霞鹜文楷")],
              ] as const).map(([id, label]) => (
                <button key={id} type="button" className={readFont === id ? "on" : ""} onClick={() => void saveSettings({ readFont: id })}>
                  {label}
                </button>
              ))}
            </div>
          </div>
          <div className="rp-row">
            <span className="rp-label">{t("字号")}</span>
            <div className="seg-control sm">
              {([
                ["sm", t("小")],
                ["md", t("适中")],
                ["lg", t("大")],
              ] as const).map(([id, label]) => (
                <button key={id} type="button" className={readSize === id ? "on" : ""} onClick={() => void saveSettings({ readSize: id })}>
                  {label}
                </button>
              ))}
            </div>
          </div>
          <div className="rp-row">
            <span className="rp-label">{t("行距")}</span>
            <div className="seg-control sm">
              {([
                ["tight", t("紧凑")],
                ["normal", t("适中")],
                ["loose", t("舒展")],
              ] as const).map(([id, label]) => (
                <button key={id} type="button" className={readLeading === id ? "on" : ""} onClick={() => void saveSettings({ readLeading: id })}>
                  {label}
                </button>
              ))}
            </div>
          </div>
          <div className="rp-row">
            <span className="rp-label">{t("纸面")}</span>
            <div className="seg-control sm">
              {([
                ["default", t("默认")],
                ["paper", t("暖纸")],
              ] as const).map(([id, label]) => (
                <button key={id} type="button" className={readPaper === id ? "on" : ""} onClick={() => void saveSettings({ readPaper: id })}>
                  {label}
                </button>
              ))}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
