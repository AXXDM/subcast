//! Bringing subscriptions in and out.
//!
//! YouTube, from the browser the listener is signed in with: the app's own yt-dlp copies that browser's YouTube
//! cookies into a file (it knows how to read Chrome, Edge, Brave, Firefox and Safari), the channels page
//! (youtube.com/feed/channels) is read with them, and the cookie file is deleted at once. Nothing leaves the
//! computer except the request to YouTube itself. Files (OPML, Google Takeout CSV, NewPipe and FreeTube exports)
//! are parsed in the front end; OPML export is written here.
use crate::net;
use anyhow::{anyhow, Result};
use serde::Serialize;
use serde_json::{json, Value};
use std::path::Path;

#[derive(Serialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Channel { pub id: String, pub title: String, pub thumbnail: String }

/// Authenticated cookies that indicate an actual signed-in YouTube session (not just guest `YSC`/`GPS`).
pub fn has_youtube_login_cookie(file: &str) -> bool {
    for line in file.lines() {
        let line = line.strip_prefix("#HttpOnly_").unwrap_or(line);
        if line.starts_with('#') || line.trim().is_empty() { continue; }
        let f: Vec<&str> = line.split('\t').collect();
        if f.len() < 7 { continue; }
        let host = f[0].trim_start_matches('.');
        if host != "youtube.com" && !host.ends_with(".youtube.com") { continue; }
        let name = f[5].trim();
        let val = f[6].trim();
        if val.is_empty() { continue; }
        if matches!(name, "LOGIN_INFO" | "SAPISID" | "__Secure-3PAPISID" | "SID" | "__Secure-3PSID") {
            return true;
        }
    }
    false
}

/// Netscape cookie file -> "name=value; …" for one site (and its subdomains), deduplicated cleanly.
fn cookie_header(file: &str, domain: &str) -> (String, Option<String>) {
    let mut pairs: Vec<(String, String)> = Vec::new();
    let mut sapisid = None;
    for line in file.lines() {
        let line = line.strip_prefix("#HttpOnly_").unwrap_or(line);
        if line.starts_with('#') || line.trim().is_empty() { continue; }
        let f: Vec<&str> = line.split('\t').collect();
        if f.len() < 7 { continue; }
        let host = f[0].trim_start_matches('.');
        if host != domain && !domain.ends_with(&format!(".{host}")) && !host.ends_with(domain) { continue; }
        let name = f[5].trim().to_string();
        let val = f[6].trim().to_string();
        if name == "SAPISID" || (name == "__Secure-3PAPISID" && sapisid.is_none()) {
            sapisid = Some(val.clone());
        }
        if let Some(pos) = pairs.iter().position(|(k, _)| k == &name) {
            pairs[pos].1 = val;
        } else {
            pairs.push((name, val));
        }
    }
    let header = pairs
        .into_iter()
        .map(|(k, v)| format!("{k}={v}"))
        .collect::<Vec<_>>()
        .join("; ");
    (header, sapisid)
}

/// The header YouTube's own web client sends with signed-in API calls.
fn sapisid_hash(sapisid: &str) -> String {
    use sha1::{Digest, Sha1};
    let ts = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_secs();
    let origin = "https://www.youtube.com";
    format!("SAPISIDHASH {ts}_{}", hex::encode(Sha1::digest(format!("{ts} {sapisid} {origin}").as_bytes())))
}

/// The JSON object assigned after `marker` in a page (`var ytInitialData = {…};`).
fn embedded_json(page: &str, marker: &str) -> Option<Value> {
    let start = page.find(marker)? + marker.len();
    let rest = page[start..].trim_start().trim_start_matches('=').trim_start();
    let mut de = serde_json::Deserializer::from_str(rest).into_iter::<Value>();
    de.next()?.ok()
}

const USER_AGENT: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/138.0.0.0 Safari/537.36";

