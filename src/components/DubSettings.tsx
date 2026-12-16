/**
 * [INPUT]: depends on the store (settings, saveSettings, notify); dubTest/clearDubCache from ../lib/api; DUB_MODEL,
 *          dubPrompt and the Dub* preset types from ../lib/settings; KeyField, NO_AUTO from ./KeyField; stopDub from ../lib/dub.
 * [OUTPUT]: exports DubSettings, the 设置 › AI 配音 page.
 * [POS]: everything AI 配音 needs, in the 朗读 page's shape: a one-line lede, the key block (with 获取 Key), one
 *        检查连接 button whose failure names its own fix (去开通 / 获取 Key); then the dub itself as dropdowns
 *        (说话风格, 情绪, 人名读法: presets that build the prompt in settings.ts) and 贴合原句时长; 高级设置 folds the
 *        model id, concurrency, the cache and 自定义提示词, which replaces the presets with the user's own prompt.
 *        Picking a preset while that is on goes back to the presets (the custom text stays), so nothing is locked. The model is a setting of its own (not a 朗读 engine): it
 *        voices episodes in the speaker's voice, not text in a preset one.
 * [PROTOCOL]: Update this header on change, then check CLAUDE.md
 */
import { useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { Check, ChevronDown, ExternalLink, Languages, Loader2 } from "lucide-react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { convertFileSrc } from "@tauri-apps/api/core";
import { api } from "../lib/api";
import { DUB_MODEL, dubPrompt, type DubConfig, type DubEmotion, type DubNames, type DubStyle } from "../lib/settings";
import { stopDub } from "../lib/dub";
import { useStore } from "../store";
import { t, tk, tr } from "../lib/i18n";
import { KeyField, NO_AUTO } from "./KeyField";

const KEY_URL = "https://ark.volcengine.com/region:cn-beijing/apikey";
const OPEN_URL = "https://ark.volcengine.com/region:cn-beijing/openManagement?LLM=%7B%7D&advancedActiveKey=model";
const DOC_URL = "https://ark.volcengine.com/region:cn-beijing/docs/seed-audio-1-5";

const STYLES: [DubStyle, string][] = [["chat", tk("自然聊天")], ["host", tk("主持讲述")], ["story", tk("讲故事")], ["calm", tk("平静舒缓")]];
const EMOTIONS: [DubEmotion, string][] = [["follow", tk("跟随原声")], ["subtle", tk("克制")], ["vivid", tk("更饱满")]];
const NAMES: [DubNames, string][] = [["zh", tk("中文译名")], ["en", tk("保留英文")]];

/** A settings row with a dropdown on the right. */
function PickRow<V extends string>({ title, sub, value, options, onPick }: {
  title: string; sub: string; value: V; options: [V, string][]; onPick: (v: V) => void;
}) {
  return (
    <div className="ls-row sg-row">
      <div className="sg-text">
        <p className="sg-title">{title}</p>
        <p className="muted small sg-sub">{sub}</p>
      </div>
      <select aria-label={title} value={value} onChange={(e) => onPick(e.target.value as V)}>
        {options.map(([v, label]) => <option key={v} value={v}>{tr(label)}</option>)}
      </select>
    </div>
  );
}

type CheckState = { state: "idle" | "busy" | "ok" | "error"; msg?: string };

/** The console page that fixes a failed check: activation, or the key. */
function fixFor(msg: string): { label: string; url: string } | null {
  if (/开通/.test(msg)) return { label: t("去开通"), url: OPEN_URL };
  if (/API Key|方舟/.test(msg)) return { label: t("获取 Key"), url: KEY_URL };
  return null;
}

export function DubSettings() {
  const { settings, saveSettings, notify } = useStore(useShallow((s) => ({ settings: s.settings, saveSettings: s.saveSettings, notify: s.notify })));
  const dub = settings.dub;
  const save = (patch: Partial<DubConfig>) => void saveSettings({ dub: { ...dub, ...patch } });
  const [check, setCheck] = useState<CheckState>({ state: "idle" });
  const [advanced, setAdvanced] = useState(false);

  const runCheck = async () => {
    setCheck({ state: "busy" });
    try {
      const r = await api.dubTest(dub.model);
      setCheck({ state: "ok" });
      void new Audio(convertFileSrc(r.path)).play().catch(() => {});
    } catch (e) {
      setCheck({ state: "error", msg: String(e) });
    }
  };
  // A preset picked while the custom prompt is on means "use the presets again"; the custom text is kept for later.
  const pick = (patch: Partial<DubConfig>) => {
    save({ ...patch, custom: false });
    if (dub.custom) notify(t("已改回按选项配音，自定义提示词仍保留在高级设置里"));
  };
  const presetSub = (sub: string) => (dub.custom ? t("现在用的是自定义提示词，选一项即改回选项") : sub);
  const fix = check.state === "error" && check.msg ? fixFor(check.msg) : null;

  return (
    <>
      <p className="muted small">
        {t("用原主播的声音和语气，把外语节目说成中文。在播放条点")} <Languages size={12} className="inline-icon" /> {t("开启。")}
      </p>

      <section className="setup-block">
        <div className="setup-head">
          <p className="setup-title">{t("火山方舟 API Key")}</p>
          <button type="button" className="link-btn small" onClick={() => void openUrl(KEY_URL)}>
            <ExternalLink size={11} /> {t("获取 Key")}
          </button>
        </div>
        <KeyField account="dub.ark" placeholder={t("粘贴方舟 API Key")} shared={{ account: "doubao", name: t("豆包（火山方舟）") }} />
        <p className="muted small">
          {t("首次使用需在方舟开通 Seed-Audio 1.5 模型。")}{" "}
          <button type="button" className="link-btn small" onClick={() => void openUrl(OPEN_URL)}>{t("去开通")} <ExternalLink size={11} /></button>
        </p>
        <div className="dub-check">
          <button type="button" className="btn sm" disabled={check.state === "busy"} onClick={() => void runCheck()}>
            {check.state === "busy" && <Loader2 size={13} className="spin" />} {t("检查连接")}
          </button>
          {check.state === "ok" && <span className="ok-text small"><Check size={13} /> {t("可以用了，正在播放试听")}</span>}
        </div>
        {check.state === "error" && check.msg && (
          <div className="dub-error">
            <span>{tr(check.msg)}</span>
            {fix && <button type="button" className="link-btn small" onClick={() => void openUrl(fix.url)}>{fix.label} <ExternalLink size={11} /></button>}
          </div>
        )}
      </section>

      <section className="setup-block">
        <p className="setup-title">{t("配音")}</p>
        <div className="ls-group">
          <div className="ls-row sg-row">
            <div className="sg-text">
              <p className="sg-title">{t("口语化改写")}</p>
              <p className="muted small sg-sub">{t("先把译文改成地道的中文口语再配音，字幕同步显示。关闭则照译文念。")}</p>
            </div>
            <button type="button" role="switch" aria-checked={dub.rewrite} aria-label={t("口语化改写")} className={`switch ${dub.rewrite ? "on" : ""}`} onClick={() => save({ rewrite: !dub.rewrite })}><span /></button>
          </div>
          <PickRow title={t("说话风格")} sub={presetSub(t("配音用什么口吻说"))} value={dub.style} options={STYLES} onPick={(style) => pick({ style })} />
          <PickRow title={t("情绪")} sub={presetSub(t("以原声为准，可以收一点或放一点"))} value={dub.emotion} options={EMOTIONS} onPick={(emotion) => pick({ emotion })} />
          <PickRow title={t("人名读法")} sub={t("比如 Jensen Huang 说成“黄仁勋”还是保留英文")} value={dub.names} options={NAMES} onPick={(names) => save({ names })} />
          <div className="ls-row sg-row">
            <div className="sg-text">
              <p className="sg-title">{t("贴合原句时长")}</p>
              <p className="muted small sg-sub">{t("每句配音和原句一样长，播放不卡顿。关闭则按自然语速说，长句会停下等它说完。")}</p>
            </div>
            <button type="button" role="switch" aria-checked={dub.fit} aria-label={t("贴合原句时长")} className={`switch ${dub.fit ? "on" : ""}`} onClick={() => save({ fit: !dub.fit })}><span /></button>
          </div>
        </div>
        <p className="muted small">{t("点击后生成整集配音，按生成时长计费（参考价 ¥1/分钟）；配好的句子存在本机，重听免费。")}</p>
      </section>

      <div className="row-actions">
        <span className="spacer" />
        <button type="button" className="adv-toggle" aria-expanded={advanced} onClick={() => setAdvanced(!advanced)}>
          <ChevronDown size={12} className={advanced ? "flip" : ""} /> {t("高级设置")}
        </button>
      </div>
      {advanced && (
        <div className="adv-body">
          <label>
            <span>{t("模型 ID")}</span>
            <input {...NO_AUTO} value={dub.model} placeholder={DUB_MODEL} onChange={(e) => save({ model: e.target.value })} />
          </label>
          <label>
            <span>{t("同时生成")}</span>
            <select className="dub-jobs" value={dub.jobs} onChange={(e) => save({ jobs: Number(e.target.value) })}>
              {[1, 2, 3, 4, 5].map((n) => <option key={n} value={n}>{t("{n} 句", { n })}</option>)}
            </select>
          </label>
          <div className="ls-group">
            <div className="ls-row sg-row">
              <div className="sg-text">
                <p className="sg-title">{t("自定义提示词")}</p>
                <p className="muted small sg-sub">{t("完全自己写配音提示词，上面的风格和情绪不再生效。")}</p>
              </div>
              <button type="button" role="switch" aria-checked={dub.custom} aria-label={t("自定义提示词")} className={`switch ${dub.custom ? "on" : ""}`}
                onClick={() => save(dub.custom ? { custom: false } : { custom: true, prompt: dub.prompt.trim() ? dub.prompt : dubPrompt({ ...dub, custom: false }) })}><span /></button>
            </div>
          </div>
          {dub.custom && (
            <div className="dub-field">
              <textarea aria-label={t("自定义提示词")} className="cp-instr" rows={7} value={dub.prompt} onChange={(e) => save({ prompt: e.target.value })} />
              <span>
                {t("{line} 是台词，{emo} 是表演提示，{dur} 是原句秒数，@音频1 是这句的原声。")}{" "}
                <button type="button" className="link-btn small" onClick={() => save({ prompt: dubPrompt({ ...dub, custom: false }) })}>{t("按当前选项重新生成")}</button>
              </span>
            </div>
          )}
          <div className="dub-check">
            <button type="button" className="btn ghost sm" onClick={async () => { stopDub(); await api.clearDubCache(); notify(t("已清除生成的配音")); }}>{t("清除已生成的配音")}</button>
            <span className="spacer" />
            <button type="button" className="link-btn small" onClick={() => void openUrl(DOC_URL)}>{t("模型文档")} <ExternalLink size={11} /></button>
          </div>
        </div>
      )}
    </>
  );
}
