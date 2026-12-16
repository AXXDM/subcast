//! YouTube captions without the viewer's cookies: ask InnerTube's player endpoint as a mobile client
//! (the same route as youtube-transcript-api and yt-dlp, ported from qiaomu-clipper), then fetch the chosen track.
use crate::model::Segment;
use crate::net;
use crate::transcript;
use anyhow::{anyhow, Result};
use futures_util::StreamExt;
use regex::Regex;
use serde_json::{json, Value};

/// Overrides from the remote config (`youtubeClients`), so a YouTube change can be answered without a release.
static REMOTE_CLIENTS: parking_lot::RwLock<Vec<(String, String, Option<u32>)>> = parking_lot::RwLock::new(Vec::new());

/// `[{"name": "ANDROID", "version": "20.10.38", "sdk": 34}, …]`; ignored when empty or malformed.
pub fn set_clients(v: &Value) {
    let list: Vec<(String, String, Option<u32>)> = v.as_array().into_iter().flatten().filter_map(|c| {
        Some((c["name"].as_str()?.to_string(), c["version"].as_str()?.to_string(), c["sdk"].as_u64().map(|n| n as u32)))
    }).collect();
    if !list.is_empty() { *REMOTE_CLIENTS.write() = list; }
}

fn clients() -> Vec<(String, String, Option<u32>)> {
    let remote = REMOTE_CLIENTS.read().clone();
    if !remote.is_empty() { return remote; }
    CLIENTS.iter().map(|(n, v, s)| (n.to_string(), v.to_string(), *s)).collect()
}

const CLIENTS: &[(&str, &str, Option<u32>)] = &[
    ("ANDROID", "20.10.38", Some(34)),
    ("IOS", "20.10.3", None),
    ("ANDROID_VR", "1.60.19", Some(32)),
];

fn client_headers(name: &str, version: &str) -> Option<(&'static str, String)> {
    match name {
        "ANDROID" => Some(("3", format!("com.google.android.youtube/{version} (Linux; U; Android 14) gzip"))),
        "IOS" => Some(("5", format!("com.google.ios.youtube/{version} (iPhone16,2; U; CPU iOS 17_5_1 like Mac OS X;)"))),
        "ANDROID_VR" => Some(("28", format!("com.google.android.apps.youtube.vr.oculus/{version} (Linux; U; Android 12L; eureka-user Build/SQ3A.220605.009.A1) gzip"))),
        "MWEB" => Some(("2", format!("Mozilla/5.0 (iPhone; CPU iPhone OS 17_5_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1"))),
        "TVHTML5" => Some(("7", format!("Mozilla/5.0 (ChromiumStylePlatform) Cobalt/Version"))),
        "WEB_SAFARI" => Some(("1", format!("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Safari/605.1.15"))),
        _ => None,
    }
}

#[derive(Clone, Debug)]
pub struct Track {
    pub base_url: String,
    pub language: String,
    pub auto: bool,
}

#[derive(Clone, Debug)]
pub struct VideoInfo {
    pub title: String,
    pub author: String,
    pub duration: Option<f64>,
    pub description: String,
    pub tracks: Vec<Track>,
    /// The spoken language, when YouTube marks one audio track as the original (videos with dubbed audio).
    pub original_language: Option<String>,
    /// `UC…`, when the player response includes one. Used to subscribe from a video opened on its own.
    pub channel_id: Option<String>,
    /// Channel/uploader URL (e.g. from oEmbed `author_url`), used to resolve channel RSS when `channel_id` is absent.
    pub author_url: Option<String>,
    /// Set when InnerTube reported a playability restriction (e.g. bot check) before watch-HTML / oEmbed fallback.
    pub playability_error: Option<String>,
}

fn original_language(player: &Value) -> Option<String> {
    let mut found = std::collections::BTreeSet::new();
    for key in ["formats", "adaptiveFormats"] {
        for f in player["streamingData"][key].as_array().into_iter().flatten() {
            let a = &f["audioTrack"];
            if a["displayName"].as_str().is_some_and(|n| n.to_lowercase().contains("original")) {
                if let Some(id) = a["id"].as_str() { found.insert(base(id.split('.').next().unwrap_or(id))); }
            }
        }
    }
    (found.len() == 1).then(|| found.into_iter().next().unwrap())
}

fn base(lang: &str) -> String { lang.split(['-', '_']).next().unwrap_or(lang).to_lowercase() }

/// A YouTube channel id (`UC` plus 22 characters). Anything else is not a channel we can subscribe to.
pub fn channel_id_of(details: &Value) -> Option<String> {
    let id = details["channelId"].as_str()?;
    (id.starts_with("UC") && id.len() == 24 && id.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'_')).then(|| id.to_string())
}

fn tracks_of(player: &Value) -> Vec<Track> {
    player["captions"]["playerCaptionsTracklistRenderer"]["captionTracks"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|t| {
            let url = t["baseUrl"].as_str()?;
            // Token-gated tracks need the web player's proof; skip them.
            if url.contains("exp=xpe") { return None; }
            Some(Track { base_url: url.to_string(), language: t["languageCode"].as_str().unwrap_or("und").to_string(), auto: t["kind"].as_str() == Some("asr") })
        })
        .collect()
}

