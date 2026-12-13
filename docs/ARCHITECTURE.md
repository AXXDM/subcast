# 架构

```
┌──────────────── WebView (React + TS) ────────────────┐
│ 订阅列表 · 单集列表 · 播放器(audio / YouTube iframe)   │
│ 双语字幕面板 · AI 问答/总结 · 设置                     │
│ LLM 调用：经 Rust 代理（流式事件）                     │
└──────────────▲───────────────── invoke / events ─────┘
               │
┌──────────────┴──────── Rust (Tauri 2) ───────────────┐
│ feeds     RSS/Atom 解析、YouTube 频道、iTunes 查找/搜索 │
│ captions  YouTube InnerTube（ANDROID/IOS 客户端）→     │
│           yt-dlp 回退；podcast:transcript (VTT/SRT/JSON)│
│ asr       下载音频 → symphonia 解码 16k 单声道 →        │
│           whisper.cpp（whisper-rs），进度事件            │
│ llm       OpenAI 兼容 / Anthropic 流式代理              │
│ db        SQLite：订阅、单集、字幕、译文、对话、进度     │
│ secrets   API Key → 系统钥匙串（keyring）              │
│ net       全局代理设置（http/socks5）                  │
└──────────────────────────────────────────────────────┘
```

## 关键决策
- **所有网络请求在 Rust 侧**：任意 RSS 主机和 InnerTube 都有 CORS，WebView 直接 fetch 不可行；也便于统一走代理。
- **订阅来源统一归一为 RSS/Atom**：
  - YouTube：`youtube.com/feeds/videos.xml?channel_id=UC…`（@handle / 频道链接 → 读页面得 channel_id）
  - Apple Podcasts：`itunes.apple.com/lookup?id=…&entity=podcast` → `feedUrl`；搜索用 iTunes Search API
  - 小宇宙：节目页 → 关联 RSS（多数节目有 `feed.xyzfm.space/<id>`）；单集页解析音频直链
