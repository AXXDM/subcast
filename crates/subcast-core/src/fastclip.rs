//! Fast download of one stretch of a YouTube video, without yt-dlp's per-section ffmpeg download.
//!
//! YouTube serves each quality as one fragmented MP4 whose index (`sidx`) says where every few seconds start.
//! We read that index, fetch only the bytes the stretch needs, and fetch them over several connections at once:
//! googlevideo slows a single connection to roughly playback speed after the first few megabytes, so parallel
//! ranges are 4-8x faster (a 30 s 1080p stretch: about a minute through yt-dlp, a few seconds here). The video
//! and audio addresses come from yt-dlp once and are reused until they expire.
use crate::{asr, net};
use anyhow::{anyhow, bail, Context, Result};
use futures_util::{stream, StreamExt};
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;

/// Parallel connections per stream, and the size of each range request.
const CONNECTIONS: usize = 8;
const CHUNK: u64 = 1 << 20;

#[derive(Debug, Clone, PartialEq)]
pub struct Fragment { pub offset: u64, pub size: u64, pub start: f64, pub dur: f64 }

#[derive(Debug, Clone, PartialEq)]
pub struct Index { pub init_end: u64, pub fragments: Vec<Fragment> }

/// Reads ftyp/moov/sidx at the start of a fragmented MP4. `Err(n)`: the index needs the first `n` bytes.
pub fn parse_index(head: &[u8]) -> std::result::Result<Index, u64> {
    let mut pos = 0usize;
    let mut init_end = None;
    while pos + 8 <= head.len() {
        let mut size = u32::from_be_bytes(head[pos..pos + 4].try_into().unwrap()) as u64;
        let kind = &head[pos + 4..pos + 8];
        let mut hdr = 8usize;
        if size == 1 {
            if pos + 16 > head.len() { return Err((pos + 16) as u64); }
            size = u64::from_be_bytes(head[pos + 8..pos + 16].try_into().unwrap());
            hdr = 16;
        }
        if size < hdr as u64 { return Err(u64::MAX); }
        let end = pos as u64 + size;
        if kind == b"moov" { init_end = Some(end); }
        if kind == b"sidx" {
            if end > head.len() as u64 { return Err(end); }
            let b = &head[pos + hdr..end as usize];
            let version = b[0];
            let timescale = u32::from_be_bytes(b[8..12].try_into().unwrap()) as f64;
            let (ept, first_off, mut p) = if version == 0 {
                (u32::from_be_bytes(b[12..16].try_into().unwrap()) as u64, u32::from_be_bytes(b[16..20].try_into().unwrap()) as u64, 20usize)
            } else {
                (u64::from_be_bytes(b[12..20].try_into().unwrap()), u64::from_be_bytes(b[20..28].try_into().unwrap()), 28usize)
            };
            p += 2; // reserved
            let count = u16::from_be_bytes(b[p..p + 2].try_into().unwrap()) as usize;
            p += 2;
            let mut offset = end + first_off;
            let mut t = ept as f64 / timescale;
            let mut fragments = Vec::with_capacity(count);
            for _ in 0..count {
                if p + 12 > b.len() { break; }
                let size = (u32::from_be_bytes(b[p..p + 4].try_into().unwrap()) & 0x7fff_ffff) as u64;
                let dur = u32::from_be_bytes(b[p + 4..p + 8].try_into().unwrap()) as f64 / timescale;
                fragments.push(Fragment { offset, size, start: t, dur });
                offset += size;
                t += dur;
                p += 12;
            }
            let init_end = init_end.ok_or(u64::MAX)?;
            return Ok(Index { init_end, fragments });
        }
        pos = end as usize;
        if end > head.len() as u64 { return Err(end + 4096); }
    }
    Err(head.len() as u64 * 2)
}