fn video_info_from_player(player: &Value) -> VideoInfo {
    let d = &player["videoDetails"];
    VideoInfo {
        title: d["title"].as_str().unwrap_or("").to_string(),
        author: d["author"].as_str().unwrap_or("").to_string(),
        duration: d["lengthSeconds"].as_str().and_then(|s| s.parse().ok()),
        description: d["shortDescription"].as_str().unwrap_or("").to_string(),
        tracks: tracks_of(player),
        original_language: original_language(player),
        channel_id: channel_id_of(d),
        author_url: None,
        playability_error: None,
    }
}

pub fn playability_error(player: &Value) -> Option<anyhow::Error> {
    let ps = &player["playabilityStatus"];
    let status = ps["status"].as_str().unwrap_or("");
    let reason = ps["reason"].as_str().unwrap_or("").trim();
    if status == "OK" || (status.is_empty() && reason.is_empty()) {
        return None;
    }
    let rl = reason.to_lowercase();
    if status == "LOGIN_REQUIRED" || rl.contains("sign in") || (rl.contains("confirm") && rl.contains("bot")) {
        return Some(anyhow!("YouTube 要求验证登录（当前代理节点可能受限，可在设置里登录 YouTube 或切换节点）"));
    }
    if status == "ERROR" || rl.contains("unavailable") || rl.contains("private") || rl.contains("removed") || rl.contains("terminated") {
        return Some(anyhow!("该视频不可用、已删除或设为私密"));
    }
    if !reason.is_empty() {
        return Some(anyhow!("YouTube 无法访问该视频：{reason}"));
    }
    None
}

fn extract_json_object_after<'a>(html: &'a str, marker: &str) -> Option<&'a str> {
    let pos = html.find(marker)?;
    let rest = &html[pos + marker.len()..];
    let start = rest.find('{')?;
    let bytes = rest.as_bytes();
    let mut depth = 0usize;
    let mut in_str = false;
    let mut escape = false;
    for (idx, &b) in bytes.iter().enumerate().skip(start) {
        if in_str {
            if escape {
                escape = false;
            } else if b == b'\\' {
                escape = true;
            } else if b == b'"' {
                in_str = false;
            }
            continue;
        }
        match b {
            b'"' => in_str = true,
            b'{' => depth += 1,
            b'}' => {
                depth = depth.saturating_sub(1);
                if depth == 0 {
                    return rest.get(start..=idx);
                }
            }
            _ => {}
        }
    }
    None
}

fn parse_iso_duration(s: &str) -> Option<f64> {
    let c = Regex::new(r"^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$").ok()?.captures(s.trim())?;
    let h: f64 = c.get(1).and_then(|m| m.as_str().parse().ok()).unwrap_or(0.0);
    let m: f64 = c.get(2).and_then(|m| m.as_str().parse().ok()).unwrap_or(0.0);
    let sec: f64 = c.get(3).and_then(|m| m.as_str().parse().ok()).unwrap_or(0.0);
    let total = h * 3600.0 + m * 60.0 + sec;
    (total > 0.0).then_some(total)
}

