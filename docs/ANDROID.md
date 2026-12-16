# SubCast 手机版（Android）

手机版是一个**瘦客户端**：和桌面版共用同一个 `subcast-core` 库、同一套订阅数据库格式和同一份前端代码，但只保留手机上真正能跑的功能。

它解决的是"在路上想听/看一集、顺便看看双语字幕、问两句 AI"这件事，不试图把桌面版的剪辑、转写、朗读塞进手机。

## 能做什么

| 能力 | 手机版 | 说明 |
| --- | --- | --- |
| 订阅播客 RSS / YouTube 频道 | ✅ | 与桌面版同一个解析器（`ops::add_subscription`） |
| 刷新订阅、查看节目列表 | ✅ | 全量刷新在手机上按需触发 |
| 播放播客音频 | ✅ | 直接用系统的 `<audio>`，支持后台播放 |
| 播放 YouTube | ⚠️ | 内嵌 `youtube-nocookie` 播放器；被限制时可"在 YouTube 打开" |
| YouTube 字幕（含自动字幕） | ✅ | 走 YouTube timedtext，不需要 yt-dlp |
| 播客官方字幕 | ✅ | RSS/页面里的 transcript |
| AI 翻译成中文（逐句对照） | ✅ | 用你在设置里填的在线模型 |
| 就这一集问 AI | ✅ | 把字幕带时间点喂给模型，回答里标 `[mm:ss]` |
| 进度记忆、标记听完 | ✅ | 写回同一个 SQLite |

## 不能做什么（以及为什么）

| 桌面功能 | 手机上的状态 | 原因 |
| --- | --- | --- |
| 本地语音识别（whisper / Qwen3-ASR） | ❌ | Android 10+ 禁止执行应用私有目录里的可执行文件，`whisper.cpp` 和 `crispasr` 都跑不起来 |
| 视频剪辑 / 切片导出 | ❌ | 依赖 ffmpeg 可执行文件，同上 |
| 本地 TTS、声音克隆 | ❌ | 依赖本地模型与音频后端 |
| HLS 代理、屏幕取音 | ❌ | 需要前台服务与本地端口，收益低、权限重 |
| 命令行 AI（claude/codex CLI） | ❌ | 手机上不存在这些 CLI |

这些模块在 `subcast-core` 里由 `desktop` feature 控制，手机构建不编译、不链接（连 `whisper-rs` 的 cmake 交叉编译都省掉了）。

## 目录结构

```
crates/subcast-core/        共享库：feeds / transcript / translate / llm / db / ops
mobile/src-tauri/           手机壳：24 个 Tauri 命令 + 生成好的 Android 工程
src/mobile/                 手机界面（订阅 / 最近 / 播放 / 字幕 / 问 AI / 设置）
```

前端仍然是同一份 Vite 工程。`TAURI_ENV_PLATFORM=android` 时 `vite.config.ts` 把 `__MOBILE__` 置为 `true`，`src/main.tsx` 就渲染 `MobileApp` 而不是桌面窗口。

## 构建

一次性环境（本机已装好）：

```sh
export JAVA_HOME=/opt/homebrew/opt/openjdk@17/libexec/openjdk.jdk/Contents/Home
export ANDROID_HOME=/opt/homebrew/share/android-commandlinetools
export NDK_HOME=$ANDROID_HOME/ndk/27.2.12479018
export CARGO_SOURCE_CRATES_IO_REPLACE_WITH=rsproxy
export CARGO_SOURCE_RSPROXY_REGISTRY=https://rsproxy.cn/index/
```

```sh
cd mobile
../node_modules/.bin/tauri android build --debug -t aarch64
```

产物：

```
mobile/src-tauri/gen/android/app/build/outputs/apk/universal/debug/app-universal-debug.apk
```

装到手机：

```sh
adb install -r mobile/src-tauri/gen/android/app/build/outputs/apk/universal/debug/app-universal-debug.apk
```

正式包（15 MB 左右，debug 包有调试符号，会到 400 MB+）：

```sh
cd mobile && ../node_modules/.bin/tauri android build -t aarch64
$ANDROID_HOME/build-tools/35.0.0/apksigner sign \
  --ks ~/.android/debug.keystore --ks-pass pass:android --key-pass pass:android \
  --ks-key-alias androiddebugkey \
  --out ~/Downloads/SubCast-Android-0.1.0.apk \
  src-tauri/gen/android/app/build/outputs/apk/universal/release/app-universal-release-unsigned.apk
```

自用侧装用本机 debug keystore 就够了；要上架再换成正式签名。

> `mobile/src-tauri/tauri.js` 是个转发脚本：Tauri 生成的 Gradle 插件会用 `node tauri android android-studio-script` 构建 Rust，而命令行的 `node` 只会在工作目录里找 `tauri`，所以这里放一个转发到仓库 `node_modules/@tauri-apps/cli` 的入口。

## 运行时

- 数据目录：`/data/user/0/ai.qiaomu.subcast`（写进 `SUBCAST_DATA_DIR`，核心库据此打开 SQLite）
- API Key：桌面版放系统钥匙串；Android 没有 keyring 后端，改为数据目录下 `secrets/*.txt`（权限 0600）
- 代理：设置页可填 HTTP 代理（如 `http://127.0.0.1:7890`），写进 `settings.proxy`，核心库的 `net::client` 立即生效
- 模型：只支持在线 API（DeepSeek / 硅基流动 / OpenRouter / OpenAI / Claude / Kimi / 智谱 / 通义）

## 已知边界

0. **已验证**：Android 14（arm64）模拟器上跑通了订阅页、设置页、添加订阅弹层（含键盘避让）、底部导航。联网链路因为本机到不了 YouTube，仍需真机回归。
1. **YouTube 内嵌播放要看真机**：Android WebView 里 YouTube IFrame 偶尔报 `Error 153`（缺 Referer/Origin）。界面保留了"在 YouTube 打开"兜底；真机验证后如果普遍失败，下一步是把页面用本地 HTTP 伺服（桌面版已经这么做）。
2. **APK 体积**：debug 约 435 MB（带调试符号），release + LTO + strip 约 15 MB。
3. **没有后台播放控制**：播客音频用系统播放器，锁屏可控；YouTube 内嵌播放器锁屏会停。
4. **没有离线下载**：手机上只读在线流。
5. **字幕翻译按整集分段调用**：一集 40 分钟大约几十次请求，走 `translate_texts` 的缓存，重复翻译不再花钱。

## 下一步可以做的

- 真机回归：YouTube 内嵌播放、字幕对齐、AI 问答上下文长度
- release 签名 + `bundle` 配置，产出可分发 APK/AAB
- 手机专属：后台音频播放器（MediaSession）、播放列表、按集下载音频
- 把手机端也接上"共享字幕"服务（`shared_transcript`），桌面转写过的节目手机上直接有字幕
