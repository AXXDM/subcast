//! Signing in to YouTube inside SubCast, for the videos YouTube only plays after its "confirm you're not a bot"
//! check. Borrowing a browser's sign-in (yt-dlp --cookies-from-browser) fails where the browser encrypts its
//! cookies for itself (Chrome 127+ on Windows: "Failed to decrypt with DPAPI"), so SubCast can keep its own:
//! the listener signs in once in a SubCast window, the sign-in stays in SubCast's own web view storage, and each
//! yt-dlp job that needs it gets a fresh copy as a cookie file that is deleted when the job ends.
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, OnceLock};

use anyhow::{anyhow, Result};
use tauri::{AppHandle, Emitter, Manager, WebviewUrl, WebviewWindowBuilder};

static APP: OnceLock<AppHandle> = OnceLock::new();
const LABEL: &str = "youtube-sign-in";
const SIGN_IN: &str = "https://accounts.google.com/ServiceLogin?service=youtube&continue=https%3A%2F%2Fwww.youtube.com%2F";
/// Google turns away sign-ins from pages that look like an embedded web view, so the window says which browser
/// engine it really is. On Windows WebView2, keeping the native Edge UA avoids `User-Agent` / `Sec-CH-UA`
/// Client Hints mismatches that trigger extra BotGuard checks on `accounts.google.com`.
#[cfg(target_os = "macos")]
const AGENT: &str = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Safari/605.1.15";
#[cfg(not(any(target_os = "macos", target_os = "windows")))]
const AGENT: &str = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/138.0.0.0 Safari/537.36";