fn meta_content(html: &str, attr: &str, name: &str) -> Option<String> {
    let pat = format!(r#"<(?:meta|link)\b[^>]*\b{attr}=["']{name}["'][^>]*\bcontent=["']([^"']+)["']"#, name = regex::escape(name));
    let rev = format!(r#"<(?:meta|link)\b[^>]*\bcontent=["']([^"']+)["'][^>]*\b{attr}=["']{name}["']"#, name = regex::escape(name));
    Regex::new(&pat).ok()?.captures(html)
        .or_else(|| Regex::new(&rev).ok()?.captures(html))
        .map(|c| transcript::decode_entities(&c[1]).trim().to_string())
        .filter(|s| !s.is_empty())
}

pub fn parse_watch_html(html: &str) -> Option<VideoInfo> {
    if let Some(json_str) = extract_json_object_after(html, "ytInitialPlayerResponse") {
        if let Ok(player) = serde_json::from_str::<Value>(json_str) {
            let info = video_info_from_player(&player);
            if !info.title.trim().is_empty() {
                return Some(info);
            }
        }
    }
    let title = meta_content(html, "name", "title")
        .or_else(|| meta_content(html, "property", "og:title"))?;
    let channel_id = meta_content(html, "itemprop", "channelId")
        .or_else(|| {
            Regex::new(r#""channelId"\s*:\s*"(UC[A-Za-z0-9_-]{22})""#)
                .ok()?
                .captures(html)
                .map(|c| c[1].to_string())
        });
    let author = meta_content(html, "itemprop", "name").unwrap_or_default();
    let duration = meta_content(html, "itemprop", "duration").and_then(|d| parse_iso_duration(&d));
    let description = meta_content(html, "name", "description").unwrap_or_default();
    Some(VideoInfo {
        title,
        author,
        duration,
        description,
        tracks: vec![],
        original_language: None,
        channel_id,
        author_url: None,
        playability_error: None,
    })
}

pub fn parse_oembed(v: &Value) -> Option<VideoInfo> {
    let title = v["title"].as_str()?.trim().to_string();
    if title.is_empty() {
        return None;
    }
    let author = v["author_name"].as_str().unwrap_or("").trim().to_string();
    let author_url = v["author_url"].as_str().map(str::trim).filter(|s| !s.is_empty()).map(str::to_string);
    Some(VideoInfo {
        title,
        author,
        duration: None,
        description: String::new(),
        tracks: vec![],
        original_language: None,
        channel_id: None,
        author_url,
        playability_error: None,
    })
}

pub async fn video_info(video_id: &str) -> Result<VideoInfo> {
    let mut last_err = anyhow!("YouTube 没有返回视频信息");
    let mut playability_err: Option<anyhow::Error> = None;
    let mut fallback: Option<VideoInfo> = None;
    for (name, version, sdk) in clients() {
        let mut client = json!({ "clientName": name, "clientVersion": version, "hl": "en" });
        if let Some(sdk) = sdk { client["androidSdkVersion"] = json!(sdk); }
        let body = json!({ "context": { "client": client }, "videoId": video_id, "contentCheckOk": true, "racyCheckOk": true });
        let mut req = net::client()
            .post("https://www.youtube.com/youtubei/v1/player?prettyPrint=false")
            .timeout(std::time::Duration::from_secs(8));
        if let Some((cid, ua)) = client_headers(&name, &version) {
            req = req
                .header("X-YouTube-Client-Name", cid)
                .header("X-YouTube-Client-Version", &version)
                .header("User-Agent", ua);
        }
        let res = req.json(&body).send().await;
        let player: Value = match res {
            Ok(r) if r.status().is_success() => match r.json().await { Ok(v) => v, Err(e) => { last_err = e.into(); continue; } },
            Ok(r) => { last_err = anyhow!("YouTube {}", r.status()); continue; }
            Err(e) => { last_err = anyhow!("连不上 YouTube（国内需要设置代理）：{e}"); continue; }
        };
        if playability_err.is_none() {
            playability_err = playability_error(&player);
        }
        let info = video_info_from_player(&player);
        if !info.tracks.is_empty() { return Ok(info); }
        if fallback.is_none() && !info.title.is_empty() { fallback = Some(info); }
        if player["videoDetails"]["isLive"].as_bool() == Some(true) { break; }
    }
    if let Some(mut info) = fallback {
        if info.tracks.is_empty() {
            info.playability_error = playability_err.as_ref().map(ToString::to_string);
        }
        return Ok(info);
    }
    if let Ok(html) = net::get_text(&format!("https://www.youtube.com/watch?v={video_id}&hl=en")).await {
        if let Some(mut info) = parse_watch_html(&html) {
            if info.tracks.is_empty() {
                info.playability_error = playability_err.as_ref().map(ToString::to_string);
            }
            return Ok(info);
        }
    }
    if let Ok(r) = net::client()
        .get(format!("https://www.youtube.com/oembed?url=https://www.youtube.com/watch?v={video_id}&format=json"))
        .send()
        .await
    {
        if r.status().is_success() {
            if let Ok(v) = r.json::<Value>().await {
                if let Some(mut info) = parse_oembed(&v) {
                    info.playability_error = playability_err.as_ref().map(ToString::to_string);
                    return Ok(info);
                }
            }
        }
    }
    Err(playability_err.unwrap_or(last_err))
}

/// Fast native InnerTube adaptive stream lookup (avoids 15-30s yt-dlp cold start when direct URLs are returned).
pub async fn adaptive_pair(video_id: &str, max_h: u32) -> Option<(String, String, Vec<(String, String)>)> {
    for (name, version, sdk) in clients() {
        let mut client = json!({ "clientName": name, "clientVersion": version, "hl": "en" });
        if let Some(sdk) = sdk { client["androidSdkVersion"] = json!(sdk); }
        let body = json!({ "context": { "client": client }, "videoId": video_id, "contentCheckOk": true, "racyCheckOk": true });
        let mut req = net::client().post("https://www.youtube.com/youtubei/v1/player?prettyPrint=false");
        let mut headers = Vec::new();
        if let Some((cid, ua)) = client_headers(&name, &version) {
            req = req
                .header("X-YouTube-Client-Name", cid)
                .header("X-YouTube-Client-Version", &version)
                .header("User-Agent", &ua);
            headers.push(("User-Agent".to_string(), ua));
        }
        let Ok(r) = req.timeout(std::time::Duration::from_secs(10)).json(&body).send().await else { continue };
        if !r.status().is_success() { continue; }
        let Ok(player) = r.json::<Value>().await else { continue };
        let Some(formats) = player["streamingData"]["adaptiveFormats"].as_array() else { continue };
        let vf = formats.iter()
            .filter(|f| f["url"].as_str().is_some_and(|u| u.starts_with("http")))
            .filter(|f| f["mimeType"].as_str().is_some_and(|m| m.starts_with("video/mp4") && m.contains("avc1")))
            .filter(|f| f["height"].as_u64().is_some_and(|h| h as u32 <= max_h))
            .max_by_key(|f| (f["height"].as_u64().unwrap_or(0), f["bitrate"].as_u64().unwrap_or(0)));
        let af = formats.iter()
            .filter(|f| f["url"].as_str().is_some_and(|u| u.starts_with("http")))
            .filter(|f| f["mimeType"].as_str().is_some_and(|m| m.starts_with("audio/mp4") && m.contains("mp4a")))
            .max_by_key(|f| {
                let disp = f["audioTrack"]["displayName"].as_str().unwrap_or("").to_lowercase();
                let is_orig = if disp.contains("original") || f["audioTrack"]["audioIsDefault"].as_bool() == Some(true) && !disp.contains("dub") { 2i64 } else if disp.is_empty() { 1 } else { 0 };
                (is_orig, f["bitrate"].as_u64().unwrap_or(0) as i64)
            });
        if let (Some(v), Some(a)) = (vf, af) {
            if let (Some(vu), Some(au)) = (v["url"].as_str(), a["url"].as_str()) {
                return Some((vu.to_string(), au.to_string(), headers));
            }
        }
    }
    None
}

/// Fast native InnerTube HLS manifest lookup (avoids 15-30s yt-dlp cold start when IOS client provides hlsManifestUrl).
pub async fn hls_stream(video_id: &str) -> Option<(String, Option<f64>, Vec<(String, String)>)> {
    let ios_ver = clients()
        .into_iter()
        .find(|(n, _, _)| n == "IOS")
        .map(|(_, v, _)| v)
        .unwrap_or_else(|| "20.10.3".to_string());
    let body = json!({
        "context": { "client": { "clientName": "IOS", "clientVersion": ios_ver, "hl": "en" } },
        "videoId": video_id,
        "contentCheckOk": true,
        "racyCheckOk": true
    });
    let mut req = net::client()
        .post("https://www.youtube.com/youtubei/v1/player?prettyPrint=false")
        .timeout(std::time::Duration::from_secs(8));
    let mut headers = Vec::new();
    if let Some((cid, ua)) = client_headers("IOS", &ios_ver) {
        req = req
            .header("X-YouTube-Client-Name", cid)
            .header("X-YouTube-Client-Version", &ios_ver)
            .header("User-Agent", &ua);
        headers.push(("User-Agent".to_string(), ua));
    }
    let r = req.json(&body).send().await.ok()?;
    if !r.status().is_success() { return None; }
    let player = r.json::<Value>().await.ok()?;
    if playability_error(&player).is_some() { return None; }
    let hls_url = player["streamingData"]["hlsManifestUrl"]
        .as_str()
        .filter(|u| u.starts_with("https://"))?
        .to_string();
    let duration = player["videoDetails"]["lengthSeconds"]
        .as_str()
        .and_then(|s| s.parse::<f64>().ok())
        .filter(|&d| d > 0.0);
    Some((hls_url, duration, headers))
}

/// Verifies that an audio URL serves full/open-range playback rather than YouTube's 1 MiB PO-token wall
/// (which returns 206 for tiny prefix probes like `bytes=0-1`, but 403 for `HEAD`, full `GET`, or `Range: bytes=0-`).
pub async fn audio_url_playable(url: &str, headers: &[(String, String)]) -> bool {
    let apply = |mut req: reqwest::RequestBuilder| {
        req = req.header("Accept-Encoding", "identity");
        for (k, v) in headers {
            if k.eq_ignore_ascii_case("user-agent")
                || k.eq_ignore_ascii_case("origin")
                || k.eq_ignore_ascii_case("referer")
            {
                req = req.header(k.as_str(), v.as_str());
            }
        }
        req
    };
    let is_media = |r: &reqwest::Response| {
        let ct = r
            .headers()
            .get("content-type")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .to_ascii_lowercase();
        !ct.starts_with("text/")
    };
    let wait = std::time::Duration::from_secs(6);
    match tokio::time::timeout(wait, apply(net::client().head(url)).send()).await {
        Ok(Ok(r)) if r.status().is_success() => return is_media(&r),
        Ok(Ok(r)) if matches!(r.status().as_u16(), 405 | 501) => {}
        _ => return false,
    }
    // Host rejected HEAD: probe open-ended Range GET and drop the response body immediately.
    matches!(
        tokio::time::timeout(wait, apply(net::client().get(url).header("Range", "bytes=0-")).send()).await,
        Ok(Ok(r)) if r.status().is_success() && is_media(&r)
    )
}

/// Fast native InnerTube original audio stream URL for playback and ASR transcription.
pub async fn adaptive_audio(video_id: &str) -> Option<(String, Vec<(String, String)>)> {
    for (name, version, sdk) in clients() {
        let mut client = json!({ "clientName": name, "clientVersion": version, "hl": "en" });
        if let Some(sdk) = sdk { client["androidSdkVersion"] = json!(sdk); }
        let body = json!({ "context": { "client": client }, "videoId": video_id, "contentCheckOk": true, "racyCheckOk": true });
        let mut req = net::client()
            .post("https://www.youtube.com/youtubei/v1/player?prettyPrint=false")
            .timeout(std::time::Duration::from_secs(8));
        let mut headers = Vec::new();
        if let Some((cid, ua)) = client_headers(&name, &version) {
            req = req
                .header("X-YouTube-Client-Name", cid)
                .header("X-YouTube-Client-Version", &version)
                .header("User-Agent", &ua);
            headers.push(("User-Agent".to_string(), ua));
        }
        let Ok(r) = req.json(&body).send().await else { continue };
        if !r.status().is_success() { continue; }
        let Ok(player) = r.json::<Value>().await else { continue };
        let Some(formats) = player["streamingData"]["adaptiveFormats"].as_array() else { continue };
        let af = formats.iter()
            .filter(|f| f["url"].as_str().is_some_and(|u| u.starts_with("https://")))
            .filter(|f| f["mimeType"].as_str().is_some_and(|m| m.starts_with("audio/mp4") && m.contains("mp4a")))
            .max_by_key(|f| {
                let disp = f["audioTrack"]["displayName"].as_str().unwrap_or("").to_lowercase();
                let is_orig = if disp.contains("original") || f["audioTrack"]["audioIsDefault"].as_bool() == Some(true) && !disp.contains("dub") { 2i64 } else if disp.is_empty() { 1 } else { 0 };
                (is_orig, f["bitrate"].as_u64().unwrap_or(0) as i64)
            });
        if let Some(au) = af.and_then(|f| f["url"].as_str()) {
            if audio_url_playable(au, &headers).await {
                return Some((au.to_string(), headers));
            }
        }
    }
    None
}

fn is_zh_hans(lang: &str) -> bool {
    matches!(lang.to_ascii_lowercase().replace('_', "-").as_str(), "zh-hans" | "zh-cn" | "zh-sg" | "zh")
}

fn is_zh_hant(lang: &str) -> bool {
    matches!(lang.to_ascii_lowercase().replace('_', "-").as_str(), "zh-hant" | "zh-tw" | "zh-hk" | "zh-mo")
}

fn matches_zh_pref(lang: &str, preferred_zh: &str) -> bool {
    if preferred_zh == "zh-TW" {
        is_zh_hant(lang)
    } else {
        is_zh_hans(lang)
    }
}

/// The track to show: a human-made one in the spoken language, else the auto track in that language.
/// Videos with dubbed audio carry one auto track per dub, so the spoken language comes from the audio track
/// YouTube marks "original"; with a single auto track, that track's language is the spoken one.
/// With no audio-track or single-auto-track evidence, the spoken language is guessed from `hint` (the title's
/// script, see `script_hint`): a Chinese show that also uploads English subtitles must not open in English.
pub fn choose<'a>(tracks: &'a [Track], original: Option<&str>, hint: Option<&str>, preferred_zh: &str) -> Option<&'a Track> {
    let autos: Vec<&Track> = tracks.iter().filter(|t| t.auto).collect();
    let spoken = original.map(base).or_else(|| (autos.len() == 1).then(|| base(&autos[0].language))).or_else(|| hint.map(base));
    if let Some(sp) = &spoken {
        if sp == "zh" {
            if let Some(t) = tracks.iter().find(|t| !t.auto && matches_zh_pref(&t.language, preferred_zh)) { return Some(t); }
        }
        if let Some(t) = tracks.iter().find(|t| !t.auto && &base(&t.language) == sp) { return Some(t); }
        if sp == "zh" {
            if let Some(t) = autos.iter().find(|t| matches_zh_pref(&t.language, preferred_zh)) { return Some(t); }
        }
        if let Some(t) = autos.iter().find(|t| &base(&t.language) == sp) { return Some(t); }
    }
    tracks.iter().find(|t| !t.auto && base(&t.language) == "en")
        .or_else(|| autos.iter().copied().find(|t| base(&t.language) == "en"))
        .or_else(|| tracks.iter().find(|t| !t.auto))
        .or_else(|| tracks.first())
}

/// The language a title is most likely spoken in, from its script: kana means Japanese, hangul Korean, and
/// Han characters (without kana) Chinese. None for Latin and other scripts, which say little on their own.
pub fn script_hint(title: &str) -> Option<&'static str> {
    let has = |lo: char, hi: char| title.chars().any(|c| (lo..=hi).contains(&c));
    if has('\u{3040}', '\u{30ff}') { Some("ja") }
    else if has('\u{ac00}', '\u{d7af}') { Some("ko") }
    else if title.chars().filter(|c| ('\u{4e00}'..='\u{9fff}').contains(c)).count() >= 2 { Some("zh") }
    else { None }
}

