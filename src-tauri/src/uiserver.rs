//! Serves the interface on http://localhost:<port> and keeps the page alive.
//!
//! Built apps load the interface from localhost because YouTube's embedded player refuses pages from
//! `tauri://`. If a listener thread stops unexpectedly or the initial page load fails to report ready
//! (e.g. sleep/wake or firewall hiccup), this module rebinds the socket and reloads the window.

use std::collections::HashMap;
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, AtomicU16, AtomicU64, Ordering};
use std::sync::{Arc, LazyLock, Mutex, OnceLock};
use std::time::Duration;
use tauri::{AppHandle, Manager};

use crate::ota;

pub const LOCAL_PORT: u16 = 14327;
pub const UI_PORTS: u16 = 20;

static PORT: AtomicU16 = AtomicU16::new(0);
static READY: AtomicBool = AtomicBool::new(false);
static ADDRS: Mutex<Vec<SocketAddr>> = Mutex::new(Vec::new());
static SERVERS: Mutex<Vec<Arc<tiny_http::Server>>> = Mutex::new(Vec::new());
static GEN: AtomicU64 = AtomicU64::new(0);
static APP: OnceLock<(AppHandle, ota::Active)> = OnceLock::new();
static PRINT_PAGES: LazyLock<Mutex<HashMap<String, String>>> = LazyLock::new(|| Mutex::new(HashMap::new()));

/// Stages one-shot HTML for PDF rendering and returns its `(token, localhost URL)` when the UI server is active.
#[cfg_attr(target_os = "macos", allow(dead_code))]
pub fn stage_print_html(html: String) -> Option<(String, tauri::Url)> {
    let port = PORT.load(Ordering::SeqCst);
    if port == 0 {
        return None;
    }
    let token = uuid::Uuid::new_v4().to_string();
    PRINT_PAGES.lock().unwrap().insert(token.clone(), html);
    let url = format!("http://localhost:{port}/__pdf/{token}").parse().ok()?;
    Some((token, url))
}

/// Drops a staged print HTML entry if it was never fetched (e.g. on timeout or navigation failure).
#[cfg_attr(target_os = "macos", allow(dead_code))]
pub fn drop_print_html(token: &str) {
    PRINT_PAGES.lock().unwrap().remove(token);
}

fn candidates(range_start: u16, count: u16, preferred: u16) -> impl Iterator<Item = u16> {
    std::iter::once(preferred).chain((range_start..range_start + count).filter(move |p| *p != preferred))
}

fn bind_port_in(range_start: u16, count: u16, preferred: u16) -> Option<(u16, Vec<TcpListener>)> {
    for port in candidates(range_start, count, preferred) {
        let Ok(v4) = TcpListener::bind(("127.0.0.1", port)) else { continue };
        match TcpListener::bind(("::1", port)) {
            Ok(v6) => return Some((port, vec![v4, v6])),
            Err(e) if e.kind() == std::io::ErrorKind::AddrInUse => continue,
            Err(_) => return Some((port, vec![v4])),
        }
    }
    None
}

/// Binds a loopback port on both 127.0.0.1 and ::1 so `localhost` resolves cleanly regardless of address family.
pub fn bind_port(preferred: u16) -> Option<(u16, Vec<TcpListener>)> {
    bind_port_in(LOCAL_PORT, UI_PORTS, preferred)
}

pub fn url() -> tauri::Url {
    format!("http://localhost:{}", PORT.load(Ordering::SeqCst)).parse().unwrap()
}

pub fn login_splash_url() -> Option<tauri::Url> {
    let port = PORT.load(Ordering::SeqCst);
    if port == 0 {
        return None;
    }
    format!("http://localhost:{port}/__yt-login").parse().ok()
}

pub fn mark_ready() {
    READY.store(true, Ordering::SeqCst);
}

fn alive() -> bool {
    let addrs = ADDRS.lock().unwrap().clone();
    !addrs.is_empty() && addrs.iter().all(|a| TcpStream::connect_timeout(a, Duration::from_millis(400)).is_ok())
}

pub fn start(app: &AppHandle, active: ota::Active) -> u16 {
    let _ = APP.set((app.clone(), active));
    ensure();
    PORT.load(Ordering::SeqCst)
}