/// The fragments covering `[start, end]`.
pub fn covering(fr: &[Fragment], start: f64, end: f64) -> &[Fragment] {
    let a = fr.iter().rposition(|f| f.start <= start + 1e-3).unwrap_or(0);
    let b = fr.iter().position(|f| f.start + f.dur >= end - 1e-3).unwrap_or(fr.len().saturating_sub(1));
    if fr.is_empty() || b < a { return &[]; }
    &fr[a..=b]
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
struct Pair {
    video: String,
    audio: String,
    #[serde(default)]
    headers: Vec<(String, String)>,
    #[serde(default)]
    from_innertube: bool,
}

static SIDX_CACHE: once_cell::sync::Lazy<parking_lot::Mutex<Vec<(String, Vec<u8>, Index)>>> =
    once_cell::sync::Lazy::new(Default::default);

fn cached_sidx(url: &str) -> Option<(Vec<u8>, Index)> {
    SIDX_CACHE.lock().iter().find(|(u, _, _)| u == url).map(|(_, b, i)| (b.clone(), i.clone()))
}

fn put_sidx(url: String, init: Vec<u8>, ix: Index) {
    let mut g = SIDX_CACHE.lock();
    g.retain(|(u, _, _)| u != &url);
    if g.len() >= 64 { g.remove(0); }
    g.push((url, init, ix));
}

async fn resolve_ytdlp(ytdlp: &Path, video_id: &str, max_h: u32) -> Result<Pair> {
    let info: serde_json::Value = asr::with_bot_fallback(|extra| async move {
        let mut cmd = asr::ytdlp_command(ytdlp);
        cmd.args(["-j", "--no-playlist", "--no-warnings"]).args(&extra).arg(format!("https://www.youtube.com/watch?v={video_id}"));
        let out = tokio::time::timeout(std::time::Duration::from_secs(60), cmd.output()).await.map_err(|_| anyhow!("获取视频地址超时"))?.context("无法启动 yt-dlp")?;
        serde_json::from_slice(&out.stdout).map_err(|_| anyhow!("无法获取视频地址：{}", asr::pick_ytdlp_error(&out.stderr).chars().take(200).collect::<String>()))
    }).await?;
    let formats = info["formats"].as_array().cloned().unwrap_or_default();
    let https = |f: &&serde_json::Value| f["protocol"].as_str() == Some("https") && f["url"].is_string();
    let vf = formats.iter().filter(https)
        .filter(|f| f["vcodec"].as_str().is_some_and(|v| v.starts_with("avc1")) && f["acodec"].as_str() == Some("none"))
        .filter(|f| f["height"].as_u64().is_some_and(|h| h as u32 <= max_h))
        .max_by_key(|f| (f["height"].as_u64().unwrap_or(0), (f["tbr"].as_f64().unwrap_or(0.0) * 10.0) as u64))
        .ok_or_else(|| anyhow!("这个视频没有可分段下载的 H.264 画面"))?;
    let video = vf["url"].as_str().unwrap_or_default().to_string();
    // The address is bound to the client yt-dlp posed as: its headers go with every request.
    let headers: Vec<(String, String)> = vf["http_headers"].as_object().map(|m| m.iter().filter_map(|(k, v)| Some((k.clone(), v.as_str()?.to_string()))).collect()).unwrap_or_default();
    let audio = formats.iter().filter(https)
        .filter(|f| f["acodec"].as_str().is_some_and(|a| a.starts_with("mp4a")) && f["vcodec"].as_str() == Some("none"))
        // The original language before bitrate: YouTube's AI dubs come at the same bitrate as the original.
        .max_by_key(|f| (asr::audio_rank(f), (f["abr"].as_f64().unwrap_or(0.0) * 10.0) as i64, !f["format_id"].as_str().unwrap_or("").contains("drc")))
        .and_then(|f| f["url"].as_str().map(String::from))
        .ok_or_else(|| anyhow!("这个视频没有可分段下载的音频"))?;
    Ok(Pair { video, audio, headers, from_innertube: false })
}

/// The best H.264 video up to `max_h` and the best AAC audio, as direct addresses (cached until they expire).
/// Tries native InnerTube first (~0.5 s vs ~20 s for yt-dlp cold start), falling back to yt-dlp.
async fn resolve(data: &Path, ytdlp: Option<&Path>, video_id: &str, max_h: u32, skip_innertube: bool) -> Result<Pair> {
    let key = format!("{video_id}|dash{max_h}");
    // One resolve per video at a time: a warm-up and a download asking together share its answer.
    let lock = {
        static LOCKS: once_cell::sync::Lazy<parking_lot::Mutex<std::collections::HashMap<String, Arc<tokio::sync::Mutex<()>>>>> = once_cell::sync::Lazy::new(Default::default);
        LOCKS.lock().entry(key.clone()).or_default().clone()
    };
    let _held = lock.lock().await;
    if !skip_innertube {
        if let Some(p) = asr::streams::get(&key).and_then(|j| serde_json::from_str::<Pair>(&j).ok()) { return Ok(p); }
        if let Some((video, audio, headers)) = crate::youtube::adaptive_pair(video_id, max_h).await {
            let pair = Pair { video, audio, headers, from_innertube: true };
            asr::streams::put(&key, &serde_json::to_string(&pair)?);
            return Ok(pair);
        }
    }
    let bin = match ytdlp {
        Some(b) => b.to_path_buf(),
        None => asr::ytdlp(data).await?,
    };
    let pair = resolve_ytdlp(&bin, video_id, max_h).await?;
    // Cached as JSON; the stored text still carries the addresses' `expire=`, which sets how long it is kept.
    asr::streams::put(&key, &serde_json::to_string(&pair)?);
    Ok(pair)
}

async fn range(url: &str, headers: &[(String, String)], a: u64, b: u64, cancel: &AtomicBool) -> Result<Vec<u8>> {
    let mut last = None;
    for attempt in 0..4u64 {
        if cancel.load(Ordering::Relaxed) { bail!("已取消"); }
        if attempt > 0 { tokio::time::sleep(std::time::Duration::from_millis(300 * attempt)).await; }
        let mut req = net::client().get(url).header("Range", format!("bytes={a}-{b}"));
        // yt-dlp's browser headers (Sec-Fetch-Mode: navigate, text/html Accept) get 403 on range requests; only
        // headers that describe the media request itself go along.
        for (k, v) in headers.iter().filter(|(k, _)| k.eq_ignore_ascii_case("Origin") || k.eq_ignore_ascii_case("Referer") || k.eq_ignore_ascii_case("User-Agent")) {
            req = req.header(k.as_str(), v.as_str());
        }
        match req.send().await {
            Ok(r) if r.status().is_success() => match r.bytes().await {
                Ok(bytes) if bytes.len() as u64 == b - a + 1 => return Ok(bytes.to_vec()),
                Ok(bytes) => last = Some(anyhow!("片段不完整（{} / {}）", bytes.len(), b - a + 1)),
                Err(e) => last = Some(anyhow!(net::describe(e))),
            },
            Ok(r) if r.status().as_u16() == 403 => bail!("视频地址已失效"),
            Ok(r) => last = Some(anyhow!("请求失败（{}）", r.status().as_u16())),
            Err(e) => last = Some(net::describe(e)),
        }
    }
    Err(last.unwrap_or_else(|| anyhow!("下载失败")))
}

async fn fetch_index_cached(url: &str, headers: &[(String, String)], cancel: &AtomicBool) -> Result<(Vec<u8>, Index)> {
    if let Some(hit) = cached_sidx(url) {
        return Ok(hit);
    }
    let mut want = 256 * 1024u64;
    let (head, index) = loop {
        let head = range(url, headers, 0, want - 1, cancel).await?;
        match parse_index(&head) {
            Ok(i) => break (head, i),
            Err(n) if n != u64::MAX && n > want && n < 16 << 20 => want = n,
            Err(_) => bail!("视频没有分段索引"),
        }
    };
    let init = head[..index.init_end as usize].to_vec();
    put_sidx(url.to_string(), init.clone(), index.clone());
    Ok((init, index))
}

/// Downloads the init segment and the fragments covering `[start, end]` into `out` (a playable fragmented MP4).
/// Returns the time (in the source) where `out` begins.
async fn fetch_stretch(url: &str, headers: &[(String, String)], start: f64, end: f64, out: &Path, cancel: &AtomicBool, got: &AtomicU64, total: &AtomicU64) -> Result<f64> {
    let (init, index) = fetch_index_cached(url, headers, cancel).await?;
    let frs = covering(&index.fragments, start, end);
    let (first, last) = (frs.first().ok_or_else(|| anyhow!("找不到这一段"))?, frs.last().unwrap());
    let (a, b) = (first.offset, last.offset + last.size - 1);
    total.fetch_add(b - a + 1, Ordering::Relaxed);
    let chunks: Vec<(u64, u64)> = (0..).map(|k| a + k * CHUNK).take_while(|s| *s <= b).map(|s| (s, (s + CHUNK - 1).min(b))).collect();
    let mut parts: Vec<(u64, Vec<u8>)> = stream::iter(chunks)
        .map(|(s, e)| async move {
            let bytes = range(url, headers, s, e, cancel).await?;
            got.fetch_add(bytes.len() as u64, Ordering::Relaxed);
            Ok::<_, anyhow::Error>((s, bytes))
        })
        .buffer_unordered(CONNECTIONS)
        .collect::<Vec<_>>().await
        .into_iter().collect::<Result<_>>()?;
    parts.sort_by_key(|p| p.0);
    let mut file = Vec::with_capacity(init.len() + (b - a + 1) as usize);
    file.extend_from_slice(&init);
    for (_, p) in parts { file.extend_from_slice(&p); }
    tokio::fs::write(out, file).await?;
    Ok(first.start)
}

async fn stream_total_bytes(url: &str, headers: &[(String, String)], cancel: &AtomicBool) -> Result<u64> {
    if cancel.load(Ordering::Relaxed) { bail!("已取消"); }
    let mut req = net::client().get(url).header("Range", "bytes=0-0");
    for (k, v) in headers.iter().filter(|(k, _)| k.eq_ignore_ascii_case("Origin") || k.eq_ignore_ascii_case("Referer") || k.eq_ignore_ascii_case("User-Agent")) {
        req = req.header(k.as_str(), v.as_str());
    }
    let r = req.send().await?;
    if r.status().as_u16() == 403 { bail!("视频地址已失效"); }
    if !r.status().is_success() { bail!("请求失败（{}）", r.status().as_u16()); }
    r.headers()
        .get("content-range")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.rsplit('/').next())
        .and_then(|v| v.parse::<u64>().ok())
        .filter(|&n| n > 0)
        .ok_or_else(|| anyhow!("无法获取视频总大小"))
}