/// The publisher's own Chinese subtitles matching `preferred_zh` ("zh-CN" or "zh-TW"), when the video is in
/// another language and has them: better than machine translation, so they become the Chinese line of the
/// bilingual view. Never cross-matches Simplified and Traditional tracks.
pub fn official_chinese<'a>(tracks: &'a [Track], spoken: &str, preferred_zh: &str) -> Option<&'a Track> {
    if base(spoken) == "zh" { return None; }
    let zh: Vec<&Track> = tracks.iter().filter(|t| !t.auto && base(&t.language) == "zh").collect();
    if preferred_zh == "zh-TW" {
        zh.into_iter().find(|t| is_zh_hant(&t.language))
    } else {
        zh.into_iter().find(|t| is_zh_hans(&t.language))
    }
}

/// Puts each line of another track under the original segment its midpoint falls in. None for segments
/// nothing lands in; the caller decides whether the coverage is good enough to use.
pub fn align(orig: &[Segment], other: &[Segment]) -> Vec<Option<String>> {
    let mut out: Vec<Option<String>> = vec![None; orig.len()];
    for s in other {
        let mid = (s.start + s.end) / 2.0;
        let i = orig.partition_point(|o| o.start <= mid).saturating_sub(1);
        if orig.is_empty() || mid > orig[i].end + 2.0 { continue; }
        let text = s.text.trim();
        if text.is_empty() { continue; }
        match &mut out[i] { Some(prev) => prev.push_str(text), slot => *slot = Some(text.to_string()) }
    }
    out
}

