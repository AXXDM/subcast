//! A loopback proxy for YouTube's HLS streams, for WebViews that can't play HLS natively (WebView2, most
//! WebKitGTK). hls.js can play them, but YouTube's playlists and segments carry no CORS header, so the WebView
//! won't let it read them. The proxy fetches them with the app's network settings, adds the header, and rewrites
//! playlist entries to come back through it. It answers only on 127.0.0.1, only under this run's random token,
//! and only for YouTube's hosts.
//!
//! It also plays podcast audio the WebView can't load itself (`/a`): through a proxy set in SubCast that a
//! domestic CDN refuses (tried again without it), plain-http hosts, a server that answers the WebView's media
//! requests oddly. Any http(s) host, still only under the token.
use crate::net;
use anyhow::{anyhow, Result};
use futures_util::StreamExt;
use once_cell::sync::Lazy;
use parking_lot::Mutex;
use regex::Regex;
use reqwest::Url;
use std::collections::HashMap;
use std::time::{Duration, Instant};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

static BASE: tokio::sync::OnceCell<String> = tokio::sync::OnceCell::const_new();
static HOST_DIRECT: Lazy<Mutex<HashMap<String, (bool, Instant)>>> = Lazy::new(Default::default);
static PINNED_URLS: Lazy<Mutex<HashMap<String, (Url, Instant)>>> = Lazy::new(Default::default);
static STREAM_HEADERS: Lazy<Mutex<HashMap<String, (Vec<(String, String)>, Instant)>>> = Lazy::new(Default::default);
/// Local media files handed to the WebView over `/f/<id>`: only files registered through [`local_file`] are served.
static LOCAL_FILES: Lazy<Mutex<HashMap<String, std::path::PathBuf>>> = Lazy::new(Default::default);

const HOST_CACHE_TTL: Duration = Duration::from_secs(5 * 60);
const PIN_CACHE_TTL: Duration = Duration::from_secs(15 * 60);
const HEADER_CACHE_TTL: Duration = Duration::from_secs(6 * 3600);
const STREAM_IDLE_TIMEOUT: Duration = Duration::from_secs(15);

pub fn clear_caches() {
    HOST_DIRECT.lock().clear();
    PINNED_URLS.lock().clear();
    STREAM_HEADERS.lock().clear();
}

/// `http://127.0.0.1:<port>/<token>`, starting the proxy the first time.
async fn base() -> Result<String> {
    BASE.get_or_try_init(|| async {
        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let port = listener.local_addr()?.port();
        let token = uuid::Uuid::new_v4().simple().to_string();
        let base = format!("http://127.0.0.1:{port}/{token}");
        let root = base.clone();
        tokio::spawn(async move {
            loop {
                match listener.accept().await {
                    Ok((sock, _)) => {
                        let (token, root) = (token.clone(), root.clone());
                        tokio::spawn(async move { let _ = serve(sock, &token, &root).await; });
                    }
                    Err(_) => tokio::time::sleep(Duration::from_millis(50)).await,
                }
            }
        });
        Ok::<_, anyhow::Error>(base)
    }).await.cloned()
}

/// The proxied address of a YouTube HLS playlist or direct googlevideo media URL.
pub async fn proxied(url: &str) -> Result<String> { Ok(wrap(&base().await?, url)) }

/// Stores upstream request headers (e.g. InnerTube User-Agent) associated with `url` before proxying.
pub async fn proxied_with_headers(url: &str, headers: &[(String, String)]) -> Result<String> {
    if !headers.is_empty() {
        let mut map = STREAM_HEADERS.lock();
        if map.len() >= 256 {
            let now = Instant::now();
            map.retain(|_, (_, at)| now.duration_since(*at) < HEADER_CACHE_TTL);
            if map.len() >= 256 { map.clear(); }
        }
        map.insert(url.to_string(), (headers.to_vec(), Instant::now()));
    }
    proxied(url).await
}

fn headers_for(target: &Url) -> Vec<(String, String)> {
    let key = target.as_str();
    let mut map = STREAM_HEADERS.lock();
    let now = Instant::now();
    if let Some((hdrs, at)) = map.get(key) {
        if now.duration_since(*at) < HEADER_CACHE_TTL {
            return hdrs.clone();
        }
        map.remove(key);
    }
    Vec::new()
}

/// The loopback address that plays a podcast episode's audio through SubCast.
pub async fn audio(url: &str) -> Result<String> {
    let u = Url::parse(url.trim()).map_err(|_| anyhow!("音频地址无效"))?;
    if !audio_allowed(&u) { return Err(anyhow!("音频地址无效")); }
    Ok(format!("{}/a?u={}", base().await?, urlencoding::encode(u.as_str())))
}

fn audio_allowed(u: &Url) -> bool { matches!(u.scheme(), "http" | "https") && u.host_str().is_some_and(|h| !h.is_empty()) }