/// Fast YouTube audio-only download via native InnerTube (`adaptive_audio`), falling back to callers on failure.
pub async fn download_youtube_audio(
    video_id: &str,
    out: &Path,
    cancel: &AtomicBool,
    on_progress: impl Fn(f64) + Send + Sync,
) -> Result<()> {
    let (url, headers) = crate::youtube::adaptive_audio(video_id)
        .await
        .ok_or_else(|| anyhow!("未能快速获取音频流"))?; // i18n-ignore
    let (got, total) = (Arc::new(AtomicU64::new(0)), Arc::new(AtomicU64::new(0)));
    let done = Arc::new(AtomicBool::new(false));
    let fetch = async {
        let r = download_full_stream(&url, &headers, out, cancel, &got, &total).await;
        done.store(true, Ordering::Relaxed);
        r
    };
    let report = async {
        while !done.load(Ordering::Relaxed) {
            let t = total.load(Ordering::Relaxed);
            if t > 0 {
                on_progress((got.load(Ordering::Relaxed) as f64 / t as f64).min(0.99));
            }
            tokio::time::sleep(std::time::Duration::from_millis(200)).await;
        }
    };
    let (res, _) = tokio::join!(fetch, report);
    res
}

/// Bounded connections for background full-video caching so it never saturates live video streaming.
const BG_CACHE_CONNECTIONS: usize = 3;