fn parse_hls_vtt_playlist(playlist_url: &str, body: &str) -> Vec<(f64, String)> {
    let base = reqwest::Url::parse(playlist_url).ok();
    let mut cum_start = 0.0f64;
    let mut pending_dur: Option<f64> = None;
    let mut out = Vec::new();
    for raw in body.lines() {
        let line = raw.trim();
        if line.is_empty() { continue; }
        if let Some(rest) = line.strip_prefix("#EXTINF:") {
            let num = rest.split(',').next().unwrap_or("").trim();
            pending_dur = num.parse::<f64>().ok().filter(|&d| d > 0.0);
            continue;
        }
        if line.starts_with('#') { continue; }
        let dur = pending_dur.take().unwrap_or(5.0);
        let url = if line.starts_with("http://") || line.starts_with("https://") {
            line.to_string()
        } else if let Some(joined) = base.as_ref().and_then(|b| b.join(line).ok()) {
            joined.to_string()
        } else {
            continue;
        };
        out.push((cum_start, url));
        cum_start += dur;
    }
    out
}

fn vtt_local_offset(seg_body: &str) -> Option<f64> {
    static RE: once_cell::sync::Lazy<Regex> = once_cell::sync::Lazy::new(|| {
        Regex::new(r"X-TIMESTAMP-MAP=[^\r\n]*\bLOCAL:([0-9:.]+)").unwrap()
    });
    let caps = RE.captures(seg_body)?;
    let mut total = 0.0;
    for part in caps[1].split(':') {
        total = total * 60.0 + part.parse::<f64>().ok()?;
    }
    Some(total)
}