/// The media type to give the WebView. Hosts often send audio as octet-stream or text, which WebKit refuses
/// to play; the file extension says what it is.
fn audio_type(sent: &str, url: &Url) -> String {
    let sent = sent.split(';').next().unwrap_or("").trim().to_ascii_lowercase();
    if sent.starts_with("audio/") || sent.starts_with("video/") { return sent; }
    match crate::offline::audio_ext(url.as_str()).as_str() {
        "m4a" | "mp4" | "m4b" => "audio/mp4",
        "aac" => "audio/aac",
        "ogg" | "oga" | "opus" => "audio/ogg",
        "wav" => "audio/wav",
        "flac" => "audio/flac",
        "webm" => "audio/webm",
        _ => "audio/mpeg",
    }.to_string()
}

fn remembered_direct(host: &str) -> Option<bool> {
    let mut map = HOST_DIRECT.lock();
    let (direct, at) = map.get(host).copied()?;
    if at.elapsed() < HOST_CACHE_TTL {
        Some(direct)
    } else {
        map.remove(host);
        None
    }
}

fn remember_host_route(host: &str, direct: bool) {
    if host.is_empty() { return; }
    let mut map = HOST_DIRECT.lock();
    if map.len() >= 256 {
        map.retain(|_, (_, at)| at.elapsed() < HOST_CACHE_TTL);
        if map.len() >= 256 { map.clear(); }
    }
    map.insert(host.to_string(), (direct, Instant::now()));
}

fn pinned_url_for(raw: &Url) -> Option<Url> {
    let mut map = PINNED_URLS.lock();
    let (pinned, at) = map.get(raw.as_str()).cloned()?;
    if at.elapsed() < PIN_CACHE_TTL {
        Some(pinned)
    } else {
        map.remove(raw.as_str());
        None
    }
}

fn pin_url(raw: &Url, final_url: &Url) {
    if raw.as_str() == final_url.as_str() { return; }
    let mut map = PINNED_URLS.lock();
    if map.len() >= 256 {
        map.retain(|_, (_, at)| at.elapsed() < PIN_CACHE_TTL);
        if map.len() >= 256 { map.clear(); }
    }
    map.insert(raw.as_str().to_string(), (final_url.clone(), Instant::now()));
}

fn unpin_url(raw: &Url) {
    PINNED_URLS.lock().remove(raw.as_str());
}

fn audio_usable(r: &reqwest::Response) -> bool {
    r.status().is_success() || r.status().as_u16() == 416
}

async fn fetch_audio_with_route_memory(u: &Url, head: bool, range: Option<&str>, if_range: Option<&str>) -> Option<reqwest::Response> {
    let send_to = |use_direct: bool| {
        let c = if use_direct { net::direct() } else { net::client() };
        let mut req = if head { c.head(u.clone()) } else { c.get(u.clone()) };
        // Ranges are byte offsets into the file: never let a server compress it.
        req = req.header("Accept-Encoding", "identity");
        if let Some(r) = range { req = req.header("Range", r); }
        if let Some(ir) = if_range { req = req.header("If-Range", ir); }
        req.send()
    };
    let host = u.host_str().unwrap_or("");
    let prefer_direct = remembered_direct(host).unwrap_or(false);
    let wait = Duration::from_secs(10);
    let first = tokio::time::timeout(wait, send_to(prefer_direct)).await.ok().and_then(Result::ok);
    if let Some(ref r) = first {
        if audio_usable(r) {
            remember_host_route(host, prefer_direct);
            return first;
        }
    }
    if let Ok(Ok(r)) = tokio::time::timeout(wait, send_to(!prefer_direct)).await {
        if audio_usable(&r) {
            remember_host_route(host, !prefer_direct);
            return Some(r);
        }
        return first.or(Some(r));
    }
    first
}

/// Fetches a podcast's audio for the WebView, pinning resolved CDN redirects across Range requests and
/// remembering per-host proxy vs direct preference to avoid repeated 10s stalls.
async fn fetch_audio(target: &Url, head: bool, range: Option<&str>, if_range: Option<&str>) -> Option<reqwest::Response> {
    if let Some(pinned) = pinned_url_for(target) {
        if let Some(r) = fetch_audio_with_route_memory(&pinned, head, range, if_range).await {
            if audio_usable(&r) {
                return Some(r);
            }
        }
        unpin_url(target);
    }

    let res = fetch_audio_with_route_memory(target, head, range, if_range).await;
    if let Some(ref r) = res {
        if audio_usable(r) {
            pin_url(target, r.url());
        }
    }
    res
}

async fn write_all_timed(sock: &mut TcpStream, bytes: &[u8]) -> Result<()> {
    tokio::time::timeout(STREAM_IDLE_TIMEOUT, sock.write_all(bytes))
        .await
        .map_err(|_| anyhow!("写入超时"))? // i18n-ignore
        .map_err(|e| anyhow!(e))
}

