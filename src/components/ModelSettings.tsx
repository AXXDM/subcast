// Settings › AI 模型: what answers questions and translates, in plain words. Local agents the listener already has
// (Claude Code and the like) come first and need no key; API services follow, the long list folded away.
import { useEffect, useMemo, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { Check, ChevronDown, Copy, Loader2, RefreshCw, TerminalSquare } from "lucide-react";
import { invoke } from "@tauri-apps/api/core";
import { openUrl } from "@tauri-apps/plugin-opener";
import { api, errorText, llmChat, type Provider } from "../lib/api";
import { AGENTS, agentOf, agentProvider, agentProviderId, detectAgents, useAgents, type AgentKind, type FoundAgent } from "../lib/agents";
import { GROUPS } from "../lib/settings";
import { refineEnabled, resolveRefineConcurrency } from "../lib/refineJob";
import { DefaultButton } from "./KeyField";
import { Seg } from "./ReadingSettings";
import { Mark } from "./ProviderMark";
import { defaultModelOf, defaultProviderId, useStore } from "../store";
import { t, tk, tr, useLang } from "../lib/i18n";

const RECOMMENDED = ["deepseek", "bilibili", "siliconflow", "openrouter"];
/** How many entries each list shows before 「更多」. */
const SHOWN = 3;

const STATUS: Record<FoundAgent["login"], { text: string; tone: "ok" | "warn" | "idle" }> = {
  ready: { text: tk("可用"), tone: "ok" },
  needsLogin: { text: tk("需要登录"), tone: "warn" },
  unknown: { text: tk("待确认"), tone: "idle" },
};

export function ModelSettings({ ProviderEditor }: { ProviderEditor: (props: { p: Provider; onChange: (p: Provider) => void; onKeyChange?: () => void }) => React.ReactElement }) {
  const { settings, saveSettings } = useStore(useShallow((s) => ({ settings: s.settings, saveSettings: s.saveSettings })));
  const { found, checking } = useAgents();
  useLang((s) => s.lang);
  const defId = defaultProviderId(settings);
  const defModel = defaultModelOf(settings);
  const [editing, setEditing] = useState<string>(defId);
  const [more, setMore] = useState(false);
  const [moreAgents, setMoreAgents] = useState(false);
  const [keys, setKeys] = useState<Record<string, boolean>>({});
  const [keyRev, setKeyRev] = useState(0);
  useEffect(() => { if (found == null) void detectAgents(); }, []);
  const apiProviders = useMemo(() => Object.values(settings.providers).filter((p) => p.protocol !== "cli"), [settings.providers]);
  useEffect(() => {
    void Promise.all(apiProviders.filter((p) => p.needsKey).map(async (p) => [p.id, await api.hasApiKey(p.id)] as const)).then((r) => setKeys(Object.fromEntries(r)));
  }, [apiProviders.length, editing, keyRev]);

  const google = settings.translateMode === "google";
  const used = (id: string) => {
    const isDef = defId === id;
    const isChat = settings.chatProvider === id;
    const isArticle = settings.articleProvider === id;
    const isGuide = settings.guideProvider === id;
    const isChapters = settings.chaptersProvider === id;
    const isTrans = settings.translateProvider === id && !google;
    const tags = [
      isDef && t("全局默认"),
      isChat && t("问答"),
      isArticle && t("精读"),
      isGuide && t("导读"),
      isChapters && t("章节"),
      isTrans && t("翻译"),
    ].filter(Boolean) as string[];
    return tags.join("·");
  };
  const ready = (p: Provider) => !p.needsKey || keys[p.id];
  const inUse = (id: string) =>
    defId === id
    || settings.chatProvider === id
    || settings.articleProvider === id
    || settings.guideProvider === id
    || settings.chaptersProvider === id
    || settings.translateProvider === id;
  // Up front: what's in use, then what has a key, then the recommended ones; three at most (plus the open one).
  const rank = (p: Provider) => (inUse(p.id) ? 0 : p.needsKey && keys[p.id] ? 1 : RECOMMENDED.includes(p.id) ? 2 + RECOMMENDED.indexOf(p.id) : 9);
  const ranked = apiProviders.filter((p) => p.id !== "custom" && rank(p) < 9).sort((a, b) => rank(a) - rank(b));
  const mine = ranked.filter((p, i) => i < SHOWN || p.id === editing);
  const rest = apiProviders.filter((p) => !mine.includes(p) && p.id !== "custom");
  const custom = settings.providers.custom;
  // Local agents: the one in use, then ready, then needing login, then unconfirmed.
  const order = { ready: 1, needsLogin: 2, unknown: 3 } as const;
  const agents = [...(found ?? [])].sort((a, b) => (inUse(agentProviderId(a.kind)) ? 0 : order[a.login]) - (inUse(agentProviderId(b.kind)) ? 0 : order[b.login]));
  const shownAgents = moreAgents ? agents : agents.filter((f, i) => i < SHOWN || agentProviderId(f.kind) === editing);
  const p = settings.providers[editing];
  const agent = agentOf(p);
  // Lazy: the address and model fields call this on every keystroke.
  const update = (np: Provider) => void saveSettings({
    providers: { ...settings.providers, [np.id]: np },
    ...(np.id === defId && np.model !== p?.model ? { defaultModel: "" } : {}),
    ...(np.id === settings.chatProvider && np.model !== p?.model ? { chatModel: "" } : {}),
    ...(np.id === settings.articleProvider && np.model !== p?.model ? { articleModel: "" } : {}),
    ...(np.id === settings.guideProvider && np.model !== p?.model ? { guideModel: "" } : {}),
    ...(np.id === settings.chaptersProvider && np.model !== p?.model ? { chaptersModel: "" } : {}),
    ...(np.id === settings.translateProvider && np.model !== p?.model ? { translateModel: "" } : {}),
  }, true);
  const nameOf = (id: string) => { const x = settings.providers[id]; return x ? tr(x.name) : ""; };
  const labelWithModel = (pid: string, override?: string) => {
    const base = nameOf(pid) || t("没有设置");
    const m = override || settings.providers[pid]?.model;
    return m ? `${base} (${m.split("/").pop()})` : base;
  };
  const effChatId = settings.chatProvider || defId;
  const effArticleId = settings.articleProvider || defId;
  const effGuideId = settings.guideProvider || defId;
  const effChaptersId = settings.chaptersProvider || defId;
  const effTranslateId = settings.translateProvider || defId;
  const effTranslateModel = settings.translateModel || (!settings.translateProvider ? defModel : "");
  const overrideSummary = [
    (settings.chatProvider || settings.chatModel) && `${t("问答")}：${labelWithModel(effChatId, settings.chatModel || (!settings.chatProvider ? defModel : ""))}`,
    (settings.articleProvider || settings.articleModel) && `${t("精读")}：${labelWithModel(effArticleId, settings.articleModel || (!settings.articleProvider ? defModel : ""))}`,
    (settings.guideProvider || settings.guideModel) && `${t("导读")}：${labelWithModel(effGuideId, settings.guideModel || (!settings.guideProvider ? defModel : ""))}`,
    (settings.chaptersProvider || settings.chaptersModel) && `${t("章节")}：${labelWithModel(effChaptersId, settings.chaptersModel || (!settings.chaptersProvider ? defModel : ""))}`,
    (google || settings.translateProvider || settings.translateModel) && `${t("翻译")}：${google ? t("谷歌翻译（免费）") : labelWithModel(effTranslateId, effTranslateModel)}`,
  ].filter(Boolean) as string[];
  // Every model the listener can actually pick: detected agents plus API services that are ready.
  const choices = [
    ...(found ?? []).map((f) => ({ id: agentProviderId(f.kind), name: AGENTS[f.kind].name })),
    ...apiProviders.filter(ready).map((x) => ({ id: x.id, name: tr(x.name) })),
  ];
  const withCurrent = (id: string) => (choices.some((c) => c.id === id) || !settings.providers[id] ? choices : [...choices, { id, name: nameOf(id) }]);
  const modelOptions = (providerId: string, selectedModel?: string) => {
    const prov = settings.providers[providerId];
    if (!prov) return [];
    return [...new Set([prov.model, selectedModel ?? "", ...(prov.models ?? [])])].filter(Boolean);
  };
  const defaultModels = modelOptions(defId, defModel);
  const translateModels = google ? [] : modelOptions(effTranslateId, effTranslateModel);
  const refining = refineEnabled(settings);

  const taskRows = [
    { key: "chat", label: t("问答"), hint: t("单集对话与跨播客研究"), pKey: "chatProvider" as const, mKey: "chatModel" as const, pVal: settings.chatProvider ?? "", mVal: settings.chatModel ?? "", effId: effChatId, ariaP: t("问答服务商"), ariaM: t("问答模型") },
    { key: "article", label: t("AI 精读"), hint: t("杂志级深度解读长文"), pKey: "articleProvider" as const, mKey: "articleModel" as const, pVal: settings.articleProvider ?? "", mVal: settings.articleModel ?? "", effId: effArticleId, ariaP: t("精读服务商"), ariaM: t("精读模型") },
    { key: "guide", label: t("AI 导读"), hint: t("一句话总结与时间线"), pKey: "guideProvider" as const, mKey: "guideModel" as const, pVal: settings.guideProvider ?? "", mVal: settings.guideModel ?? "", effId: effGuideId, ariaP: t("导读服务商"), ariaM: t("导读模型") },
    { key: "chapters", label: t("AI 章节"), hint: t("按文稿自动划分章节"), pKey: "chaptersProvider" as const, mKey: "chaptersModel" as const, pVal: settings.chaptersProvider ?? "", mVal: settings.chaptersModel ?? "", effId: effChaptersId, ariaP: t("章节服务商"), ariaM: t("章节模型") },
  ];

  return (
    <div className="ms">
      <div className="ms-uses">
        <div className="ms-use">
          <b>{t("全局默认：{name}", { name: labelWithModel(defId, defModel) })}</b>
          <span className="muted small">
            {overrideSummary.length
              ? ` · ${overrideSummary.join(" · ")}`
              : ` · ${t("覆盖问答、精读、导读、章节、翻译及未来新 AI 功能")}`}
          </span>
        </div>
        {settings.autoPicked && defId === settings.autoPicked && !settings.modelChosen && (
          <p className="ms-auto small">{t("检测到你已登录 {name}，已自动设为全局默认模型。", { name: nameOf(settings.autoPicked) })}</p>
        )}
      </div>
      <div className="ms-split">
        <aside className="ms-list">
          <div className="ms-group-h">
            <span>{t("本机 AI")}<em>{t("用你已有的订阅，不需要 Key")}</em></span>
            <button className="icon-btn sm" title={t("重新检测")} aria-label={t("重新检测")} onClick={() => void detectAgents()} disabled={checking}>{checking ? <Loader2 size={13} className="spin" /> : <RefreshCw size={13} />}</button>
          </div>
          {found == null ? <p className="muted small ms-empty"><Loader2 size={12} className="spin" /> {t("正在查找本机的 AI 工具…")}</p>
            : found.length === 0 ? <p className="muted small ms-empty">{t("没有找到。装好 Claude Code 或 Codex 并登录后，点上面的刷新。")}</p>
            : shownAgents.map((f) => {
              const id = agentProviderId(f.kind);
              const st = STATUS[f.login];
              return (
                <button key={f.kind} className={`ms-item ${editing === id ? "on" : ""}`} onClick={() => setEditing(id)}>
                  <Mark id={id} name={AGENTS[f.kind].name} />
                  <span className="ms-item-name">{AGENTS[f.kind].name}<small>{used(id) || t(st.text)}</small></span>
                  <span className={`ms-dot ${st.tone}`} aria-label={t(st.text)} />
                </button>
              );
            })}
          {(moreAgents ? agents.length > SHOWN : agents.length > shownAgents.length) && <button className="ms-more" aria-expanded={moreAgents} onClick={() => setMoreAgents(!moreAgents)}><ChevronDown size={13} className={moreAgents ? "flip" : ""} /> {moreAgents ? t("收起") : t("更多（{n}）", { n: agents.length - shownAgents.length })}</button>}
          <div className="ms-group-h"><span>{t("API 模型")}<em>{t("填 Key 使用，按量付费")}</em></span></div>
          {mine.map((x) => (
            <button key={x.id} className={`ms-item ${editing === x.id ? "on" : ""}`} onClick={() => setEditing(x.id)}>
              <Mark id={x.id} name={tr(x.name)} />
              <span className="ms-item-name">{tr(x.name)}<small>{used(x.id) || (ready(x) ? t("已填 Key") : t("未设置"))}</small></span>
              <span className={`ms-dot ${ready(x) ? "ok" : "idle"}`} />
            </button>
          ))}
          {custom && (
            <button className={`ms-item slim ${editing === custom.id ? "on" : ""}`} onClick={() => setEditing(custom.id)}>
              <Mark id={custom.id} name={tr(custom.name)} size={20} />
              <span className="ms-item-name">{tr(custom.name)}</span>
            </button>
          )}
          <button className="ms-more" aria-expanded={more} onClick={() => setMore(!more)}><ChevronDown size={13} className={more ? "flip" : ""} /> {more ? t("收起") : t("更多服务商（{n}）", { n: rest.length })}</button>
          {more && GROUPS.map((g) => {
            const list = rest.filter((x) => (x.group ?? "provider") === g.id);
            return list.length ? (
              <div key={g.id}>
                <p className="ms-sub-h">{t(g.name)}</p>
                {list.map((x) => (
                  <button key={x.id} className={`ms-item slim ${editing === x.id ? "on" : ""}`} onClick={() => setEditing(x.id)}>
                    <Mark id={x.id} name={tr(x.name)} size={20} />
                    <span className="ms-item-name">{tr(x.name)}</span>
                  </button>
                ))}
              </div>
            ) : null;
          })}
        </aside>
        <section className="ms-detail">
          {agent ? <AgentDetail kind={agent} found={found?.find((f) => f.kind === agent)} p={p ?? agentProvider(agent)} onChange={update} />
            : p ? (
              <>
                <div className="ms-head"><Mark id={p.id} name={tr(p.name)} size={36} /><div><p className="ms-title">{tr(p.name)}</p><p className="muted small">{p.needsKey ? t("用你自己的 API Key，按用量付费给服务商。Key 只存在本机钥匙串。") : p.group === "local" ? t("在你电脑上运行的模型服务，不需要 Key。") : t("免费的在线服务，不需要 Key。")}</p></div></div>
                <ProviderEditor key={p.id} p={p} onChange={update} onKeyChange={() => setKeyRev((n) => n + 1)} />
              </>
            ) : null}
        </section>
      </div>
      <div className="setup-block ms-section ms-tasks">
        <p className="setup-title">{t("各功能模型分配")}</p>
        <p className="muted small">{t("全局默认自动覆盖所有未单独指定的功能（含未来新增 AI 功能）；问答也可在聊天框里随时切换。")}</p>
        <div className="ms-tasks-list">
          <div className="reading-row ms-task-head-row">
            <span />
            <div className="ms-task-hdr"><span>{t("服务商")}</span><span>{t("模型")}</span></div>
          </div>
          <div className="reading-row ms-task-row ms-task-default">
            <div className="ms-task-label">
              <span>{t("全局默认")}</span>
              <span className="muted small">{t("所有 AI 功能的统一兜底模型")}</span>
            </div>
            <div className="ms-task-ctrls">
              <select aria-label={t("全局默认服务商")} value={defId} onChange={(e) => void saveSettings({ defaultProvider: e.target.value, defaultModel: "", modelChosen: true })}>
                {withCurrent(defId).map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
              </select>
              {defaultModels.length > 0 && (
                <select aria-label={t("全局默认模型")} value={defModel || settings.providers[defId]?.model || ""} onChange={(e) => void saveSettings({ defaultModel: e.target.value === settings.providers[defId]?.model ? "" : e.target.value, modelChosen: true })}>
                  {defaultModels.map((m) => <option key={m} value={m}>{m}</option>)}
                </select>
              )}
            </div>
          </div>
          {taskRows.map((row) => {
            const opts = modelOptions(row.effId, row.mVal);
            const fallbackModel = !row.pVal
              ? (defModel || settings.providers[defId]?.model || t("跟随全局默认"))
              : (settings.providers[row.effId]?.model || t("默认模型"));
            return (
              <div key={row.key} className="reading-row ms-task-row">
                <div className="ms-task-label">
                  <span>{row.label}</span>
                  <span className="muted small">{row.hint}</span>
                </div>
                <div className="ms-task-ctrls">
                  <select aria-label={row.ariaP} value={row.pVal} onChange={(e) => void saveSettings({ [row.pKey]: e.target.value, [row.mKey]: "", modelChosen: true })}>
                    <option value="">{t("跟随全局默认（{name}）", { name: nameOf(defId) })}</option>
                    {withCurrent(row.effId).map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
                  </select>
                  {opts.length > 0 && (
                    <select aria-label={row.ariaM} value={row.mVal} onChange={(e) => void saveSettings({ [row.mKey]: e.target.value, modelChosen: true })}>
                      <option value="">{row.pVal ? fallbackModel : t("跟随全局默认")}</option>
                      {opts.map((m) => <option key={m} value={m}>{m}</option>)}
                    </select>
                  )}
                </div>
              </div>
            );
          })}
          <div className="reading-row ms-task-row">
            <div className="ms-task-label">
              <span>{t("字幕翻译")}</span>
              <span className="muted small">{t("双语字幕快翻与后台精修")}</span>
            </div>
            <div className="ms-task-ctrls">
              <select
                aria-label={t("字幕翻译服务商")}
                value={google ? "google" : (settings.translateProvider || "")}
                onChange={(e) => void saveSettings(
                  e.target.value === "google"
                    ? { translateMode: "google" }
                    : { translateMode: "auto", translateProvider: e.target.value, translateModel: "", refineModel: "", reviewModel: "", modelChosen: true },
                )}
              >
                <option value="">{t("跟随全局默认（{name}）", { name: nameOf(defId) })}</option>
                <option value="google">{t("谷歌翻译（免费）")}</option>
                {withCurrent(effTranslateId).map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
              </select>
              {!google && translateModels.length > 0 && (
                <select aria-label={t("字幕翻译模型")} value={settings.translateModel ?? ""} onChange={(e) => void saveSettings({ translateModel: e.target.value, modelChosen: true })}>
                  <option value="">{settings.translateProvider ? (settings.providers[effTranslateId]?.model || t("默认模型")) : t("跟随全局默认")}</option>
                  {translateModels.map((m) => <option key={m} value={m}>{m}</option>)}
                </select>
              )}
            </div>
          </div>
        </div>
      </div>

      <div className="setup-block ms-section">
        <p className="setup-title">{t("字幕翻译与精修")}</p>
        {google ? (
          <p className="muted small">{t("当前使用谷歌免费翻译，切换到 AI 模型后可开启边听边精修。")}</p>
        ) : (
          <>
            <div className="reading-row">
              <span>{t("翻译质量")}</span>
              <Seg
                value={refining ? "refine" : "fast"}
                options={[["fast", t("快速")], ["refine", t("边听边精修")]]}
                onChange={(v) => void saveSettings({ translateQuality: "fast", refine: v === "refine" })}
              />
            </div>
            <p className="muted small">
              {refining
                ? t("先快翻上屏，播放时后台按段重写、评审并统一术语，离开屏幕后无感替换。")
                : t("一遍翻完，速度最快、消耗最少。")}
            </p>
            {refining && (
              <div className="ms-sub-group">
                <div className="reading-row">
                  <span>{t("精修并发")}</span>
                  <Seg
                    value={String(settings.refineConcurrency ?? 0)}
                    options={[["0", t("自动")], ["2", "2"], ["4", "4"], ["6", "6"], ["8", "8"]]}
                    onChange={(v) => void saveSettings({ refineConcurrency: Number(v) || undefined })}
                  />
                </div>
                <p className="muted small">
                  {t("当前按 {n} 并发运行；遇到接口限流会自动降速。", {
                    n: resolveRefineConcurrency(settings, settings.providers[effTranslateId]),
                  })}
                </p>
                <div className="reading-row">
                  <span>{t("评审思考")}</span>
                  <Seg
                    value={settings.refineThinking ?? "off"}
                    options={[["off", t("关闭")], ["auto", t("自动")], ["high", t("深度")]]}
                    onChange={(v) => void saveSettings({ refineThinking: v })}
                  />
                </div>
                <p className="muted small">{t("关闭速度最快；开启深度思考会让评审更严格，但耗时和 token 明显增加。")}</p>
                {translateModels.length > 0 && (
                  <>
                    <div className="reading-row">
                      <span>{t("精修模型")}</span>
                      <select aria-label={t("精修模型")} value={settings.refineModel ?? ""} onChange={(e) => void saveSettings({ refineModel: e.target.value })}>
                        <option value="">{t("跟随翻译模型")}</option>
                        {translateModels.map((m) => <option key={m} value={m}>{m}</option>)}
                      </select>
                    </div>
                    <div className="reading-row">
                      <span>{t("评审模型")}</span>
                      <select aria-label={t("评审模型")} value={settings.reviewModel ?? ""} onChange={(e) => void saveSettings({ reviewModel: e.target.value })}>
                        <option value="">{t("跟随精修模型")}</option>
                        {translateModels.map((m) => <option key={m} value={m}>{m}</option>)}
                      </select>
                    </div>
                  </>
                )}
              </div>
            )}
          </>
        )}
      </div>

      <div className="setup-block ms-section">
        <p className="setup-title">{t("推理偏好")}</p>
        <div className="reading-row">
          <span>{t("思考模式")}</span>
          <Seg value={settings.thinkingMode ?? "auto"} options={[["auto", t("自动")], ["off", t("关闭")], ["high", t("深度")]]} onChange={(m) => void saveSettings({ thinkingMode: m })} />
        </div>
        <p className="muted small">{t("对支持推理的 DeepSeek / Claude / OpenAI / Gemini 模型生效：导读、精读、金句和跨播客研究可按需调节思考深度。")}</p>
      </div>
    </div>
  );
}

function AgentDetail({ kind, found, p, onChange }: { kind: AgentKind; found?: FoundAgent; p: Provider; onChange: (p: Provider) => void }) {
  const settings = useStore((s) => s.settings);
  const info = AGENTS[kind];
  const [login, setLogin] = useState(found?.login ?? "unknown");
  const [busy, setBusy] = useState<"probe" | "test" | null>(null);
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null);
  const [copied, setCopied] = useState(false);
  const [names, setNames] = useState<Record<string, string>>({});
  const nameOf = (m: string) => names[m] && names[m] !== m ? `${names[m]}（${m}）` : m;
  useEffect(() => { setLogin(found?.login ?? "unknown"); setResult(null); }, [kind, found?.login]);
  const id = agentProviderId(kind);
  const isGlobalDefault = defaultProviderId(settings) === id;
  const probe = async () => {
    setBusy("probe"); setResult(null);
    try { const r = await invoke<string>("probe_agent", { kind }); setLogin(r as FoundAgent["login"]); }
    catch (e) { setResult({ ok: false, text: errorText(e) }); } finally { setBusy(null); }
  };
  const test = async () => {
    setBusy("test"); setResult(null);
    const t0 = performance.now();
    try {
      const r = await llmChat({ provider: p, system: "Reply with one short word.", messages: [{ role: "user", content: "ping" }], maxTokens: 1500 });
      setResult({ ok: true, text: t("可用 ✓ {reply}（{s} 秒）", { reply: r.trim().slice(0, 16), s: ((performance.now() - t0) / 1000).toFixed(1) }) });
      setLogin("ready");
    } catch (e) { setResult({ ok: false, text: errorText(e) }); } finally { setBusy(null); }
  };
  const copy = async () => { try { await navigator.clipboard.writeText(info.login); setCopied(true); window.setTimeout(() => setCopied(false), 1500); } catch { /* clipboard off */ } };
  const st = STATUS[login];
  return (
    <div className="provider-form">
      <div className="ms-head">
        <Mark id={id} name={info.name} size={36} />
        <div><p className="ms-title">{info.name} <span className={`ms-pill ${st.tone}`}>{t(st.text)}</span></p><p className="muted small">{info.vendor}{found?.version ? ` · ${found.version}` : ""}</p></div>
      </div>
      <p className="ms-lead">{t("用你自己的 {plan}，不需要 API Key。用量计入你的订阅额度。", { plan: t(info.plan) })}</p>
      {login === "needsLogin" && (
        <div className="ms-callout">
          <TerminalSquare size={16} />
          <div>
            <p>{t("还没有登录。打开「终端」，输入下面的命令并回车，按提示登录，然后回来点「重新检测」。")}</p>
            <div className="ms-cmd"><code>{info.login}</code><button className="icon-btn sm" onClick={copy} aria-label={t("复制")}>{copied ? <Check size={13} /> : <Copy size={13} />}</button></div>
          </div>
        </div>
      )}
      <div className="setup-block">
        <DefaultButton id={id} isDefault={isGlobalDefault} />
        <p className="muted small">{t("本机 AI 每次回答要先启动几秒，SubCast 会让它保持运行，后面会快一些。整集翻译比 API 慢。")}</p>
      </div>
      <div className="setup-block">
        <p className="setup-title">{t("模型")}</p>
        <div className="ms-model">
          <select value={p.model || ""} onChange={(e) => onChange({ ...p, model: e.target.value })}>
            <option value="">{t("跟随 {name} 的设置（推荐）", { name: info.name })}</option>
            {[...new Set([...(p.models ?? []), ...(p.model ? [p.model] : [])])].map((m) => <option key={m} value={m}>{nameOf(m)}</option>)}
          </select>
        </div>
        <AgentModelPicks kind={kind} p={p} onChange={onChange} names={names} setNames={setNames} />
      </div>
      <div className="row-actions">
        <button className="btn sm" onClick={test} disabled={busy != null}>{busy === "test" && <Loader2 size={13} className="spin" />} {t("试一下")}</button>
        {login === "unknown" && <button className="btn ghost sm" onClick={probe} disabled={busy != null}>{busy === "probe" && <Loader2 size={13} className="spin" />} {t("检测是否已登录")}</button>}
        {result && <span className={result.ok ? "ok-text small" : "error-text small"}>{result.text}</span>}
        <span className="spacer" />
        <button className="link-btn small" onClick={() => void openUrl(info.install)}>{t("关于 {name}", { name: info.name })}</button>
      </div>
      <p className="muted small ms-foot">{t("字幕和你的问题会交给本机的 {name}，由它连接 {vendor} 的服务。它在一个空文件夹里运行，不能读写你的文件，也不能执行命令。", { name: info.name, vendor: info.vendor })}</p>
    </div>
  );
}

/** Which of the agent's models show up in the Q&A model picker. The list comes from the agent itself
 *  (read on demand); the ticked ones are kept as the provider's models. */
function AgentModelPicks({ kind, p, onChange, names, setNames }: { kind: AgentKind; p: Provider; onChange: (p: Provider) => void; names: Record<string, string>; setNames: (n: Record<string, string>) => void }) {
  const [list, setList] = useState<string[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [extra, setExtra] = useState("");
  useEffect(() => { setList(null); setError(""); }, [kind]);
  const picked = p.models ?? [];
  const load = async () => {
    setBusy(true); setError("");
    try {
      const r = await invoke<{ id: string; name: string }[]>("agent_models", { kind });
      setNames({ ...names, ...Object.fromEntries(r.map((m) => [m.id, m.name])) });
      setList(r.map((m) => m.id));
      if (!r.length) setError(t("{name} 没有报出模型列表，可以手动添加。", { name: AGENTS[kind].name }));
    } catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  };
  const all = [...new Set([...(list ?? []), ...AGENTS[kind].models, ...picked])];
  const toggle = (m: string) => onChange({ ...p, models: picked.includes(m) ? picked.filter((x) => x !== m) : [...picked, m] });
  const add = () => { const m = extra.trim(); if (m && !picked.includes(m)) onChange({ ...p, models: [...picked, m] }); setExtra(""); };
  return (
    <div className="agent-models">
      <div className="agent-models-h">
        <span>{t("问答里可选的模型")}</span>
        <button className="link-btn small" onClick={() => void load()} disabled={busy}>{busy ? <Loader2 size={12} className="spin" /> : <RefreshCw size={12} />} {list ? t("重新读取") : t("读取 {name} 支持的模型", { name: AGENTS[kind].name })}</button>
      </div>
      {all.length > 0 && (
        <div className="agent-models-list">
          {all.map((m) => (
            <label key={m} className="check"><input type="checkbox" checked={picked.includes(m)} onChange={() => toggle(m)} /> <span>{names[m] && names[m] !== m ? <>{names[m]} <span className="muted small">{m}</span></> : m}</span></label>
          ))}
        </div>
      )}
      {error && <p className="muted small">{error}</p>}
      <div className="key-row">
        <input value={extra} onChange={(e) => setExtra(e.target.value)} onKeyDown={(e) => e.key === "Enter" && add()} placeholder={t("手动添加模型名")} spellCheck={false} autoCapitalize="off" autoCorrect="off" />
        <button className="btn sm" onClick={add} disabled={!extra.trim()}>{t("添加")}</button>
      </div>
    </div>
  );
}
