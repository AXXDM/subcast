//! Episodes saved for listening offline: one audio file per episode, named by episode id, in `downloads/`.
//! `audio-cache/` holds the same kind of files kept on their own: the audio an episode was transcribed from, or
//! fetched to line its subtitles up, so it plays from the very file its subtitle times fit. It is trimmed to
//! `CACHE_LIMIT`, oldest played first, and never mixed with what the listener chose to download.
use crate::{asr, model::Episode};
use anyhow::{anyhow, Result};
use serde::Serialize;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Saved {
    pub episode_id: String,
    pub path: String,
    pub bytes: u64,
    pub saved_at: i64,
}

pub fn dir(data: &Path) -> PathBuf { data.join("downloads") }
pub fn cache_dir(data: &Path) -> PathBuf { data.join("audio-cache") }
pub fn video_cache_dir(data: &Path) -> PathBuf { data.join("video-cache") }

/// Every folder whose files the WebView plays through `convertFileSrc` (the asset protocol). Each one must be in
/// `app.security.assetProtocol.scope` in `src-tauri/tauri.conf.json`, or playback fails with no useful error
/// (`audio-cache/` was missing from 0.3.0 to 0.3.7). A test in `src-tauri` checks the scope against this list:
/// a new playable folder goes here first.
pub fn playable_roots(data: &Path) -> Vec<PathBuf> {
    vec![
        dir(data),
        cache_dir(data),
        video_cache_dir(data),
        crate::clip::dir(data),
        crate::speech::cache_dir(data),
        crate::dub::cache_dir(data),
        data.join("work").join("clips"),
    ]
}
pub const CACHE_LIMIT: u64 = 2 * 1024 * 1024 * 1024;
pub const DEFAULT_VIDEO_CACHE_LIMIT_GB: u64 = 20;

pub fn video_cache_limit_bytes(limit_gb: u64) -> Option<u64> {
    (limit_gb > 0).then(|| limit_gb.saturating_mul(1024 * 1024 * 1024))
}

fn dir_size(p: &Path) -> u64 {
    std::fs::read_dir(p)
        .map(|rd| {
            rd.flatten()
                .map(|f| match f.metadata() {
                    Ok(m) if m.is_dir() => dir_size(&f.path()),
                    Ok(m) => m.len(),
                    Err(_) => 0,
                })
                .sum()
        })
        .unwrap_or(0)
}