/// Every channel the page lists, and the token for the next page if there is one.
pub fn channels_in(data: &Value) -> (Vec<Channel>, Option<String>) {
    let mut out = Vec::new();
    let mut next = None;
    fn norm_thumb(thumb: &str) -> String {
        if thumb.starts_with("//") { format!("https:{thumb}") } else { thumb.to_string() }
    }
    fn walk(v: &Value, out: &mut Vec<Channel>, next: &mut Option<String>) {
        match v {
            Value::Object(m) => {
                if let Some(c) = m
                    .get("channelRenderer")
                    .or_else(|| m.get("gridChannelRenderer"))
                    .or_else(|| m.get("compactChannelRenderer"))
                {
                    let id = c["channelId"].as_str().unwrap_or("").to_string();
                    let title = c["title"]["simpleText"].as_str().map(str::to_string)
                        .or_else(|| c["title"]["runs"][0]["text"].as_str().map(str::to_string)).unwrap_or_default();
                    let thumb = c["thumbnail"]["thumbnails"].as_array().and_then(|a| a.last()).and_then(|t| t["url"].as_str()).unwrap_or("");
                    let thumbnail = norm_thumb(thumb);
                    if id.starts_with("UC") && !out.iter().any(|x: &Channel| x.id == id) { out.push(Channel { id, title, thumbnail }); }
                    return;
                }
                if let Some(l) = m.get("lockupViewModel") {
                    let id = l["contentId"].as_str().unwrap_or("");
                    if id.starts_with("UC") {
                        let title = l["metadata"]["lockupMetadataViewModel"]["title"]["content"]
                            .as_str()
                            .unwrap_or("")
                            .to_string();
                        let thumb = l["contentImage"]["decoratedAvatarViewModel"]["avatar"]["avatarViewModel"]["image"]["sources"]
                            .as_array()
                            .or_else(|| l["contentImage"]["thumbnailViewModel"]["image"]["sources"].as_array())
                            .and_then(|a| a.last())
                            .and_then(|t| t["url"].as_str())
                            .unwrap_or("");
                        if !out.iter().any(|x: &Channel| x.id == id) {
                            out.push(Channel { id: id.to_string(), title, thumbnail: norm_thumb(thumb) });
                        }
                        return;
                    }
                }
                if let Some(tok) = m.get("continuationCommand").and_then(|c| c["token"].as_str()) { *next = Some(tok.to_string()); }
                for x in m.values() { walk(x, out, next); }
            }
            Value::Array(a) => for x in a { walk(x, out, next) },
            _ => {}
        }
    }
    walk(data, &mut out, &mut next);
    (out, next)
}

/// Text the interface looks for to offer the 「打开系统设置」 button (i18n: matched on the backend wording).
pub const NEEDS_ACCESS: &str = "需要你允许 SubCast 读取"; // i18n-ignore (the interface shows its own text)

fn browser_name(browser: &str) -> &'static str {
    match browser { "chrome" => "Chrome", "safari" => "Safari", "edge" => "Edge", "firefox" => "Firefox", "brave" => "Brave", "chromium" => "Chromium", "opera" => "Opera", "vivaldi" => "Vivaldi", _ => "浏览器" }
}