pub const SPLASH_HTML: &str = r#"<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>YouTube</title>
<style>
  :root { color-scheme: light dark; }
  body {
    margin: 0; min-height: 100vh; display: flex; flex-direction: column;
    align-items: center; justify-content: center; gap: 14px; padding: 24px; box-sizing: border-box;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei", sans-serif;
    background: #f8f8f6; color: #1f2328; text-align: center;
  }
  @media (prefers-color-scheme: dark) {
    body { background: #18181b; color: #f4f4f5; }
    .hint { color: #a1a1aa; }
    .btn { background: #27272a; color: #f4f4f5; border-color: #3f3f46; }
  }
  .spin {
    width: 26px; height: 26px; border-radius: 50%;
    border: 2.5px solid rgba(128,128,128,.25); border-top-color: #dc2626;
    animation: s .75s linear infinite;
  }
  @keyframes s { to { transform: rotate(360deg); } }
  .msg { font-size: 14px; font-weight: 500; }
  .hint { display: none; max-width: 340px; font-size: 12.5px; line-height: 1.55; color: #57606a; }
  .btn {
    display: none; margin-top: 4px; padding: 7px 16px; border-radius: 8px; cursor: pointer;
    font-size: 13px; border: 1px solid #d0d7de; background: #fff; color: #1f2328;
  }
</style>
</head>
<body>
  <div class="spin"></div>
  <div class="msg">正在连接 YouTube / Google 登录页…</div>
  <div id="hint" class="hint">连接较慢，请确认系统代理或 SubCast 代理已开启（如刚修改过代理设置，请重启 SubCast 后再试）</div>
  <button id="retry" class="btn" type="button">重试连接</button>
  <script>
    const target = "https://accounts.google.com/ServiceLogin?service=youtube&continue=https%3A%2F%2Fwww.youtube.com%2F";
    setTimeout(() => { window.location.replace(target); }, 60);
    setTimeout(() => {
      document.getElementById("hint").style.display = "block";
      const btn = document.getElementById("retry");
      btn.style.display = "inline-block";
      btn.onclick = () => { window.location.replace(target); };
    }, 10000);
  </script>
</body>
</html>"#;

pub fn init(app: &AppHandle) { let _ = APP.set(app.clone()); }

fn ours(domain: &str) -> bool {
    let d = domain.trim_start_matches('.');
    d == "youtube.com" || d.ends_with(".youtube.com") || d == "google.com" || d.ends_with(".google.com")
}

/// The YouTube and Google cookies in SubCast's web view storage (shared by all its windows). Blocks until the
/// web view answers: call off the main thread and off the async workers (spawn_blocking).
fn cookies() -> Vec<tauri::webview::Cookie<'static>> {
    let Some(app) = APP.get() else { return vec![] };
    let Some(w) = app.get_webview_window("main").or_else(|| app.get_webview_window(LABEL)) else { return vec![] };
    w.cookies().unwrap_or_default().into_iter().filter(|c| c.domain().is_some_and(ours)).collect()
}

fn now_unix() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

fn cookie_val<'a>(cs: &'a [tauri::webview::Cookie<'static>], name: &str) -> Option<&'a str> {
    cs.iter()
        .find(|c| c.name() == name && c.domain().is_some_and(|d| d.trim_start_matches('.').ends_with("youtube.com")))
        .map(|c| c.value())
}

fn signed_in_with(cs: &[tauri::webview::Cookie<'static>]) -> bool {
    let now = now_unix();
    let active = |c: &tauri::webview::Cookie<'static>| {
        c.expires_datetime().is_none_or(|t| t.unix_timestamp() > now)
    };
    let has_login = cs.iter().any(|c| {
        c.name() == "LOGIN_INFO"
            && c.domain().is_some_and(|d| d.trim_start_matches('.').ends_with("youtube.com"))
            && active(c)
    });
    let has_auth = cs.iter().any(|c| {
        matches!(c.name(), "SAPISID" | "__Secure-3PAPISID" | "SID" | "__Secure-1PSID")
            && c.domain().is_some_and(|d| d.trim_start_matches('.').ends_with("youtube.com"))
            && active(c)
    });
    has_login && has_auth
}

/// Netscape cookie file, the format yt-dlp reads with --cookies.
fn jar_text(cs: &[tauri::webview::Cookie<'static>]) -> String {
    let mut out = String::from("# Netscape HTTP Cookie File\n");
    for c in cs {
        let Some(domain) = c.domain() else { continue };
        let raw_domain = domain.trim_start_matches('.');
        let host_only = c.name().starts_with("__Host-")
            || raw_domain.starts_with("www.")
            || raw_domain.starts_with("accounts.")
            || raw_domain.starts_with("m.");
        let (out_domain, include_subdomains) = if host_only {
            (raw_domain.to_string(), false)
        } else {
            (format!(".{raw_domain}"), true)
        };
        let expires = c.expires_datetime().map(|t| t.unix_timestamp().max(0)).unwrap_or(0);
        let clean = |s: &str| s.replace(['\t', '\n', '\r'], "");
        out.push_str(&format!("{}{}\t{}\t{}\t{}\t{}\t{}\t{}\n",
            if c.http_only().unwrap_or(false) { "#HttpOnly_" } else { "" },
            out_domain,
            if include_subdomains { "TRUE" } else { "FALSE" },
            c.path().unwrap_or("/"),
            if c.secure().unwrap_or(false) { "TRUE" } else { "FALSE" },
            expires,
            clean(c.name()),
            clean(c.value())));
    }
    out
}

/// Whether the listener has signed in to YouTube in SubCast.
pub async fn signed_in() -> bool {
    tokio::task::spawn_blocking(|| signed_in_with(&cookies())).await.unwrap_or(false)
}

/// A cookie file with the current sign-in for one yt-dlp job, or None when not signed in. Delete it afterwards.
pub async fn cookie_file() -> Option<PathBuf> {
    let cs = tokio::task::spawn_blocking(cookies).await.ok()?;
    if !signed_in_with(&cs) { return None; }
    let path = std::env::temp_dir().join(format!("subcast-yt-{}.txt", uuid::Uuid::new_v4()));
    write_private(&path, &jar_text(&cs)).ok()?;
    Some(path)
}

fn write_private(path: &std::path::Path, text: &str) -> std::io::Result<()> {
    #[cfg(unix)]
    {
        use std::io::Write;
        use std::os::unix::fs::OpenOptionsExt;
        let mut f = std::fs::OpenOptions::new().write(true).create_new(true).mode(0o600).open(path)?;
        f.write_all(text.as_bytes())
    }
    #[cfg(not(unix))]
    std::fs::write(path, text)
}

/// Opens the sign-in window. Call from an async command: building a window inside a synchronous one deadlocks on
/// Windows. When the listener is back on youtube.com signed in, the window closes itself and
/// the interface hears `youtube-signed-in`.
pub fn open(app: &AppHandle) -> Result<()> {
    if let Some(w) = app.get_webview_window(LABEL) { let _ = w.set_focus(); return Ok(()); }
    let existing = cookies();
    let prev_login = signed_in_with(&existing).then(|| {
        (
            cookie_val(&existing, "LOGIN_INFO").map(str::to_string),
            cookie_val(&existing, "SAPISID").map(str::to_string),
        )
    });
    let handle = app.clone();
    let initial_url = crate::uiserver::login_splash_url().unwrap_or_else(|| SIGN_IN.parse().unwrap());
    let mut builder = WebviewWindowBuilder::new(app, LABEL, WebviewUrl::External(initial_url))
        .title("YouTube")
        .inner_size(480.0, 680.0)
        .background_color(tauri::webview::Color(248, 248, 246, 255))
        .on_new_window(|url, _| {
            if matches!(url.scheme(), "http" | "https") {
                tauri::webview::NewWindowResponse::Allow
            } else {
                tauri::webview::NewWindowResponse::Deny
            }
        });
    #[cfg(not(target_os = "windows"))]
    {
        builder = builder.user_agent(AGENT);
    }
    // Same proxy as the main window: WebView2 won't open a second window with other browser arguments.
    if let Some(p) = crate::webview_proxy() { builder = builder.proxy_url(p); }
    let handle_close = app.clone();
    let done = Arc::new(AtomicBool::new(false));
    builder
        .on_page_load(move |w, p| {
            if !matches!(p.event(), tauri::webview::PageLoadEvent::Started | tauri::webview::PageLoadEvent::Finished) { return; }
            if !p.url().host_str().is_some_and(|h| h.ends_with("youtube.com")) { return; }
            if done.load(Ordering::Relaxed) { return; }
            let handle = handle.clone();
            let prev = prev_login.clone();
            let done = done.clone();
            // Reading cookies waits on the web view: not from this (main-thread) callback.
            std::thread::spawn(move || {
                if done.load(Ordering::Relaxed) { return; }
                let cs = cookies();
                if !signed_in_with(&cs) { return; }
                // If cookies were already present (e.g. server-side expired re-sign-in), wait until
                // LOGIN_INFO or SAPISID actually rotates so the sign-in window doesn't close immediately.
                if let Some((old_li, old_sap)) = prev {
                    let cur_li = cookie_val(&cs, "LOGIN_INFO");
                    let cur_sap = cookie_val(&cs, "SAPISID");
                    if cur_li == old_li.as_deref() && cur_sap == old_sap.as_deref() {
                        return;
                    }
                }
                if !done.swap(true, Ordering::SeqCst) {
                    let _ = handle.emit("youtube-signed-in", true);
                    let _ = w.close();
                }
            });
        })
        .build()
        .map_err(|e| anyhow!("没能打开登录窗口：{e}"))?; // i18n-ignore (the interface shows its own text)
    if let Some(w) = app.get_webview_window(LABEL) {
        w.on_window_event(move |ev| {
            if matches!(ev, tauri::WindowEvent::Destroyed) {
                let _ = handle_close.emit("youtube-sign-in-closed", true);
            }
        });
        // Windows and Linux put the app's menu bar (File, Edit, Window, Help) on every window; a sign-in page has no use for it.
        #[cfg(not(target_os = "macos"))]
        let _ = w.remove_menu();
    }
    Ok(())
}

/// Signs out of YouTube in SubCast: its YouTube and Google cookies are deleted.
pub async fn sign_out() -> Result<()> {
    tokio::task::spawn_blocking(|| {
        let Some(app) = APP.get() else { return };
        let Some(w) = app.get_webview_window("main") else { return };
        for c in cookies() { let _ = w.delete_cookie(c); }
    }).await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use tauri::webview::Cookie;
    #[test]
    fn writes_a_netscape_jar_and_sees_the_sign_in() {
        let mut a = Cookie::new("LOGIN_INFO", "abc");
        a.set_domain(".youtube.com"); a.set_path("/"); a.set_secure(true); a.set_http_only(true);
        let mut s = Cookie::new("SAPISID", "xyz");
        s.set_domain(".youtube.com"); s.set_path("/"); s.set_secure(true);
        let mut b = Cookie::new("PREF", "f6=40000000");
        b.set_domain("www.youtube.com");
        let mut h = Cookie::new("__Host-1PLSID", "hostval");
        h.set_domain("youtube.com"); h.set_secure(true);
        let cs = vec![a, s, b, h];
        assert!(signed_in_with(&cs));
        let jar = jar_text(&cs);
        assert!(jar.starts_with("# Netscape HTTP Cookie File\n"));
        assert!(jar.contains("#HttpOnly_.youtube.com\tTRUE\t/\tTRUE\t0\tLOGIN_INFO\tabc\n"));
        assert!(jar.contains("www.youtube.com\tFALSE\t/\tFALSE\t0\tPREF\tf6=40000000\n"));
        assert!(jar.contains("youtube.com\tFALSE\t/\tTRUE\t0\t__Host-1PLSID\thostval\n"));
        assert!(!signed_in_with(&cs[1..]));
        assert!(!signed_in_with(&cs[..1]));
        assert!(ours(".google.com") && ours("accounts.google.com") && !ours("notyoutube.com"));
    }
}
