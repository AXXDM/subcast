/**
 * [INPUT]: depends on api.alignerStatus/alignerEnsure (Tauri aligner_status/aligner_ensure), the store's settings
 *          (asrAlign, asrEngine) and saveSettings, sizeMb from lib/format, t from lib/i18n.
 * [OUTPUT]: exports AlignerRow, the 设置 › 语音识别 row「时间轴精对齐」: state of the forced aligner and its switch.
 * [POS]: a leaf of SettingsDialog's speech-recognition section. The download runs in Rust (wordalign.rs) without
 *        asking; this row only shows its state, polls while it downloads and flips the setting.
 * [PROTOCOL]: Update this header on change, then check CLAUDE.md
 */
import { useEffect, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { api, type AlignerStatus } from "../lib/api";
import { sizeMb } from "../lib/format";
import { t } from "../lib/i18n";
import { useStore } from "../store";

function note(s: AlignerStatus | null, on: boolean): string {
  if (!on) return t("已关闭：按语音能量估算句子时间");
  if (!s) return "";
  switch (s.state) {
    case "ready": return t("已启用：字幕按每个词的真实发声时间断句");
    case "downloading": return t("正在后台下载对齐模型（{pct}%）", { pct: s.total ? Math.round((s.received / s.total) * 100) : 0 });
    case "failed": return t("对齐模型下载失败，可重试；识别照常进行");
    case "missing": return t("需要时在后台下载约 {size} 的对齐模型", { size: sizeMb(s.sizeMb) });
    default: return t("使用 Qwen3-ASR 或 DeepSeek 识别时自动启用");
  }
}

export function AlignerRow() {
  const { on, engine, saveSettings } = useStore(useShallow((s) => ({ on: s.settings.asrAlign !== false, engine: s.settings.asrEngine, saveSettings: s.saveSettings })));
  const [status, setStatus] = useState<AlignerStatus | null>(null);
  // Saving settings settles the download in Rust (the set_settings command); read the state once that save has landed.
  useEffect(() => {
    const id = window.setTimeout(() => void api.alignerEnsure().then(setStatus).catch(() => {}), 400);
    return () => window.clearTimeout(id);
  }, [on, engine]);
  useEffect(() => {
    if (status?.state !== "downloading") return;
    const id = window.setInterval(() => void api.alignerStatus().then(setStatus).catch(() => {}), 1500);
    return () => window.clearInterval(id);
  }, [status?.state]);
  return (
    <div className="ls-group aligner-row">
      <div className="ls-row sg-row">
        <div className="sg-text">
          <p className="sg-title">{t("时间轴精对齐")}</p>
          <p className="muted small sg-sub">{note(status, on)}</p>
        </div>
        {on && status?.state === "failed" && (
          <button className="btn ghost sm" onClick={() => void api.alignerEnsure().then(setStatus).catch(() => {})}>{t("重试")}</button>
        )}
        <button type="button" role="switch" aria-checked={on} aria-label={t("时间轴精对齐")} className={`switch ${on ? "on" : ""}`} onClick={() => void saveSettings({ asrAlign: !on })}><span /></button>
      </div>
    </div>
  );
}