fn browser_dir(browser: &str) -> Option<std::path::PathBuf> {
    #[cfg(target_os = "macos")]
    {
        let home = dirs::home_dir()?;
        let sub = match browser {
            "chrome" => "Library/Application Support/Google/Chrome",
            "edge" => "Library/Application Support/Microsoft Edge",
            "brave" => "Library/Application Support/BraveSoftware/Brave-Browser",
            "chromium" => "Library/Application Support/Chromium",
            "vivaldi" => "Library/Application Support/Vivaldi",
            "opera" => "Library/Application Support/com.operasoftware.Opera",
            "firefox" => "Library/Application Support/Firefox/Profiles",
            "safari" => "Library/Containers/com.apple.Safari/Data/Library/Cookies",
            _ => return None,
        };
        return Some(home.join(sub));
    }
    #[cfg(target_os = "windows")]
    {
        let local = dirs::data_local_dir()?;
        let roaming = dirs::config_dir()?;
        let path = match browser {
            "chrome" => local.join("Google/Chrome/User Data"),
            "edge" => local.join("Microsoft/Edge/User Data"),
            "brave" => local.join("BraveSoftware/Brave-Browser/User Data"),
            "chromium" => local.join("Chromium/User Data"),
            "vivaldi" => local.join("Vivaldi/User Data"),
            "opera" => roaming.join("Opera Software/Opera Stable"),
            "firefox" => roaming.join("Mozilla/Firefox/Profiles"),
            _ => return None,
        };
        return Some(path);
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        let _ = browser;
        None
    }
}

fn discover_browser_profiles(browser: &str) -> Vec<String> {
    let Some(dir) = browser_dir(browser) else { return Vec::new() };
    let Ok(entries) = std::fs::read_dir(&dir) else { return Vec::new() };
    let mut found: Vec<(std::time::SystemTime, String)> = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_dir() { continue; }
        let name = entry.file_name().to_string_lossy().into_owned();
        if matches!(name.as_str(), "System Profile" | "Guest Profile" | "Snapshots" | "ShaderCache" | "Crashpad") {
            continue;
        }
        let cookie_file = if browser == "firefox" {
            let p = path.join("cookies.sqlite");
            if p.is_file() { Some(p) } else { None }
        } else {
            let p1 = path.join("Network/Cookies");
            let p2 = path.join("Cookies");
            if p1.is_file() { Some(p1) } else if p2.is_file() { Some(p2) } else { None }
        };
        if let Some(cf) = cookie_file {
            let mtime = std::fs::metadata(&cf)
                .and_then(|m| m.modified())
                .unwrap_or(std::time::SystemTime::UNIX_EPOCH);
            found.push((mtime, name));
        }
    }
    found.sort_by(|a, b| b.0.cmp(&a.0));
    found.truncate(if browser == "firefox" { 4 } else { 6 });
    found.into_iter().map(|(_, n)| n).collect()
}

/// macOS (26 and later) guards other apps' data. yt-dlp is a child process: when it is blocked it gets no prompt
/// and only reports "could not find … cookies". So SubCast itself opens the browser's cookie store first: macOS
/// then asks the listener on SubCast's behalf, and a refusal becomes a clear message with a way to Settings.
pub fn ensure_browser_access(browser: &str) -> Result<()> {
    #[cfg(target_os = "macos")]
    {
        use std::io::ErrorKind;
        let name = browser_name(browser);
        let Some(dir) = browser_dir(browser) else { return Ok(()) };
        let denied = || anyhow!("{NEEDS_ACCESS} {name} 的数据：在 系统设置 › 隐私与安全性 › 文件和文件夹 里，打开 SubCast 下的「{name}」，然后重试"); // i18n-ignore (the interface shows its own text)
        let entries = match std::fs::read_dir(&dir) {
            Ok(e) => e,
            Err(e) if e.kind() == ErrorKind::NotFound => return Err(anyhow!("没有找到 {name} 的数据，这台电脑可能没有用过 {name}。换一个浏览器试试")), // i18n-ignore (the interface shows its own text)
            Err(e) if e.kind() == ErrorKind::PermissionDenied => return Err(denied()),
            Err(_) => return Ok(()),
        };
        // Open one cookie database (the file itself is what macOS guards in some versions).
        let mut cands: Vec<std::path::PathBuf> = vec![dir.join("Cookies.binarycookies")];
        for e in entries.flatten() {
            let p = e.path();
            cands.extend([p.join("Cookies"), p.join("Network/Cookies"), p.join("cookies.sqlite")]);
        }
        for c in cands.iter().filter(|c| c.exists()) {
            match std::fs::File::open(c) {
                Ok(_) => return Ok(()),
                Err(e) if e.kind() == ErrorKind::PermissionDenied => return Err(denied()),
                Err(_) => continue,
            }
        }
    }
    let _ = browser;
    Ok(())
}