async fn serve_audio(sock: &mut TcpStream, target: &Url, head: bool, range: Option<&str>, if_range: Option<&str>) -> Result<()> {
    let Some(res) = fetch_audio(target, head, range, if_range).await else {
        let _ = write_all_timed(sock, format!("HTTP/1.1 502 Bad Gateway\r\n{CORS}Content-Length: 0\r\nConnection: close\r\n\r\n").as_bytes()).await;
        return Ok(());
    };
    let status = res.status();
    let sent = res.headers().get("content-type").and_then(|v| v.to_str().ok()).unwrap_or("");
    let kind = if status.is_success() { audio_type(sent, res.url()) } else { sent.to_string() };
    let mut extra = String::new();
    let encoded = res.headers().get("content-encoding").is_some_and(|v| v.as_bytes() != b"identity");
    for h in ["content-length", "content-range", "accept-ranges", "etag", "last-modified"] {
        if encoded && h == "content-length" { continue; }
        if let Some(v) = res.headers().get(h).and_then(|v| v.to_str().ok()) { extra.push_str(&format!("{h}: {v}\r\n")); }
    }
    if !res.headers().contains_key("accept-ranges") && status.as_u16() == 206 { extra.push_str("accept-ranges: bytes\r\n"); }
    write_all_timed(sock, format!("HTTP/1.1 {} {}\r\nContent-Type: {kind}\r\n{CORS}{extra}Cache-Control: no-store\r\nConnection: close\r\n\r\n", status.as_u16(), status.canonical_reason().unwrap_or("")).as_bytes()).await?;
    if head { return Ok(()); }
    let mut body = res.bytes_stream();
    loop {
        let next = tokio::time::timeout(STREAM_IDLE_TIMEOUT, body.next())
            .await
            .map_err(|_| anyhow!("读取音频流超时"))?; // i18n-ignore
        let Some(part) = next else { break };
        let chunk = part.map_err(|e| anyhow!(e))?;
        write_all_timed(sock, &chunk).await?;
    }
    Ok(())
}

/// The loopback address that plays a local media file (a cached video) over plain HTTP with Range support.
///
/// Why not the asset protocol: WKWebView plays a cached MP4 through `asset://` with pictures but no sound (its
/// `audioTracks` list stays empty although the file has an AAC track; seen with a yt-dlp merge, 0.3.20). The
/// same WebView plays HTTP media with sound, so local video goes through this server. Only a file the app
/// registers here is served, under this run's random token.
pub async fn local_file(path: &std::path::Path) -> Result<String> {
    if !path.is_file() { return Err(anyhow!("文件不存在")); }
    let id = {
        use std::hash::{Hash, Hasher};
        let mut h = std::collections::hash_map::DefaultHasher::new();
        path.hash(&mut h);
        format!("{:016x}", h.finish())
    };
    let ext = path.extension().and_then(|e| e.to_str()).unwrap_or("mp4").to_ascii_lowercase();
    LOCAL_FILES.lock().insert(id.clone(), path.to_path_buf());
    Ok(format!("{}/f/{id}.{ext}", base().await?))
}

/// The media type of a local file, from its extension.
fn local_type(path: &std::path::Path) -> &'static str {
    match path.extension().and_then(|e| e.to_str()).unwrap_or("").to_ascii_lowercase().as_str() {
        "mp4" | "m4v" => "video/mp4",
        "mov" => "video/quicktime",
        "webm" => "video/webm",
        "m4a" | "m4b" => "audio/mp4",
        "mp3" => "audio/mpeg",
        "aac" => "audio/aac",
        "wav" => "audio/wav",
        _ => "application/octet-stream",
    }
}

/// `bytes=a-b`, `bytes=a-` or `bytes=-n` against a file of `len` bytes, as an inclusive range.
fn byte_range(range: Option<&str>, len: u64) -> Option<(u64, u64)> {
    let spec = range?.trim().strip_prefix("bytes=")?.split(',').next()?.trim();
    let (a, b) = spec.split_once('-')?;
    if len == 0 { return None; }
    let (start, end) = if a.is_empty() {
        let n: u64 = b.parse().ok()?;
        (len.saturating_sub(n), len - 1)
    } else {
        let start: u64 = a.parse().ok()?;
        let end = if b.is_empty() { len - 1 } else { b.parse::<u64>().ok()?.min(len - 1) };
        (start, end)
    };
    (start <= end && start < len).then_some((start, end))
}

async fn serve_local(sock: &mut TcpStream, path: &std::path::Path, head: bool, range: Option<&str>) -> Result<()> {
    use tokio::io::AsyncSeekExt;
    let Ok(mut file) = tokio::fs::File::open(path).await else {
        write_all_timed(sock, format!("HTTP/1.1 404 Not Found\r\n{CORS}Content-Length: 0\r\nConnection: close\r\n\r\n").as_bytes()).await?;
        return Ok(());
    };
    let len = file.metadata().await?.len();
    let kind = local_type(path);
    let (status, start, end) = match (range.is_some(), byte_range(range, len)) {
        (true, Some((a, b))) => ("206 Partial Content", a, b),
        (true, None) => {
            write_all_timed(sock, format!("HTTP/1.1 416 Range Not Satisfiable\r\n{CORS}Content-Range: bytes */{len}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").as_bytes()).await?;
            return Ok(());
        }
        (false, _) => ("200 OK", 0, len.saturating_sub(1)),
    };
    let body_len = if len == 0 { 0 } else { end - start + 1 };
    let content_range = if status.starts_with("206") { format!("Content-Range: bytes {start}-{end}/{len}\r\n") } else { String::new() };
    write_all_timed(sock, format!("HTTP/1.1 {status}\r\nContent-Type: {kind}\r\n{CORS}Accept-Ranges: bytes\r\n{content_range}Content-Length: {body_len}\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n").as_bytes()).await?;
    if head || body_len == 0 { return Ok(()); }
    file.seek(std::io::SeekFrom::Start(start)).await?;
    let mut left = body_len;
    let mut buf = vec![0u8; 256 * 1024];
    while left > 0 {
        let want = buf.len().min(left as usize);
        let n = file.read(&mut buf[..want]).await?;
        if n == 0 { break; }
        // The WebView drops a range it no longer needs (a seek): stop quietly.
        if sock.write_all(&buf[..n]).await.is_err() { break; }
        left -= n as u64;
    }
    Ok(())
}

