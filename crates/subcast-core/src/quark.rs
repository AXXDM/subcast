//! Quark Drive videos, browsed and streamed without downloading first.
//!
//! Two facts shape this module. The open API needs a signed header pair on every call, and the playback URL
//! only works when the request also carries a Cookie the WebView cannot set. So listing happens here, and
//! playback goes through a loopback proxy that adds both and forwards Range requests.
//!
//! Credentials come from `quark.json` in the app data folder, falling back to the Quark CLI skill installed on
//! this machine (`~/.codex/skills/quarkclouddrive`). They are read, never written, and never logged.
use crate::model::Episode;
use crate::net;
use anyhow::{anyhow, Result};
use futures_util::StreamExt;
use parking_lot::Mutex;
use serde::Serialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

const BASE: &str = "https://open-api-drive.quark.cn";
const CLIENT_ID: &str = "third_party_agent";

#[derive(Clone, Debug)]
pub struct Creds {
    pub access_token: String,
    pub client_token: Option<String>,
    pub sign_key: String,
    pub client_id: String,
}

impl Creds {
    fn cookie(&self) -> String {
        let mut c = format!("x_pan_client_id={};x_pan_access_token={}", self.client_id, self.access_token);
        if let Some(t) = &self.client_token {
            if !t.is_empty() {
                c.push_str(";x_pan_client_token=");
                c.push_str(t);
            }
        }
        c
    }
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Entry {
    pub fid: String,
    pub name: String,
    pub is_dir: bool,
    pub size: i64,
    pub category: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub duration: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub thumbnail: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub updated_at: Option<i64>,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    pub connected: bool,
    pub detail: String,
    pub entries: usize,
}

#[derive(Clone, Debug)]
pub struct Download {
    pub url: String,
    pub name: String,
    pub size: i64,
}

fn data_dir() -> PathBuf {
    crate::ctx::default_data_dir().unwrap_or_else(|_| PathBuf::from("."))
}

/// Where a credential file is looked for, in order. `SUBCAST_QUARK_CONFIG` exists for tests and for a
/// portable install; the CLI skill path is what makes this work on a machine that already authorised Quark.
fn config_paths() -> Vec<PathBuf> {
    let mut paths = Vec::new();
    if let Ok(p) = std::env::var("SUBCAST_QUARK_CONFIG") {
        let p = p.trim();
        if !p.is_empty() {
            paths.push(PathBuf::from(p));
        }
    }
    paths.push(data_dir().join("quark.json"));
    if let Some(home) = dirs::home_dir() {
        paths.push(home.join(".codex/skills/quarkclouddrive/codex/config.json"));
    }
    paths
}

fn skill_sign_key() -> Option<String> {
    if let Ok(k) = std::env::var("QUARK_SIGN_KEY") {
        let k = k.trim();
        if k.len() >= 8 {
            return Some(k.to_string());
        }
    }
    let home = dirs::home_dir()?;
    let bundle = std::fs::read_to_string(home.join(".codex/skills/quarkclouddrive/scripts/quark-drive.cjs")).ok()?;
    let re = regex::Regex::new(r#"signKey:"([^"]{8,64})""#).ok()?;
    Some(re.captures(&bundle)?.get(1)?.as_str().to_string())
}

fn account_from(v: &Value) -> Option<(String, Option<String>, Option<String>, Option<String>)> {
    let access = v.get("accessToken").or_else(|| v.get("access_token"))?.as_str()?.trim().to_string();
    if access.is_empty() {
        return None;
    }
    let client_token = v.get("clientToken").or_else(|| v.get("client_token")).and_then(|x| x.as_str()).map(str::to_string);
    let sign = v.get("signKey").and_then(|x| x.as_str()).map(str::to_string);
    let client = v.get("clientId").and_then(|x| x.as_str()).map(str::to_string);
    Some((access, client_token, sign, client))
}

pub fn creds() -> Result<Creds> {
    for path in config_paths() {
        let Ok(text) = std::fs::read_to_string(&path) else { continue };
        let Ok(v) = serde_json::from_str::<Value>(&text) else { continue };
        // The skill file is a map of accounts; quark.json is one object.
        let found = account_from(&v).or_else(|| {
            v.as_object()
                .and_then(|m| m.values().find_map(account_from))
        });
        let Some((access_token, client_token, sign, client)) = found else { continue };
        let Some(sign_key) = sign.or_else(skill_sign_key) else { continue };
        return Ok(Creds {
            access_token,
            client_token,
            sign_key,
            client_id: client.unwrap_or_else(|| CLIENT_ID.to_string()),
        });
    }
    Err(anyhow!(
        "没有找到夸克授权。先在本机登录夸克网盘 CLI，或把 quark.json 放到 {}",
        data_dir().display()
    ))
}

fn sign(creds: &Creds, method: &str, path: &str, tm: &str) -> String {
    let mut h = Sha256::new();
    h.update(format!("{method}&{path}&{tm}&{}", creds.sign_key).as_bytes());
    hex::encode(h.finalize())
}

async fn once(creds: &Creds, path: &str, body: &Value) -> Result<Value> {
    let tm = chrono::Utc::now().timestamp_millis().to_string();
    let token = sign(creds, "POST", path, &tm);
    let url = format!("{BASE}{path}?req_id={}&access_token={}", uuid::Uuid::new_v4(), urlencoding::encode(&creds.access_token));
    let send = |client: reqwest::Client| {
        client
            .post(&url)
            .header("x-pan-client-id", &creds.client_id)
            .header("x-pan-tm", &tm)
            .header("x-pan-token", &token)
            .json(body)
            .timeout(Duration::from_secs(30))
            .send()
    };
    let res = match send(net::client()).await {
        Ok(r) => r,
        Err(_) => send(net::direct()).await?,
    };
    let status = res.status();
    let text = res.text().await?;
    let v: Value = serde_json::from_str(&text).map_err(|_| anyhow!("夸克返回了无法解析的结果（HTTP {status}）"))?;
    // `status` is 0 on success; older errors carry only `code`.
    let code = v.get("status").and_then(Value::as_i64).or_else(|| v.get("code").and_then(Value::as_i64)).unwrap_or(0);
    if code != 0 {
        let msg = v.get("message").or_else(|| v.get("error_info")).or_else(|| v.get("msg")).and_then(Value::as_str).unwrap_or("");
        return Err(anyhow!("夸克接口出错（{code}）：{msg}"));
    }
    Ok(v.get("data").cloned().unwrap_or(Value::Null))
}

async fn api(creds: &Creds, path: &str, body: Value) -> Result<Value> {
    match once(creds, path, &body).await {
        Ok(v) => Ok(v),
        // The signed token is timestamped; a clock that drifted a little is retried once.
        Err(e) if e.to_string().contains("10001") || e.to_string().contains("401") => once(creds, path, &body).await,
        Err(e) => Err(e),
    }
}

pub async fn list(creds: &Creds, parent_fid: &str) -> Result<Vec<Entry>> {
    // The open API rejects anything above 50 per page.
    let v = api(creds, "/open/v1/file/list", json!({ "parent_fid": parent_fid, "size": 50 })).await?;
    let files = v.get("file_list").and_then(Value::as_array).cloned().unwrap_or_default();
    Ok(files
        .into_iter()
        .filter_map(|f| {
            let fid = f.get("fid").and_then(|x| x.as_str())?.to_string();
            let name = f.get("filename").or_else(|| f.get("file_name")).and_then(|x| x.as_str())?.to_string();
            let is_dir = f.get("file_type").and_then(|x| x.as_str()) == Some("0")
                || f.get("category").and_then(Value::as_i64) == Some(0);
            Some(Entry {
                fid,
                name,
                is_dir,
                size: f.get("size").and_then(Value::as_i64).unwrap_or(0),
                category: f.get("category").and_then(Value::as_i64).unwrap_or(-1),
                // Quark reports milliseconds; the player wants seconds.
                duration: f.get("duration").and_then(Value::as_f64).map(|d| if d > 10_000.0 { d / 1000.0 } else { d }),
                thumbnail: f.get("thumbnail").and_then(|x| x.as_str()).map(str::to_string),
                updated_at: f.get("updated_at").and_then(Value::as_i64),
            })
        })
        .collect())
}

pub async fn download(creds: &Creds, fid: &str) -> Result<Download> {
    let v = api(creds, "/open/v1/file/get_download_url", json!({ "fid": fid })).await?;
    let url = v.get("download_url").and_then(|x| x.as_str()).filter(|u| !u.is_empty())
        .ok_or_else(|| anyhow!("没有拿到播放地址，文件可能已删除或没有权限"))?;
    Ok(Download {
        url: url.to_string(),
        name: v.get("file_name").and_then(|x| x.as_str()).unwrap_or("").to_string(),
        size: v.get("size").and_then(Value::as_i64).unwrap_or(0),
    })
}

/// Streams the file through the app's network settings, then without a proxy, into `dest`.
pub async fn download_to(creds: &Creds, fid: &str, dest: &Path, on_progress: impl Fn(f64)) -> Result<()> {
    let info = download(creds, fid).await?;
    let cookie = creds.cookie();
    let send = |client: reqwest::Client| {
        client.get(&info.url).header("Cookie", cookie.clone()).header("Accept-Encoding", "identity").timeout(Duration::from_secs(600)).send()
    };
    let res = match send(net::client()).await {
        Ok(r) if r.status().is_success() => r,
        _ => send(net::direct()).await?,
    };
    if !res.status().is_success() {
        return Err(anyhow!("下载失败（HTTP {}）", res.status()));
    }
    let total = res.content_length().or(if info.size > 0 { Some(info.size as u64) } else { None });
    if let Some(dir) = dest.parent() {
        tokio::fs::create_dir_all(dir).await?;
    }
    let mut file = tokio::fs::File::create(dest).await?;
    let mut body = res.bytes_stream();
    let mut got = 0u64;
    while let Some(part) = body.next().await {
        let part = part.map_err(|e| anyhow!(e))?;
        got += part.len() as u64;
        file.write_all(&part).await?;
        if let Some(t) = total {
            if t > 0 {
                on_progress((got as f64 / t as f64).min(1.0));
            }
        }
    }
    file.flush().await?;
    Ok(())
}

/// Links are good for hours; resolving one per Range request would be wrong and slow.
static LINKS: once_cell::sync::Lazy<Mutex<HashMap<String, (String, Instant)>>> =
    once_cell::sync::Lazy::new(|| Mutex::new(HashMap::new()));
static PROXY: tokio::sync::OnceCell<String> = tokio::sync::OnceCell::const_new();

async fn link(creds: &Creds, fid: &str, fresh: bool) -> Result<String> {
    if !fresh {
        if let Some((url, at)) = LINKS.lock().get(fid) {
            if at.elapsed() < Duration::from_secs(5 * 3600) {
                return Ok(url.clone());
            }
        }
    }
    let url = download(creds, fid).await?.url;
    LINKS.lock().insert(fid.to_string(), (url.clone(), Instant::now()));
    Ok(url)
}

/// `http://127.0.0.1:<port>/<token>/q/<fid>` — what the `<video>` element loads.
pub async fn stream_url(fid: &str) -> Result<String> {
    let base = PROXY
        .get_or_try_init(|| async {
            let listener = TcpListener::bind("127.0.0.1:0").await?;
            let port = listener.local_addr()?.port();
            let token = uuid::Uuid::new_v4().simple().to_string();
            let base = format!("http://127.0.0.1:{port}/{token}");
            let root = base.clone();
            tokio::spawn(async move {
                while let Ok((sock, _)) = listener.accept().await {
                    let token = token.clone();
                    let root = root.clone();
                    tokio::spawn(async move {
                        let _ = serve(sock, &token, &root).await;
                    });
                }
            });
            Ok::<_, anyhow::Error>(base)
        })
        .await?;
    Ok(format!("{base}/q/{}", urlencoding::encode(fid)))
}

const CORS: &str = "Access-Control-Allow-Origin: *\r\nAccess-Control-Allow-Headers: Range\r\nAccess-Control-Expose-Headers: Content-Length, Content-Range, Accept-Ranges\r\n";

async fn serve(mut sock: TcpStream, token: &str, _root: &str) -> Result<()> {
    let mut buf = Vec::with_capacity(4096);
    let mut chunk = [0u8; 4096];
    let read = tokio::time::timeout(Duration::from_secs(5), async {
        while !buf.windows(4).any(|w| w == b"\r\n\r\n") {
            let n = sock.read(&mut chunk).await?;
            if n == 0 || buf.len() > 32 * 1024 {
                return Ok::<_, anyhow::Error>(false);
            }
            buf.extend_from_slice(&chunk[..n]);
        }
        Ok(true)
    })
    .await;
    match read {
        Ok(Ok(true)) => {}
        Ok(Ok(false)) => return Ok(()),
        Ok(Err(e)) => return Err(e),
        Err(_) => return Ok(()),
    }
    let head = String::from_utf8_lossy(&buf).into_owned();
    let mut lines = head.split("\r\n");
    let mut first = lines.next().unwrap_or("").split(' ');
    let method = first.next().unwrap_or("");
    let path = first.next().unwrap_or("");
    let range = lines.find_map(|l| {
        l.split_once(':')
            .filter(|(k, _)| k.eq_ignore_ascii_case("range"))
            .map(|(_, v)| v.trim().to_string())
    });
    let prefix = format!("/{token}/q/");
    let Some(fid) = path.strip_prefix(&prefix).map(|s| s.split(['?', '#']).next().unwrap_or(s)) else {
        sock.write_all(format!("HTTP/1.1 404 Not Found\r\n{CORS}Content-Length: 0\r\nConnection: close\r\n\r\n").as_bytes()).await?;
        return Ok(());
    };
    let fid = urlencoding::decode(fid).map(|c| c.into_owned()).unwrap_or_else(|_| fid.to_string());

    let reply = async {
        let creds = creds()?;
        let mut target = link(&creds, &fid, false).await?;
        for attempt in 0..2 {
            let mut req = net::client()
                .get(&target)
                .header("Cookie", creds.cookie())
                .header("Accept-Encoding", "identity")
                .header("User-Agent", net::UA);
            if let Some(r) = &range {
                req = req.header("Range", r);
            }
            let res = match req.send().await {
                Ok(r) => r,
                Err(_) => {
                    let mut req = net::direct()
                        .get(&target)
                        .header("Cookie", creds.cookie())
                        .header("Accept-Encoding", "identity")
                        .header("User-Agent", net::UA);
                    if let Some(r) = &range {
                        req = req.header("Range", r);
                    }
                    req.send().await?
                }
            };
            // An expired link looks like 403/412; ask for a new one once.
            if attempt == 0 && matches!(res.status().as_u16(), 401 | 403 | 412) {
                target = link(&creds, &fid, true).await?;
                continue;
            }
            return Ok::<_, anyhow::Error>((res, method == "HEAD"));
        }
        Err(anyhow!("夸克播放地址失效"))
    }
    .await;

    let (res, head_only) = match reply {
        Ok(v) => v,
        Err(e) => {
            let body = e.to_string();
            sock.write_all(
                format!(
                    "HTTP/1.1 502 Bad Gateway\r\n{CORS}Content-Type: text/plain; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                )
                .as_bytes(),
            )
            .await?;
            return Ok(());
        }
    };
    let status = res.status();
    let mut extra = String::new();
    for h in ["content-type", "content-length", "content-range", "accept-ranges", "etag", "last-modified"] {
        if let Some(v) = res.headers().get(h).and_then(|v| v.to_str().ok()) {
            extra.push_str(&format!("{h}: {v}\r\n"));
        }
    }
    if res.headers().get("accept-ranges").is_none() && status.as_u16() == 206 {
        extra.push_str("accept-ranges: bytes\r\n");
    }
    sock.write_all(
        format!(
            "HTTP/1.1 {} {}\r\n{CORS}{extra}Cache-Control: no-store\r\nConnection: close\r\n\r\n",
            status.as_u16(),
            status.canonical_reason().unwrap_or("")
        )
        .as_bytes(),
    )
    .await?;
    if head_only {
        return Ok(());
    }
    let mut body = res.bytes_stream();
    while let Some(part) = body.next().await {
        sock.write_all(&part.map_err(|e| anyhow!(e))?).await?;
    }
    Ok(())
}

/// Imports a drive video as a standalone episode. Nothing is copied: the episode remembers only the file id.
pub async fn import(ctx: &crate::CoreCtx, fid: &str, name: &str, size: i64, cover: Option<&str>, duration: Option<f64>) -> Result<Episode> {
    let stem = Path::new(name)
        .file_stem()
        .and_then(|s| s.to_str())
        .filter(|s| !s.trim().is_empty())
        .unwrap_or(name)
        .to_string();
    let now = crate::model::now_ms();
    let ep = Episode {
        id: crate::model::short_hash(&format!("quark:{fid}"), 20),
        show_id: "single".into(),
        guid: format!("quark:{fid}"),
        title: stem,
        published: Some(now),
        duration,
        audio_url: None,
        video_id: None,
        link: Some("https://pan.quark.cn".into()),
        cover: cover.map(str::to_string),
        cloud: Some(format!("quark:{fid}")),
        ..Default::default()
    };
    {
        let mut conn = ctx.db.lock();
        crate::db::upsert_episodes(&mut conn, std::slice::from_ref(&ep))?;
    }
    let _ = size;
    Ok(crate::db::get_episode(&ctx.db.lock(), &ep.id)?.unwrap_or(ep))
}

#[cfg(test)]
mod tests {
    use super::import;

    /// Import touches the library only: no network, no download. The episode must land in 单集 with its marker.
    #[tokio::test]
    async fn import_creates_a_cloud_episode() {
        let dir = std::env::temp_dir().join(format!("subcast-quark-import-{}", uuid::Uuid::new_v4()));
        let ctx = crate::CoreCtx::open(Some(dir.clone())).unwrap();
        let ep = import(&ctx, "fid-123", "My Talk.mp4", 1234, Some("https://example.com/a.jpg"), Some(60.0))
            .await
            .unwrap();
        assert_eq!(ep.cloud.as_deref(), Some("quark:fid-123"));
        assert_eq!(ep.title, "My Talk");
        assert_eq!(ep.show_id, "single");
        assert_eq!(ep.duration, Some(60.0));
        let list = crate::db::list_episodes(&ctx.db.lock(), Some("single"), 10).unwrap();
        assert!(list.iter().any(|e| e.id == ep.id && e.cloud.as_deref() == Some("quark:fid-123")));
        drop(ctx);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