/// Opens System Settings at Privacy & Security › Files and Folders (macOS).
pub fn open_privacy_settings() -> Result<()> {
    #[cfg(target_os = "macos")]
    std::process::Command::new("open").arg("x-apple.systempreferences:com.apple.preference.security?Privacy_FilesAndFolders").spawn()?;
    Ok(())
}

async fn youtube_subscriptions_from_jar_text(jar_text: &str, from_subcast: bool) -> Result<Vec<Channel>> {
    let (mut cookie, sapisid) = cookie_header(jar_text, "www.youtube.com");
    if cookie.is_empty() || !has_youtube_login_cookie(jar_text) {
        return Err(anyhow!(if from_subcast {
            "SubCast 里的 YouTube 登录已失效，请重新登录后再试"
        } else {
            "这个浏览器里没有登录 YouTube"
        }));
    }
    if !cookie.contains("SOCS=") {
        cookie.push_str("; SOCS=CAESHAgBEhJnd3NfMjAyMzA4MTAtMF9SQzIaAmVuIAEaBgiAo_CmBg");
    }
    let res = net::client()
        .get("https://www.youtube.com/feed/channels")
        .header("Cookie", &cookie)
        .header("User-Agent", USER_AGENT)
        .header("Accept-Language", "en-US,en;q=0.9")
        .send()
        .await?;
    if !res.status().is_success() {
        return Err(anyhow!("读取 YouTube 订阅页失败（HTTP {}）", res.status().as_u16()));
    }
    let page = res.text().await?;
    let ytcfg = embedded_json(&page, "ytcfg.set(");
    let version = ytcfg
        .as_ref()
        .and_then(|c| c["INNERTUBE_CLIENT_VERSION"].as_str().map(str::to_string))
        .unwrap_or_else(|| "2.20260101.00.00".into());
    let api_key = ytcfg
        .as_ref()
        .and_then(|c| c["INNERTUBE_API_KEY"].as_str().map(str::to_string));
    let session_index = ytcfg
        .as_ref()
        .and_then(|c| c["SESSION_INDEX"].as_str().map(str::to_string).or_else(|| c["SESSION_INDEX"].as_u64().map(|n| n.to_string())))
        .unwrap_or_else(|| "0".into());
    let delegated_id = ytcfg
        .as_ref()
        .and_then(|c| c["DELEGATED_SESSION_ID"].as_str().map(str::to_string))
        .filter(|s| !s.is_empty());

    let (mut all, mut next) = match embedded_json(&page, "ytInitialData") {
        Some(data) => channels_in(&data),
        None => (Vec::new(), None),
    };

    let browse_url = match &api_key {
        Some(k) if !k.is_empty() => format!("https://www.youtube.com/youtubei/v1/browse?key={k}&prettyPrint=false"),
        _ => "https://www.youtube.com/youtubei/v1/browse?prettyPrint=false".to_string(),
    };
    let send_browse = |payload: Value| {
        let mut req = net::client()
            .post(&browse_url)
            .header("Cookie", &cookie)
            .header("User-Agent", USER_AGENT)
            .header("X-Origin", "https://www.youtube.com")
            .header("Origin", "https://www.youtube.com")
            .header("Accept-Language", "en-US,en;q=0.9")
            .header("X-Youtube-Client-Name", "1")
            .header("X-Youtube-Client-Version", &version)
            .header("X-Goog-AuthUser", &session_index)
            .json(&payload);
        if let Some(ref pid) = delegated_id {
            req = req.header("X-Goog-PageId", pid);
        }
        if let Some(s) = &sapisid {
            req = req.header("Authorization", sapisid_hash(s));
        }
        req.send()
    };

    // Fallback to direct InnerTube browseId=FEchannels when SSR ytInitialData is empty or stripped.
    if all.is_empty() && next.is_none() && sapisid.is_some() {
        let resp = send_browse(json!({
            "context": { "client": { "clientName": "WEB", "clientVersion": version, "hl": "en" } },
            "browseId": "FEchannels"
        }))
        .await?;
        if resp.status().is_success() {
            let v: Value = resp.json().await?;
            let (ch, tok) = channels_in(&v);
            all = ch;
            next = tok;
        }
    }

    if all.is_empty() && next.is_none() {
        return Err(anyhow!(if from_subcast {
            "没有读到已订阅的频道，可能是 SubCast 里的 YouTube 登录已失效，或账号还没有订阅任何频道"
        } else {
            "这个浏览器里没有登录 YouTube，或者还没有订阅任何频道"
        }));
    }

    // Long lists come in pages.
    let mut seen_tokens = std::collections::HashSet::new();
    for _ in 0..40 {
        let Some(token) = next.take() else { break };
        if !seen_tokens.insert(token.clone()) {
            break;
        }
        let resp = send_browse(json!({
            "context": { "client": { "clientName": "WEB", "clientVersion": version, "hl": "en" } },
            "continuation": token
        }))
        .await?;
        if !resp.status().is_success() {
            return Err(anyhow!("读取后续 YouTube 订阅页失败（HTTP {}）", resp.status().as_u16()));
        }
        let v: Value = resp.json().await?;
        let (more, n) = channels_in(&v);
        for c in more {
            if !all.iter().any(|x| x.id == c.id) {
                all.push(c);
            }
        }
        next = n;
    }
    Ok(all)
}