async fn download_full_stream(url: &str, headers: &[(String, String)], out: &Path, cancel: &AtomicBool, got: &AtomicU64, total: &AtomicU64) -> Result<()> {
    let size = stream_total_bytes(url, headers, cancel).await?;
    total.fetch_add(size, Ordering::Relaxed);
    let chunk_size = 2 << 20;
    let chunks: Vec<(u64, u64)> = (0..).map(|k| k * chunk_size).take_while(|s| *s < size).map(|s| (s, (s + chunk_size - 1).min(size - 1))).collect();
    use tokio::io::AsyncWriteExt;
    let mut f = tokio::fs::File::create(out).await?;
    // `.buffered()` preserves chunk order while keeping memory bounded to at most BG_CACHE_CONNECTIONS * 2 MiB.
    let mut st = stream::iter(chunks)
        .map(|(s, e)| range(url, headers, s, e, cancel))
        .buffered(BG_CACHE_CONNECTIONS);
    while let Some(part) = st.next().await {
        let bytes = part?;
        got.fetch_add(bytes.len() as u64, Ordering::Relaxed);
        f.write_all(&bytes).await?;
    }
    f.flush().await?;
    Ok(())
}

async fn cleanup_stale_vcache_dirs(work_root: &Path) {
    let Ok(mut rd) = tokio::fs::read_dir(work_root).await else { return };
    let cutoff = std::time::SystemTime::now() - std::time::Duration::from_secs(30 * 60);
    while let Ok(Some(e)) = rd.next_entry().await {
        if !e.file_name().to_string_lossy().starts_with("vcache-") { continue; }
        let stale = e.metadata().await.ok().and_then(|m| m.modified().ok()).is_some_and(|t| t < cutoff);
        if stale { let _ = tokio::fs::remove_dir_all(e.path()).await; }
    }
}