fn shift_hls_vtt_cues(cum_start: f64, seg_body: &str) -> Vec<Segment> {
    let mut cues = transcript::parse_cues(seg_body);
    if cues.is_empty() { return cues; }
    let has_map = seg_body.contains("X-TIMESTAMP-MAP=");
    let needs_shift = has_map || (cum_start > 5.0 && cues.iter().all(|c| c.start < cum_start - 2.0));
    if needs_shift {
        let local_off = vtt_local_offset(seg_body).unwrap_or(0.0);
        let delta = cum_start - local_off;
        for c in &mut cues {
            c.start = (c.start + delta).max(0.0);
            c.end = (c.end + delta).max(c.start);
        }
    }
    cues
}

async fn fetch_hls_vtt(playlist_url: &str, body: &str) -> Vec<Segment> {
    let entries = parse_hls_vtt_playlist(playlist_url, body);
    if entries.is_empty() { return vec![]; }
    let mut ordered: Vec<(usize, f64, String)> = futures_util::stream::iter(entries.into_iter().enumerate())
        .map(|(idx, (cum_start, seg_url))| async move {
            let mut text = String::new();
            for attempt in 0..3u64 {
                if attempt > 0 { tokio::time::sleep(std::time::Duration::from_millis(300 * attempt)).await; }
                match tokio::time::timeout(
                    std::time::Duration::from_secs(10),
                    net::client().get(&seg_url).send(),
                ).await {
                    Ok(Ok(r)) if r.status().is_success() => {
                        if let Ok(t) = r.text().await {
                            text = t;
                            break;
                        }
                    }
                    Ok(Ok(r)) if r.status().as_u16() == 429 || r.status().is_server_error() => {}
                    Ok(Ok(_)) => break,
                    _ => {}
                }
            }
            (idx, cum_start, text)
        })
        .buffer_unordered(16)
        .collect()
        .await;
    ordered.sort_by_key(|(idx, _, _)| *idx);
    let mut out: Vec<Segment> = Vec::new();
    for (_, cum_start, seg_body) in ordered {
        if seg_body.trim().is_empty() { continue; }
        for cue in shift_hls_vtt_cues(cum_start, &seg_body) {
            if let Some(prev) = out.last_mut() {
                if prev.text == cue.text && (cue.start - prev.end).abs() < 1.5 {
                    prev.end = prev.end.max(cue.end);
                    continue;
                }
            }
            out.push(cue);
        }
    }
    out
}

