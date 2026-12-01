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