/// Downloads the full video + original audio gently in sequence and stream-copies into `dest` (.mp4).
pub async fn download_full_video(
    data: &Path,
    ffmpeg: &Path,
    video_id: &str,
    max_h: u32,
    dest: &Path,
    cancel: Arc<AtomicBool>,
    mut on_progress: impl FnMut(f64),
) -> Result<()> {
    cleanup_stale_vcache_dirs(&data.join("work")).await;
    for skip_innertube in [false, true] {
        let pair = resolve(data, None, video_id, max_h, skip_innertube).await?;
        let work = data.join("work").join(format!("vcache-{}", uuid::Uuid::new_v4().simple()));
        tokio::fs::create_dir_all(&work).await?;
        let res = async {
            let (vp, ap) = (work.join("v.mp4"), work.join("a.m4a"));
            let (got, total) = (Arc::new(AtomicU64::new(0)), Arc::new(AtomicU64::new(0)));
            let done = Arc::new(AtomicBool::new(false));
            let fetch = async {
                let r = async {
                    download_full_stream(&pair.video, &pair.headers, &vp, &cancel, &got, &total).await?;
                    download_full_stream(&pair.audio, &pair.headers, &ap, &cancel, &got, &total).await
                }.await;
                done.store(true, Ordering::Relaxed);
                r
            };
            let report = async {
                while !done.load(Ordering::Relaxed) {
                    let (g, t) = (got.load(Ordering::Relaxed), total.load(Ordering::Relaxed).max(1));
                    on_progress((g as f64 / t as f64).min(0.95));
                    tokio::time::sleep(std::time::Duration::from_millis(300)).await;
                }
            };
            let (fetched, ()) = tokio::join!(fetch, report);
            fetched?;
            on_progress(0.97);
            let tmp = work.join("mux.mp4");
            let mut cmd = tokio::process::Command::new(ffmpeg);
            #[cfg(windows)]
            { cmd.creation_flags(0x08000000); }
            cmd.kill_on_drop(true)
                .args(["-v", "error", "-y", "-i"])
                .arg(&vp)
                .arg("-i")
                .arg(&ap)
                .args(["-c", "copy", "-movflags", "+faststart"])
                .arg(&tmp);
            let status = cmd.status().await.context("无法启动 ffmpeg")?;
            if !status.success() { bail!("合并视频流失败"); }
            if let Some(p) = dest.parent() { tokio::fs::create_dir_all(p).await?; }
            if tokio::fs::rename(&tmp, dest).await.is_err() {
                tokio::fs::copy(&tmp, dest).await?;
            }
            on_progress(1.0);
            Ok::<_, anyhow::Error>(())
        }.await;
        let _ = tokio::fs::remove_dir_all(&work).await;
        match res {
            Ok(()) => return Ok(()),
            Err(e) if cancel.load(Ordering::Relaxed) => return Err(e),
            Err(e) if !skip_innertube && (pair.from_innertube || e.to_string().contains("视频地址已失效")) => {
                asr::streams::forget(&format!("{video_id}|dash{max_h}"));
                continue;
            }
            Err(e) => {
                asr::streams::forget(&format!("{video_id}|dash{max_h}"));
                return Err(e);
            }
        }
    }
    unreachable!()
}

