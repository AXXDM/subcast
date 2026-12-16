# eval/
> L2 | Parent: /AGENTS.md

字幕管线的离线评测。依据是 docs/SUBTITLE_TRANSLATION_PLAN.md §2 与 §V.8。
入口在 scripts/：`eval-translate.mjs` 打分，`eval-fixture.mjs` 从本机库导出样本。不进 App 包，不需要新依赖（Node 22.6+）。

成员清单
fixtures/<id>/transcript.json: 一期的 10 分钟切片，`{title, show, kind, source, language, slice, segments}`；kind 是 youtube-auto | youtube | asr
fixtures/<id>/translation.json: App 现有译文，`{engine, items}`，按 cue 下标对齐；没有则只测断句
fixtures/<id>/ctx.json: 单集摘要、说话人与术语表（EpisodeContext 去掉 basis）；术语一致率用它
fixtures/<id>/reference.json: 可选人工参考译文 `{items}`；有则算 chrF
fixtures/<id>/<candidate>.json: 可选候选切分 `{segments, items?}`，由 `--candidate` 指定；期 3 成句结果放这里对比
reports/<date>-<label>.json: 一次运行的全部指标；`--translate` 或 `--refine` 时含译文，`--refine` 另含各步计数与 token
lib/metrics.mjs: 确定性指标，覆盖率/遗漏/重复 token（多重集合）、cue 词数与时长、<1s、跨 >1s 静音、半句率、>16/>32 字、>9 字/秒、术语一致率、chrF
lib/judge.mjs: `--judge` 的 MQM 评审，OpenAI 兼容端点，读 EVAL_BASE_URL/EVAL_API_KEY/EVAL_MODEL；权重 minor 1、major 5、critical 25
lib/appTranslate.mjs: `--translate` 用 App 原样的 src/lib/ai.ts 翻译；`--refine` 用 src/lib/refine.ts 精修（逐场景 + 全期一致性，不含播放头调度与替换）；resolve 钩子补 .ts 扩展名并把 ./api 换成 apiStub；读 TRANSLATE_*，精修可用 REFINE_MODEL / REVIEW_MODEL 换模型
lib/apiStub.mjs: 替身 api.ts，只导出 llmChat，转给 appTranslate 注入的 fetch 实现

规则
- 密钥只走环境变量，不进报告、不进仓库。
- 样本只存公开节目的字幕、App 译文与词表，不存音视频、说话人标签、设置或收听数据。
- 改管线前后各跑一次，把表格贴进 PR 描述。

[PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
