import { tk } from "./i18n";

export type ChangelogItemKind = "new" | "improve" | "fix";

export interface ChangelogItem {
  kind: ChangelogItemKind;
  text: string;
}

export interface ChangelogEntry {
  version: string;
  date: string;
  items: ChangelogItem[];
}

export const CHANGELOG: ChangelogEntry[] = [
  {
    version: "0.3.28",
    date: "2026-12-14",
    items: [
      { kind: "fix", text: tk("修复 Windows 系统代理在分协议格式（如 http=...;https=...）或启动后开启/切换代理时 SubCast 静默直连导致无法访问 YouTube 的问题，并支持 SOCKS 远端 DNS 解析与动态刷新") },
    ],
  },
  {
    version: "0.3.27",
    date: "2026-12-14",
    items: [
      { kind: "fix", text: tk("修复 Windows 启动与生词本预取时因残留残缺 ffmpeg 反复弹出缺失 DLL 系统错误框的问题，屏蔽子进程弹窗、自动校验跳过损坏副本并隔离 yt-dlp 路径") },
      { kind: "new", text: tk("跟读打分支持 DeepSeek 等已配置的云端语音识别，未下载本机模型时自动使用已配好的云端 API Key，停顿后单次识别并显示加载状态") },
      { kind: "new", text: tk("视频播放器新增双语字幕颜色自定义与实时样式预览浮层") },
      { kind: "improve", text: tk("升级本机 CLI AI 进程池并发与 FIFO 排队回收机制，更新 Gemini 默认模型配置") },
    ],
  },
  {
    version: "0.3.26",
    date: "2026-12-10",
    items: [
      { kind: "fix", text: tk("修复部分 YouTube 视频切到「仅音频」时因 403 限流报错无法播放的问题，自动校验直链并回退原声 m4a，同时避免对本机回环地址二次代理") },
      { kind: "improve", text: tk("YouTube「仅音频」支持切换加载反馈与竞态取消，暂停超 6 小时导致签名过期时自动静默续签并从原进度续播") },
    ],
  },
  {
    version: "0.3.25",
    date: "2026-12-08",
    items: [
      { kind: "new", text: tk("新增实验功能：AI 中文配音（火山方舟 Seed-Audio 1.5），在「关于」页连点应用图标 5 次可开启体验，支持整集耗时与花费预估、贴合原句时长及失败重试") },
      { kind: "improve", text: tk("字幕播放升级为词级时间推进与长中文均衡折行，并发云转写遇空洞时给出清晰提示并支持清理旧翻译记忆") },
      { kind: "fix", text: tk("清理复制菜单样式并将剪辑历史迁移至统一 Popover，修复本地开发构建误装旧产物的问题") },
    ],
  },
  {
    version: "0.3.24",
    date: "2026-12-03",
    items: [
      { kind: "new", text: tk("新增原生 A4 PDF 导出（支持精读、导读、字幕与问答对话），新增字幕与金句一键复制及正文时间戳快捷键（T）") },
      { kind: "improve", text: tk("统一精读与 AI 长文朗读交互并精简顶栏，新增 2px 阅读进度条与更快的 Qwen3 本地渐进分段识别") },
      { kind: "fix", text: tk("修复小宇宙等国区播客搜得到却无法订阅的问题，支持多区检索并自动尝试开放 RSS 源") },
      { kind: "fix", text: tk("修复带逐词时间戳与说话人标签的字幕无法上传到共享字幕库的问题") },
    ],
  },
  {
    version: "0.3.23",
    date: "2026-12-02",
    items: [
      { kind: "new", text: tk("字幕翻译 v3：新增整句切分与纠错、内置 AI 词表、翻译记忆、强制对齐模型与边听边译/后台精修") },
      { kind: "new", text: tk("支持与手机端双端同步 AI 模型配置与密钥，新增文章与章节社区共享，并在设置页提供手机版下载二维码") },
      { kind: "improve", text: tk("大幅提升播放稳定性并重做字幕校准面板，支持点击字幕即时对齐与更清晰的时间微调") },
      { kind: "fix", text: tk("修复精读/导读张冠李戴、单集缺失封面兜底、进度条松手悬停卡住、以及不支持分段读取音源的 Anki 例句原声导出") },
    ],
  },
  {
    version: "0.3.21",
    date: "2026-12-01",
    items: [
      { kind: "new", text: tk("本地与云端字幕识别全面升级为流式边出边看，新增 Silero VAD 语音切片、长视频说话人区分与 AI 整理字幕共享回传") },
      { kind: "improve", text: tk("音频与本地流媒体代理全面加固：修复代理热切换与音频过期续链、优化停顿自愈与单集缓存清理、降低无特效 Web Audio 内存占用") },
      { kind: "improve", text: tk("YouTube 视频播放提速与稳定增强：支持 HLS/原生直连快路径与纯音频兜底、同名播客与视频孪生声纹对齐，以及设置页一键播放诊断日志") },
      { kind: "fix", text: tk("修复 YouTube 字幕断句重切与重复滚动行、WebVTT/SRV3 逐词时间、多语种静音幻觉过滤、HLS 首帧卡顿、双倍偏移跳转与 Linux 视频解码依赖缺失") },
    ],
  },
  {
    version: "0.3.20",
    date: "2026-12-01",
    items: [
      { kind: "new", text: tk("剪映/Capwise 式停靠剪辑时间轴与高光加工台升级：支持按 S 成对切段、0.5 秒叠化/闪黑/轻滑转场、本机与云端重识别、口水词清理与批量替换、字幕大小与拖拽调位置") },
      { kind: "new", text: tk("零注册端到端加密云端同步与二维码跨设备配对，支持订阅、进度、精读与生词本加密同步") },
      { kind: "improve", text: tk("英语跟读模式体验全面升级，支持智能/自定义 2–60 秒定时停顿、打分模式无倒计时反复重录，并在设置中新增独立「语音识别」页") },
      { kind: "fix", text: tk("修复纯中文/单语字幕暖金高亮失效、YouTube 风控字幕一键恢复与音频兜底、YouTube 订阅导入四层兜底，以及云端识别优先 DeepSeek 等多项问题") },
    ],
  },
  {
    version: "0.3.18",
    date: "2026-11-30",
    items: [
      { kind: "new", text: tk("全新跨播客多轮研究工作台与悬浮播客封面播放球，支持自由拖拽、固定展开与无抖动资料库视图") },
      { kind: "new", text: tk("音频播放器升级为卡拉 OK 逐词高亮字幕，并重做桌面端字幕获取阶段卡与悬浮引擎选择器") },
      { kind: "improve", text: tk("P0–P2 全栈自动字幕校准：无声纹自动触发抽样、HTTP Range 播放点优先秒级同步与 VAD 毫秒级精修") },
      { kind: "fix", text: tk("支持直拉 YouTube 首映 / HLS WebVTT 字幕与格式降级，拦截直播流音频下载无限等待，并修复金句收藏日期显示") },
    ],
  },
  {
    version: "0.3.17",
    date: "2026-11-30",
    items: [
      { kind: "fix", text: tk("修复小宇宙托管与受限 RSS 节目「搜得到但无法订阅」，并新增 Apple 目录兜底与 XML 容错") },
      { kind: "improve", text: tk("搜索或粘贴张小珺等精选节目时自动切换至「乔木精读」自有渠道") },
      { kind: "fix", text: tk("修复 Linux AppImage 缺少 GStreamer 插件导致的播放卡死，并将重操作改为异步不阻塞界面") },
      { kind: "improve", text: tk("优化音视频缓冲与回退链路，支持字幕翻译失败重试，并修复 Windows yt-dlp 编码与生词本词条冲突") },
    ],
  },
  {
    version: "0.3.16",
    date: "2026-11-29",
    items: [
      { kind: "fix", text: tk("「词元之外」等精选频道实时合并上游新集，订阅更新后自动刷新列表") },
      { kind: "fix", text: tk("共享导读、共享字幕与官方字幕按简体/繁体等语言严格隔离") },
      { kind: "improve", text: tk("优化精选频道拉取超时控制，并自动修复旧缓存的错语种导读") },
    ],
  },
  {
    version: "0.3.15",
    date: "2026-11-29",
    items: [
      { kind: "new", text: tk("深色模式与字幕排序自定义") },
      { kind: "new", text: tk("未译成功字幕单独/批量重译") },
      { kind: "new", text: tk("全新动效、首次预告与启动技巧") },
      { kind: "improve", text: tk("设置页面重新分组并消除切换菜单抖动") },
      { kind: "improve", text: tk("方形播客封面搭配柔和环境模糊背景") },
    ],
  },
  {
    version: "0.3.14",
    date: "2026-11-28",
    items: [
      { kind: "new", text: tk("支持单条 YouTube 链接直接添加并新增「我的单集」") },
      { kind: "improve", text: tk("全面适配大屏、超宽屏和窄窗多分辨率布局") },
      { kind: "fix", text: tk("增强 YouTube 视频在受限环境下的回退播放链路") },
    ],
  },
  {
    version: "0.3.13",
    date: "2026-11-26",
    items: [
      { kind: "improve", text: tk("「乔木精读」频道上线后实时同步上游最新内容") },
      { kind: "fix", text: tk("修复音频与跨节点时间戳映射的细微偏差") },
    ],
  },
  {
    version: "0.3.12",
    date: "2026-11-24",
    items: [
      { kind: "new", text: tk("支持通过 iCloud 云盘与 WebDAV 跨设备同步订阅、进度和精读") },
      { kind: "improve", text: tk("高光金句剪辑支持智能断句、双语对齐与横竖屏一并导出") },
    ],
  },
  {
    version: "0.3.11",
    date: "2026-11-20",
    items: [
      { kind: "improve", text: tk("优化节目页左栏滚动条显示，消除切换集数时的横向跳动") },
      { kind: "fix", text: tk("当镜像落后于上游时自动改用 GitHub 最新 yt-dlp 组件") },
    ],
  },
];

export const RECENT_HIGHLIGHTS: string[] = CHANGELOG[0].items.slice(0, 3).map((x) => x.text);