/// Resolves the addresses ahead of time, so cutting a clip later only downloads.
pub async fn warm(data: &Path, video_id: &str) -> Result<()> {
    resolve(data, None, video_id, 1080, false).await.map(|_| ())
}

/// `[start, end]` of `video_id` at `dest`: the picture copied from the keyframe before `start` (see
/// `mux_copy`), with the lead recorded beside it. An address that answers 403 or fails on InnerTube
/// resolves again via yt-dlp before giving up.
pub async fn fetch_section(
    data: &Path,
    ytdlp: Option<&Path>,
    ffmpeg: &Path,
    video_id: &str,
    start: f64,
    end: f64,
    dest: &Path,
    cancel: Arc<AtomicBool>,
    mut on_progress: impl FnMut(f64, &str),
) -> Result<()> {
    match fetch_once(data, ytdlp, ffmpeg, video_id, start, end, dest, false, cancel.clone(), &mut on_progress).await {
        Err(e) if !cancel.load(Ordering::Relaxed) && (e.to_string().contains("视频地址已失效") || e.to_string().contains("403")) => {
            fetch_once(data, ytdlp, ffmpeg, video_id, start, end, dest, true, cancel, &mut on_progress).await
        }
        r => r,
    }
}

#[allow(clippy::too_many_arguments)]
async fn fetch_once(
    data: &Path,
    ytdlp: Option<&Path>,
    ffmpeg: &Path,
    video_id: &str,
    start: f64,
    end: f64,
    dest: &Path,
    skip_innertube: bool,
    cancel: Arc<AtomicBool>,
    on_progress: &mut impl FnMut(f64, &str),
) -> Result<()> {
    // Resolving is ~0.5 s with InnerTube, or ~20 s with yt-dlp fallback.
    let pair = {
        let fut = resolve(data, ytdlp, video_id, 1080, skip_innertube);
        tokio::pin!(fut);
        let started = std::time::Instant::now();
        loop {
            tokio::select! {
                r = &mut fut => break r?,
                _ = tokio::time::sleep(std::time::Duration::from_millis(300)) => {
                    let t = started.elapsed().as_secs_f64();
                    on_progress(0.3 * (1.0 - (-t / 14.0).exp()), "正在解析视频地址…");
                }
            }
        }
    };
    // Stages: resolve 0–30%, download 30–88%, exact cut 90%.
    let base = 0.3;
    let work = data.join("work").join(format!("fast-{}", uuid::Uuid::new_v4().simple()));
    tokio::fs::create_dir_all(&work).await?;
    let res = async {
        let (vp, ap) = (work.join("v.mp4"), work.join("a.m4a"));
        let (got, total) = (Arc::new(AtomicU64::new(0)), Arc::new(AtomicU64::new(0)));
        let done = Arc::new(AtomicBool::new(false));
        let fetch = async {
            let r = tokio::try_join!(
                fetch_stretch(&pair.video, &pair.headers, start, end, &vp, &cancel, &got, &total),
                fetch_stretch(&pair.audio, &pair.headers, start, end, &ap, &cancel, &got, &total),
            );
            done.store(true, Ordering::Relaxed);
            r
        };
        let report = async {
            while !done.load(Ordering::Relaxed) {
                let (g, t) = (got.load(Ordering::Relaxed), total.load(Ordering::Relaxed).max(1));
                on_progress(base + (g as f64 / t as f64).min(1.0) * (0.88 - base), "正在下载这一段画面…");
                tokio::time::sleep(std::time::Duration::from_millis(250)).await;
            }
        };
        let (fetched, ()) = tokio::join!(fetch, report);
        let (v0, a0) = fetched?;
        on_progress(0.92, "正在合成片段…");
        crate::videoclip::mux_copy(ffmpeg, &vp, v0, &ap, a0, start, end, dest, &cancel).await
    }.await;
    let _ = tokio::fs::remove_dir_all(&work).await;
    if res.is_err() && !cancel.load(Ordering::Relaxed) {
        // A stale address (or any odd failure) shouldn't stick: the next try resolves afresh.
        asr::streams::forget(&format!("{video_id}|dash1080"));
    }
    res
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sidx(timescale: u32, refs: &[(u32, u32)]) -> Vec<u8> {
        let mut body = vec![0u8, 0, 0, 0];
        body.extend_from_slice(&1u32.to_be_bytes());
        body.extend_from_slice(&timescale.to_be_bytes());
        body.extend_from_slice(&0u32.to_be_bytes()); // earliest presentation time
        body.extend_from_slice(&0u32.to_be_bytes()); // first offset
        body.extend_from_slice(&0u16.to_be_bytes());
        body.extend_from_slice(&(refs.len() as u16).to_be_bytes());
        for &(size, dur) in refs {
            body.extend_from_slice(&size.to_be_bytes());
            body.extend_from_slice(&dur.to_be_bytes());
            body.extend_from_slice(&0x9000_0000u32.to_be_bytes());
        }
        let mut b = ((body.len() + 8) as u32).to_be_bytes().to_vec();
        b.extend_from_slice(b"sidx");
        b.extend(body);
        b
    }

    fn boxed(kind: &[u8; 4], len: usize) -> Vec<u8> {
        let mut b = ((len + 8) as u32).to_be_bytes().to_vec();
        b.extend_from_slice(kind);
        b.extend(vec![0u8; len]);
        b
    }

    #[test]
    fn reads_the_index_and_picks_fragments() {
        let mut head = boxed(b"ftyp", 16);
        head.extend(boxed(b"moov", 100));
        let init_end = head.len() as u64;
        let s = sidx(1000, &[(500, 5000), (600, 5000), (700, 5000), (800, 5000)]);
        let first = init_end + s.len() as u64;
        head.extend(s);
        let ix = parse_index(&head).unwrap();
        assert_eq!(ix.init_end, init_end);
        assert_eq!(ix.fragments.len(), 4);
        assert_eq!(ix.fragments[0].offset, first);
        assert_eq!(ix.fragments[2], Fragment { offset: first + 1100, size: 700, start: 10.0, dur: 5.0 });
        let c = covering(&ix.fragments, 7.0, 12.0);
        assert_eq!((c[0].start, c.len()), (5.0, 2));
        // Cut short before the sidx ends: asks for more.
        assert!(parse_index(&head[..head.len() - 10]).is_err());
    }

    /// Network: a real 30 s stretch (run with --ignored).
    #[tokio::test]
    #[ignore]
    async fn real_section() {
        let data = dirs::data_dir().unwrap().join("ai.qiaomu.subcast");
        let ytdlp = data.join("bin").join("yt-dlp");
        let ffmpeg = crate::videoclip::find_ffmpeg(&data).unwrap();
        let dest = std::env::temp_dir().join("subcast-fast-test.mp4");
        let t = std::time::Instant::now();
        fetch_section(&data, Some(&ytdlp), &ffmpeg, "xgAJkGC89rM", 541.39, 571.39, &dest, Arc::new(AtomicBool::new(false)), |p, m| eprintln!("T+{:.1}s {p:.2} {m}", t.elapsed().as_secs_f64())).await.unwrap();
        eprintln!("took {:?}, {} bytes", t.elapsed(), std::fs::metadata(&dest).unwrap().len());
    }
}