/// Reads the listener's YouTube subscriptions using an existing Netscape cookie jar
/// (e.g., exported from SubCast's built-in YouTube WebView sign-in).
pub async fn youtube_subscriptions_from_cookie_file(jar_path: &Path) -> Result<Vec<Channel>> {
    let file = tokio::fs::read_to_string(jar_path)
        .await
        .map_err(|e| anyhow!("读取 YouTube 登录信息失败：{e}"))?;
    youtube_subscriptions_from_jar_text(&file, true).await
}

/// Reads the listener's YouTube subscriptions directly from a user-exported Netscape `cookies.txt` string.
pub async fn youtube_subscriptions_from_cookies_text(cookies_text: &str) -> Result<Vec<Channel>> {
    youtube_subscriptions_from_jar_text(cookies_text, false).await
}

/// Extracts `subscriptions.csv` from a Google Takeout `.zip` archive bytes buffer.
pub fn extract_takeout_zip(bytes: &[u8]) -> Result<String> {
    use std::io::{Cursor, Read};
    let mut archive = zip::ZipArchive::new(Cursor::new(bytes))
        .map_err(|e| anyhow!("无法解析 ZIP 压缩包：{e}"))?;
    let mut fallback_csv: Option<String> = None;
    for i in 0..archive.len() {
        let Ok(mut entry) = archive.by_index(i) else { continue };
        if !entry.is_file() { continue; }
        let name_lower = entry.name().to_ascii_lowercase();
        if !name_lower.ends_with(".csv") { continue; }
        let mut buf = String::new();
        if entry.read_to_string(&mut buf).is_err() { continue; }
        let clean = buf.strip_prefix('\u{feff}').unwrap_or(&buf).to_string();
        if name_lower.contains("subscription") || entry.name().contains("订阅") || entry.name().contains("訂閱") { // i18n-ignore
            return Ok(clean);
        }
        if fallback_csv.is_none() && clean.contains("UC") {
            fallback_csv = Some(clean);
        }
    }
    fallback_csv.ok_or_else(|| anyhow!("压缩包里没有找到 YouTube 订阅表（subscriptions.csv）"))
}