fn ensure() -> bool {
    static LOCK: Mutex<()> = Mutex::new(());
    let _guard = LOCK.lock().unwrap();
    if alive() {
        return false;
    }
    let Some((app, active)) = APP.get() else {
        return false;
    };
    let old = PORT.load(Ordering::SeqCst);
    let preferred = if old == 0 {
        if cfg!(debug_assertions) { LOCAL_PORT + 10 } else { LOCAL_PORT }
    } else {
        old
    };
    let generation = GEN.fetch_add(1, Ordering::SeqCst) + 1;
    let stale: Vec<_> = std::mem::take(&mut *SERVERS.lock().unwrap());
    if !stale.is_empty() {
        for s in &stale {
            s.unblock();
        }
        drop(stale);
        std::thread::sleep(Duration::from_millis(250));
    }
    let Some((port, listeners)) = bind_port(preferred) else {
        eprintln!("SubCast: no free port for the interface near {LOCAL_PORT}");
        if old == 0 {
            PORT.store(preferred, Ordering::SeqCst);
        }
        return false;
    };
    if old == 0 && port != preferred {
        eprintln!("SubCast: port {preferred} is taken by another program; using {port}");
    }
    let (mut addrs, mut servers) = (Vec::new(), Vec::new());
    for listener in listeners {
        let Ok(addr) = listener.local_addr() else { continue };
        let Ok(server) = tiny_http::Server::from_listener(listener, None) else { continue };
        let server = Arc::new(server);
        addrs.push(addr);
        servers.push(server.clone());
        let (resolver, active) = (app.asset_resolver(), active.clone());
        std::thread::spawn(move || {
            for req in server.incoming_requests() {
                let path = req.url().split(['?', '#']).next().unwrap_or("/").to_string();
                if let Some(token) = path.strip_prefix("/__pdf/") {
                    let html = PRINT_PAGES.lock().unwrap().remove(token);
                    let Some(html) = html else {
                        let _ = req.respond(tiny_http::Response::empty(404));
                        continue;
                    };
                    let mut resp = tiny_http::Response::from_data(html.into_bytes());
                    for (k, v) in [
                        ("Content-Type", "text/html; charset=utf-8"),
                        ("Cache-Control", "no-store"),
                        ("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'"),
                    ] {
                        if let Ok(h) = tiny_http::Header::from_bytes(k.as_bytes(), v.as_bytes()) {
                            resp.add_header(h);
                        }
                    }
                    let _ = req.respond(resp);
                    continue;
                }
                if path == "/__yt-login" {
                    let mut resp = tiny_http::Response::from_data(crate::ytlogin::SPLASH_HTML.as_bytes().to_vec());
                    for (k, v) in [("Content-Type", "text/html; charset=utf-8"), ("Cache-Control", "no-store")] {
                        if let Ok(h) = tiny_http::Header::from_bytes(k.as_bytes(), v.as_bytes()) {
                            resp.add_header(h);
                        }
                    }
                    let _ = req.respond(resp);
                    continue;
                }
                let found = match ota::read(&active, &path) {
                    Some(file) => file.map(|(bytes, mime)| (bytes, mime.to_string(), None)),
                    None => resolver.get(path).map(|a| (a.bytes, a.mime_type, a.csp_header)),
                };
                let Some((bytes, mime, csp)) = found else {
                    let _ = req.respond(tiny_http::Response::empty(404));
                    continue;
                };
                let mut resp = tiny_http::Response::from_data(bytes);
                for (k, v) in [
                    ("Content-Type", Some(mime)),
                    ("Cache-Control", Some("no-cache".to_string())),
                    ("Content-Security-Policy", csp),
                ] {
                    if let Some(h) = v.and_then(|v| tiny_http::Header::from_bytes(k.as_bytes(), v.as_bytes()).ok()) {
                        resp.add_header(h);
                    }
                }
                let _ = req.respond(resp);
            }
            drop(server);
            if GEN.load(Ordering::SeqCst) != generation {
                return;
            }
            std::thread::sleep(Duration::from_millis(300));
            if ensure() {
                reload();
            }
        });
    }
    *SERVERS.lock().unwrap() = servers;
    *ADDRS.lock().unwrap() = addrs;
    PORT.store(port, Ordering::SeqCst);
    if old != 0 && port != old {
        eprintln!("SubCast: interface moved from port {old} to {port}");
    }
    old != 0 && port != old
}

fn reload() {
    let Some((app, _)) = APP.get() else { return };
    let Some(w) = app.get_webview_window("main") else { return };
    READY.store(false, Ordering::SeqCst);
    let _ = w.navigate(url());
}

/// Retries loading the interface if a launch fails to report ready within 8s / 12s.
pub fn watch_launch() {
    std::thread::spawn(|| {
        for wait in [8, 12] {
            std::thread::sleep(Duration::from_secs(wait));
            if READY.load(Ordering::SeqCst) {
                return;
            }
            eprintln!("SubCast: the interface did not report ready after {wait}s; loading it again");
            ensure();
            reload();
        }
    });
}

#[cfg(test)]
mod tests {
    #[test]
    fn takes_the_next_port_when_one_is_used() {
        let base = super::LOCAL_PORT + 10;
        let Ok(_held) = std::net::TcpListener::bind(("127.0.0.1", base)) else { return };
        let (port, _l) = super::bind_port(base).expect("a free port");
        assert_ne!(port, base);
        assert!((super::LOCAL_PORT..super::LOCAL_PORT + super::UI_PORTS).contains(&port));
    }

    #[test]
    fn ui_port_skips_a_port_taken_on_ipv6() {
        let base = 45_000 + (std::process::id() % 1000) as u16 * 10;
        let Ok(_other) = std::net::TcpListener::bind(("::1", base)) else { return };
        let (port, listeners) = super::bind_port_in(base, super::UI_PORTS, base).expect("a free port");
        assert_eq!(port, base + 1);
        assert_eq!(listeners.len(), 2);
        let (port2, _) = super::bind_port_in(base, super::UI_PORTS, base + 5).expect("a free port");
        assert_eq!(port2, base + 5);
    }

    #[test]
    fn every_ui_port_is_allowed() {
        let caps = include_str!("../capabilities/default.json");
        for p in super::LOCAL_PORT..super::LOCAL_PORT + super::UI_PORTS {
            assert!(caps.contains(&format!("\"http://localhost:{p}\"")), "port {p} missing from capabilities");
        }
    }
}