fn wrap(base: &str, url: &str) -> String { format!("{base}/p?u={}", urlencoding::encode(url)) }

/// For a player that plays HLS itself (macOS): only the top playlist comes through the proxy, trimmed to the
/// original-language audio; everything it lists is fetched from YouTube directly.
pub async fn master_only(url: &str) -> Result<String> { Ok(format!("{}/m?u={}", base().await?, urlencoding::encode(url))) }

static ATTR_URI: Lazy<Regex> = Lazy::new(|| Regex::new(r#"URI="([^"]+)""#).unwrap());

fn attr<'a>(line: &'a str, key: &str) -> Option<&'a str> {
    let bytes = line.as_bytes();
    let kbytes = key.as_bytes();
    let mut pos = 0usize;
    while pos < bytes.len() {
        let found = line[pos..].find(key)?;
        let start = pos + found;
        let boundary_ok = start == 0 || matches!(bytes[start - 1], b':' | b',' | b' ' | b'\t');
        let after = start + kbytes.len();
        if boundary_ok && bytes.get(after) == Some(&b'=') {
            let val_start = after + 1;
            if bytes.get(val_start) == Some(&b'"') {
                let rest = &line[val_start + 1..];
                let end = rest.find('"')?;
                return Some(&rest[..end]);
            }
            let rest = &line[val_start..];
            let end = rest.find(',').unwrap_or(rest.len());
            return Some(&rest[..end]);
        }
        pos = start + 1;
    }
    None
}

/// Videos with AI-dubbed tracks list one audio rendition per language, and the player picks by the system
/// language or the network's region, so a Chinese listener can get the Russian dub. Keeps only the original
/// language's renditions (YouTube names it "… original" / tags it `acont=original`; else the DEFAULT=YES one),
/// and drops variants left without audio. Anything unrecognised passes through unchanged.
pub fn original_audio_only(playlist: &str) -> String {
    let lines: Vec<&str> = playlist.lines().collect();
    let audio: Vec<&str> = lines.iter().copied().filter(|l| l.starts_with("#EXT-X-MEDIA:") && attr(l, "TYPE") == Some("AUDIO")).collect();
    let langs: std::collections::HashSet<&str> = audio.iter().filter_map(|l| attr(l, "LANGUAGE")).collect();
    if langs.len() < 2 { return playlist.to_string(); }
    let is_original = |l: &&str| attr(l, "NAME").is_some_and(|n| n.to_lowercase().contains("original"))
        || attr(l, "YT-EXT-XTAGS").is_some_and(|x| x.contains("acont=original"));
    let Some(keep) = audio.iter().find(|l| is_original(l)).or_else(|| audio.iter().find(|l| attr(l, "DEFAULT") == Some("YES"))).and_then(|l| attr(l, "LANGUAGE")) else {
        return playlist.to_string();
    };
    let groups: std::collections::HashSet<&str> = audio.iter().filter(|l| attr(l, "LANGUAGE") == Some(keep)).filter_map(|l| attr(l, "GROUP-ID")).collect();
    let any_default_yes = audio.iter().any(|l| attr(l, "LANGUAGE") == Some(keep) && attr(l, "DEFAULT") == Some("YES"));
    let mut promoted_default = any_default_yes;
    let mut out: Vec<String> = Vec::with_capacity(lines.len());
    let mut skip_next = false;
    for l in &lines {
        if skip_next {
            if !l.starts_with('#') && !l.trim().is_empty() {
                skip_next = false;
            }
            continue;
        }
        if l.starts_with("#EXT-X-MEDIA:") && attr(l, "TYPE") == Some("AUDIO") {
            if attr(l, "LANGUAGE").is_some_and(|x| x != keep) { continue; }
            if !promoted_default {
                promoted_default = true;
                if l.contains("DEFAULT=NO") {
                    out.push(l.replacen("DEFAULT=NO", "DEFAULT=YES", 1));
                    continue;
                }
                if attr(l, "DEFAULT").is_none() {
                    out.push(format!("{l},DEFAULT=YES"));
                    continue;
                }
            }
        }
        if l.starts_with("#EXT-X-STREAM-INF:") {
            if let Some(g) = attr(l, "AUDIO") { if !groups.contains(g) { skip_next = true; continue; } }
        }
        out.push((*l).to_string());
    }
    let mut s = out.join("\n");
    if playlist.ends_with('\n') { s.push('\n'); }
    s
}