#[cfg(feature = "desktop")]
async fn dump_browser_cookies(ytdlp: &Path, spec: &str, jar: &Path) -> Result<(String, String)> {
    let mut cmd = crate::asr::ytdlp_command(ytdlp);
    cmd.args(["--cookies-from-browser", spec, "--cookies"])
        .arg(jar)
        .args(["--skip-download", "--flat-playlist", "--no-warnings", "--playlist-items", "0", "https://www.youtube.com/feed/channels"])
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::piped());
    let out = tokio::time::timeout(std::time::Duration::from_secs(90), cmd.output())
        .await
        .map_err(|_| anyhow!("读取浏览器登录信息超时"))??;
    let file = std::fs::read_to_string(jar).unwrap_or_default();
    let why = crate::asr::pick_ytdlp_error(&out.stderr);
    Ok((file, why))
}

/// The listener's YouTube subscriptions, read with the cookies of `browser` (chrome, safari, firefox, edge, brave…).
#[cfg(feature = "desktop")]
pub async fn youtube_subscriptions(ytdlp: &Path, browser: &str) -> Result<Vec<Channel>> {
    { let b = browser.to_string(); tokio::task::spawn_blocking(move || ensure_browser_access(&b)).await??; }
    crate::asr::warm_ytdlp(ytdlp).await;
    let profiles = tokio::task::spawn_blocking({
        let b = browser.to_string();
        move || discover_browser_profiles(&b)
    })
    .await
    .unwrap_or_default();

    let mut specs = Vec::with_capacity(1 + profiles.len());
    specs.push(browser.to_string());
    for p in profiles {
        let s = format!("{browser}:{p}");
        if !specs.contains(&s) { specs.push(s); }
    }

    let dir = std::env::temp_dir().join(format!("subcast-cookies-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir)?;
    let result = async {
        let mut last_why = String::new();
        let mut empty_err: Option<anyhow::Error> = None;
        for (idx, spec) in specs.iter().enumerate() {
            let jar = dir.join(format!("cookies-{idx}.txt"));
            let (file, why) = dump_browser_cookies(ytdlp, spec, &jar).await?;
            if crate::asr::browser_locked(&why) {
                return Err(anyhow!(
                    "{} 加密或锁定了登录信息，无法直接读取（Windows 上 Chrome / Edge 启用了 v20 加密，或浏览器正在占用 Cookie 库）。请点「登录 YouTube 并导入」，或导入 Google Takeout 压缩包 / cookies.txt",
                    browser_name(browser)
                ));
            }
            if has_youtube_login_cookie(&file) {
                match youtube_subscriptions_from_jar_text(&file, false).await {
                    Ok(channels) if !channels.is_empty() => return Ok(channels),
                    Ok(_) => {}
                    Err(e) => {
                        if empty_err.is_none() { empty_err = Some(e); }
                    }
                }
                continue;
            }
            if idx == 0 {
                if why.to_lowercase().contains("could not find") || why.to_lowercase().contains("not found") {
                    return Err(if cfg!(target_os = "macos") {
                        anyhow!("{NEEDS_ACCESS} {} 的数据：在 系统设置 › 隐私与安全性 › 文件和文件夹 里，打开 SubCast 下的「{}」，然后重试", browser_name(browser), browser_name(browser)) // i18n-ignore (the interface shows its own text)
                    } else {
                        anyhow!("没有找到这个浏览器的数据，换一个浏览器试试")
                    });
                }
                if why.contains("Operation not permitted") || why.to_lowercase().contains("permission") {
                    return Err(anyhow!("没有权限读取这个浏览器的数据（Safari 需要在 系统设置 › 隐私与安全性 › 完全磁盘访问权限 里允许 SubCast）"));
                }
            }
            if !why.is_empty() { last_why = why; }
        }
        if let Some(err) = empty_err {
            return Err(err);
        }
        #[cfg(target_os = "windows")]
        if matches!(browser, "chrome" | "edge" | "brave" | "chromium" | "opera" | "vivaldi") {
            return Err(anyhow!(
                "未能从 {} 读取到有效 YouTube 登录状态（Windows 版 Chrome / Edge 127+ 启用了 v20 Cookie 加密，外部工具无法解密）。请改用「登录 YouTube 并导入」，或使用 Google Takeout 压缩包 / cookies.txt 导入",
                browser_name(browser)
            ));
        }
        Err(anyhow!(
            "这个浏览器里没有登录 YouTube（已检查所有配置文件）{}",
            if last_why.is_empty() { String::new() } else { format!("：{}", last_why.chars().take(160).collect::<String>()) }
        ))
    }.await;
    let _ = std::fs::remove_dir_all(&dir);
    result
}

fn xml_escape(s: &str) -> String { s.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;").replace('"', "&quot;") }

/// An OPML file of the subscriptions (title, feed address), the format every podcast app imports.
pub fn opml(shows: &[(String, String)]) -> String {
    let mut out = String::from("<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<opml version=\"2.0\">\n  <head><title>SubCast</title></head>\n  <body>\n");
    for (title, url) in shows {
        out.push_str(&format!("    <outline type=\"rss\" text=\"{0}\" title=\"{0}\" xmlUrl=\"{1}\"/>\n", xml_escape(title), xml_escape(url)));
    }
    out.push_str("  </body>\n</opml>\n");
    out
}

/// Parses an OPML XML file into `(title, xml_url)` pairs.
pub fn parse_opml(xml: &str) -> Result<Vec<(String, String)>> {
    let doc = roxmltree::Document::parse(xml)?;
    let mut out = Vec::new();
    for node in doc.descendants().filter(|n| n.has_tag_name("outline")) {
        let Some(url) = node.attribute("xmlUrl").or_else(|| node.attribute("xmlurl")).map(str::trim).filter(|u| !u.is_empty()) else {
            continue;
        };
        let title = node
            .attribute("text")
            .or_else(|| node.attribute("title"))
            .map(str::trim)
            .filter(|t| !t.is_empty())
            .unwrap_or(url)
            .to_string();
        out.push((title, url.to_string()));
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn finds_channels_and_the_next_page() {
        let data = json!({ "contents": { "twoColumnBrowseResultsRenderer": { "tabs": [{ "tabRenderer": { "content": { "sectionListRenderer": { "contents": [
            { "itemSectionRenderer": { "contents": [{ "shelfRenderer": { "content": { "expandedShelfContentsRenderer": { "items": [
                { "channelRenderer": { "channelId": "UCabc", "title": { "simpleText": "Lex Fridman" }, "thumbnail": { "thumbnails": [{ "url": "//yt3.ggpht.com/a=s88" }, { "url": "//yt3.ggpht.com/a=s176" }] } } },
                { "gridChannelRenderer": { "channelId": "UCdef", "title": { "runs": [{ "text": "词元之外" }] }, "thumbnail": { "thumbnails": [] } } }
            ] } } } }] } },
            { "continuationItemRenderer": { "continuationEndpoint": { "continuationCommand": { "token": "TOKEN1", "request": "CONTINUATION_REQUEST_TYPE_BROWSE" } } } }
        ] } } } }] } } });
        let (ch, next) = channels_in(&data);
        assert_eq!(ch.len(), 2);
        assert_eq!(ch[0], Channel { id: "UCabc".into(), title: "Lex Fridman".into(), thumbnail: "https://yt3.ggpht.com/a=s176".into() });
        assert_eq!(ch[1].title, "词元之外");
        assert_eq!(next.as_deref(), Some("TOKEN1"));
    }
    #[test]
    fn reads_the_page_data_and_cookies() {
        let page = r#"<script>var ytInitialData = {"a":{"channelRenderer":{"channelId":"UCx","title":{"simpleText":"X"}}}};</script><script>ytcfg.set({"INNERTUBE_CLIENT_VERSION":"2.2026"});</script>"#;
        assert_eq!(channels_in(&embedded_json(page, "ytInitialData").unwrap()).0[0].id, "UCx");
        assert_eq!(embedded_json(page, "ytcfg.set(").unwrap()["INNERTUBE_CLIENT_VERSION"], "2.2026");
        let jar = "# Netscape HTTP Cookie File\n.youtube.com\tTRUE\t/\tTRUE\t0\tSAPISID\tsecret\n#HttpOnly_.youtube.com\tTRUE\t/\tTRUE\t0\tSID\tabc\n.google.com\tTRUE\t/\tTRUE\t0\tNID\tzzz\n";
        let (h, s) = cookie_header(jar, "www.youtube.com");
        assert_eq!(h, "SAPISID=secret; SID=abc");
        assert_eq!(s.as_deref(), Some("secret"));
        assert!(sapisid_hash("secret").starts_with("SAPISIDHASH "));
    }
    #[test]
    fn opml_escapes() {
        let o = opml(&[("A & B <1>".into(), "https://x.com/feed?a=1&b=2".into())]);
        assert!(o.contains("text=\"A &amp; B &lt;1&gt;\"") && o.contains("xmlUrl=\"https://x.com/feed?a=1&amp;b=2\""));
    }
    #[test]
    fn distinguishes_guest_vs_login_cookies_and_lockup_renderers() {
        let guest_jar = ".youtube.com\tTRUE\t/\tTRUE\t0\tYSC\tabc\n.youtube.com\tTRUE\t/\tFALSE\t0\tGPS\t1\n";
        assert!(!has_youtube_login_cookie(guest_jar));
        let login_jar = ".youtube.com\tTRUE\t/\tTRUE\t0\tYSC\tabc\n#HttpOnly_.youtube.com\tTRUE\t/\tTRUE\t0\tLOGIN_INFO\ttoken123\n";
        assert!(has_youtube_login_cookie(login_jar));

        let data = json!({
            "contents": [
                { "compactChannelRenderer": { "channelId": "UCcomp123456789012345678", "title": { "simpleText": "Compact" }, "thumbnail": { "thumbnails": [{ "url": "https://img/c.jpg" }] } } },
                { "lockupViewModel": {
                    "contentId": "UClockup1234567890123456",
                    "metadata": { "lockupMetadataViewModel": { "title": { "content": "Lockup Channel" } } },
                    "contentImage": { "decoratedAvatarViewModel": { "avatar": { "avatarViewModel": { "image": { "sources": [{ "url": "//yt3.ggpht.com/l=s176" }] } } } } }
                } }
            ]
        });
        let (ch, _) = channels_in(&data);
        assert_eq!(ch.len(), 2);
        assert_eq!(ch[0].title, "Compact");
        assert_eq!(ch[1], Channel { id: "UClockup1234567890123456".into(), title: "Lockup Channel".into(), thumbnail: "https://yt3.ggpht.com/l=s176".into() });
    }
    #[test]
    fn extracts_takeout_zip_csv() {
        use std::io::Write;
        let mut buf = std::io::Cursor::new(Vec::new());
        {
            let mut w = zip::ZipWriter::new(&mut buf);
            let opts = zip::write::SimpleFileOptions::default();
            w.start_file("Takeout/YouTube 和 YouTube Music/订阅/subscriptions.csv", opts).unwrap();
            w.write_all("\u{feff}Channel Id,Channel Url,Channel Title\nUC1234567890123456789012,https://www.youtube.com/channel/UC1234567890123456789012,Test Channel\n".as_bytes()).unwrap();
            w.finish().unwrap();
        }
        let csv = extract_takeout_zip(&buf.into_inner()).unwrap();
        assert!(csv.starts_with("Channel Id,"));
        assert!(csv.contains("UC1234567890123456789012"));
    }
}