- **本地转写，两个引擎**：
  - **Qwen3-ASR 0.6B（默认推荐）**：通过 [CrispASR](https://github.com/CrispStrobe/CrispASR)（MIT，ggml，Metal/CUDA/Vulkan）运行 `cstr/qwen3-asr-0.6b-GGUF` 的 q8_0（~960MB）。识别程序（~19MB）按平台从 GitHub Release 按需下载。它按 ~30 秒一段输出，再按句拆分、按字数分配时间。中英文都准、自带标点（qiaomu-clipper 也把它列为中文首选）。
  - **时间轴精对齐（`wordalign.rs`）**：Qwen3-ForcedAligner 0.6B（`cstr/qwen3-forced-aligner-0.6b-GGUF` q4_k，505 MB，SHA-256 校验）。
    有 Qwen3-ASR 模型或用 DeepSeek 识别时，启动 30 秒后在后台下载，不弹窗；设置项 `asrAlign` 关掉即停。
    Qwen3 加 `-am` 输出词级时间；DeepSeek 等只回文本的云端块走 `--align-only`（同一时刻只跑一个，约 60 倍实时）。
    句子从首词起、到末词止（`sentences_from_words`，按字母数字匹配，中英通用）。任一步失败退回 `vad::align_sentences_to_audio` 能量估时。
    实测句首中位误差从 0.6–0.8 s 降到约 60 ms，见 `docs/SUBTITLE_TRANSLATION_PLAN.md` §V.9。
  - **Whisper**（large-v3-turbo / small / base）：whisper.cpp 经 `whisper-rs` 编进本程序，以 `--asr-worker` 子进程运行（崩溃不拖垮主程序），支持语言最多、可实时逐句显示。
  - 模型优先从 hf-mirror.com 下载，失败回退 huggingface.co。
  - Qwen3 和云端分支用 `decode_16k_isolated` 解码：子进程 `--asr-worker --decode <in> <out.wav>` 写出 16 kHz WAV，主进程只读回 PCM。坏文件只会结束子进程。子进程起不来时（测试环境）才在本进程解码。
  - 每种音频来源都先过 `decodable_audio`（ops.rs）：symphonia 解不了，就用 ffmpeg 转成 16 kHz WAV 再识别。播放、指纹和缓存仍用原文件。
  - HE-AAC（SBR/PS）也走 ffmpeg：symphonia 只解 AAC-LC 核心，频宽减半，识别变差。判断见 `is_he_aac`：配置写明对象类型 5/29，或核心采样率 ≤24 kHz。
- **可播放目录**：`offline::playable_roots` 列出 WebView 经 asset 协议播放的全部目录。`src-tauri` 的 `asset_scope` 测试要求它们都在 `tauri.conf.json` 的 `assetProtocol.scope` 里。新增可播放目录时先加到这个列表。
- **本地视频走本机 HTTP**：缓存或下载的视频经 `hlsproxy::local_file`（回环 `/f/<id>`，支持 Range，只服务 `playable_roots` 里登记过的文件）播放，不走 `asset://`。WKWebView 经 asset 协议播 MP4 时 `audioTracks` 为 0，有画面没声音（0.3.20 实测）。本地视频播放几秒后仍没有音轨，就自动改用在线流。
- **播放稳定性约定**：播放中不改倍速（WKWebView 频繁改 `playbackRate` 会卡顿，接上 Web Audio 后还会反复倒跳，所以删掉了 0.3.18 的「智能跳过空白停顿」）。换音频地址都从播放器自己的 `currentTime` 续播，不用落后一拍的 store 时间。
- **播放健康日志**（`src/lib/playbackLog.ts`）：每次播放记下尝试过的路径、最终出声的路径、首次出声耗时、错误码；转写记下首句和完成耗时。只存在本机 localStorage（最近 120 条）。设置 › 网络诊断 里「复制播放日志」导出。
- **音频解码**：播客 mp3/m4a/aac 用 `symphonia` + 重采样，无需 ffmpeg；YouTube 音频用 yt-dlp 取 m4a（按需下载 yt-dlp 独立程序）。
- **Get笔记 云端转写（可选）**：把单集链接交给 Get笔记（得到大脑）的 `getnote` CLI，它在服务端完成转写。入口有两个：字幕面板「这集还没有字幕」里的「用 Get笔记 转写（云端）」（`getnote_transcribe` 命令，`src-tauri/src/getnote.rs`），以及批量脚本 `scripts/getnote-import.py`。两者都读 `getnote note original`（带 `[mm:ss - mm:ss]` 的逐字稿，不是 `note` 返回的智能总结），解析成 segment 写进 `transcripts`（`source='getnote'`）。笔记 id 记在 blob `getnote-note`，重跑复用同一篇笔记，不会重复创建。写入后删掉该集的 `summary`/`summary-from`，导读会基于新字幕重新生成。
  - `getnote` 是 Node 启动脚本，GUI 进程的 PATH 里没有 `/opt/homebrew/bin`，所以 `getnote.rs` 先把常见安装目录和 `~/.local/bin` 拼进子进程的 PATH 再调用。
- **字幕对齐（align.rs，0.3.0）**：播客常会重新剪辑、换广告，字幕所用的音频和你此刻播放的可能不是同一个文件。正文相同，只是在广告处整段平移。
  - 字幕记下它对应的音频（blob `audio-ref`：字节数、时长、chromaprint 声音指纹，转写时算，随共享字幕上传）。
  - 播放前比对字节数，相同就不做任何事。不同时把当前音频下到 `audio-cache/`（下完不在播放中途切换，下次暂停才换成这份），比对两份指纹得出「两边共有的段」（blob `tmap`），精度约 0.12 秒。
  - 没有指纹的字幕（0.3.0 以前共享的、节目方自带的）由用户在字幕栏「…」里点「重新自动对齐」：每 120 秒截 24 秒，拼成一个文件让本机模型识别一次，按 4 词一组到字幕里找位置，偏移跳变处再加密探测。也可以边听边点一句手动对齐。
  - 播放中不自动跑本机模型对齐：它占 CPU 和带宽，还会边播边挪字幕，实测只修正零点几秒。命令行要加 `subcast align --force`。
  - 时间映射只在播放器里用（`src/lib/timemap.ts`：`track` 把播放器时钟换成字幕时间，`seek` 反过来）。字幕、译文、生词本跳转、导读时间戳都不用改；进度条按播放器自己的时钟。只在你的音频里有的片段（多半是广告）会提示，可选自动跳过。对齐进行中发来的是临时映射，只挪字幕，不跳音频；自动跳过只用最终映射。
- **成句**（`src/lib/sentencing.ts`，方案 §3.3–§3.5）：自动字幕缺标点、全小写或断在半句时，翻译前先成句。
  - 单位是词（有词级时间时），否则是 cue；超过 8 词的 cue 按字数估出词时间再拆。
  - 模型只回 `{"g":[{"e":末项 id,"p":"补标点的原文"}]}`。文本与时间由程序从原数据重建；`p` 去标点后必须与原文逐字相等。
  - 不合法时保留最长合法前缀，只重发尾部并附具体错误；第二次仍失败，尾部按标点与停顿规则切分。
  - 硬规则（>1s 静音、<1s 组、≤15 词）写进提示词，并由程序机械复核。
  - `subtitlePolish.ts` 存盘为 `youtube-auto-polished`；九成以上窗口由模型完成才共享。`jobs.ts::autoTranslate` 在尚无译文时自动先成句。
  - `sentenceChunk` 是给流式转写的增量接口：末组滞后一块再定边界。
- **ASR 纠错**（`src/lib/proofread.ts` 引擎 + `src/lib/proofreadJob.ts` 外壳，借鉴 Baocut 的 polish + rebind）：翻译前改正听错的人名、产品、术语与同音词。
  - 范围：只纠机器转写（`whisper`、`cloud`、`youtube-auto`、`youtube-auto-polished`，含共享库的 `shared:` 副本）。外语节目在还有行没译时启动，与翻译并行，不挡首屏译文；不用翻译的节目（中文节目、只看原文）打开字幕时启动，因为字幕、问答、导读、精读都读这份文稿。
  - 依据：ctx 的摘要、术语与说话人。ctx 术语带 `variants`（转写里的误写）；程序丢掉原文里没出现的误写，防止模型编造。成句也用这些误写。
  - 协议：80 行一窗，`id|text` 送入，模型只回改过的行（多为 `NONE`），输出极少，翻译模型即可。
  - 把关：去标点后字符相似度 ≥0.70（中日韩 ≥0.75），改动的词 ≤max(2, 30%)；只改标点或大小写不算。不合格的行保留原文。
  - 时间：词级 LCS 对上的词保留原时间；新词在被替换旧词的时间窗内按字数插值。行数与每行起止不变。
  - 落盘：有改动就存盘，改过的行清空译文后重启翻译，其余行的译文写回，所以只重译改过的行。
    纠过的文本指纹存在 `pf:<episode>`（存盘删不掉），同一文本与提示词版本只纠一次；一半以上窗口失败则不记，下次再试。
- **翻译**：沿用乔木剪藏的分批策略（≤6 段/3500 字，邻近上下文，JSON 输出 + 块格式兜底）。
  - 整句送译（`src/lib/cueSplit.ts`，借鉴 Baocut 的「先整句译，再拆行」）：批内同一句的几条 cue（前一条无句末标点、间隔 ≤1s、同一说话人，最多 4 条）合成一行，以组首 id 为键、`‖` 标出 cue 边界。
    模型整句意译后放回同样多的 `‖`；段数不对或有空段时，按原文各段字数比例生拆，切点就近落在标点后，不切开拉丁词。行首的「的、了、吗」与标点并回上一段。`items[]` 仍按 cue 存。
  - 字数预算：组的时长 × 9 字/秒。估计的自然译文（英文词数 × 1.6）超出预算 15% 以上的组列入用户消息的 `MAX_CHARS`，要求精简措辞、不丢信息。
  - 术语分两层。单期 blob `ctx`（`jobs.ts::episodeContext`）存摘要、说话人、术语（可带一句词义 `meaning`）。节目级 blob `show-ctx`（键为节目 id，`src/lib/showGlossary.ts`）合并各期术语：用户术语优先，出现期数多者优先，上限 60 条。
  - 新一期生成 ctx 时，本期提到的节目术语作为 `knownTerms` 传给模型，模型只补新词；结果再合并回 `show-ctx`。
  - `show-ctx` 也是 ASR 热词来源：`asr_context::hotwords` 依次取单期术语、单期说话人、节目术语、节目说话人，再用内置 AI 词表补满；去重、去逗号，上限 60 个。Qwen3 用 `--hotwords`，豆包用 `corpus.context`。
  - 内置 AI 词表（`crates/subcast-core/src/ai_lexicon.json`）：模型、公司、产品、行业术语和 AI 圈人名，带常见误写（`v`）。Rust 与前端读同一份文件。
    热词只取标题、节目名、简介里点到的词（拉丁词须整词命中）；判定为 AI 节目时再加 `core` 核心词。纠错把整份词表放进 system 提示词（各期相同，可缓存）。新模型发布后更新这份 JSON。
  - 提示词版本 `ai.ts::PROMPT_VERSION` 写进 ctx 的 `basis`，改版即重做 ctx。
  - 前缀缓存：每期翻译 system 逐字节不变（DeepSeek/OpenAI 自动缓存）。Anthropic 下 system 足够长时带 `cache_control`。`llm.rs` 把每次回复的缓存读写 token 打到 stderr（`llm usage …`）。
  - 调度（`src/lib/translateQueue.ts`，方案 §4.8）：离播放头最近的批先译，已播过的距离按两倍计。播放头附近的大批拆出 12 行小批先跑。
    跳转后 200ms 无新跳转才按新位置重排（`Playhead`），整期任务与边转边译共用。前瞻窗口 30s × clamp(倍速, 1, 4)。
  - 边转边译（`src/lib/liveTranslate.ts`，方案 §V.4）：`asr.live` 的碎句先成句，再进快译队列。
    - 成句：有标点时按 Rust `transcript::resegment` 的同一规则拼句（`liveLines.ts`），存盘后的行与直播行文本一致；
      无标点（`needsSentencing`）且有模型时走 `sentenceChunk`。两者都滞后一组。云端块乱序到达时，夹在已提交行之间的段按完整段处理。
    - 翻译：引擎与整期任务相同（模型或谷歌）。还在长的末批凑满 8 行或进入前瞻窗口才发。并发取整期任务起始值的一部分（≤4）。
      收听别的单集时暂停发送。译文写进翻译记忆（`q: "fast"`）；流式半成品只显示。
    - 收尾：转写存盘后 `finishLive` 把直播译文按存盘后的行写进记忆。边界不同的行由 `carryOver` 按开始时间与全文拼接译文。
      模型成句与存盘全文相同时，成句结果直接存为 transcript，不再成句。`translateEpisode` 随后从记忆补齐，不重译。
    - 显示：`useLive` 给出转写中的行与译文。`cueTrack.ts` 统一「转写中 / 转写后」的行，视频覆盖层与音频字幕都从它取。
      播放头越过已识别位置，或落进并发云端块尚未返回的空洞（`liveLines.ts::isLiveGap`）时显示「识别中…」。
    - 显示层折行与词级推进（`src/lib/pieces.ts`）：长无标点中文复用 `subtitleText.ts::splitCjk` 按词边界切分；视频覆盖层中文超 16 字自动均衡折为两行（`wrapCjkLines`），超两行缩一档字号不截断；当 `seg.words` 存在时，`segmentProgress` 按词级时间戳推进分片与卡拉 OK，不再假设语速均匀。
  - 机翻占位（`src/lib/machinePlaceholder.ts`，方案 §4.7）：某行 1.5s × 倍速内要上屏仍无译文，单独用谷歌 gtx 译这一行，灰色显示。
    最多 2 个请求同时进行；失败的行 10s 后再试。占位只在内存里，不写 `items[]`、翻译记忆与共享库。
  - `id|text` 行协议的解析在 `src/lib/lineProtocol.ts`，快译档与精修档共用，`ai.ts` 转出。
- **精修档**（`src/lib/refine.ts` 引擎 + `src/lib/refineJob.ts` 外壳，方案 §V.3、§8）：快译档之后在后台重写译文。
  - 开关：设置 `refine`；未设置时跟随「精翻」（`translateQuality: "best"`）。谷歌翻译模式不精修。
  - 模型：写手用翻译服务商的 `refineModel`（缺省为翻译模型），思考 auto；评审用 `reviewModel`（缺省为写手模型），思考 high。
  - 场景：按 2–5 分钟切段。满 2 分钟后在「句末 + ≥1.5s 停顿」处切；到 5 分钟或 90 行时取最佳切点。短尾并入前段。
  - 每个场景依次：整段意译重写 → MQM 评审（只回有错的 id）→ 按意见修改，最多两轮 → 超过 9 字/秒的行精简，评审确认无信息丢失才采用。
  - 每一步的结果都过确定性检查（空行、协议泄漏、未译、新增英文串、长度比、阿拉伯数字丢失），不过则保留上一步的译文。
  - 全部场景完成后做全期一致性：ctx 术语与说话人在 ≥2 行出现且有行未用 ctx 译法时，一次请求改正这些行。
  - 调度：`App.tsx` 启动 `startRefineWatcher`。只精修正在播放的单集；快译档追上播放头（前方 60 秒已译）或结束后才开始。场景从播放头往后、再回到开头，并发 2，可暂停。
  - 替换：结果立即写入翻译记忆（`q: "refined"`、`v: PROMPT_VERSION`）。`items[]` 里的行在离开屏幕后才替换（不在显示中，且不在 2 秒内显示），并且只在该行仍是当初的草稿时替换。
  - 续跑：记忆里每个有草稿的行都有当前版本 refined 条目的场景算已完成。全期完成后再次 `shareTranslation`（携带 `tier: "refined"` 与 `PROMPT_VERSION`），共享库按档位和版本择优保存，不被旧版或快译覆盖。
  - 已知缺口：精修不改 cue 边界，中英联合切分（§8 第 4 步）未做。
- **AI 配音**（`crates/subcast-core/src/dub.rs` + `src/lib/dubScript.ts` + `src/lib/dub.ts` + `src/lib/labs.ts`）：用原主播的声音和语气把外语节目说成中文。
  - 实验开关（`labs.ts`）：默认隐藏播放栏按钮与设置页入口（不影响正式发版）；在「设置 › 关于」2 秒内连点 SubCast 图标 5 次可本地开启/关闭（存 `localStorage`，关闭时自动停播配音）。
  - 模型：火山方舟 Seed-Audio 1.5（`/api/v3/contents/generations`，同步，文本 + 参考音频）。模型 ID 在「设置 › AI 配音」单独可改，可填接入点 ID。
  - Key：账户 `dub.ark`，没有时用 AI 里「豆包（火山方舟）」的 Key。豆包语音（openspeech）的 Key 在方舟无效。
  - 每句用这句自己的原声做 `@音频1`（`ops::learn_clip` 截取，补静音到 2 s，截到 29 s）。音色和语气逐句跟原句走，不做说话人分离。
  - 台词：翻译模型按 24 句一批写口语台词 `say` 和表演提示 `emo`（开关「口语化改写」关掉时 `say` 就是译文），存 blob `dub-script`。开启时字幕栏的中文行显示 `say`。「人名读法」同时进台词改写和配音提示词，换了它台词重写。
  - 提示词：`settings.ts` 的 `dubPrompt` 由固定部分 + 「说话风格」「情绪」「人名读法」三个下拉选项拼成。「贴合原句时长」（默认开）在提示词里写 `[0.0s:{dur}s]`，让配音和原句一样长：实测超长 1.44×/1.70× 的句子降到 0.95×/0.97×，字不丢，按贴合后的时长计费（`speech_rate` 按加速前计费，所以不用它）。`{dur}` 不低于「字数 ÷ 7」，短句不会被催成快嘴。「高级 › 自定义提示词」打开后完全用用户自己写的；这时再选下拉项就改回选项，自定义文本保留。每次调用只配一句、只用这句的原声，所以提示词要求「只有一个人说话」是指单句，整集仍保留每位说话人的声音。
  - 调度：不自动后台生成；打开气泡先展示整集预估时长与参考花费（按方舟 `doubao-seed-audio-1-5` 多模态参考生音频 ¥1/分钟估算），用户点击「生成整集配音」后才开始。生成时优先从当前播放位置往后配，再到开头补齐整集，最多 5 路并发（方舟每账号上限）；关闭配音即停止继续生成。成品存 `dub-cache/`（在 `playable_roots` 里），同模型、同句、同提示词不再收费。
  - 播放：原播放器是时钟，经 `volume.ts` 的 `ducked` 静音。到一句的开头就放它的配音。配音比原句长时暂停原播放器等它说完，还没生成好时暂停等生成，所以字幕不漂移。生成失败的句子放原声。
- **问答**：整集带时间戳文稿直接进上下文（主流模型 128k+ 足够一集）；超长时按章节检索。回答要求以 `[mm:ss]` 引用，前端渲染为可点击跳转。
- **资料库导出**：AI 回答、导读和整段对话可以「存入资料库」写成 Markdown（YAML front matter + 出处链接 + `[mm:ss]`），目标目录在 设置 › 存储 ›「AI 笔记存入」里选，没选之前不写任何地方。同名不覆盖，自动加序号（`save_to_library`，`src/lib/noteLibrary.ts`）。

## 复用自 qiaomu-clipper（MIT）
`parseFeed`、`parseCaptions/trackInfos/chooseTrack`、InnerTube 客户端列表、翻译提示词与批处理、Whisper 幻觉过滤、`asr_context` 的提示词拼接、云端 ASR 切块思路。

## 平台
macOS (arm64/x64)、Windows x64、Linux x64；GitHub Actions `tauri-action` 矩阵构建。