/// Every URI in a playlist made absolute (no proxy): for the master served to a native player.
fn absolute(playlist: &str, from: &Url) -> String {
    let abs = |u: &str| from.join(u.trim()).map(|x| x.to_string()).unwrap_or_else(|_| u.to_string());
    playlist.lines().map(|line| {
        if line.starts_with('#') { ATTR_URI.replace_all(line, |c: &regex::Captures| format!(r#"URI="{}""#, abs(&c[1]))).to_string() }
        else if line.trim().is_empty() { line.to_string() }
        else { abs(line) }
    }).collect::<Vec<_>>().join("\n")
}

fn allowed(url: &Url) -> bool {
    url.scheme() == "https" && url.host_str().is_some_and(|h| h == "youtube.com" || h.ends_with(".youtube.com") || h.ends_with(".googlevideo.com"))
}

/// Points every URI in a playlist (entry lines and `URI="…"` attributes) back through the proxy.
fn rewrite(playlist: &str, from: &Url, base: &str) -> String {
    let abs = |u: &str| from.join(u.trim()).map(|x| wrap(base, x.as_str())).unwrap_or_else(|_| u.to_string());
    playlist.lines().map(|line| {
        if line.starts_with('#') { ATTR_URI.replace_all(line, |c: &regex::Captures| format!(r#"URI="{}""#, abs(&c[1]))).to_string() }
        else if line.trim().is_empty() { line.to_string() }
        else { abs(line) }
    }).collect::<Vec<_>>().join("\n")
}

const CORS: &str = "Access-Control-Allow-Origin: *\r\nAccess-Control-Allow-Headers: Range, If-Range\r\nAccess-Control-Expose-Headers: Content-Length, Content-Range, Accept-Ranges\r\n";

async fn send_yt_media(target: &Url, head: bool, range: Option<&str>, if_range: Option<&str>, extra_headers: &[(String, String)]) -> Option<reqwest::Response> {
    let wait = Duration::from_secs(15);
    for attempt in 0..2 {
        if attempt > 0 { tokio::time::sleep(Duration::from_millis(250)).await; }
        let c = net::client();
        let mut req = if head { c.head(target.clone()) } else { c.get(target.clone()) };
        req = req.header("Accept-Encoding", "identity");
        for (k, v) in extra_headers {
            if k.eq_ignore_ascii_case("user-agent") || k.eq_ignore_ascii_case("origin") || k.eq_ignore_ascii_case("referer") {
                req = req.header(k.as_str(), v.as_str());
            }
        }
        if let Some(r) = range { req = req.header("Range", r); }
        if let Some(ir) = if_range { req = req.header("If-Range", ir); }
        match tokio::time::timeout(wait, req.send()).await {
            Ok(Ok(r)) if !r.status().is_server_error() => return Some(r),
            Ok(Ok(r)) if attempt == 1 => return Some(r),
            _ => {}
        }
    }
    None
}

async fn serve(mut sock: TcpStream, token: &str, base: &str) -> Result<()> {
    let mut buf = Vec::with_capacity(4096);
    let mut chunk = [0u8; 4096];
    let read_head = tokio::time::timeout(Duration::from_secs(5), async {
        while !buf.windows(4).any(|w| w == b"\r\n\r\n") {
            let n = sock.read(&mut chunk).await?;
            if n == 0 || buf.len() > 32 * 1024 { return Ok(false); }
            buf.extend_from_slice(&chunk[..n]);
        }
        Ok::<_, anyhow::Error>(true)
    }).await;
    match read_head {
        Ok(Ok(true)) => {}
        Ok(Ok(false)) => return Ok(()),
        Ok(Err(e)) => return Err(e),
        Err(_) => return Ok(()),
    }
    let head = String::from_utf8_lossy(&buf);
    let mut lines = head.split("\r\n");
    let mut first = lines.next().unwrap_or("").split(' ');
    let (method, path) = (first.next().unwrap_or(""), first.next().unwrap_or(""));
    let mut range: Option<String> = None;
    let mut if_range: Option<String> = None;
    for l in lines {
        if let Some((k, v)) = l.split_once(':') {
            if k.eq_ignore_ascii_case("range") { range = Some(v.trim().to_string()); }
            else if k.eq_ignore_ascii_case("if-range") { if_range = Some(v.trim().to_string()); }
        }
    }
    if method == "OPTIONS" {
        write_all_timed(&mut sock, format!("HTTP/1.1 204 No Content\r\n{CORS}Connection: close\r\n\r\n").as_bytes()).await?;
        return Ok(());
    }
    if let Some(name) = path.strip_prefix(&format!("/{token}/f/")) {
        let id = name.split(['.', '?']).next().unwrap_or("");
        let file = LOCAL_FILES.lock().get(id).cloned();
        let Some(file) = file else {
            write_all_timed(&mut sock, b"HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").await?;
            return Ok(());
        };
        return serve_local(&mut sock, &file, method == "HEAD", range.as_deref()).await;
    }
    if let Some(u) = path.strip_prefix(&format!("/{token}/a?u=")) {
        let target = urlencoding::decode(u).ok().and_then(|u| Url::parse(&u).ok()).filter(audio_allowed);
        let Some(target) = target else {
            write_all_timed(&mut sock, b"HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").await?;
            return Ok(());
        };
        return serve_audio(&mut sock, &target, method == "HEAD", range.as_deref(), if_range.as_deref()).await;
    }
    let master = path.starts_with(&format!("/{token}/m?u="));
    let target = path.strip_prefix(&format!("/{token}/p?u=")).or_else(|| path.strip_prefix(&format!("/{token}/m?u=")))
        .and_then(|u| urlencoding::decode(u).ok())
        .and_then(|u| Url::parse(&u).ok())
        .filter(allowed);
    let Some(target) = target else {
        write_all_timed(&mut sock, b"HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").await?;
        return Ok(());
    };
    let is_head = method == "HEAD";
    let custom_headers = headers_for(&target);
    let Some(res) = send_yt_media(&target, is_head, range.as_deref(), if_range.as_deref(), &custom_headers).await else {
        write_all_timed(&mut sock, format!("HTTP/1.1 502 Bad Gateway\r\n{CORS}Content-Length: 0\r\nConnection: close\r\n\r\n").as_bytes()).await?;
        return Ok(());
    };
    let status = res.status();
    let final_url = res.url().clone();
    let kind = res.headers().get("content-type").and_then(|v| v.to_str().ok()).unwrap_or("application/octet-stream").to_string();
    let is_playlist = status.is_success()
        && (kind.to_ascii_lowercase().contains("mpegurl")
            || final_url.path().ends_with(".m3u8")
            || final_url.path().contains("/manifest/hls")
            || target.path().ends_with(".m3u8")
            || target.path().contains("/manifest/hls"));
    if is_playlist {
        if is_head {
            write_all_timed(&mut sock, format!("HTTP/1.1 {} {}\r\nContent-Type: application/vnd.apple.mpegurl\r\n{CORS}Cache-Control: no-store\r\nConnection: close\r\n\r\n", status.as_u16(), status.canonical_reason().unwrap_or("")).as_bytes()).await?;
            return Ok(());
        }
        let raw_text = tokio::time::timeout(STREAM_IDLE_TIMEOUT, res.text()).await.map_err(|_| anyhow!("读取清单超时"))??; // i18n-ignore
        let text = original_audio_only(&raw_text);
        let body = if master { absolute(&text, &final_url) } else { rewrite(&text, &final_url, base) };
        write_all_timed(&mut sock, format!("HTTP/1.1 {} {}\r\nContent-Type: application/vnd.apple.mpegurl\r\n{CORS}Content-Length: {}\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n", status.as_u16(), status.canonical_reason().unwrap_or(""), body.len()).as_bytes()).await?;
        write_all_timed(&mut sock, body.as_bytes()).await?;
        return Ok(());
    }
    let mut extra = String::new();
    let encoded = res.headers().get("content-encoding").is_some_and(|v| v.as_bytes() != b"identity");
    for h in ["content-length", "content-range", "accept-ranges"] {
        if encoded && h == "content-length" { continue; }
        if let Some(v) = res.headers().get(h).and_then(|v| v.to_str().ok()) { extra.push_str(&format!("{h}: {v}\r\n")); }
    }
    if !res.headers().contains_key("accept-ranges") && status.as_u16() == 206 { extra.push_str("accept-ranges: bytes\r\n"); }
    write_all_timed(&mut sock, format!("HTTP/1.1 {} {}\r\nContent-Type: {kind}\r\n{CORS}{extra}Connection: close\r\n\r\n", status.as_u16(), status.canonical_reason().unwrap_or("")).as_bytes()).await?;
    if is_head { return Ok(()); }
    let mut body = res.bytes_stream();
    loop {
        let next = tokio::time::timeout(STREAM_IDLE_TIMEOUT, body.next())
            .await
            .map_err(|_| anyhow!("读取媒体流超时"))?; // i18n-ignore
        let Some(part) = next else { break };
        let chunk = part.map_err(|e| anyhow!(e))?;
        write_all_timed(&mut sock, &chunk).await?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn playlists_point_back_through_the_proxy() {
        let from = Url::parse("https://manifest.googlevideo.com/api/manifest/hls_variant/id/1/file/index.m3u8").unwrap();
        let p = "#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,URI=\"https://manifest.googlevideo.com/a/index.m3u8\"\n#EXT-X-STREAM-INF:BANDWIDTH=1\nhttps://manifest.googlevideo.com/v/index.m3u8\nseg/1.ts\n";
        let out = rewrite(p, &from, "http://127.0.0.1:1/t");
        assert!(out.contains(r#"URI="http://127.0.0.1:1/t/p?u=https%3A%2F%2Fmanifest.googlevideo.com%2Fa%2Findex.m3u8""#), "{out}");
        assert!(out.contains("\nhttp://127.0.0.1:1/t/p?u=https%3A%2F%2Fmanifest.googlevideo.com%2Fv%2Findex.m3u8\n"));
        assert!(out.contains("file%2Fseg%2F1.ts"));
        assert!(out.starts_with("#EXTM3U\n#EXT-X-MEDIA"));
    }
    #[test]
    fn dubbed_audio_is_dropped_original_kept() {
        let p = "#EXTM3U\n\
#EXT-X-MEDIA:URI=\"https://m/a/ru.m3u8\",TYPE=AUDIO,GROUP-ID=\"234-ru\",NAME=\"Russian\",DEFAULT=NO,AUTOSELECT=YES,LANGUAGE=\"ru\"\n\
#EXT-X-MEDIA:URI=\"https://m/a/en.m3u8\",TYPE=AUDIO,GROUP-ID=\"234-en\",NAME=\"English (US) original\",DEFAULT=NO,AUTOSELECT=YES,LANGUAGE=\"en-US\"\n\
#EXT-X-STREAM-INF:BANDWIDTH=1,AUDIO=\"234-ru\"\n\
# comment between inf and uri\n\
https://m/v/ru-720.m3u8\n\
#EXT-X-STREAM-INF:BANDWIDTH=1,AUDIO=\"234-en\"\n\
https://m/v/en-720.m3u8\n";
        let out = original_audio_only(p);
        assert!(!out.contains("ru.m3u8") && !out.contains("ru-720"), "{out}");
        assert!(out.contains("en.m3u8") && out.contains("en-720"), "{out}");
        assert!(out.contains("DEFAULT=YES"), "{out}");
        // One language: untouched.
        let single = "#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID=\"a\",LANGUAGE=\"en\",URI=\"x\"\n#EXT-X-STREAM-INF:AUDIO=\"a\"\nv.m3u8\n";
        assert_eq!(original_audio_only(single), single);
        // Several languages, none marked: untouched rather than guessing.
        let unmarked = "#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID=\"a\",LANGUAGE=\"en\",URI=\"x\"\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID=\"b\",LANGUAGE=\"ru\",URI=\"y\"\n";
        assert_eq!(original_audio_only(unmarked), unmarked);
    }

    #[test]
    fn audio_types_from_the_file_when_the_host_is_vague() {
        let u = |s: &str| Url::parse(s).unwrap();
        assert_eq!(audio_type("application/octet-stream", &u("https://a.b/x/ep.m4a?t=1")), "audio/mp4");
        assert_eq!(audio_type("text/plain; charset=utf-8", &u("https://a.b/ep")), "audio/mpeg");
        assert_eq!(audio_type("audio/x-m4a", &u("https://a.b/ep.mp3")), "audio/x-m4a");
        assert!(audio_allowed(&u("http://open.live.bbc.co.uk/x.mp3")));
        assert!(!audio_allowed(&u("file:///etc/passwd")));
    }

    /// The proxy server lives on the runtime that first starts it. Each `#[tokio::test]` has its own runtime,
    /// which stops when that test ends and takes the server with it; tests that talk to the server share this one.
    static RT: Lazy<tokio::runtime::Runtime> = Lazy::new(|| tokio::runtime::Builder::new_multi_thread().enable_all().build().unwrap());

    #[test]
    fn local_file_route_serves_ranges_only_for_registered_files() { RT.block_on(async {
        let dir = std::env::temp_dir().join(format!("subcast-local-{}", uuid::Uuid::new_v4().simple()));
        std::fs::create_dir_all(&dir).unwrap();
        let f = dir.join("v.mp4");
        std::fs::write(&f, (0u8..=255).cycle().take(5000).collect::<Vec<u8>>()).unwrap();
        let url = local_file(&f).await.unwrap();
        assert!(url.starts_with("http://127.0.0.1:") && url.contains("/f/") && url.ends_with(".mp4"), "{url}");
        let c = reqwest::Client::builder().no_proxy().build().unwrap();
        let r = c.get(&url).header("Range", "bytes=10-19").send().await.unwrap();
        assert_eq!(r.status().as_u16(), 206);
        assert_eq!(r.headers()["content-range"], "bytes 10-19/5000");
        assert_eq!(r.headers()["content-type"], "video/mp4");
        assert_eq!(r.bytes().await.unwrap().to_vec(), (10u8..20).collect::<Vec<u8>>());
        let full = c.get(&url).send().await.unwrap();
        assert_eq!(full.status().as_u16(), 200);
        assert_eq!(full.bytes().await.unwrap().len(), 5000);
        assert_eq!(c.get(&url).header("Range", "bytes=9000-").send().await.unwrap().status().as_u16(), 416);
        let bad = url.rsplit_once("/f/").unwrap().0.to_string() + "/f/0000000000000000.mp4";
        assert_eq!(c.get(&bad).send().await.unwrap().status().as_u16(), 403);
        let _ = std::fs::remove_dir_all(&dir);
    }) }

    #[test]
    fn byte_ranges() {
        assert_eq!(byte_range(Some("bytes=0-"), 100), Some((0, 99)));
        assert_eq!(byte_range(Some("bytes=10-20"), 100), Some((10, 20)));
        assert_eq!(byte_range(Some("bytes=-10"), 100), Some((90, 99)));
        assert_eq!(byte_range(Some("bytes=90-500"), 100), Some((90, 99)));
        assert_eq!(byte_range(Some("bytes=100-"), 100), None);
        assert_eq!(byte_range(None, 100), None);
    }

    #[test]
    fn audio_route_needs_the_token() { RT.block_on(async {
        let good = audio("https://example.com/ep.mp3").await.unwrap();
        assert!(good.starts_with("http://127.0.0.1:") && good.contains("/a?u=https%3A%2F%2Fexample.com%2Fep.mp3"), "{good}");
        assert!(audio("file:///etc/passwd").await.is_err());
        let token = good.split('/').nth(3).unwrap();
        let wrong = good.replacen(token, "00000000000000000000000000000000", 1);
        let res = reqwest::Client::new().get(&wrong).send().await.unwrap();
        assert_eq!(res.status().as_u16(), 403);
    }) }

    #[test]
    fn only_youtube_hosts() {
        assert!(allowed(&Url::parse("https://rr1---sn-abc.googlevideo.com/videoplayback?x=1").unwrap()));
        assert!(!allowed(&Url::parse("https://example.com/x.m3u8").unwrap()));
        assert!(!allowed(&Url::parse("http://manifest.googlevideo.com/x").unwrap()));
        assert!(!allowed(&Url::parse("https://googlevideo.com.evil.net/x").unwrap()));
    }
}

#[cfg(test)]
mod live {
    /// HLS_URL: a fresh YouTube HLS manifest (from yt-dlp). Serves it for 50 s and prints the proxied address,
    /// so a browser with hls.js can play it (as WebView2 does).
    #[tokio::test]
    #[ignore]
    async fn serve_for_a_browser() {
        let url = super::proxied(&std::env::var("HLS_URL").unwrap()).await.unwrap();
        std::fs::write("/tmp/proxied-hls.txt", &url).unwrap();
        println!("{url}");
        tokio::time::sleep(std::time::Duration::from_secs(50)).await;
    }

    /// AUDIO_URLS: a JSON file of `[{show, url}]`. Sets a dead proxy (as if the one set in SubCast refused the
    /// host), writes the list with every address going through the audio route next to it (`.proxied.json`), and
    /// serves for AUDIO_SECS, so a WebKit page can play them.
    #[tokio::test]
    #[ignore]
    async fn serve_audio_behind_a_dead_proxy() {
        let Ok(file) = std::env::var("AUDIO_URLS") else { return };
        crate::net::set_proxy("http://127.0.0.1:1").unwrap();
        let mut list: Vec<serde_json::Value> = serde_json::from_str(&std::fs::read_to_string(&file).unwrap()).unwrap();
        for item in &mut list {
            let url = item["url"].as_str().unwrap().to_string();
            item["url"] = super::audio(&url).await.unwrap().into();
        }
        std::fs::write(format!("{file}.proxied.json"), serde_json::to_string(&list).unwrap()).unwrap();
        let secs = std::env::var("AUDIO_SECS").ok().and_then(|s| s.parse().ok()).unwrap_or(120);
        tokio::time::sleep(std::time::Duration::from_secs(secs)).await;
    }

    /// HLS_VIDEO: a YouTube id with AI-dubbed audio. Gets its HLS address the way the app does, serves the
    /// master through `master_only`, and has ffprobe play it: prints the audio languages left.
    #[tokio::test]
    #[ignore]
    async fn native_master_keeps_original_audio() {
        let Ok(id) = std::env::var("HLS_VIDEO") else { return };
        let data = dirs::data_dir().unwrap().join("ai.qiaomu.subcast");
        crate::asr::streams::init(&data);
        let bin = crate::asr::find_ytdlp(&data).unwrap();
        let url = crate::asr::youtube_stream_url(&bin, &id, true, true).await.unwrap();
        println!("source: {}", &url[..url.len().min(90)]);
        let raw = crate::net::client().get(&url).send().await.unwrap().text().await.unwrap();
        let langs = |p: &str| p.lines().filter(|l| l.starts_with("#EXT-X-MEDIA") && l.contains("TYPE=AUDIO")).filter_map(|l| super::attr(l, "LANGUAGE").map(String::from)).collect::<std::collections::BTreeSet<_>>();
        println!("audio languages in YouTube's master: {:?}", langs(&raw));
        println!("after filtering: {:?}", langs(&super::original_audio_only(&raw)));
        let local = super::master_only(&url).await.unwrap();
        let ff = crate::videoclip::find_ffmpeg(&data).unwrap();
        let probe = ff.with_file_name("ffprobe");
        let probe = if probe.exists() { probe } else { std::path::PathBuf::from("/opt/homebrew/bin/ffprobe") };
        let out = tokio::process::Command::new(probe).args(["-v", "error", "-show_entries", "stream=codec_type,codec_name:stream_tags=language,variant_bitrate", "-of", "compact", &local]).output().await.unwrap();
        println!("ffprobe via proxy (ok={}):\n{}{}", out.status.success(), String::from_utf8_lossy(&out.stdout).lines().take(12).collect::<Vec<_>>().join("\n"), String::from_utf8_lossy(&out.stderr).lines().take(3).collect::<Vec<_>>().join("\n"));
    }
}