pub async fn fetch_track(track: &Track) -> Result<Vec<Segment>> {
    static FMT_RE: once_cell::sync::Lazy<Regex> = once_cell::sync::Lazy::new(|| Regex::new(r"&fmt=[^&]*").unwrap());
    let base = FMT_RE.replace_all(&track.base_url, "").to_string();
    let urls = if base.contains("hls_playlist") || base.contains(".m3u8") || !base.contains('?') {
        vec![base]
    } else {
        vec![format!("{base}&fmt=json3"), base]
    };
    for url in urls {
        for attempt in 0..2u64 {
            if attempt > 0 { tokio::time::sleep(std::time::Duration::from_millis(600)).await; }
            match tokio::time::timeout(std::time::Duration::from_secs(12), net::client().get(&url).send()).await {
                Ok(Ok(r)) if r.status().is_success() => {
                    if let Ok(body) = r.text().await {
                        if body.trim().is_empty() { continue; }
                        let segs = if body.trim_start().starts_with("#EXTM3U") {
                            fetch_hls_vtt(&url, &body).await
                        } else {
                            transcript::parse_youtube(&body)
                        };
                        if !segs.is_empty() { return Ok(segs); }
                    }
                    break;
                }
                Ok(Ok(r)) if r.status().as_u16() == 429 || r.status().is_server_error() => {}
                Ok(Ok(_)) => break,
                _ => {}
            }
        }
    }
    Err(anyhow!("字幕下载失败"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    fn t(l: &str, auto: bool) -> Track { Track { base_url: String::new(), language: l.into(), auto } }
    #[test]
    fn channel_id_is_a_youtube_channel() {
        assert_eq!(channel_id_of(&json!({"channelId": "UCFDMMIHbtRdrVhHlGXVzApA"})).as_deref(), Some("UCFDMMIHbtRdrVhHlGXVzApA"));
        assert!(channel_id_of(&json!({"channelId": "not-a-channel"})).is_none());
        assert!(channel_id_of(&json!({})).is_none());
    }
    #[test]
    fn dubbed_video_picks_original() {
        let tracks = vec![t("ar", true), t("en", true), t("en-US", false), t("de", true)];
        assert_eq!(choose(&tracks, Some("en"), None, "zh-CN").unwrap().language, "en-US");
        assert_eq!(choose(&tracks, None, None, "zh-CN").unwrap().language, "en-US");
        let only_auto = vec![t("ar", true), t("en", true)];
        assert_eq!(choose(&only_auto, None, None, "zh-CN").unwrap().language, "en");
        assert_eq!(choose(&[t("ja", true)], None, None, "zh-CN").unwrap().language, "ja");
    }
    #[test]
    fn chinese_show_with_english_subtitles_opens_in_chinese() {
        // 词元之外 #010: uploaded zh-Hans and en, plus auto zh-Hans and en.
        let tracks = vec![t("en", false), t("zh-Hans", false), t("zh-Hans", true), t("en", true)];
        let hint = script_hint("#010 黄仁勋辞职，Fable 杀死比赛，语言即世界");
        assert_eq!(hint, Some("zh"));
        assert_eq!(choose(&tracks, None, hint, "zh-CN").unwrap().language, "zh-Hans");
        assert!(official_chinese(&tracks, "zh-Hans", "zh-CN").is_none());
        assert_eq!(script_hint("Recursive self-improvement has started"), None);
        assert_eq!(script_hint("ChatGPTの使い方"), Some("ja"));

        let both_zh = vec![t("zh-Hant", false), t("zh-Hans", false), t("en", false)];
        assert_eq!(choose(&both_zh, Some("zh"), hint, "zh-CN").unwrap().language, "zh-Hans");
        assert_eq!(choose(&both_zh, Some("zh"), hint, "zh-TW").unwrap().language, "zh-Hant");
    }
    #[test]
    fn english_video_takes_the_publishers_chinese() {
        let tracks = vec![t("en", false), t("zh-TW", false), t("zh-Hans", false), t("en", true)];
        assert_eq!(official_chinese(&tracks, "en", "zh-CN").unwrap().language, "zh-Hans");
        assert_eq!(official_chinese(&tracks, "en", "zh-TW").unwrap().language, "zh-TW");
        // Traditional-only Chinese track on an English video must NOT be used for Simplified Chinese.
        let tw_only = vec![t("en", false), t("zh-TW", false), t("zh-Hant", false)];
        assert!(official_chinese(&tw_only, "en", "zh-CN").is_none());
        assert_eq!(official_chinese(&tw_only, "en", "zh-TW").unwrap().language, "zh-TW");
        let seg = |s: f64, e: f64, x: &str| Segment { speaker: None, start: s, end: e, text: x.into(), words: None };
        let orig = vec![seg(0.0, 4.0, "Hello there."), seg(4.0, 9.0, "How are you?"), seg(9.0, 12.0, "Fine.")];
        let zh = vec![seg(0.2, 2.0, "你好"), seg(2.0, 3.8, "呀。"), seg(4.5, 8.0, "你好吗？")];
        assert_eq!(align(&orig, &zh), vec![Some("你好呀。".into()), Some("你好吗？".into()), None]);
    }
    #[test]
    fn playability_error_maps_reasons() {
        assert!(playability_error(&json!({"playabilityStatus": {"status": "OK"}})).is_none());
        let login = playability_error(&json!({"playabilityStatus": {"status": "LOGIN_REQUIRED", "reason": "Sign in to confirm you're not a bot"}})).unwrap().to_string();
        assert!(login.contains("验证登录"));
        let unavail = playability_error(&json!({"playabilityStatus": {"status": "ERROR", "reason": "This video is unavailable"}})).unwrap().to_string();
        assert!(unavail.contains("不可用"));
        let other = playability_error(&json!({"playabilityStatus": {"status": "UNPLAYABLE", "reason": "Premieres in 2 hours"}})).unwrap().to_string();
        assert!(other.contains("Premieres in 2 hours"));
    }
    #[test]
    fn watch_html_extracts_player_json_and_meta_fallback() {
        let html_json = r#"<html><script>var ytInitialPlayerResponse = {"videoDetails":{"title":"Test {Braces} & Video","author":"Alice","lengthSeconds":"125","shortDescription":"Hello \"world\"","channelId":"UCFDMMIHbtRdrVhHlGXVzApA"},"captions":{"playerCaptionsTracklistRenderer":{"captionTracks":[{"baseUrl":"https://example.com/cap?lang=en","languageCode":"en"}]}}};</script></html>"#;
        let info = parse_watch_html(html_json).unwrap();
        assert_eq!(info.title, "Test {Braces} & Video");
        assert_eq!(info.author, "Alice");
        assert_eq!(info.duration, Some(125.0));
        assert_eq!(info.channel_id.as_deref(), Some("UCFDMMIHbtRdrVhHlGXVzApA"));
        assert_eq!(info.tracks.len(), 1);

        let html_meta = r#"<html><head>
            <meta property="og:title" content="Meta &amp; Title">
            <meta name="description" content="Desc line">
            <meta itemprop="channelId" content="UCFDMMIHbtRdrVhHlGXVzApA">
            <meta itemprop="duration" content="PT1H2M3S">
            <link itemprop="name" content="Bob">
        </head></html>"#;
        let meta = parse_watch_html(html_meta).unwrap();
        assert_eq!(meta.title, "Meta & Title");
        assert_eq!(meta.author, "Bob");
        assert_eq!(meta.duration, Some(3723.0));
        assert_eq!(meta.description, "Desc line");
        assert_eq!(meta.channel_id.as_deref(), Some("UCFDMMIHbtRdrVhHlGXVzApA"));
    }
    #[test]
    fn oembed_extracts_title_and_author() {
        let info = parse_oembed(&json!({
            "title": "Sample Video",
            "author_name": "Channel Name",
            "author_url": "https://www.youtube.com/@sample"
        })).unwrap();
        assert_eq!(info.title, "Sample Video");
        assert_eq!(info.author, "Channel Name");
        assert_eq!(info.author_url.as_deref(), Some("https://www.youtube.com/@sample"));
        assert!(parse_oembed(&json!({"title": ""})).is_none());
    }
    #[test]
    fn parses_hls_vtt_playlist_and_shifts_cues() {
        let m3u8 = "#EXTM3U\n#EXT-X-VERSION:3\n#EXTINF:5.0,\nhttps://rr9.googlevideo.com/seg0\n#EXTINF:295.0,\nseg1\n";
        let entries = parse_hls_vtt_playlist("https://manifest.googlevideo.com/api/manifest/hls_playlist/index.m3u8", m3u8);
        assert_eq!(entries.len(), 2);
        assert!((entries[0].0 - 0.0).abs() < 1e-6);
        assert!((entries[1].0 - 300.0).abs() < 1e-6 || (entries[1].0 - 5.0).abs() < 1e-6);
        assert_eq!(entries[1].1, "https://manifest.googlevideo.com/api/manifest/hls_playlist/seg1");

        let seg_vtt = "WEBVTT\nX-TIMESTAMP-MAP=LOCAL:00:00.000,MPEGTS:26999999\nKind: captions\n\n00:00:00.000 --> 00:00:02.887\n第一个基本概念就是关于计算\n\n00:00:04.507 --> 00:00:05.000\n有种说法\n";
        let shifted = shift_hls_vtt_cues(300.0, seg_vtt);
        assert_eq!(shifted.len(), 2);
        assert!((shifted[0].start - 300.0).abs() < 1e-6);
        assert!((shifted[0].end - 302.887).abs() < 1e-6);
        assert_eq!(shifted[0].text, "第一个基本概念就是关于计算");
        assert!((shifted[1].start - 304.507).abs() < 1e-6);
        assert!((shifted[1].end - 305.0).abs() < 1e-6);
    }
}
