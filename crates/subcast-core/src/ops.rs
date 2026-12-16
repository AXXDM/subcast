//! Headless application operations shared by the Tauri desktop shell and the `subcast` CLI.
use crate::ctx::{apply_remote_config, apply_runtime_settings, CoreCtx, ProgressEvent, ProgressSink};
use crate::{db, feeds, import, llm, model::*, net, qiaomu, transcript, translate, youtube};
#[cfg(feature = "desktop")]
use crate::{
    agents, align, asr, asr_context, clip, cloud, hlsproxy, local_tts, offline, shared, speech,
    videoclip, wordalign,
};
use anyhow::{anyhow, Result};
#[cfg(feature = "desktop")]
use anyhow::Context;
use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use serde_json::Value;
#[cfg(feature = "desktop")]
use serde_json::json;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

pub const REMOTE_CONFIG_URL: &str = "https://subcast.qiaomu.ai/tools/config.json";

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Added {
    pub show: Option<Show>,
    pub episode: Option<Episode>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Preview {
    pub show: Show,
    pub episodes: Vec<Episode>,
    pub fetched_at: i64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Refreshed {
    pub shows: usize,
    pub new_episodes: usize,
    pub skipped: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ShowHit {
    pub episode: Episode,
    /// title | notes | transcript
    pub field: &'static str,
    pub snippet: String,
    /// Where in the episode a subtitle hit is, in seconds.
    pub time: Option<f64>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LibraryHit {
    pub episode: Episode,
    pub show_title: String,
    pub source: &'static str,
    pub time: Option<f64>,
    pub snippet: String,
    pub score: f64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IndexedShow {
    pub id: String,
    pub title: String,
    pub count: usize,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LibraryStats {
    pub indexed_episodes: usize,
    pub indexed_shows: usize,
    pub shows: Vec<IndexedShow>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TrackChoice {
    pub language: String,
    pub auto: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VideoStream {
    pub url: String,
    /// hls | mp4
    pub kind: &'static str,
    /// The video's length in seconds, when known (yt-dlp reports it).
    pub duration: Option<f64>,
    /// Unix epoch seconds when the underlying signed media URL expires (when known).
    pub expires_at: Option<u64>,
}

/// One address lookup per video at a time: a second request (the player and its fallback can both ask) waits for
/// the first and then finds its address in the cache, instead of starting another yt-dlp.
#[cfg(feature = "desktop")]
fn stream_lock(video_id: &str) -> std::sync::Arc<tokio::sync::Mutex<()>> {
    static LOCKS: once_cell::sync::Lazy<parking_lot::Mutex<std::collections::HashMap<String, std::sync::Arc<tokio::sync::Mutex<()>>>>> = once_cell::sync::Lazy::new(Default::default);
    let mut m = LOCKS.lock();
    m.retain(|_, l| std::sync::Arc::strong_count(l) > 1);
    m.entry(video_id.to_string()).or_default().clone()
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg(feature = "desktop")]
pub struct Aligned {
    /// same: subtitles fit the file that plays | aligned: `map` converts | unknown: nothing to compare with | failed: files share too little
    pub status: &'static str,
    pub map: Option<align::TimeMap>,
    pub path: Option<String>,
    pub local_bytes: u64,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct Favorite {
    pub id: String,
    pub at: i64,
}

fn store_count(ctx: &CoreCtx, show: &Show, eps: &[Episode]) -> Result<usize> {
    let mut conn = ctx.db.lock();
    db::upsert_show(&conn, show)?;
    db::upsert_episodes(&mut conn, eps)?;
    let mut reconciled = 0usize;
    if show.kind != "single" {
        reconciled += db::reconcile_single_episodes(&mut conn, eps)?;
    }
    if show.kind == "qiaomu" {
        reconciled += db::reconcile_upstream_episodes(&mut conn, &show.id, eps)?;
    }
    Ok(reconciled)
}

pub fn store(ctx: &CoreCtx, show: &Show, eps: &[Episode]) -> Result<()> {
    store_count(ctx, show, eps).map(|_| ())
}

/// Fetches any subscription's latest state. Curated 精读 channels also cache their Chinese titles.
pub async fn fetch_any(ctx: &CoreCtx, feed_url: &str, kind: &str) -> Result<(Show, Vec<Episode>)> {
    if kind == "qiaomu" {
        let (source_id, ch) = if let Some(id) = qiaomu::rss_source_id(feed_url) {
            let ch = qiaomu::rss_channel(&id).await?;
            (id, ch)
        } else {
            let id = qiaomu::site_id(feed_url).ok_or_else(|| anyhow!("不是精读频道"))?;
            let ch = qiaomu::channel(&id).await?;
            (id, ch)
        };
        let conn = ctx.db.lock();
        if ch.videos_checked || crate::curated_video::is_audio_only(&source_id) {
            let _ = db::clear_show_videos(&conn, &ch.show.id);
        }
        if let Ok(tx) = conn.unchecked_transaction() {
            for (orig, zh) in &ch.zh_titles {
                let _ = db::tr_put(&tx, &short_hash(&format!("zh-CN|{orig}"), 24), zh);
            }
            let _ = tx.commit();
        }
        for (ep_id, entry_id) in &ch.rss_rewrites {
            let _ = db::set_blob(&conn, ep_id, "rss-rewrite-id", entry_id);
        }
        return Ok((ch.show, ch.episodes));
    }
    feeds::fetch_show(feed_url, kind).await
}

async fn youtube_info_with_fallback(ctx: &CoreCtx, video_id: &str, need_tracks: bool) -> Result<youtube::VideoInfo> {
    let primary = youtube::video_info(video_id).await;
    match primary {
        Ok(info) if !need_tracks || !info.tracks.is_empty() => Ok(info),
        // yt-dlp is a desktop tool; the phone keeps the plain InnerTube result.
        #[cfg(feature = "desktop")]
        Ok(info) => {
            if let Some(ytdlp) = asr::find_ytdlp(&ctx.data) {
                match asr::youtube_video_info(&ytdlp, video_id).await {
                    Ok(yt_info) if !yt_info.tracks.is_empty() || (info.channel_id.is_none() && yt_info.channel_id.is_some()) => {
                        return Ok(yt_info);
                    }
                    Err(yt_err) if info.playability_error.is_some() => return Err(yt_err),
                    _ => {}
                }
            } else if let Some(msg) = info.playability_error {
                return Err(anyhow!("{msg}"));
            }
            Ok(info)
        }
        #[cfg(not(feature = "desktop"))]
        Ok(info) => Ok(info),
        #[cfg(feature = "desktop")]
        Err(err) => {
            if let Some(ytdlp) = asr::find_ytdlp(&ctx.data) {
                if let Ok(yt_info) = asr::youtube_video_info(&ytdlp, video_id).await {
                    return Ok(yt_info);
                }
            }
            Err(err)
        }
        #[cfg(not(feature = "desktop"))]
        Err(err) => Err(err),
    }
}

async fn resolve_channel_feed_from_url(url: &str) -> Option<String> {
    match feeds::resolve(url).await {
        Ok(feeds::Source::Feed(feed)) => Some(feed),
        _ => None,
    }
}

pub async fn youtube_channel_feed(ctx: &CoreCtx, video_id: &str) -> Result<String> {
    let ep_id = short_hash(&format!("single:{video_id}"), 20);
    let cached_author_url = {
        let conn = ctx.db.lock();
        if let Some(feed) = db::get_blob(&conn, &ep_id, "youtube-channel-feed")? {
            return Ok(feed);
        }
        db::get_blob(&conn, &ep_id, "single-author-url")?
    };
    if let Some(url) = cached_author_url {
        if let Some(feed) = resolve_channel_feed_from_url(&url).await {
            let _ = db::set_blob(&ctx.db.lock(), &ep_id, "youtube-channel-feed", &feed);
            return Ok(feed);
        }
    }
    let info = tokio::time::timeout(std::time::Duration::from_secs(15), youtube_info_with_fallback(ctx, video_id, false))
        .await
        .map_err(|_| anyhow!("没有在这个页面找到 YouTube 频道"))??;
    let feed = if let Some(id) = info.channel_id {
        feeds::channel_feed(&id)
    } else if let Some(url) = info.author_url {
        resolve_channel_feed_from_url(&url)
            .await
            .ok_or_else(|| anyhow!("没有在这个页面找到 YouTube 频道"))?
    } else {
        return Err(anyhow!("没有在这个页面找到 YouTube 频道"));
    };
    db::set_blob(&ctx.db.lock(), &ep_id, "youtube-channel-feed", &feed)?;
    Ok(feed)
}

pub async fn single_youtube(ctx: &CoreCtx, video_id: &str) -> Result<Episode> {
    if let Some(existing) = db::find_subscribed_episode_by_video(&ctx.db.lock(), video_id)? {
        return Ok(existing);
    }
    let info = youtube_info_with_fallback(ctx, video_id, false).await?;
    let ep = Episode {
        id: short_hash(&format!("single:{video_id}"), 20),
        show_id: "single".into(),
        guid: video_id.into(),
        title: if info.title.is_empty() { video_id.to_string() } else { info.title },
        published: Some(now_ms()),
        duration: info.duration,
        video_id: Some(video_id.into()),
        link: Some(format!("https://www.youtube.com/watch?v={video_id}")),
        cover: Some(format!("https://i.ytimg.com/vi/{video_id}/hqdefault.jpg")),
        notes: Some(format!("{}\n\n{}", info.author, info.description)),
        ..Default::default()
    };
    let mut conn = ctx.db.lock();
    db::upsert_episodes(&mut conn, std::slice::from_ref(&ep))?;
    if let Some(id) = info.channel_id {
        let _ = db::set_blob(&conn, &ep.id, "youtube-channel-feed", &feeds::channel_feed(&id));
    }
    if !info.author.trim().is_empty() {
        let _ = db::set_blob(&conn, &ep.id, "single-author", info.author.trim());
    }
    if let Some(author_url) = info.author_url.filter(|u| !u.trim().is_empty()) {
        let _ = db::set_blob(&conn, &ep.id, "single-author-url", author_url.trim());
    }
    Ok(db::get_episode(&conn, &ep.id)?.unwrap_or(ep))
}

pub enum Fetched {
    Show(Show, Vec<Episode>),
    Single(Episode),
}

pub async fn fetch_input(ctx: &CoreCtx, input: &str) -> Result<Fetched> {
    let normalized = if input.trim().starts_with("http") {
        input.trim().to_string()
    } else {
        format!("https://{}", input.trim())
    };
    if let Some(id) = qiaomu::rss_source_id(&normalized) {
        let (show, eps) = fetch_any(ctx, &qiaomu::rss_feed_url(&id), "qiaomu").await?;
        return Ok(Fetched::Show(show, eps));
    }
    if let Some(id) = qiaomu::site_id(&normalized) {
        let (show, eps) = fetch_any(ctx, &qiaomu::feed_url(&id), "qiaomu").await?;
        return Ok(Fetched::Show(show, eps));
    }
    let (show, eps) = match feeds::resolve(input).await? {
        feeds::Source::YouTubeVideo(id) => return Ok(Fetched::Single(single_youtube(ctx, &id).await?)),
        feeds::Source::XiaoyuzhouEpisode(url) => {
            let mut ep = feeds::xiaoyuzhou_episode(&url).await?;
            if let Some(existing) = db::find_subscribed_episode_by_guid(&ctx.db.lock(), &ep.guid)? {
                return Ok(Fetched::Single(existing));
            }
            ep.id = short_hash(&format!("single:{}", ep.guid), 20);
            let author = ep.show_title.clone();
            let mut conn = ctx.db.lock();
            db::upsert_episodes(&mut conn, std::slice::from_ref(&ep))?;
            if let Some(a) = author.filter(|s| !s.trim().is_empty()) {
                let _ = db::set_blob(&conn, &ep.id, "single-author", a.trim());
            }
            let ep = db::get_episode(&conn, &ep.id)?.unwrap_or(ep);
            return Ok(Fetched::Single(ep));
        }
        feeds::Source::Xiaoyuzhou(url) => feeds::xiaoyuzhou_show(&url).await?,
        feeds::Source::Feed(url) => match feeds::fetch_show(&url, "podcast").await {
            Ok(r) if !r.1.is_empty() => r,
            other if url.contains("playlist_id=UULF") => {
                let all = url.replace("playlist_id=UULF", "channel_id=UC");
                match feeds::fetch_show(&all, "podcast").await {
                    Ok(r) => r,
                    Err(err) => return Err(other.err().unwrap_or(err)),
                }
            }
            other => other?,
        },
    };
    if eps.is_empty() {
        return Err(anyhow!("这个订阅源里没有可播放的节目"));
    }
    Ok(Fetched::Show(show, eps))
}

pub async fn with_channel_avatar(mut show: Show, existing: Option<String>) -> Show {
    if show.kind != "youtube" {
        return show;
    }
    if existing.as_deref().is_some_and(|c| c.starts_with("data:image/")) {
        show.cover = existing;
        return show;
    }
    if let Ok(Some(avatar)) =
        tokio::time::timeout(std::time::Duration::from_secs(4), feeds::youtube_channel_avatar(&show.feed_url)).await
    {
        show.cover = Some(avatar);
    }
    show
}

async fn persist_fetched(ctx: &CoreCtx, fetched: Fetched) -> Result<Added> {
    match fetched {
        Fetched::Single(ep) => Ok(Added { show: None, episode: Some(ep) }),
        Fetched::Show(mut show, mut eps) => {
            let mut existing_cover = None;
            if let Some(channel) = feeds::youtube_channel_id_from_feed(&show.feed_url) {
                let shows = db::list_shows(&ctx.db.lock())?;
                if let Some(existing) = shows.into_iter().find(|s| {
                    feeds::youtube_channel_id_from_feed(&s.feed_url).as_deref() == Some(channel.as_str())
                }) {
                    show.id = existing.id;
                    show.feed_url = existing.feed_url;
                    existing_cover = existing.cover;
                    for ep in &mut eps {
                        ep.id = short_hash(&format!("{}:{}", show.id, ep.guid), 20);
                        ep.show_id = show.id.clone();
                    }
                }
            }
            let show = with_channel_avatar(show, existing_cover).await;
            store(ctx, &show, &eps)?;
            Ok(Added { show: Some(show), episode: None })
        }
    }
}

pub async fn add_subscription_with_fallback(
    ctx: &CoreCtx,
    input: &str,
    html_url: Option<&str>,
    title: Option<&str>,
) -> Result<Added> {
    // L1/L2 primary fetch (20s timeout)
    let primary_res = tokio::time::timeout(
        std::time::Duration::from_secs(20),
        fetch_input(ctx, input),
    )
    .await;
    let (primary_err, primary_timed_out) = match primary_res {
        Ok(Ok(fetched)) => return persist_fetched(ctx, fetched).await,
        Ok(Err(e)) => (e, false),
        Err(_) => (anyhow!("请求超时，请检查网络或稍后重试"), true),
    };

    // L3 htmlUrl fallback (15s timeout, if distinct from input)
    if let Some(html) = html_url.map(str::trim).filter(|s| !s.is_empty() && *s != input.trim()) {
        if let Ok(Ok(fetched)) = tokio::time::timeout(
            std::time::Duration::from_secs(15),
            fetch_input(ctx, html),
        )
        .await
        {
            return persist_fetched(ctx, fetched).await;
        }
    }

    // L4 exact show title lookup fallback (10s lookup + up to 3 alternatives, 15s fetch each)
    if let Some(t) = title.map(str::trim).filter(|s| !s.is_empty()) {
        if let Ok(Ok(alts)) = tokio::time::timeout(
            std::time::Duration::from_secs(10),
            feeds::find_show_alternatives_by_exact_title(t),
        )
        .await
        {
            for alt_url in alts.into_iter().filter(|u| u.trim() != input.trim()).take(3) {
                if let Ok(Ok(fetched)) = tokio::time::timeout(
                    std::time::Duration::from_secs(15),
                    fetch_input(ctx, &alt_url),
                )
                .await
                {
                    return persist_fetched(ctx, fetched).await;
                }
            }
        }
    }

    if primary_timed_out {
        Err(anyhow!("请求超时，请检查网络或稍后重试"))
    } else {
        Err(primary_err)
    }
}

pub async fn add_subscription(ctx: &CoreCtx, input: &str) -> Result<Added> {
    add_subscription_with_fallback(ctx, input, None, None).await
}

pub fn known_show_id(input: &str) -> Option<String> {
    let normalized = if input.trim().starts_with("http") {
        input.trim().to_string()
    } else {
        format!("https://{}", input.trim())
    };
    if let Some(id) = qiaomu::rss_source_id(&normalized) {
        return Some(short_hash(&qiaomu::rss_feed_url(&id), 16));
    }
    if let Some(id) = qiaomu::site_id(&normalized) {
        return Some(short_hash(&qiaomu::feed_url(&id), 16));
    }
    Some(short_hash(input.trim(), 16))
}

pub fn cached_show(ctx: &CoreCtx, input: &str) -> Result<Option<Preview>> {
    let Some(id) = known_show_id(input) else { return Ok(None) };
    let conn = ctx.db.lock();
    let Some(json) = db::get_blob(&conn, &id, "show-json")? else { return Ok(None) };
    let Ok(show) = serde_json::from_str::<Show>(&json) else { return Ok(None) };
    let fetched_at = db::get_blob(&conn, &id, "fetched-at")?.and_then(|t| t.parse().ok()).unwrap_or(0);
    let episodes = db::list_episodes(&conn, Some(&id), 300)?;
    if episodes.is_empty() {
        return Ok(None);
    }
    Ok(Some(Preview { show, episodes, fetched_at }))
}

pub async fn preview_show(ctx: &CoreCtx, input: &str) -> Result<Preview> {
    match fetch_input(ctx, input).await? {
        Fetched::Single(_) => Err(anyhow!("这是单集链接，不是频道")),
        Fetched::Show(show, eps) => keep_preview(ctx, show, eps),
    }
}

/// Keeps a fetched show's episodes (and the show's details, for its name) without following the show.
pub fn keep_preview(ctx: &CoreCtx, show: Show, eps: Vec<Episode>) -> Result<Preview> {
    let mut conn = ctx.db.lock();
    db::upsert_episodes(&mut conn, &eps)?;
    if show.kind == "qiaomu" {
        let _ = db::reconcile_upstream_episodes(&mut conn, &show.id, &eps);
    }
    let now = now_ms();
    if let Ok(json) = serde_json::to_string(&show) {
        let _ = db::set_blob(&conn, &show.id, "show-json", &json);
    }
    let _ = db::set_blob(&conn, &show.id, "fetched-at", &now.to_string());
    let episodes = db::list_episodes(&conn, Some(&show.id), 300)?;
    Ok(Preview { show, episodes, fetched_at: now })
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LoadMoreResult {
    pub added: usize,
    pub total: usize,
    pub has_more: bool,
}

#[cfg(feature = "desktop")]
pub async fn load_more_episodes(ctx: &CoreCtx, show_id: &str, count: usize) -> Result<LoadMoreResult> {
    let show = db::get_show(&ctx.db.lock(), show_id)?.ok_or_else(|| anyhow!("节目不存在"))?;
    if !show.feed_url.contains("youtube.com/feeds/videos.xml") {
        return Err(anyhow!("仅支持为 YouTube 订阅加载更早的历史节目"));
    }
    let parsed = reqwest::Url::parse(&show.feed_url)?;
    let mut playlist_id = None;
    let mut channel_id = None;
    for (k, v) in parsed.query_pairs() {
        if k == "playlist_id" && !v.trim().is_empty() { playlist_id = Some(v.into_owned()); }
        else if k == "channel_id" && !v.trim().is_empty() { channel_id = Some(v.into_owned()); }
    }
    let mut targets: Vec<String> = Vec::new();
    if let Some(pid) = playlist_id {
        targets.push(format!("https://www.youtube.com/playlist?list={pid}"));
        if let Some(rest) = pid.strip_prefix("UULF") {
            targets.push(format!("https://www.youtube.com/channel/UC{rest}/videos"));
        }
    } else if let Some(cid) = channel_id {
        if let Some(rest) = cid.strip_prefix("UC") {
            targets.push(format!("https://www.youtube.com/playlist?list=UULF{rest}"));
        }
        targets.push(format!("https://www.youtube.com/channel/{cid}/videos"));
    } else {
        return Err(anyhow!("无法从订阅地址识别 YouTube 频道"));
    }
    let ytdlp = asr::ytdlp(&ctx.data).await?;
    let existing = db::list_episodes(&ctx.db.lock(), Some(show_id), 2000)?;
    let known: std::collections::HashSet<String> = existing.iter().filter_map(|e| e.video_id.clone()).collect();
    let step = count.clamp(15, 100);
    let start = existing.len().saturating_sub(5).max(1);
    let end = existing.len() + step;
    let mut fetched: Option<(Vec<asr::FlatVideo>, bool)> = None;
    let mut last_err = None;
    for target in &targets {
        match asr::youtube_channel_episodes(&ytdlp, target, start, end).await {
            Ok((items, has_more)) if !items.is_empty() || !has_more => {
                fetched = Some((items, has_more));
                break;
            }
            Ok(res) => { fetched = Some(res); }
            Err(e) => { last_err = Some(e); }
        }
    }
    let (items, has_more) = match fetched {
        Some(v) => v,
        None => return Err(last_err.unwrap_or_else(|| anyhow!("无法获取历史节目"))),
    };
    let mut seen = known;
    let new_eps: Vec<Episode> = items.into_iter().filter_map(|v| {
        if !seen.insert(v.video_id.clone()) { return None; }
        let guid = v.video_id.clone();
        Some(Episode {
            id: short_hash(&format!("{show_id}:{guid}"), 20),
            show_id: show_id.to_string(),
            guid,
            title: v.title,
            published: v.published,
            duration: v.duration,
            video_id: Some(v.video_id.clone()),
            link: Some(format!("https://www.youtube.com/watch?v={}", v.video_id)),
            cover: v.cover,
            ..Default::default()
        })
    }).collect();
    let added = new_eps.len();
    if added > 0 {
        db::upsert_episodes(&mut ctx.db.lock(), &new_eps)?;
    }
    Ok(LoadMoreResult { added, total: existing.len() + added, has_more })
}

pub async fn refresh_show(ctx: &CoreCtx, id: &str) -> Result<Show> {
    let show = db::get_show(&ctx.db.lock(), id)?.ok_or_else(|| anyhow!("节目不存在"))?;
    let existing = show.cover.clone();
    let (fresh, eps) = fetch_any(ctx, &show.feed_url, &show.kind).await?;
    let fresh = Show { id: show.id.clone(), kind: show.kind.clone(), ..fresh };
    let fresh = with_channel_avatar(fresh, existing).await;
    store(ctx, &fresh, &eps)?;
    Ok(fresh)
}

static REFRESHING: AtomicBool = AtomicBool::new(false);

pub async fn refresh_all(ctx: &CoreCtx) -> Result<Refreshed> {
    if REFRESHING.swap(true, Ordering::SeqCst) {
        return Ok(Refreshed { shows: 0, new_episodes: 0, skipped: true });
    }
    let r = async {
        let shows: Vec<Show> = db::list_shows(&ctx.db.lock())?
            .into_iter()
            .filter(|s| s.kind != "single")
            .collect();
        let (mut ok, mut fresh_eps) = (0, 0);
        let slots = tokio::sync::Semaphore::new(6);
        let results = futures_util::future::join_all(shows.iter().map(|s| {
            let slots = &slots;
            async move {
                let _slot = slots.acquire().await;
                let result = tokio::time::timeout(
                    std::time::Duration::from_secs(30),
                    fetch_any(ctx, &s.feed_url, &s.kind),
                )
                .await;
                let result = match result {
                    Ok(Ok((fresh, eps))) => Ok(Ok((with_channel_avatar(fresh, s.cover.clone()).await, eps))),
                    other => other,
                };
                (s, result)
            }
        }))
        .await;
        for (s, r) in results {
            let Ok(Ok((fresh, eps))) = r else { continue };
            let known = {
                let conn = ctx.db.lock();
                let ids = db::list_show_episode_ids(&conn, &s.id).unwrap_or_default();
                eps.iter().filter(|x| ids.contains(&x.id)).count()
            };
            let fresh = Show { id: s.id.clone(), kind: s.kind.clone(), ..fresh };
            if let Ok(reconciled) = store_count(ctx, &fresh, &eps) {
                ok += 1;
                fresh_eps += eps.len().saturating_sub(known).saturating_sub(reconciled);
            }
        }
        Ok(Refreshed { shows: ok, new_episodes: fresh_eps, skipped: false })
    }
    .await;
    REFRESHING.store(false, Ordering::SeqCst);
    r
}

pub async fn search_show(ctx: &CoreCtx, show_id: &str, query: &str) -> Result<Vec<ShowHit>> {
    let path = ctx.data.join("subcast.db");
    let sid = show_id.to_string();
    let q = query.to_string();
    tokio::task::spawn_blocking(move || {
        let conn = Connection::open_with_flags(
            &path,
            rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )?;
        search_episodes(&conn, &sid, &q)
    })
    .await?
}

pub fn search_episodes(conn: &Connection, show_id: &str, query: &str) -> Result<Vec<ShowHit>> {
    let words: Vec<String> = query.split_whitespace().map(str::to_lowercase).collect();
    if words.is_empty() {
        return Ok(vec![]);
    }
    let eps = db::list_episodes(conn, Some(show_id), 5000)?;
    let all_notes = db::show_notes(conn, show_id)?;
    static TAGS: once_cell::sync::Lazy<regex::Regex> =
        once_cell::sync::Lazy::new(|| regex::Regex::new(r"<[^>]+>").unwrap());
    let tags = &*TAGS;
    let has = |text: &str| {
        let l = text.to_lowercase();
        words.iter().all(|w| l.contains(w))
    };
    let mut hits = Vec::new();
    for ep in eps {
        let zh_title = db::tr_get(conn, &short_hash(&format!("zh-CN|{}", ep.title), 24)).ok().flatten();
        let title = match &zh_title {
            Some(z) => format!("{} {z}", ep.title),
            None => ep.title.clone(),
        };
        if has(&title) {
            hits.push(ShowHit { snippet: String::new(), field: "title", time: None, episode: ep });
            continue;
        }
        let notes = all_notes.get(&ep.id).map(|n| tags.replace_all(n, " ").to_string()).unwrap_or_default();
        if has(&notes) {
            hits.push(ShowHit { snippet: snippet(&notes, &words[0]), field: "notes", time: None, episode: ep });
            continue;
        }
        if !ep.has_transcript {
            continue;
        }
        let Some((raw_segs, raw_zh)) = db::raw_transcript_and_zh(conn, &ep.id).ok().flatten() else {
            continue;
        };
        if words.iter().all(|w| !w.contains('"') && !w.contains('\\')) {
            let segs_lower = raw_segs.to_lowercase();
            let zh_lower = raw_zh.as_deref().map(str::to_lowercase);
            if !words.iter().all(|w| segs_lower.contains(w) || zh_lower.as_deref().is_some_and(|z| z.contains(w))) {
                continue;
            }
        }
        let Ok(segs) = serde_json::from_str::<Vec<Segment>>(&raw_segs) else { continue };
        let zh: Vec<Option<String>> = raw_zh.and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_default();
        let found = segs.iter().enumerate().find_map(|(i, s)| {
            let line = match zh.get(i).cloned().flatten() {
                Some(z) => format!("{} {z}", s.text),
                None => s.text.clone(),
            };
            has(&line).then(|| (s.start, line))
        });
        if let Some((start, line)) = found {
            hits.push(ShowHit { snippet: snippet(&line, &words[0]), field: "transcript", time: Some(start), episode: ep });
        }
    }
    hits.sort_by_key(|h| match h.field {
        "title" => 0,
        "notes" => 1,
        _ => 2,
    });
    Ok(hits)
}

fn snippet(text: &str, word: &str) -> String {
    let chars: Vec<char> = text.split_whitespace().collect::<Vec<_>>().join(" ").chars().collect();
    let lower: String = chars.iter().collect::<String>().to_lowercase();
    let at = lower.find(word).map(|b| lower[..b].chars().count()).unwrap_or(0);
    let from = at.saturating_sub(25);
    let to = (at + 45).min(chars.len());
    format!(
        "{}{}{}",
        if from > 0 { "…" } else { "" },
        chars[from..to].iter().collect::<String>(),
        if to < chars.len() { "…" } else { "" }
    )
}

pub fn preferred_ui_lang(ctx: &CoreCtx, override_lang: Option<&str>) -> String {
    if let Some(l) = override_lang.map(str::trim).filter(|l| !l.is_empty() && !l.eq_ignore_ascii_case("auto")) {
        return crate::lang::normalize_ui_lang(l);
    }
    let conn = ctx.db.lock();
    let raw = db::get_setting(&conn, "app")
        .ok()
        .flatten()
        .and_then(|r| serde_json::from_str::<Value>(&r).ok())
        .and_then(|s| s["uiLang"].as_str().map(str::to_string))
        .unwrap_or_default();
    crate::lang::normalize_ui_lang(&raw)
}

pub fn preferred_zh_lang(ui_lang: &str) -> &'static str {
    if crate::lang::normalize_zh_lang(ui_lang) == Some("zh-TW") {
        "zh-TW"
    } else {
        "zh-CN"
    }
}

pub async fn youtube_transcript(
    ctx: &CoreCtx,
    ep: &Episode,
    info: &youtube::VideoInfo,
    track: &youtube::Track,
    want_zh: &str,
) -> Result<Transcript> {
    let zh_track = youtube::official_chinese(&info.tracks, &track.language, want_zh);
    let (primary_res, zh_res) = match zh_track {
        Some(zh) => {
            let (p, z) = tokio::join!(youtube::fetch_track(track), youtube::fetch_track(zh));
            (p, Some(z))
        }
        None => (youtube::fetch_track(track).await, None),
    };
    let segs = transcript::resegment(transcript::clean(primary_res?));
    let t = Transcript {
        episode_id: ep.id.clone(),
        source: if track.auto { "youtube-auto" } else { "youtube" }.into(),
        language: track.language.clone(),
        segments: segs,
    };
    if t.segments.is_empty() {
        return Ok(t);
    }
    db::save_transcript(&ctx.db.lock(), &t)?;
    if let Some(Ok(lines)) = zh_res {
        let items = youtube::align(&t.segments, &transcript::clean(lines));
        if items.iter().filter(|x| x.is_some()).count() * 10 >= items.len() * 6 {
            let conn = ctx.db.lock();
            db::set_blob(&conn, &ep.id, "zh", &serde_json::to_string(&items)?)?;
            db::set_blob(&conn, &ep.id, "zh-engine", "youtube")?;
        }
    }
    Ok(t)
}

pub async fn youtube_tracks(ctx: &CoreCtx, episode_id: &str) -> Result<Vec<TrackChoice>> {
    let ep = db::get_episode(&ctx.db.lock(), episode_id)?.ok_or_else(|| anyhow!("节目不存在"))?;
    let Some(vid) = &ep.video_id else { return Ok(vec![]) };
    let info = youtube_info_with_fallback(ctx, vid, true).await?;
    let mut out: Vec<TrackChoice> = Vec::new();
    for t in info.tracks.iter().filter(|t| !t.auto).chain(info.tracks.iter().filter(|t| t.auto)) {
        if !out.iter().any(|c| c.language == t.language) {
            out.push(TrackChoice { language: t.language.clone(), auto: t.auto });
        }
    }
    Ok(out)
}

pub async fn use_youtube_track(
    ctx: &CoreCtx,
    episode_id: &str,
    language: &str,
    auto: bool,
    lang: Option<&str>,
) -> Result<Transcript> {
    let ep = db::get_episode(&ctx.db.lock(), episode_id)?.ok_or_else(|| anyhow!("节目不存在"))?;
    let vid = ep.video_id.clone().ok_or_else(|| anyhow!("不是视频节目"))?;
    let info = youtube_info_with_fallback(ctx, &vid, true).await?;
    let track = info
        .tracks
        .iter()
        .find(|t| t.language == language && t.auto == auto)
        .ok_or_else(|| anyhow!("没有这个语言的字幕"))?
        .clone();
    let want_zh = preferred_zh_lang(&preferred_ui_lang(ctx, lang));
    let t = youtube_transcript(ctx, &ep, &info, &track, want_zh).await?;
    if t.segments.is_empty() {
        return Err(anyhow!("这条字幕是空的"));
    }
    db::set_blob(&ctx.db.lock(), episode_id, "track-picked", "1")?;
    Ok(t)
}

pub async fn fetch_official_transcript(ctx: &CoreCtx, episode_id: &str, lang: Option<&str>) -> Result<Option<Transcript>> {
    let ep = db::get_episode(&ctx.db.lock(), episode_id)?.ok_or_else(|| anyhow!("节目不存在"))?;
    let want_zh = preferred_zh_lang(&preferred_ui_lang(ctx, lang));
    let t = if let Some(vid) = &ep.video_id {
        let info = youtube_info_with_fallback(ctx, vid, true).await?;
        let hint = youtube::script_hint(&info.title).or_else(|| youtube::script_hint(&ep.title));
        match youtube::choose(&info.tracks, info.original_language.as_deref(), hint, want_zh) {
            Some(track) => {
                let t = youtube_transcript(ctx, &ep, &info, track, want_zh).await?;
                return Ok((!t.segments.is_empty()).then_some(t));
            }
            None => None,
        }
    } else if let Some(url) = ep.transcript_url.as_ref().filter(|_| ep.transcript_type.as_deref() != Some("podscribe")) {
        let body = net::get_text(url).await?;
        let kind = ep.transcript_type.clone().unwrap_or_default();
        let segs = if kind.contains("json") {
            transcript::parse_podcast_json(&body)
        } else {
            transcript::parse_cues(&body)
        };
        let segs = transcript::resegment(transcript::clean(segs));
        (!segs.is_empty()).then(|| Transcript {
            episode_id: ep.id.clone(),
            source: "rss".into(),
            language: "auto".into(),
            segments: segs,
        })
    } else {
        None
    };
    let t = match t {
        Some(t) => Some(t),
        None if ep.transcript_type.as_deref() == Some("podscribe") && ep.transcript_url.is_some() => {
            let segs = qiaomu::podscribe_transcript(ep.transcript_url.as_ref().unwrap()).await?;
            (!segs.is_empty()).then(|| Transcript {
                episode_id: ep.id.clone(),
                source: "podscribe".into(),
                language: "en".into(),
                segments: transcript::resegment(segs),
            })
        }
        None if ep.transcript_type.as_deref() == Some("qiaomu") => match &ep.link {
            Some(link) => {
                let (d_res, early_timed) = if let Some(u) = ep.audio_url.as_deref() {
                    let (d, t) = tokio::join!(qiaomu::detail(link), qiaomu::timed_transcript(u));
                    (d, t)
                } else {
                    (qiaomu::detail(link).await, None)
                };
                let d = d_res?;
                let timed = match early_timed {
                    Some(segs) => Some(segs),
                    None => match d.audio.as_deref() {
                        Some(u) if ep.audio_url.as_deref() != Some(u) => qiaomu::timed_transcript(u).await,
                        _ => None,
                    },
                };
                if let (Some(a), None) = (&d.audio, &ep.audio_url) {
                    let _ = db::set_audio_url(&ctx.db.lock(), &ep.id, a);
                }
                if let Some(segs) = timed {
                    Some(Transcript {
                        episode_id: ep.id.clone(),
                        source: "qiaomu-timed".into(),
                        language: "auto".into(),
                        segments: segs,
                    })
                } else {
                    d.transcript.map(|text| Transcript {
                        episode_id: ep.id.clone(),
                        source: "qiaomu".into(),
                        language: "auto".into(),
                        segments: qiaomu::transcript_segments(&text, ep.duration.unwrap_or(3600.0)),
                    })
                }
            }
            None => None,
        },
        None => None,
    };
    if let Some(t) = &t {
        if t.segments.is_empty() {
            return Ok(None);
        }
        db::save_transcript(&ctx.db.lock(), t)?;
    }
    Ok(t)
}

pub async fn qiaomu_detail(ctx: &CoreCtx, episode_id: &str) -> Result<qiaomu::Detail> {
    let (ep, rewrite_id) = {
        let conn = ctx.db.lock();
        let ep = db::get_episode(&conn, episode_id)?.ok_or_else(|| anyhow!("节目不存在"))?;
        let rewrite_id = db::get_blob(&conn, &ep.id, "rss-rewrite-id")?;
        (ep, rewrite_id)
    };
    let d = if ep.transcript_type.as_deref() == Some("qiaomu") {
        let link = ep.link.clone().ok_or_else(|| anyhow!("这集没有网页"))?;
        qiaomu::detail(&link).await?
    } else if matches!(ep.transcript_type.as_deref(), Some("qiaomu-rss") | Some("podscribe")) {
        qiaomu::Detail { audio: None, deep_read: qiaomu::rss_rewrite(&ep.guid).await?, transcript: None }
    } else if let Some(entry_id) = rewrite_id {
        qiaomu::Detail { audio: None, deep_read: qiaomu::rss_rewrite(&entry_id).await?, transcript: None }
    } else {
        let link = ep.link.clone().ok_or_else(|| anyhow!("这集没有网页"))?;
        qiaomu::detail(&link).await?
    };
    let conn = ctx.db.lock();
    if let (Some(a), None) = (&d.audio, &ep.audio_url) {
        let _ = db::set_audio_url(&conn, &ep.id, a);
    }
    if let Some(h) = &d.deep_read {
        let _ = db::set_blob(&conn, &ep.id, "deep-read", h);
    }
    Ok(qiaomu::Detail { transcript: None, ..d })
}

/// Official proofread transcript Markdown from the podcast website (e.g. nexttoken.tv), cached once per episode.
pub async fn official_transcript_doc(ctx: &CoreCtx, episode_id: &str) -> Result<Option<String>> {
    let (ep, show_title, feed_url) = {
        let conn = ctx.db.lock();
        if let Some(cached) = db::get_blob(&conn, episode_id, "official-doc")?.filter(|s| !s.is_empty()) {
            return Ok(Some(cached));
        }
        let Some(ep) = db::get_episode(&conn, episode_id)? else {
            return Ok(None);
        };
        let show = db::get_show(&conn, &ep.show_id)?;
        let st = show
            .as_ref()
            .map(|s| s.title.clone())
            .or_else(|| ep.show_title.clone())
            .unwrap_or_default();
        let fu = show.map(|s| s.feed_url).unwrap_or_default();
        (ep, st, fu)
    };
    let Some(url) = qiaomu::nexttoken_transcript_url(&show_title, &feed_url, &ep.title, ep.link.as_deref()) else {
        return Ok(None);
    };
    match qiaomu::fetch_nexttoken_markdown(&url).await {
        Ok(Some(md)) => {
            db::set_blob(&ctx.db.lock(), episode_id, "official-doc", &md)?;
            Ok(Some(md))
        }
        Ok(None) | Err(_) => Ok(None),
    }
}

#[cfg(feature = "desktop")]
pub async fn learn_clip(ctx: &CoreCtx, episode_id: &str, start: f64, end: f64) -> Result<String> {
    let data = &ctx.data;
    let done = clip::path_for(data, episode_id, start, end);
    if done.exists() {
        return Ok(done.to_string_lossy().into_owned());
    }
    let ep = db::get_episode(&ctx.db.lock(), episode_id)?.ok_or_else(|| anyhow!("节目不存在"))?;
    if let Some(saved) = offline::find(data, episode_id).or_else(|| offline::cached(data, episode_id)) {
        let map = db::get_blob(&ctx.db.lock(), episode_id, "tmap")
            .ok()
            .flatten()
            .and_then(|s| serde_json::from_str::<align::TimeMap>(&s).ok())
            .filter(|m| m.play_bytes == saved.bytes);
        let (a, b) = map.map(|m| (m.to_play(start), m.to_play(end))).unwrap_or((start, end));
        return clip::make(data, clip::Source::File(saved.path.into()), episode_id, a, b)
            .await
            .map(|p| p.to_string_lossy().into_owned());
    }
    if let Some(url) = ep.audio_url.filter(|u| !u.is_empty()) {
        if Path::new(&url).is_file() {
            return clip::make(data, clip::Source::File(PathBuf::from(url)), episode_id, start, end)
                .await
                .map(|p| p.to_string_lossy().into_owned());
        }
        return clip::make(data, clip::Source::Url(url), episode_id, start, end)
            .await
            .map(|p| p.to_string_lossy().into_owned());
    }
    let vid = ep.video_id.ok_or_else(|| anyhow!("这一集没有音频"))?;
    asr::streams::init(data);
    for fresh in [false, true] {
        let v = vid.clone();
        let url = asr::with_ytdlp(data, |bin| {
            let v = v.clone();
            async move { asr::youtube_stream_url(&bin, &v, false, fresh).await }
        })
        .await?;
        match clip::make(data, clip::Source::Url(url), episode_id, start, end).await {
            Ok(p) => return Ok(p.to_string_lossy().into_owned()),
            Err(_) if !fresh => {}
            Err(err) => return Err(err),
        }
    }
    Err(anyhow!("没能截取原声"))
}

#[cfg(feature = "desktop")]
pub fn find_local_video_for(ctx: &CoreCtx, video_id: &str) -> Option<PathBuf> {
    let ep_ids = db::find_episode_ids_by_video(&ctx.db.lock(), video_id);
    for id in &ep_ids {
        if let Some(p) = offline::find_local_video(&ctx.data, Some(id), video_id) {
            return Some(p);
        }
    }
    offline::find_local_video(&ctx.data, None, video_id)
}

#[cfg(feature = "desktop")]
pub async fn video_clip_prepare(
    ctx: &CoreCtx,
    job_id: &str,
    video_id: &str,
    start: f64,
    end: f64,
    ranges: Option<Vec<(f64, f64)>>,
    transition: Option<&str>,
    sink: &dyn ProgressSink,
) -> Result<videoclip::PreparedClip> {
    let cancel = ctx.job(job_id);
    let jid = job_id.to_string();
    let local = find_local_video_for(ctx, video_id);
    let report = |stage: &str, progress: f64, message: &str| {
        sink.emit(ProgressEvent::VideoClip {
            job_id: jid.clone(),
            stage: stage.to_string(),
            progress,
            message: message.to_string(),
        });
    };
    let res = match ranges.filter(|r| r.len() > 1) {
        Some(r) => videoclip::prepare_montage(&ctx.data, video_id, &r, transition, local.as_deref(), cancel.clone(), report).await,
        None => videoclip::prepare_segment(&ctx.data, video_id, start, end, local.as_deref(), cancel.clone(), report).await,
    };
    ctx.done_with(job_id, &cancel);
    let (_, limit_bytes, _) = read_video_cache_prefs(ctx);
    offline::trim_video_cache(&ctx.data, limit_bytes, Some(video_id));
    res
}

#[cfg(feature = "desktop")]
pub async fn video_clip_analyze(
    ctx: &CoreCtx,
    path: &str,
    lead: f64,
    duration: f64,
) -> Result<videoclip::ClipAnalysis> {
    videoclip::analyze_prepared(&ctx.data, Path::new(path), lead, duration).await
}

#[cfg(feature = "desktop")]
pub async fn video_clip_render(
    ctx: &CoreCtx,
    job_id: &str,
    req: videoclip::RenderRequest,
    sink: &dyn ProgressSink,
) -> Result<videoclip::RenderResult> {
    let cancel = ctx.job(job_id);
    let jid = job_id.to_string();
    let res = videoclip::render_clip(&ctx.data, req, cancel.clone(), |stage, progress, message| {
        sink.emit(ProgressEvent::VideoClip {
            job_id: jid.clone(),
            stage: stage.to_string(),
            progress,
            message: message.to_string(),
        });
    })
    .await;
    ctx.done_with(job_id, &cancel);
    res
}

/// Re-transcribes only the prepared video clip range with an installed local ASR model (`whisper`/`qwen3`) or configured cloud ASR.
#[cfg(feature = "desktop")]
pub async fn retranscribe_clip(
    ctx: &CoreCtx,
    job_id: &str,
    media_path: &str,
    start_offset: f64,
    duration: f64,
    base_time: f64,
    model: &str,
    language: &str,
    episode_id: Option<&str>,
    cloud: Option<cloud::CloudAsr>,
    sink: &dyn ProgressSink,
) -> Result<Vec<Segment>> {
    let spec = if cloud.is_none() {
        let resolved_id = if model.trim().is_empty() || model == "auto" {
            ["qwen3-asr", "large-v3-turbo", "small", "base"]
                .into_iter()
                .find(|id| asr::resolve(&ctx.data, id).is_some_and(|s| s.path.is_file()))
                .ok_or_else(|| anyhow!("请先在「设置 › 语音识别」下载一个本机模型"))?
                .to_string()
        } else {
            model.trim().to_string()
        };
        let s = asr::resolve(&ctx.data, &resolved_id).ok_or_else(|| anyhow!("未知模型"))?;
        if !s.path.is_file() {
            return Err(anyhow!("请先在「设置 › 语音识别」下载一个本机模型"));
        }
        Some(s)
    } else {
        None
    };
    let media = Path::new(media_path);
    if !media.is_file() {
        return Err(anyhow!("找不到已准备的视频片段"));
    }
    let ep_ctx = episode_id.and_then(|id| db::get_episode(&ctx.db.lock(), id).ok().flatten());
    let asr_ctx = match &ep_ctx {
        Some(ep) => build_asr_context(ctx, ep, language),
        None => asr::AsrContext::default(),
    };
    let cancel = ctx.job(job_id);
    let jid = job_id.to_string();
    let report = |progress: f64, message: &str| {
        sink.emit(ProgressEvent::VideoClip {
            job_id: jid.clone(),
            stage: "retranscribe".to_string(),
            progress,
            message: message.to_string(),
        });
    };
    let work = ctx.data.join("work").join(format!("clip-asr-{}", uuid::Uuid::new_v4().simple()));
    let res: Result<Vec<Segment>> = async {
        let _ = tokio::fs::create_dir_all(&work).await;
        report(0.08, "正在提取片段音频…");
        let ff = videoclip::ensure_ffmpeg(&ctx.data, &cancel, |got, total| {
            let p = total.map(|t| got as f64 / t as f64).unwrap_or(0.0);
            report(p * 0.08, "正在准备 ffmpeg…");
        })
        .await?;
        let wav = work.join("clip-16k.wav");
        asr::transcode_range_to_wav_16k(&ff, media, &wav, start_offset.max(0.0), duration.max(0.5), &cancel).await?;
        let segments = if let Some(cfg) = cloud {
            report(0.16, "正在解码片段音频…");
            let wav_src = wav.clone();
            let samples = tokio::task::spawn_blocking(move || asr::decode_16k_mono(&wav_src)).await??;
            cloud::transcribe(&cfg, samples, language, &asr_ctx, cancel.clone(), |p| {
                report(0.2 + p * 0.78, "云端模型识别中…");
            })
            .await?
        } else {
            let spec = spec.expect("local spec");
            if spec.engine == "qwen3" {
                let bin = match asr::find_crispasr(&ctx.data) {
                    Some(p) => p,
                    None => {
                        report(0.12, "正在准备 Qwen3-ASR 识别程序");
                        asr::install_crispasr(&ctx.data, &cancel, |got, total| {
                            let p = total.map(|t| got as f64 / t as f64).unwrap_or(0.0);
                            report(0.12 + p * 0.08, "正在准备 Qwen3-ASR 识别程序");
                        })
                        .await?
                    }
                };
                asr::run_crispasr(&bin, &spec.path, &wav, language, &asr_ctx, cancel.clone(), |p| {
                    report(0.2 + p * 0.78, "本机模型识别中…");
                })
                .await?
            } else {
                asr::run_worker(&wav, &spec.path, language, &asr_ctx.prompt, cancel.clone(), |ev| {
                    if let asr::WorkerEvent::Progress(p) = ev {
                        report(0.2 + p * 0.78, "本机模型识别中…");
                    }
                })
                .await?
                .segments
            }
        };
        let echo_of = format!("{} {} {}", asr_ctx.background, asr_ctx.prompt, asr_ctx.doubao);
        let heard: Vec<Segment> = if echo_of.trim().is_empty() {
            segments
        } else {
            segments.into_iter().filter(|s| !asr_context::is_echo(&s.text, &echo_of)).collect()
        };
        let mut cleaned = transcript::resegment(transcript::clean(heard));
        if cleaned.is_empty() {
            return Err(anyhow!("这段音频没有识别出语音内容"));
        }
        for seg in &mut cleaned {
            seg.start = (base_time + seg.start).max(base_time);
            seg.end = (base_time + seg.end).max(seg.start + 0.1);
        }
        report(1.0, "完成");
        Ok(cleaned)
    }
    .await;
    let _ = tokio::fs::remove_dir_all(&work).await;
    ctx.done_with(job_id, &cancel);
    res
}

#[cfg(feature = "desktop")]
pub async fn youtube_stream(
    ctx: &CoreCtx,
    video_id: &str,
    mode: Option<&str>,
    fresh: bool,
    sink: &dyn ProgressSink,
) -> Result<VideoStream> {
    asr::streams::init(&ctx.data);
    let mode = mode.unwrap_or(if cfg!(target_os = "macos") { "native-hls" } else { "proxy-hls" });
    let hls = mode != "mp4";
    let emit = |stage: &str, progress: f64| {
        sink.emit(ProgressEvent::YtStream {
            video_id: video_id.to_string(),
            stage: stage.to_string(),
            progress,
        });
    };
    emit("resolve", 0.0);

    // Fast InnerTube HLS path (~0.5s) before paying yt-dlp cold-start latency.
    let mut fast_headers: Vec<(String, String)> = Vec::new();
    let mut fast_duration: Option<f64> = None;
    let raw_url = if hls && !fresh {
        if let Some(cached) = asr::streams::get(&format!("{video_id}|true")) {
            cached
        } else if let Some((u, dur, hdrs)) = youtube::hls_stream(video_id).await {
            asr::streams::put(&format!("{video_id}|true"), &u);
            if let Some(d) = dur { let _ = db::fill_video_duration(&ctx.db.lock(), video_id, d); }
            fast_headers = hdrs;
            fast_duration = dur;
            u
        } else {
            String::new()
        }
    } else {
        String::new()
    };

    let url = if !raw_url.is_empty() {
        raw_url
    } else {
        asr::ytdlp_with(&ctx.data, |got, total| {
            emit("tool", total.map_or(0.0, |t| got as f64 / t.max(1) as f64));
        })
        .await?;
        emit("resolve", 0.0);
        let lock = stream_lock(video_id);
        // Cancellable as job `yt-stream:<id>`: the player gives up after 40 s (or the listener leaves the
        // episode) and cancels it, which drops the lookup, kills its yt-dlp (kill_on_drop) and frees the
        // per-video lock at once, so the next try isn't stuck behind a lookup nobody waits for. 60 s at most.
        let job = format!("yt-stream:{video_id}");
        let cancel = ctx.job(&job);
        let lookup = tokio::time::timeout(std::time::Duration::from_secs(60), async {
            let _one = lock.lock().await;
            asr::with_ytdlp(&ctx.data, |bin| {
                let v = video_id.to_string();
                async move { asr::youtube_stream_url(&bin, &v, hls, fresh).await }
            })
            .await
        });
        let cancelled = async {
            while !cancel.load(Ordering::Relaxed) { tokio::time::sleep(std::time::Duration::from_millis(200)).await; }
        };
        let res = tokio::select! {
            r = lookup => r.map_err(|_| anyhow!("获取视频地址超时，请检查网络或代理")),
            _ = cancelled => Err(anyhow!("已取消")),
        };
        ctx.done_with(&job, &cancel);
        res??
    };

    let expires_at = asr::streams::expiry(&url);
    let duration = fast_duration.or_else(|| asr::video_duration(video_id));
    if let Some(d) = duration { let _ = db::fill_video_duration(&ctx.db.lock(), video_id, d); }
    let is_hls = url.contains("m3u8") || url.contains("/manifest/hls");
    if is_hls && mode == "proxy-hls" {
        return Ok(VideoStream {
            url: hlsproxy::proxied_with_headers(&url, &fast_headers).await?,
            kind: "hls",
            duration,
            expires_at,
        });
    }
    if is_hls {
        return Ok(VideoStream {
            url: hlsproxy::master_only(&url).await?,
            kind: "hls",
            duration,
            expires_at,
        });
    }
    // Proxy googlevideo MP4 streams too when a SubCast proxy is active or non-native mode is requested,
    // avoiding IP-binding 403s between yt-dlp and WebView.
    let final_url = if (!net::effective_proxy().is_empty() || mode != "native-hls")
        && url.starts_with("https://")
        && url.contains("googlevideo.com")
    {
        hlsproxy::proxied(&url).await.unwrap_or(url)
    } else {
        url
    };
    Ok(VideoStream { url: final_url, kind: "mp4", duration, expires_at })
}

/// An audio-only address for a YouTube video, for listening without the picture (a video that won't play here,
/// screen off, >2× speed) when the episode has no podcast audio. Reuses a cached yt-dlp audio URL first, then
/// tries InnerTube's original-language m4a (~0.5 s, verified against YouTube's PO-token 403 wall), and falls
/// back to yt-dlp's m4a (or progressive MP4). Both go through the loopback proxy: googlevideo sends no CORS
/// header, wants the client's User-Agent, and the web view may not have SubCast's proxy.
#[cfg(feature = "desktop")]
pub async fn youtube_audio_stream(ctx: &CoreCtx, video_id: &str, fresh: bool) -> Result<String> {
    asr::streams::init(&ctx.data);
    let cache_key = format!("{video_id}|audio");
    if fresh {
        asr::streams::forget(&cache_key);
    } else if let Some(cached) = asr::streams::get(&cache_key) {
        if youtube::audio_url_playable(&cached, &[]).await {
            return hlsproxy::proxied(&cached).await;
        }
        asr::streams::forget(&cache_key);
    }
    if let Some((url, headers)) = youtube::adaptive_audio(video_id).await {
        return hlsproxy::proxied_with_headers(&url, &headers).await;
    }
    let lock = stream_lock(video_id);
    let _one = lock.lock().await;
    if !fresh {
        if let Some(cached) = asr::streams::get(&cache_key) {
            if youtube::audio_url_playable(&cached, &[]).await {
                return hlsproxy::proxied(&cached).await;
            }
            asr::streams::forget(&cache_key);
        }
    }
    let url = asr::with_ytdlp(&ctx.data, |bin| {
        let v = video_id.to_string();
        async move { asr::youtube_audio_url(&bin, &v, fresh).await }
    })
    .await?;
    hlsproxy::proxied(&url).await
}

#[cfg(feature = "desktop")]
pub async fn prepare_youtube(ctx: &CoreCtx) -> Result<()> {
    let bin = asr::ytdlp(&ctx.data).await?;
    asr::warm_ytdlp(&bin).await;
    Ok(())
}

#[cfg(feature = "desktop")]
pub async fn download_episode(ctx: &CoreCtx, episode_id: &str, sink: &dyn ProgressSink) -> Result<offline::Saved> {
    if let Some(s) = offline::find(&ctx.data, episode_id) {
        return Ok(s);
    }
    let ep = db::get_episode(&ctx.db.lock(), episode_id)?.ok_or_else(|| anyhow!("节目不存在"))?;
    let job = format!("dl:{episode_id}");
    let cancel = ctx.job(&job);
    let result = offline::download(&ctx.data, &ep, cancel.clone(), |p| {
        sink.emit(ProgressEvent::Download {
            episode_id: episode_id.to_string(),
            progress: p,
        });
    })
    .await;
    ctx.done_with(&job, &cancel);
    result
}

#[cfg(feature = "desktop")]
pub async fn full_notes(ctx: &CoreCtx, episode_id: &str) -> Result<Option<String>> {
    if let Some(cached) = db::get_blob(&ctx.db.lock(), episode_id, "notes-full")? {
        return Ok(Some(cached).filter(|s| !s.is_empty()));
    }
    let ep = db::get_episode(&ctx.db.lock(), episode_id)?.ok_or_else(|| anyhow!("节目不存在"))?;
    let have = ep.notes.as_deref().map(|n| n.chars().count()).unwrap_or(0);
    let mut best: Option<String> = None;
    let mut reached = false;
    if let Some(v) = &ep.video_id {
        if let Ok(info) = youtube::video_info(v).await {
            reached = true;
            if !info.description.trim().is_empty() {
                best = Some(info.description);
            }
        }
    }
    if let Some(link) = ep.link.as_deref().filter(|l| l.contains("xiaoyuzhoufm.com/episode/")) {
        if let Ok(x) = feeds::xiaoyuzhou_episode(link).await {
            reached = true;
            if let Some(n) = x.notes {
                if best.as_ref().map_or(true, |b| n.chars().count() > b.chars().count()) {
                    best = Some(n);
                }
            }
        }
    }
    let out = best.filter(|b| b.chars().count() > have + 40);
    if out.is_none() && !reached {
        return Ok(None);
    }
    db::set_blob(&ctx.db.lock(), episode_id, "notes-full", out.as_deref().unwrap_or(""))?;
    Ok(out)
}

#[cfg(feature = "desktop")]
fn dir_bytes(p: &Path) -> u64 {
    std::fs::read_dir(p)
        .map(|rd| {
            rd.flatten()
                .map(|f| match f.metadata() {
                    Ok(m) if m.is_dir() => dir_bytes(&f.path()),
                    Ok(m) => m.len(),
                    Err(_) => 0,
                })
                .sum()
        })
        .unwrap_or(0)
}

#[cfg(feature = "desktop")]
pub fn read_video_cache_prefs(ctx: &CoreCtx) -> (bool, Option<u64>, u32) {
    let raw = db::get_setting(&ctx.db.lock(), "app").ok().flatten();
    let val = raw.and_then(|s| serde_json::from_str::<Value>(&s).ok()).unwrap_or(Value::Null);
    let auto_on = val["autoVideoCache"].as_bool().unwrap_or(true);
    let limit_gb = val["videoCacheLimitGb"].as_u64().unwrap_or(offline::DEFAULT_VIDEO_CACHE_LIMIT_GB);
    let quality = val["videoCacheQuality"].as_u64().map(|q| if q <= 720 { 720 } else { 1080 }).unwrap_or(1080);
    (auto_on, offline::video_cache_limit_bytes(limit_gb), quality)
}

#[cfg(feature = "desktop")]
pub async fn cache_video(ctx: &CoreCtx, video_id: &str, force: bool, sink: &dyn ProgressSink) -> Result<Option<offline::Saved>> {
    let (auto_on, limit_bytes, quality) = read_video_cache_prefs(ctx);
    if !force && !auto_on {
        return Ok(None);
    }
    if let Some(hit) = offline::cached_video(&ctx.data, video_id) {
        return Ok(Some(hit));
    }
    let job = format!("vcache:{video_id}");
    let cancel = ctx.job(&job);
    let vid = video_id.to_string();
    let res = offline::cache_video(&ctx.data, &vid, quality, limit_bytes, cancel.clone(), |_| {
        let _ = sink;
    }).await;
    ctx.done_with(&job, &cancel);
    res.map(Some)
}

#[cfg(feature = "desktop")]
pub fn trim_video_cache(ctx: &CoreCtx, keep_video_id: Option<&str>) {
    let (_, limit_bytes, _) = read_video_cache_prefs(ctx);
    offline::trim_video_cache(&ctx.data, limit_bytes, keep_video_id);
}

pub fn save_transcript_direct(
    ctx: &CoreCtx,
    episode_id: &str,
    source: &str,
    language: &str,
    segments: Vec<Segment>,
) -> Result<Transcript> {
    let t = Transcript {
        episode_id: episode_id.to_string(),
        source: source.to_string(),
        language: language.to_string(),
        segments,
    };
    db::save_transcript(&ctx.db.lock(), &t)?;
    Ok(t)
}

#[cfg(feature = "desktop")]
pub fn storage_info(ctx: &CoreCtx) -> Value {
    let d = &ctx.data;
    let library: u64 = ["subcast.db", "subcast.db-wal", "subcast.db-shm"]
        .iter()
        .map(|f| std::fs::metadata(d.join(f)).map(|m| m.len()).unwrap_or(0))
        .sum();
    let video_cache = offline::video_cache_bytes(d);
    let clips_cache = offline::clips_cache_bytes(d);
    let work_total = dir_bytes(&d.join("work"));
    json!({
        "downloads": dir_bytes(&offline::dir(d)),
        "models": dir_bytes(&asr::models_dir(d)),
        "library": library,
        "temp": work_total.saturating_sub(clips_cache),
        "audioCache": dir_bytes(&offline::cache_dir(d)),
        "videoCache": video_cache,
        "clipsCache": clips_cache,
        "ttsCache": dir_bytes(&speech::cache_dir(d)),
        "ttsModels": dir_bytes(&local_tts::models_dir(d)),
    })
}

#[cfg(feature = "desktop")]
pub fn clear_temp(ctx: &CoreCtx) -> Result<()> {
    let dir = ctx.data.join("work");
    if dir.exists() {
        if let Ok(rd) = std::fs::read_dir(&dir) {
            for e in rd.flatten() {
                let p = e.path();
                if p.file_name().and_then(|n| n.to_str()) == Some("clips") {
                    continue;
                }
                if p.is_dir() {
                    let _ = std::fs::remove_dir_all(&p);
                } else {
                    let _ = std::fs::remove_file(&p);
                }
            }
        }
    }
    Ok(())
}

#[cfg(feature = "desktop")]
pub async fn take_shared(ctx: &CoreCtx, ep: &Episode, lang: Option<&str>) -> Option<Transcript> {
    let want_zh = preferred_zh_lang(&preferred_ui_lang(ctx, lang));
    let mut hit = shared::lookup(&shared::keys(ep), want_zh).await?;
    let is_zh = hit.language.to_ascii_lowercase().starts_with("zh")
        || shared::detect_zh_script_segments(&hit.segments).is_some();
    if is_zh {
        if let Some(actual) = shared::detect_zh_script_segments(&hit.segments) {
            if actual != want_zh {
                return None;
            }
        }
    }
    let translation = hit.translation.take();
    let audio_ref = hit.audio.take().map(|a| align::AudioRef {
        bytes: a.bytes,
        etag: a.etag,
        secs: a.secs,
        fp: None,
        shared_id: Some(hit.id.clone()),
        has_fp: a.fp,
    });
    let t = shared::into_transcript(&ep.id, hit);
    db::save_transcript(&ctx.db.lock(), &t).ok()?;
    if let Some(r) = audio_ref {
        let _ = db::set_blob(
            &ctx.db.lock(),
            &ep.id,
            "audio-ref",
            &serde_json::to_string(&r).unwrap_or_default(),
        );
    }
    if let Some(tr) = translation.filter(|tr| {
        if tr.items.len() != t.segments.len() {
            return false;
        }
        if crate::lang::normalize_zh_lang(&tr.lang) != Some(want_zh) {
            return false;
        }
        match shared::detect_zh_script_items(&tr.items) {
            Some(actual) => actual == want_zh,
            None => true,
        }
    }) {
        let conn = ctx.db.lock();
        let _ = db::set_blob(&conn, &ep.id, "zh", &serde_json::to_string(&tr.items).unwrap_or_default());
        let _ = db::set_blob(&conn, &ep.id, "zh-engine", "shared");
        if tr.tier.as_deref() == Some("refined") {
            let _ = db::set_blob(&conn, &ep.id, "zh-tier", "refined");
            let _ = db::set_blob(&conn, &ep.id, "zh-prompt-v", &tr.prompt_version.unwrap_or(1).to_string());
        } else {
            let _ = db::set_blob(&conn, &ep.id, "zh-tier", "");
        }
    }
    Some(t)
}

#[cfg(feature = "desktop")]
pub fn audio_ref(ctx: &CoreCtx, episode_id: &str) -> Option<align::AudioRef> {
    db::get_blob(&ctx.db.lock(), episode_id, "audio-ref")
        .ok()
        .flatten()
        .and_then(|s| serde_json::from_str::<align::AudioRef>(&s).ok())
        .filter(|r| r.fp.is_some())
}

#[cfg(feature = "desktop")]
fn emit_align(sink: &dyn ProgressSink, episode_id: &str, progress: Option<f64>, stage: Option<&str>, map: Option<align::TimeMap>) {
    sink.emit(ProgressEvent::Align {
        episode_id: episode_id.to_string(),
        progress,
        stage: stage.map(str::to_string),
        map,
    });
}

#[cfg(feature = "desktop")]
fn is_model_ready(data: &Path, id: &str) -> bool {
    asr::resolve(data, id).is_some_and(|spec| {
        spec.path.is_file() && (spec.engine != "qwen3" || asr::find_crispasr(data).is_some())
    })
}

#[cfg(feature = "desktop")]
fn pick_installed_asr_model(data: &Path, preferred: Option<&str>) -> Option<String> {
    if let Some(p) = preferred.filter(|id| is_model_ready(data, id)) {
        return Some(p.to_string());
    }
    for cand in ["small", "base", "large-v3-turbo", "qwen3-asr"] {
        if is_model_ready(data, cand) {
            return Some(cand.to_string());
        }
    }
    asr::list_models(data)
        .into_iter()
        .find(|m| m.installed && is_model_ready(data, &m.id))
        .map(|m| m.id)
}

#[cfg(feature = "desktop")]
async fn run_probe_from_pcms(
    ctx: &CoreCtx,
    pcms: &[(f64, Vec<f32>)],
    model: &str,
    t: &Transcript,
    cancel: Arc<AtomicBool>,
) -> Result<Vec<(f64, f64)>> {
    let valid: Vec<(f64, &Vec<f32>)> = pcms.iter().filter(|(_, v)| !v.is_empty()).map(|(s, v)| (*s, v)).collect();
    if valid.is_empty() {
        return Ok(vec![]);
    }
    let spec = asr::resolve(&ctx.data, model).ok_or_else(|| anyhow!("未知模型"))?;
    if !spec.path.is_file() {
        return Err(anyhow!("先在「语音识别」里下载一个本机模型，才能自动比对"));
    }
    let work = ctx.data.join("work").join(format!("align-{}", uuid::Uuid::new_v4().simple()));
    tokio::fs::create_dir_all(&work).await?;
    let wav = work.join("probes.wav");
    let slot = (align::SLOT_SECS * 16000.0) as usize;
    let mut all: Vec<f32> = Vec::with_capacity(slot * valid.len());
    let mut starts: Vec<f64> = Vec::with_capacity(valid.len());
    for &(s, pcm) in &valid {
        starts.push(s);
        let len_before = all.len();
        all.extend_from_slice(&pcm[..pcm.len().min(slot)]);
        all.resize(len_before + slot, 0.0);
    }
    let w2 = wav.clone();
    let wrote = tokio::task::spawn_blocking(move || asr::write_wav(&w2, &all)).await?;
    let heard = match wrote {
        Err(err) => Err(err),
        Ok(()) if spec.engine == "qwen3" => match asr::find_crispasr(&ctx.data) {
            Some(bin) => asr::run_crispasr(&bin, &spec.path, &wav, &t.language, &asr::AsrContext::default(), cancel, |_| {}).await,
            None => Err(anyhow!("Qwen3-ASR 识别程序还没准备好，先转写一集就会自动安装")),
        },
        Ok(()) => asr::run_worker(&wav, &spec.path, &t.language, "", cancel, |_| {}).await.map(|r| r.segments),
    };
    let _ = tokio::fs::remove_dir_all(&work).await;
    let heard = heard?;
    let raw = align::probe_anchors(&t.segments, &heard, &starts);
    // P2: Refine each coarse anchor against exact 16 kHz audio VAD envelopes within ±2.5 s.
    let refined = raw
        .into_iter()
        .map(|anchor| {
            let play_t = anchor.1;
            if let Some(&(start, pcm)) = valid.iter().min_by(|(s1, _), (s2, _)| {
                ((s1 + align::PROBE_SECS * 0.5) - play_t)
                    .abs()
                    .total_cmp(&((s2 + align::PROBE_SECS * 0.5) - play_t).abs())
            }) {
                align::refine_anchor_vad(&t.segments, pcm, start, anchor)
            } else {
                anchor
            }
        })
        .collect();
    Ok(refined)
}

#[cfg(feature = "desktop")]
async fn cut_probe_windows(url_or_path: std::result::Result<&str, &Path>, starts: &[f64]) -> Result<(Option<f64>, Option<u64>, Vec<(f64, Vec<f32>)>)> {
    if starts.is_empty() {
        return Ok((None, None, vec![]));
    }
    let windows: Vec<(f64, f64)> = starts.iter().map(|&s| (s, s + align::PROBE_SECS)).collect();
    let st = starts.to_vec();
    match url_or_path {
        Ok(url) => {
            let u = url.to_string();
            let rt = tokio::runtime::Handle::current();
            let (dur, bytes, pcms) = tokio::task::spawn_blocking(move || clip::cut_url_windows(rt, u, &windows)).await??;
            Ok((dur, Some(bytes), st.into_iter().zip(pcms).collect()))
        }
        Err(path) => {
            let p = path.to_path_buf();
            let pcms = tokio::task::spawn_blocking(move || clip::cut_file_windows(&p, &windows)).await??;
            Ok((None, None, st.into_iter().zip(pcms).collect()))
        }
    }
}

#[cfg(feature = "desktop")]
async fn run_staged_probes(
    ctx: &CoreCtx,
    episode_id: &str,
    src: std::result::Result<&str, &Path>,
    secs_est: f64,
    play_bytes_hint: u64,
    playhead: Option<f64>,
    model: &str,
    t: &Transcript,
    cancel: &Arc<AtomicBool>,
    sink: &dyn ProgressSink,
) -> Result<Option<(u64, Vec<align::Piece>)>> {
    emit_align(sink, episode_id, Some(0.1), Some("quick"), None);
    let quick_starts = align::quick_probe_starts(secs_est, playhead);
    let (dur_opt, bytes_opt, quick_pcms) = cut_probe_windows(src, &quick_starts).await?;
    if !quick_pcms.iter().any(|(_, v)| !v.is_empty()) {
        return Ok(None);
    }
    let bytes = bytes_opt.unwrap_or(play_bytes_hint);
    let secs = dur_opt.filter(|&d| d > 30.0).unwrap_or(secs_est);
    let mut anchors = run_probe_from_pcms(ctx, &quick_pcms, model, t, cancel.clone()).await?;
    let quick_pieces = align::map_anchors(&anchors);
    if !quick_pieces.is_empty() {
        let quick_map = align::TimeMap { play_bytes: bytes, method: "probe".into(), pieces: quick_pieces };
        emit_align(sink, episode_id, Some(0.5), Some("refine"), Some(quick_map));
    }

    if cancel.load(Ordering::Relaxed) {
        return Err(anyhow!("已取消"));
    }
    let full_starts: Vec<f64> = align::probe_starts(secs, 180.0)
        .into_iter()
        .filter(|s| quick_starts.iter().all(|q| (s - q).abs() >= 25.0))
        .collect();
    if !full_starts.is_empty() {
        if let Ok((_, _, full_pcms)) = cut_probe_windows(src, &full_starts).await {
            if let Ok(more) = run_probe_from_pcms(ctx, &full_pcms, model, t, cancel.clone()).await {
                anchors.extend(more);
            }
        }
    }
    if cancel.load(Ordering::Relaxed) {
        return Err(anyhow!("已取消"));
    }
    let refine_starts = align::refine_starts(&anchors);
    if !refine_starts.is_empty() {
        if let Ok((_, _, ref_pcms)) = cut_probe_windows(src, &refine_starts).await {
            if let Ok(more) = run_probe_from_pcms(ctx, &ref_pcms, model, t, cancel.clone()).await {
                anchors.extend(more);
            }
        }
    }
    Ok(Some((bytes, align::map_anchors(&anchors))))
}

/// The fingerprint of the audio the subtitles were made from: kept in the audio-ref, else fetched once from the
/// shared library (and kept).
#[cfg(feature = "desktop")]
async fn reference_fp(ctx: &CoreCtx, episode_id: &str, aref: &align::AudioRef) -> Result<Vec<u32>> {
    if let Some(fp) = aref.fp.as_deref().and_then(align::decode_fp) { return Ok(fp); }
    let fp = shared::fingerprint(aref.shared_id.as_deref().unwrap_or(""))
        .await
        .ok_or_else(|| anyhow!("没有拿到字幕对应音频的指纹"))?;
    let mut a = aref.clone();
    a.fp = Some(align::encode_fp(&fp));
    let _ = db::set_blob(&ctx.db.lock(), episode_id, "audio-ref", &serde_json::to_string(&a).unwrap_or_default());
    Ok(fp)
}

/// The 2-second answer for a re-cut episode (other ads than the subtitles' file): 30 s of the playing file around
/// the playhead, read with Range requests, fingerprinted and found in the subtitles' fingerprint. A provisional
/// map for where the listener is, sent at once; the whole-file map follows when the download finishes.
#[cfg(feature = "desktop")]
async fn window_map(url: &str, reference: &[u32], playhead: f64) -> Option<align::TimeMap> {
    let start = (playhead - 5.0).max(0.0);
    let windows = [(start, start + 30.0)];
    let (url, rt) = (url.to_string(), tokio::runtime::Handle::current());
    let cut = tokio::task::spawn_blocking(move || clip::cut_url_windows(rt, url, &windows));
    let (_, bytes, pcms) = tokio::time::timeout(std::time::Duration::from_secs(12), cut).await.ok()?.ok()?.ok()?;
    let pcm = pcms.into_iter().next().filter(|p| p.len() > 16_000 * 10)?;
    let fp = align::fingerprint_pcm(&pcm, 16_000).ok()?;
    let pieces = align::locate_window(reference, &fp, start);
    (!pieces.is_empty()).then(|| align::TimeMap { play_bytes: bytes, method: "window".into(), pieces })
}

#[cfg(feature = "desktop")]
pub async fn align_audio(
    ctx: &CoreCtx,
    episode_id: &str,
    force: bool,
    model: Option<&str>,
    playhead: Option<f64>,
    sink: &dyn ProgressSink,
) -> Result<Aligned> {
    let (ep, aref, saved) = {
        let conn = ctx.db.lock();
        let ep = db::get_episode(&conn, episode_id)?.ok_or_else(|| anyhow!("节目不存在"))?;
        let aref = db::get_blob(&conn, episode_id, "audio-ref")
            .ok()
            .flatten()
            .and_then(|s| serde_json::from_str::<align::AudioRef>(&s).ok());
        let saved = db::get_blob(&conn, episode_id, "tmap")
            .ok()
            .flatten()
            .and_then(|s| serde_json::from_str::<align::TimeMap>(&s).ok());
        (ep, aref, saved)
    };
    let local = offline::find(&ctx.data, episode_id).or_else(|| offline::cached(&ctx.data, episode_id));
    let local_bytes = local.as_ref().map(|l| l.bytes).unwrap_or(0);
    let none = |status| Ok(Aligned { status, map: None, path: None, local_bytes });
    let (Some(url), None) = (ep.audio_url.clone(), &ep.video_id) else {
        return none("same");
    };
    if let Some(m) = saved {
        let mut fits = m.play_bytes == local_bytes || ((m.method == "same" || (m.method == "probe" && m.play_bytes > 0)) && local.is_none());
        if fits && local.is_none() && m.method == "probe" && m.play_bytes > 0 {
            if let Some((remote_bytes, _)) = align::remote_size(&url).await {
                if remote_bytes != m.play_bytes {
                    fits = false;
                }
            }
        }
        if fits && m.method != "same" && !(force && m.method != "manual") {
            return Ok(Aligned { status: "aligned", map: Some(m), path: local.map(|l| l.path), local_bytes });
        }
        if fits && m.method == "same" && !force {
            return none("same");
        }
    }
    let has_fp = aref.as_ref().is_some_and(|a| a.fp.is_some() || a.has_fp);
    let installed_model = pick_installed_asr_model(&ctx.data, model);
    // Without a fingerprint only local ASR probes can line the subtitles up. They cost CPU and bandwidth while
    // the episode plays and push provisional maps that move the subtitles mid-play, for offsets that were a few
    // tenths of a second in practice: run them only when asked (the "re-align" button, `subcast align --force`).
    if !has_fp && !force {
        return none("unknown");
    }
    let job = format!("al:{episode_id}");
    if ctx.running(&job) {
        return none("unknown");
    }
    let cancel = ctx.job(&job);
    let result: Result<Aligned> = async {
        let save = |m: &align::TimeMap| {
            let _ = db::set_blob(&ctx.db.lock(), episode_id, "tmap", &serde_json::to_string(m).unwrap_or_default());
        };
        if let Some(a) = &aref {
            let play_bytes = match &local {
                Some(l) => Some(l.bytes),
                None => align::remote_size(&url).await.map(|x| x.0),
            };
            if play_bytes == Some(a.bytes) {
                save(&align::TimeMap::same(a.bytes));
                return none("same");
            }
            // Another cut, nothing local yet: align where the listener is now, before the whole file loads.
            if has_fp && local.is_none() {
                if let Ok(reference) = reference_fp(ctx, episode_id, a).await {
                    if let Some(m) = window_map(&url, &reference, playhead.unwrap_or(0.0)).await {
                        emit_align(sink, episode_id, None, None, Some(m));
                    }
                }
            }
        }
        let transcript_opt = db::get_transcript(&ctx.db.lock(), episode_id)?;
        let secs_est = ep
            .duration
            .or_else(|| transcript_opt.as_ref().and_then(|t| t.segments.last().map(|s| s.end)))
            .unwrap_or(0.0);

        // P1 (asked for only): playhead-first HTTP Range probes before downloading the full file when no fingerprint exists.
        if force && !has_fp && local.is_none() && secs_est >= 12.0 {
            if let (Some(probe_model), Some(t)) = (installed_model.as_deref(), transcript_opt.as_ref()) {
                if let Ok(Some((remote_bytes, pieces))) = run_staged_probes(ctx, episode_id, Ok(&url), secs_est, 0, playhead, probe_model, t, &cancel, sink).await {
                    if pieces.is_empty() {
                        return Ok(Aligned { status: "failed", map: None, path: None, local_bytes: remote_bytes });
                    }
                    let map = align::TimeMap { play_bytes: remote_bytes, method: "probe".into(), pieces };
                    save(&map);
                    return Ok(Aligned { status: "aligned", map: Some(map), path: None, local_bytes: remote_bytes });
                }
            }
        }

        let path = match &local {
            Some(l) => PathBuf::from(&l.path),
            None => {
                let dest = offline::cache_path(&ctx.data, episode_id, &url);
                let _ = tokio::fs::create_dir_all(offline::cache_dir(&ctx.data)).await;
                asr::download(&url, &dest, &cancel, |got, total| {
                    emit_align(sink, episode_id, total.map(|t| got as f64 / t.max(1) as f64), None, None);
                })
                .await?;
                offline::trim_cache(&ctx.data, offline::CACHE_LIMIT, episode_id);
                dest
            }
        };
        emit_align(sink, episode_id, None, None, None);
        let bytes = std::fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
        let mut secs = secs_est;
        let mut method: Option<&str> = None;
        let mut pieces: Vec<align::Piece> = Vec::new();

        if let Some(a) = aref.clone().filter(|_| has_fp) {
            let p2 = path.clone();
            let (fp_secs, play_fp) = tokio::task::spawn_blocking(move || align::fingerprint_file(&p2)).await??;
            secs = fp_secs;
            let ref_fp = reference_fp(ctx, episode_id, &a).await?;
            let fp_pieces = align::map_fingerprints(&ref_fp, &play_fp)?;
            let shared_secs: f64 = fp_pieces.iter().map(|p| p.ref_end - p.ref_start).sum();
            if !fp_pieces.is_empty() && shared_secs >= secs / 3.0 {
                pieces = fp_pieces;
                method = Some("fingerprint");
            }
        }

        // P0 (asked for only): fall back from a missing or failed fingerprint to local ASR probes.
        if pieces.is_empty() && force {
            if let (Some(probe_model), Some(t)) = (installed_model.as_deref(), transcript_opt.as_ref()) {
                if let Some((_, probe_pieces)) = run_staged_probes(ctx, episode_id, Err(&path), secs.max(30.0), bytes, playhead, probe_model, t, &cancel, sink).await? {
                    if !probe_pieces.is_empty() {
                        pieces = probe_pieces;
                        method = Some("probe");
                    }
                }
            } else if !has_fp {
                let _ = transcript_opt.ok_or_else(|| anyhow!("没有字幕"))?;
                return Err(anyhow!("先在「语音识别」里下载一个本机模型，才能自动比对"));
            }
        }

        let (Some(m), false) = (method, pieces.is_empty()) else {
            return Ok(Aligned {
                status: "failed",
                map: None,
                path: Some(path.to_string_lossy().into_owned()),
                local_bytes: bytes,
            });
        };
        let map = align::TimeMap { play_bytes: bytes, method: m.into(), pieces };
        save(&map);
        Ok(Aligned {
            status: "aligned",
            map: Some(map),
            path: Some(path.to_string_lossy().into_owned()),
            local_bytes: bytes,
        })
    }
    .await;
    ctx.done_with(&job, &cancel);
    result
}

/// Lines the subtitles up with an episode's YouTube video when they were made from its podcast audio (the
/// "twin" video often has another intro, no ads, or a different cut). The video's own sound is fingerprinted (the
/// saved or cached video, else YouTube's audio stream, downloaded to a work folder and deleted) and matched to the
/// subtitles' fingerprint. The map is kept apart from the audio's (blob "tmap-video"), since the two files differ.
/// "same" when there is nothing to line up: subtitles from the video itself, or no fingerprint to match.
#[cfg(feature = "desktop")]
pub async fn align_video(ctx: &CoreCtx, episode_id: &str, force: bool) -> Result<Aligned> {
    let none = |status| Ok(Aligned { status, map: None, path: None, local_bytes: 0 });
    let (ep, aref, saved) = {
        let conn = ctx.db.lock();
        let ep = db::get_episode(&conn, episode_id)?.ok_or_else(|| anyhow!("节目不存在"))?;
        let aref = db::get_blob(&conn, episode_id, "audio-ref").ok().flatten()
            .and_then(|s| serde_json::from_str::<align::AudioRef>(&s).ok());
        let saved = db::get_blob(&conn, episode_id, "tmap-video").ok().flatten()
            .and_then(|s| serde_json::from_str::<align::TimeMap>(&s).ok());
        (ep, aref, saved)
    };
    let Some(vid) = ep.video_id.clone() else { return none("same") };
    let Some(aref) = aref.filter(|a| a.fp.is_some() || a.has_fp) else { return none("same") };
    if let (Some(m), false) = (saved, force) {
        return Ok(Aligned { status: if m.pieces.is_empty() { "same" } else { "aligned" }, map: Some(m).filter(|m| !m.pieces.is_empty()), path: None, local_bytes: 0 });
    }
    let job = format!("alv:{episode_id}");
    if ctx.running(&job) { return none("unknown"); }
    let cancel = ctx.job(&job);
    let work = ctx.data.join("work").join(format!("alv-{}", uuid::Uuid::new_v4().simple()));
    let result: Result<Aligned> = async {
        let is_video_file = |p: &Path| {
            p.extension()
                .and_then(|e| e.to_str())
                .is_some_and(|e| matches!(e.to_ascii_lowercase().as_str(), "mp4" | "m4v" | "mov" | "webm"))
        };
        let local = offline::find(&ctx.data, episode_id)
            .map(|s| PathBuf::from(s.path))
            .filter(|p| p.is_file() && is_video_file(p))
            .or_else(|| offline::cached_video(&ctx.data, &vid).map(|s| PathBuf::from(s.path)).filter(|p| p.is_file()));
        let path = match local {
            Some(p) => p,
            None => {
                tokio::fs::create_dir_all(&work).await?;
                let dest = work.join("yt-audio.m4a");
                crate::fastclip::download_youtube_audio(&vid, &dest, &cancel, |_| {}).await?;
                dest
            }
        };
        let p2 = path.clone();
        let (_, play_fp) = tokio::task::spawn_blocking(move || align::fingerprint_file(&p2)).await??;
        let reference = reference_fp(ctx, episode_id, &aref).await?;
        let pieces = align::map_fingerprints(&reference, &play_fp)?;
        let shared_secs: f64 = pieces.iter().map(|p| p.ref_end - p.ref_start).sum();
        if pieces.is_empty() || shared_secs < aref.secs.max(60.0) / 3.0 {
            return Ok(Aligned { status: "failed", map: None, path: None, local_bytes: 0 });
        }
        // Already in step (the same cut): nothing to map, remembered as such.
        let in_step = pieces.len() == 1 && (pieces[0].play_start - pieces[0].ref_start).abs() < 0.3;
        let map = align::TimeMap { play_bytes: 0, method: "fingerprint".into(), pieces: if in_step { vec![] } else { pieces } };
        let _ = db::set_blob(&ctx.db.lock(), episode_id, "tmap-video", &serde_json::to_string(&map).unwrap_or_default());
        Ok(if in_step { Aligned { status: "same", map: None, path: None, local_bytes: 0 } } else { Aligned { status: "aligned", map: Some(map), path: None, local_bytes: 0 } })
    }
    .await;
    let _ = tokio::fs::remove_dir_all(&work).await;
    ctx.done_with(&job, &cancel);
    result
}

#[cfg(feature = "desktop")]
pub async fn shared_transcript(ctx: &CoreCtx, episode_id: &str, lang: Option<&str>) -> Result<Option<Transcript>> {
    let ep = db::get_episode(&ctx.db.lock(), episode_id)?.ok_or_else(|| anyhow!("节目不存在"))?;
    Ok(take_shared(ctx, &ep, lang).await)
}

#[cfg(feature = "desktop")]
pub async fn shared_exists(ctx: &CoreCtx, episode_ids: &[String], lang: Option<&str>) -> Result<Vec<String>> {
    let eps: Vec<Episode> = {
        let conn = ctx.db.lock();
        episode_ids.iter().take(200).filter_map(|id| db::get_episode(&conn, id).ok().flatten()).collect()
    };
    let want_zh = preferred_zh_lang(&preferred_ui_lang(ctx, lang));
    let lists: Vec<Vec<String>> = eps.iter().map(shared::keys).collect();
    let hits = shared::existing(&lists, want_zh).await;
    Ok(eps.into_iter().zip(hits).filter(|(_, h)| *h).map(|(ep, _)| ep.id).collect())
}

#[cfg(feature = "desktop")]
fn emit_asr(sink: &dyn ProgressSink, id: &str, stage: &str, progress: f64, message: Option<&str>, segment: Option<Segment>) {
    sink.emit(ProgressEvent::Asr {
        episode_id: id.to_string(),
        stage: stage.to_string(),
        progress,
        message: message.map(str::to_string),
        segment,
    });
}

fn extract_chapter_titles(notes: Option<&str>) -> Vec<String> {
    let Some(raw) = notes else { return vec![] };
    static TS_CH: once_cell::sync::Lazy<regex::Regex> = once_cell::sync::Lazy::new(|| {
        regex::Regex::new(r"(?m)^\s*(?:\[\s*)?(?:\d{1,2}:)?\d{1,2}:\d{2}(?:\s*\])?\s+(.{2,80})$").unwrap()
    });
    TS_CH.captures_iter(raw)
        .map(|c| c[1].trim().to_string())
        .filter(|s| !s.is_empty())
        .take(24)
        .collect()
}

fn detect_transcript_language(segments: &[Segment], requested: &str) -> String {
    if requested != "auto" {
        return requested.to_string();
    }
    let sample: String = segments.iter().take(15).map(|s| s.text.as_str()).collect::<Vec<_>>().join(" ");
    let mut cjk = 0usize;
    let mut ja = 0usize;
    let mut ko = 0usize;
    let mut latin = 0usize;
    for c in sample.chars() {
        if ('\u{3040}'..='\u{30ff}').contains(&c) { ja += 1; }
        else if ('\u{ac00}'..='\u{d7af}').contains(&c) { ko += 1; }
        else if ('\u{4e00}'..='\u{9fff}').contains(&c) { cjk += 1; }
        else if c.is_ascii_alphabetic() { latin += 1; }
    }
    if ja >= 4 { "ja".into() }
    else if ko >= 4 { "ko".into() }
    else if cjk >= 6 && cjk * 3 >= latin { "zh".into() }
    else if latin >= 20 { "en".into() }
    else if cjk > 0 { "zh".into() }
    else { "auto".into() }
}

#[cfg(feature = "desktop")]
fn build_asr_context(ctx: &CoreCtx, ep: &Episode, language: &str) -> asr::AsrContext {
    let use_notes = {
        let conn = ctx.db.lock();
        db::get_setting(&conn, "app")
            .ok()
            .flatten()
            .and_then(|r| serde_json::from_str::<Value>(&r).ok())
            .and_then(|s| s["useShowNotes"].as_bool())
            .unwrap_or(true)
    };
    let meta = if use_notes {
        asr_context::Meta {
            title: ep.title.clone(),
            show: ep.show_title.clone().unwrap_or_default(),
            description: ep.notes.clone().unwrap_or_default(),
            chapters: extract_chapter_titles(ep.notes.as_deref()),
        }
    } else {
        asr_context::Meta::default()
    };
    // Episode glossary first, then the show glossary (blob "show-ctx" under the show id, see src/lib/showGlossary.ts).
    let hotwords: Vec<String> = if use_notes {
        let conn = ctx.db.lock();
        let episode_ctx = db::get_blob(&conn, &ep.id, "ctx").ok().flatten();
        let show_ctx = db::get_blob(&conn, &ep.show_id, "show-ctx").ok().flatten();
        let about = format!("{}\n{}\n{}", meta.title, meta.show, meta.description);
        asr_context::hotwords(episode_ctx.as_deref(), show_ctx.as_deref(), &about)
    } else {
        vec![]
    };
    let fit = |text: String| {
        if language == "auto" || asr_context::fits_language(&text, language) {
            text
        } else {
            String::new()
        }
    };
    asr::AsrContext {
        prompt: fit(asr_context::prompt(&meta, asr_context::BUDGET_PROMPT)),
        background: fit(asr_context::background(&meta, asr_context::BUDGET_QWEN)),
        doubao: {
            let b = fit(asr_context::background(&meta, asr_context::BUDGET_DOUBAO));
            if b.is_empty() && hotwords.is_empty() {
                String::new()
            } else {
                asr_context::doubao(&asr_context::Meta { description: b, ..Default::default() }, &hotwords)
            }
        },
        hotwords,
        vad_model: None,
        aligner: aligner_for(ctx),
    }
}

#[cfg(feature = "desktop")]
async fn run_asr_pipeline(
    ctx: &CoreCtx,
    ep: &Episode,
    audio: &Path,
    work: &Path,
    model: &str,
    language: &str,
    cloud: Option<&cloud::CloudAsr>,
    cancel: &Arc<AtomicBool>,
    sink: &dyn ProgressSink,
) -> Result<(Transcript, &'static str, String)> {
    let spec = asr::resolve(&ctx.data, model).ok_or_else(|| anyhow!("未知模型"))?;
    let model_path = spec.path.clone();
    if cloud.is_none() && !model_path.is_file() {
        return Err(anyhow!("请先下载识别模型"));
    }
    emit_asr(sink, &ep.id, "transcribe", 0.0, None, None);
    // Fetches the aligner in the background for later runs when it is on and missing; this run goes without.
    aligner_ensure(ctx);
    let asr_ctx = build_asr_context(ctx, ep, language);

    let out = if let Some(cfg) = cloud {
        emit_asr(sink, &ep.id, "transcribe", 0.01, Some("正在解码音频"), None);
        let samples = asr::decode_16k_isolated(audio, work, cancel).await?;
        let segments = cloud::transcribe_stream(
            cfg,
            samples,
            language,
            &asr_ctx,
            cancel.clone(),
            |p| emit_asr(sink, &ep.id, "transcribe", p, Some("云端识别中"), None),
            |chunk_segs| {
                for seg in chunk_segs {
                    emit_asr(sink, &ep.id, "segment", 0.0, None, Some(seg.clone()));
                }
            },
        )
        .await?;
        let lang = detect_transcript_language(&segments, language);
        asr::WorkerResult { language: lang, segments }
    } else if spec.engine == "qwen3" {
        let bin = match asr::find_crispasr(&ctx.data) {
            Some(p) => p,
            None => {
                emit_asr(sink, &ep.id, "download", 0.0, Some("正在准备 Qwen3-ASR 识别程序"), None);
                asr::install_crispasr(&ctx.data, cancel, |got, total| {
                    emit_asr(
                        sink,
                        &ep.id,
                        "download",
                        total.map(|t| got as f64 / t as f64).unwrap_or(0.0),
                        Some("正在准备 Qwen3-ASR 识别程序"),
                        None,
                    );
                })
                .await?
            }
        };
        emit_asr(sink, &ep.id, "transcribe", 0.01, Some("正在解码音频"), None);
        let samples = asr::decode_16k_isolated(audio, work, cancel).await?;
        // Silero VAD (885 KB, fetched once): slices start where speech does, music and silence are skipped.
        let asr_ctx = asr::AsrContext { vad_model: asr::ensure_silero(&ctx.data).await, ..asr_ctx.clone() };
        let segments = asr::run_crispasr_stream(
            &bin,
            &model_path,
            &samples,
            work,
            language,
            &asr_ctx,
            cancel.clone(),
            |p| emit_asr(sink, &ep.id, "transcribe", p, None, None),
            |seg| emit_asr(sink, &ep.id, "segment", 0.0, None, Some(seg)),
        )
        .await?;
        let lang = detect_transcript_language(&segments, language);
        asr::WorkerResult { language: lang, segments }
    } else {
        asr::run_worker(audio, &model_path, language, &asr_ctx.prompt, cancel.clone(), |ev| match ev {
            asr::WorkerEvent::Progress(p) => emit_asr(sink, &ep.id, "transcribe", p, None, None),
            asr::WorkerEvent::Segment(s) => emit_asr(sink, &ep.id, "segment", 0.0, None, Some(s)),
        })
        .await?
    };

    let echo_of = format!("{} {}", asr_ctx.background, asr_ctx.prompt);
    let heard: Vec<Segment> = out.segments.into_iter().filter(|s| !asr_context::is_echo(&s.text, &echo_of)).collect();
    let segments = transcript::resegment(transcript::clean(heard));
    if segments.is_empty() {
        return Err(anyhow!("没有识别出文字（可能是纯音乐或静音）"));
    }
    let source_kind = if cloud.is_some() { "cloud" } else { "whisper" };
    let engine_label = if cloud.is_some() { "cloud" } else if spec.engine == "qwen3" { "qwen3" } else { "whisper" };
    let model_name = cloud.as_ref().map(|c| c.model.clone()).unwrap_or_else(|| spec.id.to_string());
    let t = Transcript {
        episode_id: ep.id.clone(),
        source: source_kind.into(),
        language: out.language,
        segments,
    };
    db::save_transcript(&ctx.db.lock(), &t)?;
    let made_by = json!({ "source": engine_label, "model": model_name });
    let _ = db::set_blob(&ctx.db.lock(), &ep.id, "asr-meta", &made_by.to_string());
    Ok((t, engine_label, model_name))
}

fn is_direct_audio_url(url: &str) -> bool {
    let trimmed = url.trim();
    if trimmed.is_empty() {
        return false;
    }
    let lower = trimmed.to_ascii_lowercase();
    !lower.contains("youtube.com") && !lower.contains("youtu.be")
}

/// The file the recogniser can read: `audio` itself when symphonia decodes it, else a 16 kHz WAV made by ffmpeg.
/// Covers every source (podcast download, offline copy, cached video, YouTube audio), not only YouTube.
#[cfg(feature = "desktop")]
async fn decodable_audio(
    ctx: &CoreCtx,
    audio: &Path,
    work: &Path,
    cancel: &Arc<AtomicBool>,
    sink: &dyn ProgressSink,
    episode_id: &str,
) -> Result<PathBuf> {
    let probe = audio.to_path_buf();
    if tokio::task::spawn_blocking(move || asr::can_decode(&probe)).await.unwrap_or(false) {
        return Ok(audio.to_path_buf());
    }
    emit_asr(sink, episode_id, "transcribe", 0.01, Some("正在转换音频格式"), None);
    let ff = crate::videoclip::ensure_ffmpeg(&ctx.data, cancel, |_, _| {}).await?;
    let wav = work.join("asr-audio16k.wav");
    asr::transcode_to_wav_16k(&ff, audio, &wav, cancel).await?;
    Ok(wav)
}

#[cfg(feature = "desktop")]
async fn download_episode_audio(
    url: &str,
    work: &Path,
    cancel: &AtomicBool,
    sink: &dyn ProgressSink,
    episode_id: &str,
) -> Result<PathBuf> {
    if Path::new(url).is_file() {
        return Ok(PathBuf::from(url));
    }
    let dest = work.join(format!("audio.{}", offline::audio_ext(url)));
    asr::download(url, &dest, cancel, |got, total| {
        let p = total.map(|t| got as f64 / t as f64).unwrap_or(0.0);
        emit_asr(sink, episode_id, "download", p, None, None);
    })
    .await?;
    Ok(dest)
}

/// Whether the listener shares what SubCast makes (Settings, on by default).
fn sharing_on(ctx: &CoreCtx) -> bool {
    db::get_setting(&ctx.db.lock(), "app").ok().flatten()
        .and_then(|r| serde_json::from_str::<Value>(&r).ok())
        .and_then(|s| s["shareTranscripts"].as_bool())
        .unwrap_or(true)
}

/// What goes with a transcript to the shared library: titles, length, how it was made, its language, the cached
/// Chinese translation when most lines have one, and the audio it was timed against.
#[cfg(feature = "desktop")]
fn upload_meta(ctx: &CoreCtx, ep: &Episode, t: &Transcript, source: &str, model: String) -> shared::UploadMeta {
    let install = install_id(&ctx.db.lock());
    let last_end = t.segments.last().map(|s| s.end).unwrap_or(0.0);
    let want_zh = preferred_zh_lang(&preferred_ui_lang(ctx, None));
    let language = if t.language.eq_ignore_ascii_case("zh") || t.language == "auto" {
        shared::detect_zh_script_segments(&t.segments).unwrap_or(&t.language).to_string()
    } else {
        t.language.clone()
    };
    let translation = {
        let conn = ctx.db.lock();
        let items: Vec<Option<String>> = t
            .segments
            .iter()
            .map(|s| db::tr_get(&conn, &short_hash(&format!("{want_zh}|{}", s.text), 24)).ok().flatten())
            .collect();
        let filled = items.iter().filter(|i| i.is_some()).count();
        (filled * 5 >= items.len() * 3).then(|| (want_zh.to_string(), items))
    };
    shared::UploadMeta {
        title: ep.title.clone(),
        show: ep.show_title.clone().unwrap_or_default(),
        duration: ep.duration.unwrap_or(0.0).max(last_end).max(1.0),
        source: source.into(),
        model,
        language,
        install,
        translation,
        audio: audio_ref(ctx, &ep.id),
    }
}

/// Shares YouTube auto captions an LLM gave punctuation and sentence breaks (`youtube-auto-polished`), as
/// source `polished`: the next listener of this video gets readable subtitles without spending tokens.
/// Ranked below a real transcription on the server. Returns the server's action; "" when sharing is off.
#[cfg(feature = "desktop")]
pub async fn share_polished(ctx: &CoreCtx, episode_id: &str, model: &str) -> Result<String> {
    let ep = db::get_episode(&ctx.db.lock(), episode_id)?.ok_or_else(|| anyhow!("节目不存在"))?;
    let t = db::get_transcript(&ctx.db.lock(), episode_id)?.ok_or_else(|| anyhow!("还没有字幕"))?;
    if t.source != "youtube-auto-polished" { return Err(anyhow!("只分享补过标点的 YouTube 字幕")); }
    let keys = shared::keys(&ep);
    if keys.is_empty() || !sharing_on(ctx) { return Ok(String::new()); }
    let model = if model.trim().is_empty() { "llm".to_string() } else { model.trim().chars().take(100).collect() };
    let meta = upload_meta(ctx, &ep, &t, "polished", model);
    shared::upload(&keys, meta, &t.segments).await
}

#[cfg(feature = "desktop")]
pub async fn transcribe(
    ctx: &CoreCtx,
    episode_id: &str,
    model: &str,
    language: &str,
    cloud: Option<cloud::CloudAsr>,
    wait_share: bool,
    skip_shared: bool,
    sink: Arc<dyn ProgressSink>,
) -> Result<Transcript> {
    let ep = db::get_episode(&ctx.db.lock(), episode_id)?.ok_or_else(|| anyhow!("节目不存在"))?;
    let share_keys = shared::keys(&ep);
    if !skip_shared && (cloud.is_none() || !share_keys.is_empty()) {
        if let Some(t) = take_shared(ctx, &ep, None).await {
            emit_asr(sink.as_ref(), episode_id, "done", 1.0, None, None);
            return Ok(t);
        }
    }
    let spec = asr::resolve(&ctx.data, model).ok_or_else(|| anyhow!("未知模型"))?;
    if cloud.is_none() && !spec.path.is_file() {
        return Err(anyhow!("请先下载识别模型"));
    }
    if ctx.running(episode_id) {
        return Err(anyhow!("这一集正在转写"));
    }
    let cancel = ctx.job(episode_id);
    let work = ctx.data.join("work").join(format!("{episode_id}-{}", uuid::Uuid::new_v4().simple()));
    let result: Result<(Transcript, &'static str, String)> = async {
        let _ = tokio::fs::create_dir_all(&work).await;
        emit_asr(sink.as_ref(), episode_id, "download", 0.0, None, None);
        let mut used_podcast_audio = ep.video_id.is_none();
        let audio = if let Some(saved) = offline::find(&ctx.data, episode_id).or_else(|| offline::cached(&ctx.data, episode_id)) {
            PathBuf::from(saved.path)
        } else if let Some(cached_vid) = ep.video_id.as_deref().and_then(|v| offline::cached_video(&ctx.data, v)) {
            PathBuf::from(cached_vid.path)
        } else if let Some(vid) = &ep.video_id {
            let fast_m4a = work.join("yt-fast.m4a");
            let fast_ok = crate::fastclip::download_youtube_audio(vid, &fast_m4a, &cancel, |p| {
                emit_asr(sink.as_ref(), episode_id, "download", p, None, None);
            }).await.is_ok();
            let yt_res = if fast_ok {
                Ok(fast_m4a)
            } else {
                if asr::find_ytdlp(&ctx.data).is_none() {
                    emit_asr(sink.as_ref(), episode_id, "download", 0.0, Some("正在准备 YouTube 下载工具"), None);
                }
                let ffmpeg = crate::videoclip::find_ffmpeg(&ctx.data);
                asr::with_ytdlp(&ctx.data, |bin| {
                    let (v, w, c, ff, sink_dl, ep_dl) = (vid.clone(), work.clone(), cancel.clone(), ffmpeg.clone(), sink.clone(), episode_id.to_string());
                    async move {
                        asr::youtube_audio(&bin, ff.as_deref(), &v, &w, c, move |p| {
                            emit_asr(sink_dl.as_ref(), &ep_dl, "download", p, None, None);
                        }).await
                    }
                })
                .await
            };
            match yt_res {
                Ok(dl_audio) => dl_audio,
                Err(yt_err) => {
                    if let Some(url) = ep.audio_url.as_deref().filter(|u| is_direct_audio_url(u)) {
                        emit_asr(sink.as_ref(), episode_id, "download", 0.0, Some("YouTube 音频受限，改用播客源音频"), None);
                        match download_episode_audio(url, &work, &cancel, sink.as_ref(), episode_id).await {
                            Ok(dest) => {
                                used_podcast_audio = true;
                                dest
                            }
                            Err(dl_err) if cancel.load(Ordering::Relaxed) => return Err(dl_err),
                            Err(_) => return Err(yt_err),
                        }
                    } else {
                        return Err(yt_err);
                    }
                }
            }
        } else if let Some(fid) = ep.cloud.as_deref().and_then(|c| c.strip_prefix("quark:")) {
            // A drive video: fetch the file once; `decodable_audio` below converts it if the recogniser can't read it.
            let creds = crate::quark::creds()?;
            let src = work.join("quark-source.mp4");
            crate::quark::download_to(&creds, fid, &src, |p| {
                emit_asr(sink.as_ref(), episode_id, "download", p, None, None);
            })
            .await?;
            src
        } else {
            let url = ep.audio_url.clone().ok_or_else(|| anyhow!("这集没有音频地址"))?;
            download_episode_audio(&url, &work, &cancel, sink.as_ref(), episode_id).await?
        };
        // The recogniser reads `asr_in`; `audio` stays the file that plays, for the fingerprint and the cache.
        let asr_in = decodable_audio(ctx, &audio, &work, &cancel, sink.as_ref(), episode_id).await?;
        let (t, engine_label, model_name) =
            run_asr_pipeline(ctx, &ep, &asr_in, &work, model, language, cloud.as_ref(), &cancel, sink.as_ref()).await?;
        if used_podcast_audio {
            let src = audio.clone();
            if let Ok(Ok((secs, fp))) = tokio::task::spawn_blocking(move || align::fingerprint_file(&src)).await {
                let bytes = std::fs::metadata(&audio).map(|m| m.len()).unwrap_or(0);
                let r = align::AudioRef {
                    bytes,
                    etag: String::new(),
                    secs,
                    fp: Some(align::encode_fp(&fp)),
                    shared_id: None,
                    has_fp: true,
                };
                let _ = db::set_blob(&ctx.db.lock(), &ep.id, "audio-ref", &serde_json::to_string(&r).unwrap_or_default());
                let _ = db::set_blob(&ctx.db.lock(), &ep.id, "tmap", &serde_json::to_string(&align::TimeMap::same(bytes)).unwrap_or_default());
            }
        }
        if audio.starts_with(&work) {
            let _ = offline::keep_cached(&ctx.data, &ep.id, &audio);
        }
        Ok((t, engine_label, model_name))
    }
    .await;
    let _ = tokio::fs::remove_dir_all(&work).await;
    ctx.done_with(episode_id, &cancel);

    match result {
        Ok((t, engine_label, model_name)) => {
            if !share_keys.is_empty() {
                if sharing_on(ctx) {
                    let meta = upload_meta(ctx, &ep, &t, engine_label, model_name);
                    let segs = t.segments.clone();
                    if wait_share {
                        if let Ok(Ok(action)) =
                            tokio::time::timeout(std::time::Duration::from_secs(6), shared::upload(&share_keys, meta, &segs)).await
                        {
                            sink.emit(ProgressEvent::SharedUpload { action });
                        }
                    } else {
                        let sink2 = sink.clone();
                        tokio::spawn(async move {
                            if let Ok(action) = shared::upload(&share_keys, meta, &segs).await {
                                sink2.emit(ProgressEvent::SharedUpload { action });
                            }
                        });
                    }
                }
            }
            emit_asr(sink.as_ref(), episode_id, "done", 1.0, None, None);
            Ok(t)
        }
        Err(err) => {
            emit_asr(sink.as_ref(), episode_id, "error", 0.0, Some(&err.to_string()), None);
            Err(err)
        }
    }
}

/// Imports and transcribes a local audio/video file as a standalone `single` episode so translate/guide/ask/export all work on it.
#[cfg(feature = "desktop")]
pub async fn transcribe_local_file(
    ctx: &CoreCtx,
    file_path: &Path,
    model: &str,
    language: &str,
    cloud: Option<cloud::CloudAsr>,
    sink: &dyn ProgressSink,
) -> Result<(Episode, Transcript)> {
    let canonical = std::fs::canonicalize(file_path).with_context(|| format!("找不到本地文件: {}", file_path.display()))?; // i18n-ignore (CLI local file)
    if !canonical.is_file() {
        return Err(anyhow!("找不到本地文件")); // i18n-ignore
    }
    let path_str = canonical.to_string_lossy().into_owned();
    let title = canonical
        .file_stem()
        .and_then(|s| s.to_str())
        .filter(|s| !s.is_empty())
        .unwrap_or("Local Audio")
        .to_string();
    let ep_id = short_hash(&format!("local:{path_str}"), 20);
    let mut ep = Episode {
        id: ep_id.clone(),
        show_id: "single".into(),
        guid: format!("local:{path_str}"),
        title,
        published: Some(now_ms()),
        audio_url: Some(path_str),
        ..Default::default()
    };
    {
        let mut conn = ctx.db.lock();
        db::upsert_episodes(&mut conn, std::slice::from_ref(&ep))?;
    }
    let spec = asr::resolve(&ctx.data, model).ok_or_else(|| anyhow!("未知模型"))?;
    if cloud.is_none() && !spec.path.is_file() {
        return Err(anyhow!("请先下载识别模型"));
    }
    if ctx.running(&ep_id) {
        return Err(anyhow!("这一集正在转写"));
    }
    let cancel = ctx.job(&ep_id);
    let work = ctx.data.join("work").join(format!("{ep_id}-{}", uuid::Uuid::new_v4().simple()));
    let _ = tokio::fs::create_dir_all(&work).await;
    let res = run_asr_pipeline(ctx, &ep, &canonical, &work, model, language, cloud.as_ref(), &cancel, sink).await;
    let _ = tokio::fs::remove_dir_all(&work).await;
    ctx.done_with(&ep_id, &cancel);
    match res {
        Ok((t, _, _)) => {
            if let Some(last) = t.segments.last() {
                ep.duration = Some(last.end);
                let mut conn = ctx.db.lock();
                let _ = db::upsert_episodes(&mut conn, std::slice::from_ref(&ep));
            }
            emit_asr(sink, &ep_id, "done", 1.0, None, None);
            Ok((db::get_episode(&ctx.db.lock(), &ep_id)?.unwrap_or(ep), t))
        }
        Err(err) => {
            emit_asr(sink, &ep_id, "error", 0.0, Some(&err.to_string()), None);
            Err(err)
        }
    }
}

#[cfg(feature = "desktop")]
pub async fn share_translation(
    ctx: &CoreCtx,
    episode_id: &str,
    engine: &str,
    model: &str,
    lang: Option<&str>,
    tier: Option<&str>,
    prompt_version: Option<u32>,
) -> Result<String> {
    let want_zh = preferred_zh_lang(&preferred_ui_lang(ctx, lang));
    let (ep, t, items, made_by, share_on, install) = {
        let conn = ctx.db.lock();
        let ep = db::get_episode(&conn, episode_id)?.ok_or_else(|| anyhow!("节目不存在"))?;
        let t = db::get_transcript(&conn, episode_id)?.ok_or_else(|| anyhow!("没有字幕"))?;
        let items: Vec<Option<String>> = db::get_blob(&conn, episode_id, "zh")?
            .and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or_default();
        let made_by = db::get_blob(&conn, episode_id, "asr-meta")
            .ok()
            .flatten()
            .and_then(|s| serde_json::from_str::<Value>(&s).ok());
        let on = db::get_setting(&conn, "app")
            .ok()
            .flatten()
            .and_then(|r| serde_json::from_str::<Value>(&r).ok())
            .and_then(|s| s["shareTranscripts"].as_bool())
            .unwrap_or(true);
        (ep, t, items, made_by, on, install_id(&conn))
    };
    if !share_on || !matches!(engine, "llm" | "google") {
        return Ok("skipped".into());
    }
    let (source, asr_model) = match (t.source.as_str(), &made_by) {
        ("whisper" | "cloud", Some(m)) => (
            m["source"].as_str().unwrap_or("whisper").to_string(),
            m["model"].as_str().unwrap_or("").to_string(),
        ),
        (s, _) if s.starts_with("shared:") => (s.trim_start_matches("shared:").to_string(), String::new()),
        _ => return Ok("skipped".into()),
    };
    if !matches!(source.as_str(), "whisper" | "qwen3" | "cloud" | "polished") || items.len() != t.segments.len() {
        return Ok("skipped".into());
    }
    let filled = items.iter().filter(|i| i.as_ref().is_some_and(|s| !s.is_empty())).count();
    if filled * 10 < items.len() * 9 {
        return Ok("skipped".into());
    }
    let keys = shared::keys(&ep);
    if keys.is_empty() {
        return Ok("skipped".into());
    }
    let tr_lang = shared::detect_zh_script_items(&items).unwrap_or(want_zh);
    let upload_lang = if t.language.eq_ignore_ascii_case("zh") || t.language == "auto" {
        shared::detect_zh_script_segments(&t.segments).unwrap_or(&t.language).to_string()
    } else {
        t.language.clone()
    };
    let meta = shared::UploadMeta {
        title: ep.title.clone(),
        show: ep.show_title.clone().unwrap_or_default(),
        duration: ep.duration.unwrap_or(0.0).max(t.segments.last().map(|s| s.end).unwrap_or(0.0)).max(1.0),
        source,
        model: asr_model,
        language: upload_lang,
        install,
        translation: Some((tr_lang.to_string(), items)),
        audio: audio_ref(ctx, episode_id),
    };
    shared::upload_with_tier(&keys, meta, &t.segments, engine, model, tier, prompt_version).await
}

#[cfg(feature = "desktop")]
pub async fn shared_guide(ctx: &CoreCtx, episode_id: &str, lang: Option<&str>) -> Result<Option<String>> {
    let ui_lang = preferred_ui_lang(ctx, lang);
    let ep = db::get_episode(&ctx.db.lock(), episode_id)?.ok_or_else(|| anyhow!("节目不存在"))?;
    let Some(text) = shared::lookup_guide(&shared::keys(&ep), &ui_lang).await else { return Ok(None) };
    if matches!(ui_lang.as_str(), "zh-CN" | "zh-TW") {
        if let Some(actual) = shared::detect_zh_script(&text) {
            if actual != ui_lang {
                return Ok(None);
            }
        }
    }
    let conn = ctx.db.lock();
    let _ = db::set_blob(&conn, episode_id, "summary", &text);
    let _ = db::set_blob(&conn, episode_id, "summary-from", "shared");
    let _ = db::set_blob(&conn, episode_id, "summary-lang", &ui_lang);
    Ok(Some(text))
}

#[cfg(feature = "desktop")]
pub async fn share_guide(ctx: &CoreCtx, episode_id: &str, text: &str, model: &str, lang: Option<&str>) -> Result<String> {
    let ui_lang = preferred_ui_lang(ctx, lang);
    let guide_lang = if matches!(ui_lang.as_str(), "zh-CN" | "zh-TW") {
        shared::detect_zh_script(text).unwrap_or(&ui_lang).to_string()
    } else {
        ui_lang
    };
    let (ep, on, install) = {
        let conn = ctx.db.lock();
        let ep = db::get_episode(&conn, episode_id)?.ok_or_else(|| anyhow!("节目不存在"))?;
        let on = db::get_setting(&conn, "app")
            .ok()
            .flatten()
            .and_then(|r| serde_json::from_str::<Value>(&r).ok())
            .and_then(|s| s["shareTranscripts"].as_bool())
            .unwrap_or(true);
        let _ = db::set_blob(&conn, episode_id, "summary-from", "");
        (ep, on, install_id(&conn))
    };
    let keys = shared::keys(&ep);
    if !on || keys.is_empty() {
        return Ok("skipped".into());
    }
    shared::upload_guide(&keys, &ep.title, ep.show_title.as_deref().unwrap_or(""), &guide_lang, model, text, install).await
}

#[cfg(feature = "desktop")]
pub async fn shared_article(ctx: &CoreCtx, episode_id: &str, lang: Option<&str>) -> Result<Option<String>> {
    let ui_lang = preferred_ui_lang(ctx, lang);
    let ep = db::get_episode(&ctx.db.lock(), episode_id)?.ok_or_else(|| anyhow!("节目不存在"))?;
    let Some(text) = shared::lookup_article(&shared::keys(&ep), &ui_lang).await else { return Ok(None) };
    if matches!(ui_lang.as_str(), "zh-CN" | "zh-TW") {
        if let Some(actual) = shared::detect_zh_script(&text) {
            if actual != ui_lang {
                return Ok(None);
            }
        }
    }
    let conn = ctx.db.lock();
    let _ = db::set_blob(&conn, episode_id, "article", &text);
    let _ = db::set_blob(&conn, episode_id, "article-from", "shared");
    let _ = db::set_blob(&conn, episode_id, "article-lang", &ui_lang);
    Ok(Some(text))
}

#[cfg(feature = "desktop")]
pub async fn share_article(ctx: &CoreCtx, episode_id: &str, text: &str, model: &str, lang: Option<&str>) -> Result<String> {
    let ui_lang = preferred_ui_lang(ctx, lang);
    let article_lang = if matches!(ui_lang.as_str(), "zh-CN" | "zh-TW") {
        shared::detect_zh_script(text).unwrap_or(&ui_lang).to_string()
    } else {
        ui_lang
    };
    let (ep, on, install) = {
        let conn = ctx.db.lock();
        let ep = db::get_episode(&conn, episode_id)?.ok_or_else(|| anyhow!("节目不存在"))?;
        let on = db::get_setting(&conn, "app")
            .ok()
            .flatten()
            .and_then(|r| serde_json::from_str::<Value>(&r).ok())
            .and_then(|s| s["shareTranscripts"].as_bool())
            .unwrap_or(true);
        let _ = db::set_blob(&conn, episode_id, "article-from", "");
        (ep, on, install_id(&conn))
    };
    let keys = shared::keys(&ep);
    if !on || keys.is_empty() {
        return Ok("skipped".into());
    }
    shared::upload_article(&keys, &ep.title, ep.show_title.as_deref().unwrap_or(""), &article_lang, model, text, install).await
}

#[cfg(feature = "desktop")]
pub async fn shared_chapters(ctx: &CoreCtx, episode_id: &str, lang: Option<&str>) -> Result<Option<String>> {
    let ui_lang = preferred_ui_lang(ctx, lang);
    let ep = db::get_episode(&ctx.db.lock(), episode_id)?.ok_or_else(|| anyhow!("节目不存在"))?;
    let Some(chapters) = shared::lookup_chapters(&shared::keys(&ep), &ui_lang).await else {
        return Ok(None);
    };
    if matches!(ui_lang.as_str(), "zh-CN" | "zh-TW") {
        let joined = chapters.iter().map(|c| c.title.as_str()).collect::<Vec<_>>().join(" ");
        if let Some(actual) = shared::detect_zh_script(&joined) {
            if actual != ui_lang {
                return Ok(None);
            }
        }
    }
    #[derive(serde::Serialize)]
    struct StoredChapter<'a> {
        start: f64,
        title: &'a str,
        source: &'static str,
    }
    let stored: Vec<StoredChapter<'_>> = chapters
        .iter()
        .map(|c| StoredChapter { start: c.start, title: &c.title, source: "ai" })
        .collect();
    let json = serde_json::to_string(&stored)?;
    let conn = ctx.db.lock();
    let _ = db::set_blob(&conn, episode_id, "ai-chapters", &json);
    let _ = db::set_blob(&conn, episode_id, "chapters-from", "shared");
    let _ = db::set_blob(&conn, episode_id, "chapters-lang", &ui_lang);
    Ok(Some(json))
}

#[cfg(feature = "desktop")]
pub async fn share_chapters(ctx: &CoreCtx, episode_id: &str, json: &str, model: &str, lang: Option<&str>) -> Result<String> {
    let chapters: Vec<shared::SharedChapter> = serde_json::from_str(json)?;
    if chapters.len() < 2 {
        return Ok("skipped".into());
    }
    let ui_lang = preferred_ui_lang(ctx, lang);
    let joined = chapters.iter().map(|c| c.title.as_str()).collect::<Vec<_>>().join(" ");
    let chapters_lang = if matches!(ui_lang.as_str(), "zh-CN" | "zh-TW") {
        shared::detect_zh_script(&joined).unwrap_or(&ui_lang).to_string()
    } else {
        ui_lang
    };
    let (ep, on, install) = {
        let conn = ctx.db.lock();
        let ep = db::get_episode(&conn, episode_id)?.ok_or_else(|| anyhow!("节目不存在"))?;
        let on = db::get_setting(&conn, "app")
            .ok()
            .flatten()
            .and_then(|r| serde_json::from_str::<Value>(&r).ok())
            .and_then(|s| s["shareTranscripts"].as_bool())
            .unwrap_or(true);
        let _ = db::set_blob(&conn, episode_id, "chapters-from", "");
        (ep, on, install_id(&conn))
    };
    let keys = shared::keys(&ep);
    if !on || keys.is_empty() {
        return Ok("skipped".into());
    }
    shared::upload_chapters(&keys, &ep.title, ep.show_title.as_deref().unwrap_or(""), &chapters_lang, model, &chapters, install).await
}

pub fn install_id(conn: &Connection) -> String {
    if let Ok(Some(id)) = db::get_setting(conn, "install") {
        return id;
    }
    let id = uuid::Uuid::new_v4().to_string();
    let _ = db::set_setting(conn, "install", &id);
    id
}

#[cfg(feature = "desktop")]
pub async fn download_model(ctx: &CoreCtx, id: &str, mirror_first: bool, sink: &dyn ProgressSink) -> Result<()> {
    let job = format!("model:{id}");
    let cancel = ctx.job(&job);
    let r = asr::download_model(&ctx.data, id, &cancel, mirror_first, |got, total| {
        sink.emit(ProgressEvent::ModelDownload {
            id: id.to_string(),
            received: got,
            total,
        });
    })
    .await;
    ctx.done_with(&job, &cancel);
    // A new Qwen3-ASR model brings the aligner along, in the background.
    if r.is_ok() {
        aligner_ensure(ctx);
    }
    r
}

// ---- forced aligner (wordalign.rs) ---------------------------------------------------------------------

/// The setting `asrAlign` (on unless turned off) and whether anything would use the aligner: a downloaded
/// Qwen3-ASR model, or DeepSeek recognition. Read from the stored settings, defaults filled in here.
#[cfg(feature = "desktop")]
fn aligner_wanted(ctx: &CoreCtx) -> (bool, bool, bool) {
    let s = get_settings(ctx).unwrap_or(Value::Null);
    let enabled = s["asrAlign"].as_bool().unwrap_or(true);
    let has_qwen3 = asr::resolve(&ctx.data, "qwen3-asr").is_some_and(|r| r.path.is_file());
    let needed = has_qwen3 || s["asrEngine"].as_str() == Some("deepseek");
    let mirror_first = s["mirrorFirst"].as_bool().unwrap_or(true);
    (enabled, needed, mirror_first)
}

/// The aligner for a transcription: only when it is switched on and the model and CrispASR are both there.
#[cfg(feature = "desktop")]
pub fn aligner_for(ctx: &CoreCtx) -> Option<wordalign::Aligner> {
    if !aligner_wanted(ctx).0 {
        return None;
    }
    Some(wordalign::Aligner { model: wordalign::installed(&ctx.data)?, bin: asr::find_crispasr(&ctx.data)?, work: ctx.data.join("work") })
}

#[cfg(feature = "desktop")]
pub fn aligner_status(ctx: &CoreCtx) -> wordalign::Status {
    let (enabled, needed, _) = aligner_wanted(ctx);
    wordalign::status(&ctx.data, enabled, needed)
}

/// Brings the download in line with the setting: starts it in the background when the aligner is on, would be
/// used and is missing; stops it when switched off. Never asks; returns at once. Call it after settings change.
#[cfg(feature = "desktop")]
pub fn aligner_ensure(ctx: &CoreCtx) -> wordalign::Status {
    let (enabled, needed, mirror_first) = aligner_wanted(ctx);
    if !enabled {
        wordalign::cancel_download();
    } else if needed {
        wordalign::start_download(ctx.data.clone(), mirror_first);
    }
    wordalign::status(&ctx.data, enabled, needed)
}

#[cfg(feature = "desktop")]
pub fn delete_model(ctx: &CoreCtx, id: &str) -> Result<()> {
    let r = asr::resolve(&ctx.data, id).ok_or_else(|| anyhow!("未知模型"))?;
    let _ = std::fs::remove_file(&r.path);
    Ok(())
}

#[cfg(feature = "desktop")]
pub async fn local_tts_install(ctx: &CoreCtx, id: &str, mirror_first: bool, sink: &dyn ProgressSink) -> Result<()> {
    let job = format!("local-tts:{id}");
    let cancel = ctx.job(&job);
    let r = local_tts::install(&ctx.data, id, cancel.clone(), mirror_first, |got, total| {
        sink.emit(ProgressEvent::LocalTtsDownload {
            id: id.to_string(),
            received: got,
            total,
        });
    })
    .await;
    ctx.done_with(&job, &cancel);
    r
}

pub async fn llm_chat(
    ctx: &CoreCtx,
    request_id: &str,
    provider: &llm::Provider,
    system: &str,
    messages: &[llm::Message],
    max_tokens: Option<u32>,
    json_mode: Option<bool>,
    quick: Option<bool>,
    sink: &dyn ProgressSink,
) -> Result<String> {
    llm_chat_with_thinking(ctx, request_id, provider, system, messages, max_tokens, json_mode, quick, None, sink).await
}

struct JobCleanup<'a> {
    ctx: &'a CoreCtx,
    id: String,
    cancel: Arc<AtomicBool>,
}

impl Drop for JobCleanup<'_> {
    fn drop(&mut self) {
        self.ctx.done_with(&self.id, &self.cancel);
    }
}

pub async fn llm_chat_with_thinking(
    ctx: &CoreCtx,
    request_id: &str,
    provider: &llm::Provider,
    system: &str,
    messages: &[llm::Message],
    max_tokens: Option<u32>,
    json_mode: Option<bool>,
    quick: Option<bool>,
    thinking_mode: Option<&str>,
    sink: &dyn ProgressSink,
) -> Result<String> {
    let cancel = ctx.job(request_id);
    let _job_cleanup = JobCleanup {
        ctx,
        id: request_id.to_string(),
        cancel: cancel.clone(),
    };
    let rid = request_id.to_string();
    let mode = match thinking_mode {
        Some(m) => m,
        None => {
            if quick.unwrap_or(false) { "off" } else { "auto" }
        }
    };
    if provider.protocol == "cli" {
        #[cfg(feature = "desktop")]
        {
            let kind = agents::Kind::parse(provider.id.trim_start_matches("cli-")).ok_or_else(|| anyhow!("未知的本机 AI"))?;
            let path = agents::path_of(kind)
                .ok_or_else(|| anyhow!("没有找到 {}，请在设置里点「重新检测」", agents::display(kind)))?;
            let user = flatten(messages);
            agents::complete_with_status(
                kind,
                &path,
                agents::Request {
                    system,
                    user: &user,
                    model: Some(provider.model.as_str()).filter(|m| !m.is_empty() && *m != "default"),
                    json: json_mode.unwrap_or(false),
                },
                cancel.clone(),
                |d| {
                    sink.emit(ProgressEvent::LlmDelta {
                        request_id: rid.clone(),
                        delta: d.to_string(),
                    });
                },
                |msg| {
                    sink.emit(ProgressEvent::Info {
                        stage: if msg.is_empty() { "running".into() } else { "queued".into() },
                        message: msg.to_string(),
                        progress: None,
                    });
                },
            )
            .await
        }
        #[cfg(not(feature = "desktop"))]
        {
            let _ = flatten(messages);
            Err(anyhow!("手机端不支持本机 CLI 模型，请在设置里选一个在线模型"))
        }
    } else {
        llm::chat_with_thinking(
            provider,
            system,
            messages,
            max_tokens.unwrap_or(8000),
            json_mode.unwrap_or(false),
            mode,
            &cancel,
            |d| {
                sink.emit(ProgressEvent::LlmDelta {
                    request_id: rid.clone(),
                    delta: d.to_string(),
                });
            },
        )
        .await
    }
}

fn flatten(messages: &[llm::Message]) -> String {
    if messages.len() == 1 {
        return messages[0].content.clone();
    }
    let mut out = String::from("以下是到目前为止的对话，请回答最后一个问题。\n\n"); // i18n-ignore (sent to the model)
    for m in messages {
        out.push_str(if m.role == "assistant" { "【助手】\n" } else { "【用户】\n" }); // i18n-ignore
        out.push_str(&m.content);
        out.push_str("\n\n");
    }
    out
}

pub async fn translate_texts(ctx: &CoreCtx, texts: &[String], target: Option<&str>) -> Result<Vec<String>> {
    let tl = target.unwrap_or("zh-CN");
    let keys: Vec<String> = texts.iter().map(|t| short_hash(&format!("{tl}|{t}"), 24)).collect();
    let mut out: Vec<Option<String>> = {
        let conn = ctx.db.lock();
        keys.iter().map(|k| db::tr_get(&conn, k).ok().flatten()).collect()
    };
    let missing: Vec<usize> = (0..texts.len()).filter(|&i| out[i].is_none() && !texts[i].trim().is_empty()).collect();
    if !missing.is_empty() {
        let lines: Vec<String> = missing.iter().map(|&i| texts[i].clone()).collect();
        let done = translate::translate_lines(&lines, tl).await?;
        let conn = ctx.db.lock();
        let tx = conn.unchecked_transaction()?;
        for (j, &i) in missing.iter().enumerate() {
            if let Some(t) = done.get(j) {
                let _ = db::tr_put(&tx, &keys[i], t);
                out[i] = Some(t.clone());
            }
        }
        tx.commit()?;
    }
    Ok(out.into_iter().map(Option::unwrap_or_default).collect())
}

pub fn export_opml_xml(ctx: &CoreCtx) -> Result<String> {
    let shows = db::list_shows(&ctx.db.lock())?;
    let list: Vec<(String, String)> = shows
        .into_iter()
        .filter(|s| s.feed_url.starts_with("http"))
        .map(|s| (s.title, s.feed_url))
        .collect();
    Ok(import::opml(&list))
}

pub fn export_opml(ctx: &CoreCtx, output_path: Option<&Path>) -> Result<String> {
    let xml = export_opml_xml(ctx)?;
    let path = match output_path {
        Some(p) => PathBuf::from(p),
        None => {
            let dir = dirs::download_dir().or_else(dirs::home_dir).ok_or_else(|| anyhow!("找不到下载文件夹"))?;
            dir.join(format!("SubCast-{}.opml", chrono::Local::now().format("%Y%m%d")))
        }
    };
    if let Some(parent) = path.parent().filter(|p| !p.as_os_str().is_empty()) {
        std::fs::create_dir_all(parent)?;
    }
    std::fs::write(&path, xml)?;
    Ok(path.to_string_lossy().into())
}

pub fn get_settings(ctx: &CoreCtx) -> Result<Value> {
    let raw = db::get_setting(&ctx.db.lock(), "app")?;
    Ok(raw.and_then(|r| serde_json::from_str(&r).ok()).unwrap_or(Value::Null))
}

pub fn set_settings(ctx: &CoreCtx, settings: &Value) -> Result<()> {
    apply_runtime_settings(settings);
    db::set_setting(&ctx.db.lock(), "app", &settings.to_string())
}

pub async fn refresh_config_with<F>(ctx: &CoreCtx, pubkey: &str, verify: F) -> Result<Value>
where
    F: FnOnce(&str, &[u8], &str) -> Result<()>,
{
    let body = net::client().get(REMOTE_CONFIG_URL).send().await?.error_for_status()?.bytes().await?;
    let sig = net::get_text(&format!("{REMOTE_CONFIG_URL}.sig")).await?;
    verify(pubkey, &body, &sig)?;
    let v: Value = serde_json::from_slice(&body)?;
    apply_remote_config(&v);
    db::set_setting(&ctx.db.lock(), "remote-config", &v.to_string())?;
    Ok(v)
}

pub fn favorites_list(ctx: &CoreCtx) -> Result<Vec<Favorite>> {
    let raw = db::get_blob(&ctx.db.lock(), "_app", "favorites")?;
    Ok(raw.and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_default())
}

pub fn favorites_add(ctx: &CoreCtx, episode_id: &str) -> Result<Vec<Favorite>> {
    let mut conn = ctx.db.lock();
    let mut out = Vec::new();
    db::update_blob(&mut conn, "_app", "favorites", |cur| {
        let mut favs: Vec<Favorite> = cur.and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_default();
        if !favs.iter().any(|f| f.id == episode_id) {
            favs.insert(0, Favorite { id: episode_id.to_string(), at: now_ms() });
        }
        out = favs.clone();
        Ok(serde_json::to_string(&favs)?)
    })?;
    Ok(out)
}

pub fn favorites_remove(ctx: &CoreCtx, episode_id: &str) -> Result<Vec<Favorite>> {
    let mut conn = ctx.db.lock();
    let mut out = Vec::new();
    db::update_blob(&mut conn, "_app", "favorites", |cur| {
        let mut favs: Vec<Favorite> = cur.and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_default();
        favs.retain(|f| f.id != episode_id);
        out = favs.clone();
        Ok(serde_json::to_string(&favs)?)
    })?;
    Ok(out)
}

#[derive(Clone, Debug)]
#[cfg(feature = "desktop")]
pub struct ClipVideoOptions {
    pub episode_id: String,
    pub job_id: String,
    pub ranges: Vec<(f64, f64)>,
    pub preset: Option<String>,
    pub aspect: Option<String>,
    pub fit: Option<String>,
    pub card_crop: Option<String>,
    pub card_bg: Option<String>,
    pub subs_content: crate::subexport::SubContent,
    pub subs_below: Option<bool>,
    pub speed: Option<f64>,
    pub remove_pauses: Option<bool>,
    pub loudness: Option<bool>,
    pub cover_mode: Option<String>,
    pub cover_template: Option<String>,
    pub hook_title: Option<String>,
    pub sub_title: Option<String>,
    pub accent: Option<String>,
    pub crop_x: Option<f64>,
    pub embed_thumbnail: bool,
    pub save_cover_sidecar: bool,
    pub save_landscape_cover: bool,
    pub output_path: Option<String>,
    pub output_dir: Option<String>,
    pub show_brand: bool,
}

#[cfg(feature = "desktop")]
impl Default for ClipVideoOptions {
    fn default() -> Self {
        Self {
            episode_id: String::new(),
            job_id: "cli-clip".into(),
            ranges: Vec::new(),
            preset: Some("vertical".into()),
            aspect: None,
            fit: None,
            card_crop: None,
            card_bg: None,
            subs_content: crate::subexport::SubContent::Bilingual,
            subs_below: None,
            speed: None,
            remove_pauses: None,
            loudness: None,
            cover_mode: None,
            cover_template: None,
            hook_title: None,
            sub_title: None,
            accent: None,
            crop_x: None,
            embed_thumbnail: true,
            save_cover_sidecar: false,
            save_landscape_cover: false,
            output_path: None,
            output_dir: None,
            show_brand: true,
        }
    }
}

#[cfg(feature = "desktop")]
pub async fn clip_video_full(
    ctx: &CoreCtx,
    opts: ClipVideoOptions,
    sink: &dyn ProgressSink,
) -> Result<videoclip::RenderResult> {
    use base64::{engine::general_purpose::STANDARD as B64, Engine as _};

    if opts.ranges.is_empty() {
        anyhow::bail!("请至少指定一个时间范围"); // i18n-ignore
    }
    let ep = db::get_episode(&ctx.db.lock(), &opts.episode_id)?
        .ok_or_else(|| anyhow!("节目不存在"))?;
    let show = db::get_show(&ctx.db.lock(), &ep.show_id)?;
    let video_id = ep
        .video_id
        .clone()
        .filter(|v| !v.is_empty())
        .ok_or_else(|| anyhow!("这一集没有 YouTube 视频，无法剪辑视频"))?; // i18n-ignore

    let (start, end) = (opts.ranges[0].0, opts.ranges[0].1);
    let mut prepared = video_clip_prepare(
        ctx,
        &opts.job_id,
        &video_id,
        start,
        end,
        (opts.ranges.len() > 1).then(|| opts.ranges.clone()),
        None,
        sink,
    )
    .await?;
    if prepared.frames.is_empty() || prepared.silences.is_empty() || prepared.subject_track.is_empty() {
        if let Ok(a) = videoclip::analyze_prepared(&ctx.data, Path::new(&prepared.path), prepared.lead, prepared.duration).await {
            prepared.has_burned_subtitles = a.has_burned_subtitles;
            if prepared.frames.is_empty() {
                prepared.frames = a.frames;
                prepared.best_frame = a.best_frame;
            }
            if prepared.silences.is_empty() {
                prepared.silences = a.silences;
            }
            if prepared.subject_track.is_empty() {
                prepared.subject_track = a.subject_track;
            }
        }
    }

    let preset = opts
        .preset
        .as_deref()
        .and_then(crate::highlights::preset_by_id);
    let aspect = opts
        .aspect
        .as_deref()
        .and_then(crate::highlights::ClipAspect::parse)
        .or_else(|| preset.map(|p| p.aspect))
        .unwrap_or(crate::highlights::ClipAspect::V9x16);
    let fit = opts
        .fit
        .as_deref()
        .and_then(crate::highlights::ClipFit::parse)
        .or_else(|| preset.map(|p| p.fit))
        .unwrap_or(crate::highlights::ClipFit::Card);
    let card_crop = opts
        .card_crop
        .as_deref()
        .and_then(crate::highlights::CardCrop::parse)
        .or_else(|| preset.map(|p| p.card_crop))
        .unwrap_or(crate::highlights::CardCrop::C4x3);

    let subs_below = opts.subs_below.unwrap_or(fit == crate::highlights::ClipFit::Card);
    let card_bg = opts.card_bg.as_deref().unwrap_or("dark");
    let accent = opts.accent.as_deref().unwrap_or("#ffd23f");
    let speed = opts.speed.unwrap_or(1.0).clamp(0.5, 2.0);
    let remove_pauses = opts
        .remove_pauses
        .or_else(|| preset.map(|p| p.remove_pauses))
        .unwrap_or(false);
    let loudness = opts.loudness.unwrap_or(true);
    let cover_mode = opts
        .cover_mode
        .as_deref()
        .or_else(|| preset.map(|p| p.cover_mode))
        .unwrap_or("flash");

    let geom = crate::highlights::clip_geometry(
        aspect,
        fit,
        prepared.width,
        prepared.height,
        card_crop,
        subs_below,
    );

    // Standalone episodes sit in the internal "single" show, whose stored name (单独打开) is not a show name;
    // a previewed show has no row but its name comes with the episode.
    let show_name = match show.as_ref() {
        Some(s) if s.kind == "single" => String::new(),
        Some(s) => s.title.clone(),
        None => ep.show_title.clone().unwrap_or_default(),
    };
    let clip_title = opts
        .hook_title
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or(&ep.title)
        .to_string();

    let (transcript_segs, zh) = {
        // The lock is let go first: load_episode_zh takes it again (holding it here hung every CLI clip).
        let tr = db::get_transcript(&ctx.db.lock(), &ep.id)?
            .map(|t| t.segments)
            .unwrap_or_default();
        (tr, crate::ai::load_episode_zh(ctx, &ep.id))
    };

    let max_cjk = if geom.vertical { 16 } else { 24 };
    let mut raw_cues: Vec<crate::subexport::Cue> = Vec::new();
    if !transcript_segs.is_empty() {
        let mut offset = 0.0;
        for &(rs, re) in &opts.ranges {
            let (si, ei) = crate::highlights::range_from_clock(&transcript_segs, rs, Some(re));
            let mut part = crate::highlights::build_clip_cues(
                &transcript_segs,
                zh.as_deref(),
                si,
                ei,
                rs,
                re,
                opts.subs_content,
                max_cjk,
            );
            for c in &mut part {
                c.start += offset;
                c.end += offset;
            }
            raw_cues.extend(part);
            offset += (re - rs).max(0.0);
        }
    }

    let (keep_ranges, cuts) = if remove_pauses && !prepared.silences.is_empty() {
        let pc = crate::highlights::pause_cuts(&prepared.silences, prepared.duration);
        (pc.keep, pc.cuts)
    } else {
        (Vec::new(), Vec::new())
    };

    for c in &mut raw_cues {
        if !cuts.is_empty() {
            c.start = crate::highlights::to_kept_time(c.start, &cuts);
            c.end = crate::highlights::to_kept_time(c.end, &cuts);
        }
        c.start /= speed;
        c.end = (c.end / speed).max(c.start + 0.08);
    }

    let overlay_bytes = crate::render::render_static_overlay_png(&crate::render::StaticOverlayOpts {
        geom,
        show_name: show_name.clone(),
        title: clip_title.clone(),
        card_bg: card_bg.to_string(),
        accent: accent.to_string(),
        show_brand: opts.show_brand,
        brand_text: "SubCast".into(),
    })?;
    let cue_overlays = crate::render::render_cue_overlays(
        &geom,
        &raw_cues,
        subs_below,
        card_bg,
        accent,
    )?;

    let backdrop = prepared.frames.get(prepared.best_frame).cloned();
    let cover_png = if cover_mode != "none" || opts.embed_thumbnail || opts.save_cover_sidecar {
        let bytes = crate::render::render_cover_png(&crate::render::CoverOpts {
            template: opts
                .cover_template
                .clone()
                .unwrap_or_else(|| "impact".into()),
            width: geom.w,
            height: geom.h,
            hook_title: clip_title.clone(),
            sub_title: opts.sub_title.clone().unwrap_or_default(),
            kicker: show_name.clone(),
            show_name: show_name.clone(),
            brand: "SubCast".into(),
            duration_sec: prepared.duration / speed,
            accent: accent.to_string(),
            backdrop_path: backdrop.clone(),
            crop_bottom: if prepared.has_burned_subtitles { 0.14 } else { 0.0 },
            ..Default::default()
        })?;
        Some(B64.encode(bytes))
    } else {
        None
    };

    let landscape_cover_png = if opts.save_landscape_cover {
        let bytes = crate::render::render_cover_png(&crate::render::CoverOpts {
            template: opts
                .cover_template
                .clone()
                .unwrap_or_else(|| "impact".into()),
            width: 1920,
            height: 1080,
            hook_title: clip_title.clone(),
            sub_title: opts.sub_title.clone().unwrap_or_default(),
            kicker: show_name.clone(),
            show_name: show_name.clone(),
            brand: "SubCast".into(),
            duration_sec: prepared.duration / speed,
            accent: accent.to_string(),
            backdrop_path: backdrop,
            crop_bottom: if prepared.has_burned_subtitles { 0.14 } else { 0.0 },
            ..Default::default()
        })?;
        Some(B64.encode(bytes))
    } else {
        None
    };

    let crop_x = opts
        .crop_x
        .or_else(|| prepared.subject_track.first().map(|p| p.1))
        .unwrap_or(0.5);
    let pan = if opts.crop_x.is_some() {
        Vec::new()
    } else {
        prepared.subject_track
    };

    let layout = if geom.fit == crate::highlights::ClipFit::Fill {
        if geom.vertical { "portrait_fill" } else { "landscape" }
    } else {
        "portrait_card"
    };

    let frame = videoclip::Frame {
        w: geom.w,
        h: geom.h,
        fit: match geom.fit {
            crate::highlights::ClipFit::Card => "card".into(),
            crate::highlights::ClipFit::Fill => "fill".into(),
        },
        vx: geom.video.x,
        vy: geom.video.y,
        vw: geom.video.w,
        vh: geom.video.h,
        crop_box: geom.crop_box,
    };

    let default_name = crate::subexport::safe_filename(&clip_title, "mp4");
    let req = videoclip::RenderRequest {
        frame: Some(frame),
        lead: prepared.lead,
        speed,
        output_dir: opts.output_dir,
        raw_path: prepared.path,
        output_path: opts.output_path,
        default_name,
        layout: layout.into(),
        card_bg: card_bg.to_string(),
        crop_x,
        duration: prepared.duration,
        static_overlay_png: Some(B64.encode(overlay_bytes)),
        cues: cue_overlays,
        cover_png,
        cover_mode: cover_mode.to_string(),
        embed_thumbnail: opts.embed_thumbnail,
        save_cover_sidecar: opts.save_cover_sidecar,
        landscape_cover_png,
        keep_ranges,
        loudness,
        pan,
    };

    video_clip_render(ctx, &opts.job_id, req, sink).await
}

// ---- cross-podcast library search ------------------------------------------------------------------

fn snippet_around(text: &str, tokens: &[String], max_chars: usize) -> String {
    let cleaned: String = text.split_whitespace().collect::<Vec<_>>().join(" ");
    let chars: Vec<char> = cleaned.chars().collect();
    if chars.len() <= max_chars {
        return cleaned;
    }
    let lower: String = chars.iter().collect::<String>().to_lowercase();
    let at = tokens
        .iter()
        .filter_map(|t| lower.find(t.as_str()))
        .min()
        .map(|b| lower[..b].chars().count())
        .unwrap_or(0);
    let from = at.saturating_sub(max_chars / 3);
    let to = (from + max_chars).min(chars.len());
    format!(
        "{}{}{}",
        if from > 0 { "…" } else { "" },
        chars[from..to].iter().collect::<String>(),
        if to < chars.len() { "…" } else { "" }
    )
}

fn extract_library_tokens(query: &str) -> Vec<String> {
    // i18n-ignore-start
    const STOP: &[&str] = &[
        "什么", "怎么", "怎样", "为什么", "哪些", "哪个", "关于", "是否", "如何", "我们", "他们",
        "这个", "那个", "最近", "里面", "其中", "以及", "还是", "或者", "没有", "可以",
    ];
    // i18n-ignore-end
    let mut tokens: Vec<String> = Vec::new();
    let mut ascii = String::new();
    let mut cjk = String::new();
    let flush_ascii = |buf: &mut String, out: &mut Vec<String>| {
        if buf.len() >= 2 {
            let s = buf.to_lowercase();
            if !out.contains(&s) {
                out.push(s);
            }
        }
        buf.clear();
    };
    let flush_cjk = |buf: &mut String, out: &mut Vec<String>| {
        let chs: Vec<char> = buf.chars().collect();
        if chs.len() >= 2 {
            if chs.len() <= 6 {
                let s: String = chs.iter().collect();
                if !STOP.contains(&s.as_str()) && !out.contains(&s) {
                    out.push(s);
                }
            } else {
                for w in chs.windows(2) {
                    let s: String = w.iter().collect();
                    if !STOP.contains(&s.as_str()) && !out.contains(&s) {
                        out.push(s);
                    }
                }
            }
        }
        buf.clear();
    };
    for ch in query.chars() {
        if ch.is_ascii_alphanumeric() {
            flush_cjk(&mut cjk, &mut tokens);
            ascii.push(ch);
        } else if ('\u{4e00}'..='\u{9fff}').contains(&ch) {
            flush_ascii(&mut ascii, &mut tokens);
            cjk.push(ch);
        } else {
            flush_ascii(&mut ascii, &mut tokens);
            flush_cjk(&mut cjk, &mut tokens);
        }
    }
    flush_ascii(&mut ascii, &mut tokens);
    flush_cjk(&mut cjk, &mut tokens);
    tokens
}

fn token_score(text: &str, tokens: &[String]) -> f64 {
    if tokens.is_empty() {
        return 1.0;
    }
    let lower = text.to_lowercase();
    let hits = tokens.iter().filter(|t| lower.contains(t.as_str())).count();
    if hits == 0 {
        return 0.0;
    }
    hits as f64 / tokens.len() as f64
}

pub fn library_stats(conn: &Connection) -> Result<LibraryStats> {
    use std::collections::{HashMap, HashSet};
    let shows: HashMap<String, String> = db::list_shows(conn)?.into_iter().map(|s| (s.id, s.title)).collect();
    let mut stmt = conn.prepare(
        "SELECT DISTINCT episode_id FROM transcripts
         UNION
         SELECT DISTINCT episode_id FROM blobs WHERE kind IN ('summary','deep-read','article','ai-quotes','official-doc')",
    )?;
    let mut ids: HashSet<String> = stmt
        .query_map([], |r| r.get::<_, String>(0))?
        .filter_map(|r| r.ok())
        .collect();
    if let Some(raw_notes) = db::get_blob(conn, "_app", "notes")? {
        if let Ok(notes) = serde_json::from_str::<Vec<Value>>(&raw_notes) {
            for n in notes {
                if let Some(ep_id) = n["episodeId"].as_str() {
                    ids.insert(ep_id.to_string());
                }
            }
        }
    }
    let eps = db::list_episodes(conn, None, 2000)?;
    let singles = db::list_episodes(conn, Some("single"), 500).unwrap_or_default();
    let mut show_counts: HashMap<String, (String, usize)> = HashMap::new();
    let mut indexed_episodes = 0usize;
    let mut seen_ep = HashSet::new();
    for ep in eps.into_iter().chain(singles) {
        if !seen_ep.insert(ep.id.clone()) || !ids.contains(&ep.id) {
            continue;
        }
        indexed_episodes += 1;
        let title = shows
            .get(&ep.show_id)
            .cloned()
            .or_else(|| ep.show_title.clone())
            .unwrap_or_default();
        if ep.show_id == "single" || title.is_empty() {
            continue;
        }
        let entry = show_counts.entry(ep.show_id).or_insert((title, 0));
        entry.1 += 1;
    }
    let mut list: Vec<IndexedShow> = show_counts
        .into_iter()
        .map(|(id, (title, count))| IndexedShow { id, title, count })
        .collect();
    list.sort_by(|a, b| b.count.cmp(&a.count).then_with(|| a.title.cmp(&b.title)));
    Ok(LibraryStats {
        indexed_episodes,
        indexed_shows: list.len(),
        shows: list,
    })
}

pub fn search_library(
    conn: &Connection,
    query: &str,
    limit: usize,
    show_ids: Option<&[String]>,
    since_ms: Option<i64>,
    mode: Option<&str>,
    extra_terms: Option<&[String]>,
) -> Result<Vec<LibraryHit>> {
    use std::collections::{HashMap, HashSet};
    let mut tokens = extract_library_tokens(query);
    if let Some(extra) = extra_terms {
        for raw in extra {
            for t in extract_library_tokens(raw) {
                if !tokens.contains(&t) {
                    tokens.push(t);
                }
            }
        }
    }
    let highlights_only = mode == Some("highlights");
    let force_overview = mode == Some("overview");
    let search_tokens: Vec<String> = if force_overview { Vec::new() } else { tokens };
    static TAGS: once_cell::sync::Lazy<regex::Regex> =
        once_cell::sync::Lazy::new(|| regex::Regex::new(r"<[^>]+>").unwrap());
    let tags = &*TAGS;
    let shows: HashMap<String, String> = db::list_shows(conn)?.into_iter().map(|s| (s.id, s.title)).collect();
    let show_filter: Option<HashSet<&str>> = show_ids
        .filter(|s| !s.is_empty())
        .map(|s| s.iter().map(|x| x.as_str()).collect());
    let all_eps = db::list_episodes(conn, None, 2000)?;
    let singles = if show_filter.is_none() {
        db::list_episodes(conn, Some("single"), 500).unwrap_or_default()
    } else {
        Vec::new()
    };
    let mut seen_ep = HashSet::new();
    let eps: Vec<Episode> = all_eps
        .into_iter()
        .chain(singles)
        .filter(|ep| seen_ep.insert(ep.id.clone()))
        .filter(|ep| {
            if let Some(ref f) = show_filter {
                if !f.contains(ep.show_id.as_str()) {
                    return false;
                }
            }
            if let Some(cutoff) = since_ms {
                if ep.published.unwrap_or(0) < cutoff {
                    return false;
                }
            }
            true
        })
        .collect();
    let ep_map: HashMap<String, Episode> = eps.iter().map(|e| (e.id.clone(), e.clone())).collect();
    let mut hits: Vec<LibraryHit> = Vec::new();

    if let Some(raw_notes) = db::get_blob(conn, "_app", "notes")? {
        if let Ok(notes) = serde_json::from_str::<Vec<Value>>(&raw_notes) {
            for n in notes {
                let Some(ep_id) = n["episodeId"].as_str() else { continue };
                let Some(ep) = ep_map.get(ep_id) else { continue };
                let parts = [
                    n["summary"].as_str().unwrap_or(""),
                    n["zh"].as_str().unwrap_or(""),
                    n["orig"].as_str().unwrap_or(""),
                ];
                let joined = parts.iter().filter(|s| !s.is_empty()).copied().collect::<Vec<_>>().join("\n");
                if joined.is_empty() {
                    continue;
                }
                let s = token_score(&joined, &search_tokens);
                if s > 0.0 {
                    hits.push(LibraryHit {
                        episode: ep.clone(),
                        show_title: shows.get(&ep.show_id).cloned().or_else(|| ep.show_title.clone()).unwrap_or_default(),
                        source: "note",
                        time: n["time"].as_f64(),
                        snippet: snippet_around(&joined, &search_tokens, 320),
                        score: s * 1.35 + 0.05,
                    });
                }
            }
        }
    }

    for ep in &eps {
        let show_title = shows.get(&ep.show_id).cloned().or_else(|| ep.show_title.clone()).unwrap_or_default();
        if let Some(raw_quotes) = db::get_blob(conn, &ep.id, "ai-quotes")? {
            if let Ok(quotes) = serde_json::from_str::<Vec<Value>>(&raw_quotes) {
                let mut best_q: Option<(f64, Value, String)> = None;
                for q in quotes {
                    let parts = [
                        q["speaker"].as_str().unwrap_or(""),
                        q["zh"].as_str().unwrap_or(""),
                        q["orig"].as_str().unwrap_or(""),
                        q["note"].as_str().unwrap_or(""),
                    ];
                    let joined = parts.iter().filter(|s| !s.is_empty()).copied().collect::<Vec<_>>().join(" · ");
                    if joined.is_empty() {
                        continue;
                    }
                    let s = token_score(&joined, &search_tokens);
                    if s > 0.0 && best_q.as_ref().is_none_or(|(b, _, _)| s > *b) {
                        best_q = Some((s, q, joined));
                    }
                }
                if let Some((s, q, joined)) = best_q {
                    hits.push(LibraryHit {
                        episode: ep.clone(),
                        show_title: show_title.clone(),
                        source: "quote",
                        time: q["start"].as_f64(),
                        snippet: snippet_around(&joined, &search_tokens, 320),
                        score: s * 1.32,
                    });
                }
            }
        }
        for (blob_kind, label, weight) in [
            ("summary", "summary", 1.2),
            ("deep-read", "deep", 1.1),
            ("article", "deep", 1.15),
            ("official-doc", "transcript", 1.22),
        ] {
            if let Some(raw) = db::get_blob(conn, &ep.id, blob_kind)? {
                let plain = tags.replace_all(&raw, " ").to_string();
                let s = token_score(&plain, &search_tokens);
                if s > 0.0 {
                    hits.push(LibraryHit {
                        episode: ep.clone(),
                        show_title: show_title.clone(),
                        source: label,
                        time: None,
                        snippet: snippet_around(&plain, &search_tokens, 340),
                        score: s * weight,
                    });
                }
            }
        }
        if !highlights_only && ep.has_transcript && !search_tokens.is_empty() {
            if let Ok(Some(tr)) = db::get_transcript(conn, &ep.id) {
                let zh: Vec<Option<String>> = db::get_blob(conn, &ep.id, "zh")?
                    .and_then(|s| serde_json::from_str(&s).ok())
                    .unwrap_or_default();
                let mut best: Option<(f64, usize)> = None;
                for (i, seg) in tr.segments.iter().enumerate() {
                    let combined = match zh.get(i).and_then(|z| z.as_deref()) {
                        Some(z) if !z.is_empty() => format!("{} {}", seg.text, z),
                        _ => seg.text.clone(),
                    };
                    let sc = token_score(&combined, &search_tokens);
                    if sc > 0.0 && best.is_none_or(|(b, _)| sc > b) {
                        best = Some((sc, i));
                    }
                }
                if let Some((sc, idx)) = best {
                    let from = idx.saturating_sub(1);
                    let to = (idx + 3).min(tr.segments.len());
                    let passage = tr.segments[from..to]
                        .iter()
                        .enumerate()
                        .map(|(off, seg)| {
                            let gi = from + off;
                            match zh.get(gi).and_then(|z| z.as_deref()) {
                                Some(z) if !z.is_empty() => format!("{z} ({})", seg.text.trim()),
                                _ => seg.text.trim().to_string(),
                            }
                        })
                        .collect::<Vec<_>>()
                        .join(" ");
                    hits.push(LibraryHit {
                        episode: ep.clone(),
                        show_title: show_title.clone(),
                        source: "transcript",
                        time: Some(tr.segments[idx].start),
                        snippet: snippet_around(&passage, &search_tokens, 340),
                        score: sc * 1.15,
                    });
                }
            }
        }
        if search_tokens.is_empty() && hits.len() >= limit * 2 {
            break;
        }
    }

    if hits.len() < 3 && !force_overview {
        let mut seen: HashSet<(String, &'static str)> = hits.iter().map(|h| (h.episode.id.clone(), h.source)).collect();
        for ep in eps.iter().take(30) {
            if hits.len() >= limit {
                break;
            }
            let show_title = shows.get(&ep.show_id).cloned().or_else(|| ep.show_title.clone()).unwrap_or_default();
            for (blob_kind, label, score) in [("summary", "summary", 0.5), ("deep-read", "deep", 0.45), ("article", "deep", 0.45)] {
                if seen.contains(&(ep.id.clone(), label)) {
                    continue;
                }
                if let Some(raw) = db::get_blob(conn, &ep.id, blob_kind)? {
                    let plain = tags.replace_all(&raw, " ").to_string();
                    if plain.trim().is_empty() {
                        continue;
                    }
                    seen.insert((ep.id.clone(), label));
                    hits.push(LibraryHit {
                        episode: ep.clone(),
                        show_title: show_title.clone(),
                        source: label,
                        time: None,
                        snippet: snippet_around(&plain, &[], 320),
                        score,
                    });
                    break;
                }
            }
        }
    }

    hits.sort_by(|a, b| {
        b.score
            .partial_cmp(&a.score)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| b.episode.published.unwrap_or(0).cmp(&a.episode.published.unwrap_or(0)))
    });
    let mut per_ep: HashMap<String, usize> = HashMap::new();
    let mut out = Vec::new();
    for h in hits {
        let count = per_ep.entry(h.episode.id.clone()).or_insert(0);
        if *count >= 2 {
            continue;
        }
        *count += 1;
        out.push(h);
        if out.len() >= limit {
            break;
        }
    }
    Ok(out)
}

#[cfg(test)]
mod library_search_tests {
    use super::*;

    #[test]
    fn search_library_finds_cross_show_passages() {
        let mut conn = db::open(Path::new(":memory:")).unwrap();
        let s1 = Show { id: "s1".into(), kind: "podcast".into(), title: "Lex Fridman".into(), feed_url: "https://x/1".into(), ..Default::default() };
        let s2 = Show { id: "s2".into(), kind: "podcast".into(), title: "Next Token".into(), feed_url: "https://x/2".into(), ..Default::default() };
        db::upsert_show(&conn, &s1).unwrap();
        db::upsert_show(&conn, &s2).unwrap();
        let e1 = Episode { id: "e1".into(), show_id: "s1".into(), guid: "g1".into(), title: "Scaling Laws".into(), ..Default::default() };
        let e2 = Episode { id: "e2".into(), show_id: "s2".into(), guid: "g2".into(), title: "Agent Economics".into(), ..Default::default() };
        db::upsert_episodes(&mut conn, &[e1, e2]).unwrap();
        db::save_transcript(&conn, &Transcript {
            episode_id: "e1".into(),
            source: "youtube".into(),
            language: "en".into(),
            segments: vec![Segment { speaker: None, start: 120.0, end: 130.0, text: "Inference cost is dropping by 10x every year".into(), words: None }],
        }).unwrap();
        db::set_blob(&conn, "e2", "summary", "本期重点拆解了 Agent 产品的推理成本与毛利率变化。").unwrap();
        db::set_blob(&conn, "_app", "notes", r#"[{"id":"n1","episodeId":"e2","time":42,"summary":"推理成本决定商业模式","zh":"推理成本下降后 Agent 才能真正跑通","orig":""}]"#).unwrap();

        let stats = library_stats(&conn).unwrap();
        assert_eq!(stats.indexed_episodes, 2);
        assert_eq!(stats.indexed_shows, 2);

        let hits = search_library(&conn, "推理成本", 10, None, None, None, Some(&["inference".into(), "cost".into()])).unwrap();
        assert!(hits.len() >= 2, "expected hits across shows: {}", hits.len());
        assert!(hits.iter().any(|h| h.episode.id == "e1"));
        assert!(hits.iter().any(|h| h.episode.id == "e2"));
    }

    #[tokio::test]
    #[ignore]
    async fn youtube_audio_stream_plays_through_loopback_proxy() {
        let vid = std::env::var("YT_AUDIO_VIDEO").unwrap_or_else(|_| "fdZFcKp4fpA".into());
        let data = dirs::data_dir().unwrap().join("ai.qiaomu.subcast");
        let ctx = CoreCtx::open(Some(data)).unwrap();
        let url = youtube_audio_stream(&ctx, &vid, false).await.unwrap();
        println!("loopback url: {}", &url[..url.len().min(120)]);
        assert!(url.starts_with("http://127.0.0.1:"));
        let c = reqwest::Client::builder().no_proxy().build().unwrap();
        let r0 = c.get(&url).header("Range", "bytes=0-1").send().await.unwrap();
        println!("bytes=0-1 -> {} ct={:?} cr={:?}", r0.status(), r0.headers().get("content-type"), r0.headers().get("content-range"));
        assert_eq!(r0.status().as_u16(), 206);
        let r1 = c.get(&url).header("Range", "bytes=0-").send().await.unwrap();
        println!("bytes=0- -> {} ct={:?} cl={:?} cr={:?}", r1.status(), r1.headers().get("content-type"), r1.headers().get("content-length"), r1.headers().get("content-range"));
        assert_eq!(r1.status().as_u16(), 206);
        let r2 = c.get(&url).header("Range", "bytes=20000000-20001023").send().await.unwrap();
        println!("bytes=20M -> {} cl={:?} cr={:?}", r2.status(), r2.headers().get("content-length"), r2.headers().get("content-range"));
        assert_eq!(r2.status().as_u16(), 206);
        assert_eq!(r2.bytes().await.unwrap().len(), 1024);
    }
}