fn dir_latest_mtime(p: &Path) -> i64 {
    let child_t = std::fs::read_dir(p)
        .ok()
        .and_then(|rd| {
            rd.flatten()
                .filter_map(|e| e.metadata().ok()?.modified().ok()?.duration_since(std::time::UNIX_EPOCH).ok().map(|d| d.as_millis() as i64))
                .max()
        });
    if let Some(t) = child_t {
        return t;
    }
    std::fs::metadata(p).ok()
        .and_then(|m| m.modified().ok())
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

pub fn video_cache_bytes(data: &Path) -> u64 { dir_size(&video_cache_dir(data)) }
pub fn clips_cache_bytes(data: &Path) -> u64 { dir_size(&data.join("work").join("clips")) }

pub fn list_video_cache(data: &Path) -> Vec<Saved> { list_in(&video_cache_dir(data)) }

pub fn cached_video(data: &Path, video_id: &str) -> Option<Saved> {
    let s = list_in(&video_cache_dir(data)).into_iter().find(|s| s.episode_id == video_id)?;
    if let Ok(f) = std::fs::File::options().append(true).open(&s.path) {
        let _ = f.set_modified(std::time::SystemTime::now());
    }
    Some(s)
}

fn is_video_ext(path: &str) -> bool {
    let low = path.to_ascii_lowercase();
    low.ends_with(".mp4") || low.ends_with(".m4v") || low.ends_with(".mov") || low.ends_with(".webm") || low.ends_with(".mkv")
}

/// Finds a locally available full video file (`downloads/` first, then `video-cache/`).
pub fn find_local_video(data: &Path, episode_id: Option<&str>, video_id: &str) -> Option<PathBuf> {
    if let Some(ep_id) = episode_id {
        if let Some(s) = find(data, ep_id) {
            if is_video_ext(&s.path) && Path::new(&s.path).is_file() {
                return Some(PathBuf::from(s.path));
            }
        }
    }
    if let Some(v) = cached_video(data, video_id) {
        if Path::new(&v.path).is_file() {
            return Some(PathBuf::from(v.path));
        }
    }
    None
}

/// Trims `video-cache/` and `work/clips/` combined to `limit_bytes` (with 80% hysteresis), LRU first.
pub fn trim_video_cache(data: &Path, limit_bytes: Option<u64>, keep_video_id: Option<&str>) {
    let Some(limit) = limit_bytes else { return };
    struct Entry {
        video_id: String,
        path: PathBuf,
        bytes: u64,
        mtime: i64,
        is_dir: bool,
    }
    let mut entries = Vec::new();
    for s in list_in(&video_cache_dir(data)) {
        entries.push(Entry { video_id: s.episode_id, path: PathBuf::from(s.path), bytes: s.bytes, mtime: s.saved_at, is_dir: false });
    }
    let clips_root = data.join("work").join("clips");
    if let Ok(rd) = std::fs::read_dir(&clips_root) {
        for e in rd.flatten() {
            let p = e.path();
            if p.is_dir() {
                let vid = e.file_name().to_string_lossy().into_owned();
                let b = dir_size(&p);
                let t = dir_latest_mtime(&p);
                entries.push(Entry { video_id: vid, path: p, bytes: b, mtime: t, is_dir: true });
            }
        }
    }
    let mut total: u64 = entries.iter().map(|e| e.bytes).sum();
    if total <= limit { return; }
    let target = limit.saturating_mul(4) / 5;
    entries.sort_by_key(|e| e.mtime);
    for e in entries {
        if total <= target { break; }
        if keep_video_id.is_some_and(|k| e.video_id == k) { continue; }
        let ok = if e.is_dir { std::fs::remove_dir_all(&e.path).is_ok() } else { std::fs::remove_file(&e.path).is_ok() };
        if ok { total = total.saturating_sub(e.bytes); }
    }
}

pub fn clear_video_cache(data: &Path) -> Result<()> {
    let vc = video_cache_dir(data);
    if vc.is_dir() { std::fs::remove_dir_all(&vc)?; }
    let clips = data.join("work").join("clips");
    if clips.is_dir() { std::fs::remove_dir_all(&clips)?; }
    Ok(())
}

/// Caches a full YouTube video into `video-cache/<video_id>.mp4` and enforces the LRU limit.
pub async fn cache_video(
    data: &Path,
    video_id: &str,
    max_h: u32,
    limit_bytes: Option<u64>,
    cancel: Arc<AtomicBool>,
    progress: impl Fn(Option<f64>) + Send + Sync + Clone + 'static,
) -> Result<Saved> {
    let lock = {
        static LOCKS: once_cell::sync::Lazy<parking_lot::Mutex<std::collections::HashMap<String, Arc<tokio::sync::Mutex<()>>>>> =
            once_cell::sync::Lazy::new(Default::default);
        LOCKS.lock().entry(video_id.to_string()).or_default().clone()
    };
    let _held = lock.lock().await;
    if let Some(hit) = cached_video(data, video_id) {
        return Ok(hit);
    }
    let dir = video_cache_dir(data);
    tokio::fs::create_dir_all(&dir).await?;
    let dest = dir.join(format!("{video_id}.mp4"));
    let part = dir.join(format!(".{video_id}.part.mp4"));
    let ffmpeg = crate::videoclip::ensure_ffmpeg(data, &cancel, |_, _| {}).await?;
    let p_fast = progress.clone();
    let fast_res = crate::fastclip::download_full_video(data, &ffmpeg, video_id, max_h, &part, cancel.clone(), move |p| {
        p_fast(Some(p));
    }).await;
    if let Err(err) = fast_res {
        if cancel.load(Ordering::Relaxed) {
            let _ = tokio::fs::remove_file(&part).await;
            return Err(err);
        }
        let tmp = dir.join(format!(".tmp-{video_id}"));
        let p_yt = progress.clone();
        let got = asr::with_ytdlp(data, |bin| {
            let (v, t, c, f, py) = (video_id.to_string(), tmp.clone(), cancel.clone(), Some(ffmpeg.clone()), p_yt.clone());
            async move { asr::youtube_video_max(&bin, f.as_deref(), &v, max_h, &t, c, move |p| py(Some(p))).await }
        }).await;
        match got {
            Ok(file) => {
                if tokio::fs::rename(&file, &part).await.is_err() {
                    tokio::fs::copy(&file, &part).await?;
                }
                let _ = tokio::fs::remove_dir_all(&tmp).await;
            }
            Err(e) => {
                let _ = tokio::fs::remove_dir_all(&tmp).await;
                let _ = tokio::fs::remove_file(&part).await;
                return Err(e);
            }
        }
    }
    tokio::fs::rename(&part, &dest).await?;
    progress(Some(1.0));
    trim_video_cache(data, limit_bytes, Some(video_id));
    saved_file(&dest).ok_or_else(|| anyhow!("缓存视频失败"))
}

/// The file extension an audio address points at (mp3 when it does not say).
pub fn audio_ext(url: &str) -> String {
    url.split('?').next().and_then(|u| u.rsplit('/').next()).and_then(|f| f.rsplit_once('.')).map(|(_, x)| x)
        .filter(|x| (2..=4).contains(&x.len()) && x.chars().all(|c| c.is_ascii_alphanumeric())).unwrap_or("mp3").to_lowercase()
}

fn saved_file(p: &Path) -> Option<Saved> {
    let id = p.file_stem()?.to_str()?;
    let ext = p.extension()?.to_str()?;
    if ext == "part" || id.starts_with('.') { return None; }
    let meta = std::fs::metadata(p).ok().filter(|m| m.is_file())?;
    let saved_at = meta.modified().ok().and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map(|d| d.as_millis() as i64).unwrap_or(0);
    Some(Saved { episode_id: id.to_string(), path: p.to_string_lossy().into_owned(), bytes: meta.len(), saved_at })
}

pub fn list(data: &Path) -> Vec<Saved> { list_in(&dir(data)) }

fn list_in(d: &Path) -> Vec<Saved> {
    let Ok(rd) = std::fs::read_dir(d) else { return vec![] };
    let mut out: Vec<Saved> = rd.flatten().filter_map(|e| saved_file(&e.path())).collect();
    out.sort_by(|a, b| b.saved_at.cmp(&a.saved_at));
    out
}

pub fn find(data: &Path, episode_id: &str) -> Option<Saved> { list(data).into_iter().find(|s| s.episode_id == episode_id) }

/// The cached audio of an episode. Looking it up counts as playing it, for trimming.
pub fn cached(data: &Path, episode_id: &str) -> Option<Saved> {
    let s = list_in(&cache_dir(data)).into_iter().find(|s| s.episode_id == episode_id)?;
    if let Ok(f) = std::fs::File::options().append(true).open(&s.path) { let _ = f.set_modified(std::time::SystemTime::now()); }
    Some(s)
}

pub fn list_cached(data: &Path) -> Vec<Saved> { list_in(&cache_dir(data)) }

/// Where an episode's audio would be cached (the file need not exist).
pub fn cache_path(data: &Path, episode_id: &str, url: &str) -> PathBuf { cache_dir(data).join(format!("{episode_id}.{}", audio_ext(url))) }

/// Moves a finished audio file into the cache under this episode, then trims the cache.
pub fn keep_cached(data: &Path, episode_id: &str, file: &Path) -> Result<Saved> {
    let d = cache_dir(data);
    std::fs::create_dir_all(&d)?;
    let ext = file.extension().and_then(|x| x.to_str()).unwrap_or("mp3");
    let dest = d.join(format!("{episode_id}.{ext}"));
    if std::fs::rename(file, &dest).is_err() { std::fs::copy(file, &dest)?; let _ = std::fs::remove_file(file); }
    trim_cache(data, CACHE_LIMIT, episode_id);
    saved_file(&dest).ok_or_else(|| anyhow!("缓存音频失败"))
}

/// Deletes the least recently played cached files until the cache fits `limit` (`keep` stays regardless).
pub fn trim_cache(data: &Path, limit: u64, keep: &str) {
    let mut all = list_in(&cache_dir(data));
    let mut total: u64 = all.iter().map(|s| s.bytes).sum();
    all.sort_by_key(|s| s.saved_at);
    for s in all {
        if total <= limit { break; }
        if s.episode_id == keep { continue; }
        if std::fs::remove_file(&s.path).is_ok() { total -= s.bytes; }
    }
}

pub fn clear_cache(data: &Path) -> Result<()> {
    let d = cache_dir(data);
    if d.is_dir() { std::fs::remove_dir_all(&d)?; }
    Ok(())
}

/// Drops one episode's cached audio (finished and auto-clean is on); the rest of the cache stays.
pub fn remove_cached(data: &Path, episode_id: &str) -> Result<()> {
    for s in list_cached(data) {
        if s.episode_id == episode_id { std::fs::remove_file(&s.path)?; }
    }
    Ok(())
}

pub fn remove(data: &Path, episode_id: &str) -> Result<()> {
    if let Some(s) = find(data, episode_id) { std::fs::remove_file(s.path)?; }
    Ok(())
}

pub fn clear(data: &Path) -> Result<()> {
    let d = dir(data);
    if d.is_dir() { std::fs::remove_dir_all(&d)?; }
    Ok(())
}

/// Saves the episode. Podcasts download their audio file; YouTube videos save the video (720p with the original
/// sound) through yt-dlp. Progress 0–1, `None` while it's starting.
pub async fn download(data: &Path, ep: &Episode, cancel: Arc<AtomicBool>, mut progress: impl FnMut(Option<f64>)) -> Result<Saved> {
    let d = dir(data);
    tokio::fs::create_dir_all(&d).await?;
    let dest = if let Some(url) = &ep.audio_url {
        let dest = d.join(format!("{}.{}", ep.id, audio_ext(url)));
        asr::download(url, &dest, &cancel, |got, total| progress(total.map(|t| got as f64 / t.max(1) as f64))).await?;
        dest
    } else if let Some(vid) = &ep.video_id {
        // A video episode keeps its picture too, so it plays from disk instead of loading YouTube each time.
        progress(None);
        let tmp = d.join(format!(".tmp-{}", ep.id));
        let ffmpeg = crate::videoclip::ensure_ffmpeg(data, &cancel, |_, _| {}).await.ok();
        let (ptx, mut prx) = tokio::sync::mpsc::unbounded_channel::<f64>();
        let job = asr::with_ytdlp(data, |bin| {
            let (v, t, c, f, tx) = (vid.clone(), tmp.clone(), cancel.clone(), ffmpeg.clone(), ptx.clone());
            async move { asr::youtube_video(&bin, f.as_deref(), &v, &t, c, move |p| { let _ = tx.send(p); }).await }
        });
        tokio::pin!(job);
        let got = loop {
            tokio::select! {
                r = &mut job => break r,
                Some(p) = prx.recv() => progress(Some(p)),
            }
        };
        let result = match got {
            Ok(file) => {
                let ext = file.extension().and_then(|x| x.to_str()).unwrap_or("mp4").to_string();
                let dest = d.join(format!("{}.{ext}", ep.id));
                tokio::fs::rename(&file, &dest).await.map(|_| dest).map_err(anyhow::Error::from)
            }
            Err(err) => Err(err),
        };
        let _ = tokio::fs::remove_dir_all(&tmp).await;
        result?
    } else {
        return Err(anyhow!("这集没有音频地址"));
    };
    progress(Some(1.0));
    saved_file(&dest).ok_or_else(|| anyhow!("下载失败"))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn extensions() {
        assert_eq!(audio_ext("https://a.com/x/ep.MP3?t=1"), "mp3");
        assert_eq!(audio_ext("https://a.com/x/ep.m4a"), "m4a");
        assert_eq!(audio_ext("https://a.com/x/redirect"), "mp3");
        assert_eq!(audio_ext("https://a.com/v1.2/stream"), "mp3");
    }
    #[test]
    fn lists_only_finished_files() {
        let data = std::env::temp_dir().join(format!("subcast-offline-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(dir(&data)).unwrap();
        std::fs::write(dir(&data).join("a.mp3"), b"123").unwrap();
        std::fs::write(dir(&data).join("b.part"), b"1").unwrap();
        std::fs::create_dir_all(dir(&data).join(".tmp-c")).unwrap();
        let l = list(&data);
        assert_eq!(l.len(), 1);
        assert_eq!((l[0].episode_id.as_str(), l[0].bytes), ("a", 3));
        remove(&data, "a").unwrap();
        assert!(find(&data, "a").is_none());
        clear(&data).unwrap();
        let _ = std::fs::remove_dir_all(&data);
    }
    #[test]
    fn cache_keeps_recent_files_under_the_limit() {
        let data = std::env::temp_dir().join(format!("subcast-cache-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&data).unwrap();
        for (i, id) in ["old", "mid", "new"].iter().enumerate() {
            let f = data.join(format!("{id}.mp3"));
            std::fs::write(&f, vec![0u8; 100]).unwrap();
            keep_cached(&data, id, &f).unwrap();
            let t = std::time::SystemTime::now() - std::time::Duration::from_secs(100 - i as u64 * 10);
            std::fs::File::options().append(true).open(cache_dir(&data).join(format!("{id}.mp3"))).unwrap().set_modified(t).unwrap();
        }
        assert!(cached(&data, "old").is_some()); // played now: the newest
        trim_cache(&data, 200, "new");
        let left: Vec<String> = list_cached(&data).into_iter().map(|s| s.episode_id).collect();
        assert!(left.contains(&"old".to_string()) && left.contains(&"new".to_string()) && left.len() == 2, "{left:?}");
        assert!(list(&data).is_empty(), "the cache is not a download");
        clear_cache(&data).unwrap();
        let _ = std::fs::remove_dir_all(&data);
    }
    #[test]
    fn video_cache_trims_lru_and_preserves_kept() {
        let data = std::env::temp_dir().join(format!("subcast-vcache-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(video_cache_dir(&data)).unwrap();
        std::fs::create_dir_all(data.join("work/clips/clip1")).unwrap();
        for (i, id) in ["v1", "v2", "v3"].iter().enumerate() {
            let p = video_cache_dir(&data).join(format!("{id}.mp4"));
            std::fs::write(&p, vec![0u8; 100]).unwrap();
            let t = std::time::SystemTime::now() - std::time::Duration::from_secs(120 - i as u64 * 20);
            std::fs::File::options().append(true).open(&p).unwrap().set_modified(t).unwrap();
        }
        let cp = data.join("work/clips/clip1/0-1000.mp4");
        std::fs::write(&cp, vec![0u8; 100]).unwrap();
        let old_t = std::time::SystemTime::now() - std::time::Duration::from_secs(200);
        std::fs::File::options().append(true).open(&cp).unwrap().set_modified(old_t).unwrap();
        // Touch v1 so it becomes most recently used.
        assert!(cached_video(&data, "v1").is_some());
        // Total = 400 bytes, limit = 250 -> target 80% = 200 -> evicts clip1 (oldest), v2 (next oldest), keeps v1 + v3.
        trim_video_cache(&data, Some(250), Some("v3"));
        let left: Vec<String> = list_video_cache(&data).into_iter().map(|s| s.episode_id).collect();
        assert!(left.contains(&"v1".to_string()) && left.contains(&"v3".to_string()) && left.len() == 2, "{left:?}");
        assert!(!data.join("work/clips/clip1").exists());
        clear_video_cache(&data).unwrap();
        let _ = std::fs::remove_dir_all(&data);
    }
}
