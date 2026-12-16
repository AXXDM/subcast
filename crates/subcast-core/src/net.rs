//! One HTTP client for the whole app, rebuilt when the proxy setting changes.
//! With no proxy configured, the system proxy (macOS/Windows settings, or HTTP(S)_PROXY) is used.
use anyhow::{anyhow, Result};
use once_cell::sync::Lazy;
use parking_lot::RwLock;
use std::time::{Duration, Instant};

pub const UA: &str = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) SubCast/0.1";

const SYS_PROXY_TTL: Duration = Duration::from_secs(5);

#[derive(Clone, Debug, PartialEq, Eq, Default)]
struct SystemProxyConfig {
    http: Option<String>,
    https: Option<String>,
    no_proxy: String,
}

impl SystemProxyConfig {
    fn primary(&self) -> Option<&str> {
        self.https.as_deref().or(self.http.as_deref())
    }
}

struct ClientState {
    own_raw: String,
    own_client: Option<reqwest::Client>,
    sys_checked_at: Option<Instant>,
    sys_config: SystemProxyConfig,
    sys_client: Option<reqwest::Client>,
}

impl ClientState {
    fn new() -> Self {
        Self {
            own_raw: String::new(),
            own_client: None,
            sys_checked_at: None,
            sys_config: SystemProxyConfig::default(),
            sys_client: None,
        }
    }
}

static CLIENT: Lazy<RwLock<ClientState>> = Lazy::new(|| RwLock::new(ClientState::new()));
/// Ignores every proxy: the fallback when the system proxy (Clash and the like, on 127.0.0.1) isn't running.
static DIRECT: Lazy<reqwest::Client> = Lazy::new(|| base().no_proxy().build().unwrap());

fn base() -> reqwest::ClientBuilder {
    reqwest::Client::builder()
        .user_agent(UA)
        .connect_timeout(Duration::from_secs(20))
        .read_timeout(Duration::from_secs(120))
        // Proxies (Clash and the like) and servers drop idle keep-alive connections; reusing one of those fails with
        // "error sending request". Retire idle connections early and probe live ones.
        .pool_idle_timeout(Duration::from_secs(20))
        .tcp_keepalive(Duration::from_secs(30))
        .gzip(true)
        .brotli(true)
}

fn normalize_proxy_url(raw: &str, default_scheme: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    if trimmed.contains("://") {
        Some(trimmed.to_string())
    } else {
        Some(format!("{default_scheme}://{trimmed}"))
    }
}

/// Rewrites `socks5://` and `socks4://` to their remote-DNS variants for reqwest so domain resolution
/// happens on the proxy side instead of failing locally behind GFW.
fn for_reqwest(url: &str) -> String {
    if let Some((scheme, rest)) = url.split_once("://") {
        if scheme.eq_ignore_ascii_case("socks5") {
            return format!("socks5h://{rest}");
        }
        if scheme.eq_ignore_ascii_case("socks4") {
            return format!("socks4a://{rest}");
        }
    }
    url.to_string()
}

#[cfg(any(windows, test))]
fn parse_windows_proxy_server(raw: &str) -> (Option<String>, Option<String>) {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return (None, None);
    }
    let is_per_scheme = trimmed.split(';').any(|seg| {
        let seg = seg.trim();
        let before_scheme = seg.split("://").next().unwrap_or(seg);
        before_scheme.contains('=')
    });
    if !is_per_scheme {
        let url = normalize_proxy_url(trimmed, "http");
        return (url.clone(), url);
    }
    let mut http = None;
    let mut https = None;
    let mut socks = None;
    for seg in trimmed.split(';') {
        let seg = seg.trim();
        let Some((key, val)) = seg.split_once('=') else {
            continue;
        };
        let key = key.trim().to_ascii_lowercase();
        match key.as_str() {
            "http" => http = normalize_proxy_url(val, "http"),
            // Windows "https=host:port" specifies an HTTP-CONNECT proxy for HTTPS traffic, not a TLS-wrapped proxy.
            "https" => https = normalize_proxy_url(val, "http"),
            "socks" | "socks5" | "socks5h" => {
                if socks.is_none() {
                    socks = normalize_proxy_url(val, "socks5");
                }
            }
            "socks4" | "socks4a" => {
                if socks.is_none() {
                    socks = normalize_proxy_url(val, "socks4");
                }
            }
            _ => {}
        }
    }
    (http.or_else(|| socks.clone()), https.or(socks))
}

#[cfg(any(windows, target_os = "macos", test))]
fn ipv4_wildcard_to_cidr(value: &str) -> Option<String> {
    let parts: Vec<&str> = value.split('.').collect();
    let wildcard = parts.iter().position(|part| *part == "*")?;
    if wildcard == 0 || wildcard > 3 || parts[wildcard..].iter().any(|part| *part != "*") {
        return None;
    }
    let mut octets = [0u8; 4];
    for (index, part) in parts[..wildcard].iter().enumerate() {
        octets[index] = part.parse().ok()?;
    }
    Some(format!(
        "{}.{}.{}.{}/{}",
        octets[0],
        octets[1],
        octets[2],
        octets[3],
        wildcard * 8
    ))
}

#[cfg(any(windows, target_os = "macos", test))]
fn parse_proxy_bypass_list(raw: &str) -> Vec<String> {
    let mut out = Vec::new();
    for entry in raw.split([';', ',']) {
        let e = entry.trim();
        if e.is_empty() || (e.starts_with('<') && e.ends_with('>')) {
            continue;
        }
        if let Some(cidr) = ipv4_wildcard_to_cidr(e) {
            out.push(cidr);
        } else if let Some(rest) = e.strip_prefix("*.") {
            if !rest.is_empty() && !rest.contains('*') {
                out.push(format!(".{rest}"));
            }
        } else if let Some(rest) = e.strip_prefix('*') {
            if !rest.is_empty() && !rest.contains('*') {
                out.push(rest.to_string());
            }
        } else if !e.contains('*') {
            out.push(e.to_string());
        }
    }
    out
}

fn build_no_proxy_string(env_no: Option<&str>, os_bypass: &[String]) -> String {
    let mut items: Vec<String> = vec![
        "localhost".to_string(),
        "127.0.0.1".to_string(),
        "::1".to_string(),
    ];
    if let Some(raw) = env_no {
        for part in raw.split(',') {
            let trimmed = part.trim();
            if !trimmed.is_empty() {
                items.push(trimmed.to_string());
            }
        }
    }
    for entry in os_bypass {
        if !entry.is_empty() {
            items.push(entry.clone());
        }
    }
    items.join(",")
}

#[cfg(any(target_os = "macos", test))]
fn parse_scutil_proxy(text: &str) -> (Option<String>, Option<String>, Vec<String>) {
    let get = |k: &str| {
        text.lines().find_map(|l| {
            let (a, b) = l.split_once(" : ")?;
            (a.trim() == k).then(|| b.trim().to_string())
        })
    };
    let host_port = |enable_key: &str, host_key: &str, port_key: &str, scheme: &str| {
        if get(enable_key).as_deref() != Some("1") {
            return None;
        }
        let h = get(host_key)?;
        let h = h.trim();
        if h.is_empty() {
            return None;
        }
        let p = get(port_key).and_then(|s| s.parse::<u16>().ok());
        match p {
            Some(port) => normalize_proxy_url(&format!("{h}:{port}"), scheme),
            None => normalize_proxy_url(h, scheme),
        }
    };

    let http_url = host_port("HTTPEnable", "HTTPProxy", "HTTPPort", "http");
    let https_url = host_port("HTTPSEnable", "HTTPSProxy", "HTTPSPort", "http");
    let socks_url = host_port("SOCKSEnable", "SOCKSProxy", "SOCKSPort", "socks5");

    let mut bypass = Vec::new();
    let mut in_exceptions = false;
    for line in text.lines() {
        let trimmed = line.trim();
        if trimmed.starts_with("ExceptionsList") && trimmed.contains('{') {
            in_exceptions = true;
            continue;
        }
        if in_exceptions {
            if trimmed == "}" {
                in_exceptions = false;
                continue;
            }
            if let Some((_, val)) = trimmed.split_once(" : ") {
                bypass.extend(parse_proxy_bypass_list(val));
            }
        }
    }

    (http_url.or_else(|| socks_url.clone()), https_url.or(socks_url), bypass)
}

#[cfg(windows)]
fn os_system_proxy() -> (Option<String>, Option<String>, Vec<String>) {
    let Ok(settings) = windows_registry::CURRENT_USER
        .open(r"Software\Microsoft\Windows\CurrentVersion\Internet Settings")
    else {
        return (None, None, Vec::new());
    };
    if settings.get_u32("ProxyEnable").unwrap_or(0) == 0 {
        return (None, None, Vec::new());
    }
    let (http, https) = settings
        .get_string("ProxyServer")
        .ok()
        .map(|raw| parse_windows_proxy_server(&raw))
        .unwrap_or((None, None));
    let bypass = settings
        .get_string("ProxyOverride")
        .ok()
        .map(|raw| parse_proxy_bypass_list(&raw))
        .unwrap_or_default();
    (http, https, bypass)
}

#[cfg(target_os = "macos")]
fn os_system_proxy() -> (Option<String>, Option<String>, Vec<String>) {
    let Ok(out) = std::process::Command::new("/usr/sbin/scutil")
        .arg("--proxy")
        .output()
    else {
        return (None, None, Vec::new());
    };
    let text = String::from_utf8_lossy(&out.stdout);
    parse_scutil_proxy(&text)
}

#[cfg(not(any(windows, target_os = "macos")))]
fn os_system_proxy() -> (Option<String>, Option<String>, Vec<String>) {
    (None, None, Vec::new())
}

fn first_non_empty_env(keys: &[&str]) -> Option<String> {
    for k in keys {
        if let Ok(v) = std::env::var(k) {
            let trimmed = v.trim();
            if !trimmed.is_empty() {
                return Some(trimmed.to_string());
            }
        }
    }
    None
}

fn detect_system_proxy() -> SystemProxyConfig {
    let all = first_non_empty_env(&["ALL_PROXY", "all_proxy"])
        .and_then(|v| normalize_proxy_url(&v, "http"));
    let mut http = first_non_empty_env(&["HTTP_PROXY", "http_proxy"])
        .and_then(|v| normalize_proxy_url(&v, "http"))
        .or_else(|| all.clone());
    let mut https = first_non_empty_env(&["HTTPS_PROXY", "https_proxy"])
        .and_then(|v| normalize_proxy_url(&v, "http"))
        .or(all);
    let env_no = first_non_empty_env(&["NO_PROXY", "no_proxy"]);

    let mut os_bypass = Vec::new();
    if http.is_none() || https.is_none() {
        let (os_http, os_https, bypass) = os_system_proxy();
        if http.is_none() {
            http = os_http;
        }
        if https.is_none() {
            https = os_https;
        }
        os_bypass = bypass;
    }

    SystemProxyConfig {
        http,
        https,
        no_proxy: build_no_proxy_string(env_no.as_deref(), &os_bypass),
    }
}

fn build_explicit_client(raw: &str) -> Result<reqwest::Client> {
    let normalized = normalize_proxy_url(raw, "http").unwrap_or_default();
    let target = for_reqwest(&normalized);
    let env_no = first_non_empty_env(&["NO_PROXY", "no_proxy"]);
    let no_proxy = reqwest::NoProxy::from_string(&build_no_proxy_string(env_no.as_deref(), &[]));
    let p = reqwest::Proxy::all(&target)
        .map_err(|e| anyhow!("代理地址无效：{e}"))?
        .no_proxy(no_proxy);
    Ok(base().no_proxy().proxy(p).build()?)
}

fn build_system_client(cfg: &SystemProxyConfig) -> reqwest::Client {
    let mut b = base().no_proxy();
    let no_proxy = reqwest::NoProxy::from_string(&cfg.no_proxy);
    if cfg.http.is_some() && cfg.http == cfg.https {
        if let Some(u) = cfg.http.as_deref() {
            if let Ok(p) = reqwest::Proxy::all(for_reqwest(u)) {
                b = b.proxy(p.no_proxy(no_proxy));
            }
        }
    } else {
        if let Some(u) = cfg.http.as_deref() {
            if let Ok(p) = reqwest::Proxy::http(for_reqwest(u)) {
                b = b.proxy(p.no_proxy(no_proxy.clone()));
            }
        }
        if let Some(u) = cfg.https.as_deref() {
            if let Ok(p) = reqwest::Proxy::https(for_reqwest(u)) {
                b = b.proxy(p.no_proxy(no_proxy));
            }
        }
    }
    b.build().unwrap_or_else(|_| DIRECT.clone())
}

fn clear_route_caches() {
    #[cfg(feature = "desktop")]
    crate::hlsproxy::clear_caches();
    #[cfg(feature = "desktop")]
    crate::asr::streams::clear();
    #[cfg(feature = "desktop")]
    crate::asr::reset_cookie_hint();
}

pub fn set_proxy(proxy: &str) -> Result<()> {
    let trimmed = proxy.trim();
    if trimmed.is_empty() {
        {
            let mut st = CLIENT.write();
            st.own_raw.clear();
            st.own_client = None;
            st.sys_checked_at = None;
        }
    } else {
        let client = build_explicit_client(trimmed)?;
        {
            let mut st = CLIENT.write();
            st.own_raw = trimmed.to_string();
            st.own_client = Some(client);
        }
    }
    clear_route_caches();
    Ok(())
}

pub fn proxy() -> String {
    CLIENT.read().own_raw.clone()
}

fn ensure_system_state(force: bool) -> (reqwest::Client, SystemProxyConfig) {
    if !force {
        let st = CLIENT.read();
        if let Some(ref own) = st.own_client {
            return (own.clone(), st.sys_config.clone());
        }
        if let (Some(at), Some(client)) = (st.sys_checked_at, &st.sys_client) {
            if at.elapsed() < SYS_PROXY_TTL {
                return (client.clone(), st.sys_config.clone());
            }
        }
    }

    let cfg = detect_system_proxy();
    let new_client = build_system_client(&cfg);
    let now = Instant::now();

    let (ret_client, ret_cfg, changed) = {
        let mut st = CLIENT.write();
        if let Some(ref own) = st.own_client {
            return (own.clone(), st.sys_config.clone());
        }
        if !force {
            if let (Some(at), Some(client)) = (st.sys_checked_at, &st.sys_client) {
                if at.elapsed() < SYS_PROXY_TTL {
                    return (client.clone(), st.sys_config.clone());
                }
            }
        }
        let changed = st.sys_client.is_some() && st.sys_config != cfg;
        let client = if st.sys_client.is_some() && st.sys_config == cfg {
            st.sys_checked_at = Some(now);
            st.sys_client.as_ref().unwrap().clone()
        } else {
            st.sys_checked_at = Some(now);
            st.sys_config = cfg.clone();
            st.sys_client = Some(new_client.clone());
            new_client
        };
        (client, st.sys_config.clone(), changed)
    };

    if changed {
        clear_route_caches();
    }
    (ret_client, ret_cfg)
}

pub fn refresh_system_proxy() {
    if !proxy().is_empty() {
        return;
    }
    let _ = ensure_system_state(true);
}

/// The proxy for programs SubCast starts (yt-dlp, local AI agents): the one set in SubCast, else the system's.
/// Our own requests follow the system proxy by themselves, but yt-dlp and the agents only read HTTPS_PROXY or
/// --proxy, so behind Clash and the like (without TUN mode) they went straight to YouTube and hung.
pub fn effective_proxy() -> String {
    let own = proxy();
    if !own.is_empty() {
        return normalize_proxy_url(&own, "http").unwrap_or_default();
    }
    let (_, cfg) = ensure_system_state(false);
    cfg.primary().unwrap_or_default().to_string()
}

pub fn client() -> reqwest::Client {
    {
        let st = CLIENT.read();
        if let Some(ref own) = st.own_client {
            return own.clone();
        }
        if let (Some(at), Some(client)) = (st.sys_checked_at, &st.sys_client) {
            if at.elapsed() < SYS_PROXY_TTL {
                return client.clone();
            }
        }
    }
    ensure_system_state(false).0
}

/// A client that ignores every proxy, for a second try when the proxied route fails.
pub fn direct() -> reqwest::Client {
    DIRECT.clone()
}

/// A GET with up to two retries on connection-level failures, timeouts, 429 and 5xx (all safe to repeat).
pub async fn get(url: &str) -> Result<reqwest::Response> {
    let mut last: Option<anyhow::Error> = None;
    for attempt in 0..3u64 {
        if attempt > 0 {
            tokio::time::sleep(Duration::from_millis(400 * attempt * attempt + 200)).await;
        }
        match client().get(url).send().await {
            Ok(res) if res.status().is_server_error() || res.status().as_u16() == 429 => {
                last = Some(anyhow!("请求失败（{}）：{}", res.status().as_u16(), url));
            }
            Ok(res) if !res.status().is_success() => {
                return Err(anyhow!("请求失败（{}）：{}", res.status().as_u16(), url));
            }
            Ok(res) => return Ok(res),
            Err(e) if e.is_connect() || e.is_timeout() || e.is_request() => {
                if attempt == 0 && proxy().is_empty() {
                    refresh_system_proxy();
                }
                last = Some(describe(e));
            }
            Err(e) => return Err(describe(e)),
        }
    }
    // With no proxy set in SubCast, requests follow the system proxy. A local proxy app that is restarting or
    // switching refuses the connection ("os error 61") although the site is fine: try once without any proxy.
    if proxy().is_empty() && last.as_ref().is_some_and(|e| refused(&e.to_string())) {
        if let Ok(res) = DIRECT.get(url).send().await {
            if res.status().is_success() {
                return Ok(res);
            }
        }
    }
    Err(last.unwrap_or_else(|| anyhow!("请求失败：{url}")))
}

/// reqwest's own message ("error sending request for url …") hides the reason; add the innermost cause.
pub fn describe(e: reqwest::Error) -> anyhow::Error {
    let mut cause: &dyn std::error::Error = &e;
    while let Some(next) = cause.source() {
        cause = next;
    }
    let host = e.url().and_then(|u| u.host_str()).unwrap_or("").to_string();
    let why = cause.to_string();
    if refused(&why) {
        anyhow!("连不上 {host}：连接被拒绝。如果开着代理软件（如 Clash），请确认它在运行，或在 设置 › 通用 里填写代理地址")
    } else if e.is_timeout() {
        anyhow!("连接 {host} 超时，请检查网络或代理")
    } else if e.is_connect() {
        anyhow!("连不上 {host}：{why}。请检查网络或代理设置")
    } else if why != e.to_string() {
        anyhow!("网络请求失败（{host}）：{why}")
    } else {
        anyhow!("网络请求失败（{host}）")
    }
}

pub async fn get_text(url: &str) -> Result<String> {
    Ok(get(url).await?.text().await?)
}

pub async fn get_json(url: &str) -> Result<serde_json::Value> {
    Ok(get(url).await?.json().await?)
}

/// "Connection refused" in any of the forms the OS reports it.
fn refused(msg: &str) -> bool {
    let m = msg.to_lowercase();
    m.contains("refused")
        || m.contains("os error 61")
        || m.contains("os error 111")
        || m.contains("os error 10061")
        || m.contains("连接被拒绝")
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    #[test]
    fn parses_windows_proxy_server_formats() {
        assert_eq!(
            parse_windows_proxy_server("127.0.0.1:7897"),
            (Some("http://127.0.0.1:7897".into()), Some("http://127.0.0.1:7897".into()))
        );
        assert_eq!(
            parse_windows_proxy_server("http://127.0.0.1:7897"),
            (Some("http://127.0.0.1:7897".into()), Some("http://127.0.0.1:7897".into()))
        );
        assert_eq!(
            parse_windows_proxy_server("http=127.0.0.1:7897;https=127.0.0.1:7897"),
            (Some("http://127.0.0.1:7897".into()), Some("http://127.0.0.1:7897".into()))
        );
        assert_eq!(
            parse_windows_proxy_server("HTTP=127.0.0.1:7890;HTTPS=127.0.0.1:7891;FTP=127.0.0.1:7892;SOCKS=127.0.0.1:7893"),
            (Some("http://127.0.0.1:7890".into()), Some("http://127.0.0.1:7891".into()))
        );
        assert_eq!(
            parse_windows_proxy_server("socks=127.0.0.1:1080"),
            (Some("socks5://127.0.0.1:1080".into()), Some("socks5://127.0.0.1:1080".into()))
        );
        assert_eq!(
            parse_windows_proxy_server("http://user:a=b@127.0.0.1:7897"),
            (Some("http://user:a=b@127.0.0.1:7897".into()), Some("http://user:a=b@127.0.0.1:7897".into()))
        );
        assert_eq!(parse_windows_proxy_server("   "), (None, None));
    }

    #[test]
    fn normalizes_proxy_bypass_entries() {
        let items = parse_proxy_bypass_list("localhost;127.*;10.*;172.16.*;192.168.*;*.local;*zhihu.com;172.2*;<local>;*");
        assert!(items.contains(&"localhost".to_string()));
        assert!(items.contains(&"127.0.0.0/8".to_string()));
        assert!(items.contains(&"10.0.0.0/8".to_string()));
        assert!(items.contains(&"172.16.0.0/16".to_string()));
        assert!(items.contains(&"192.168.0.0/16".to_string()));
        assert!(items.contains(&".local".to_string()));
        assert!(items.contains(&"zhihu.com".to_string()));
        assert!(!items.contains(&"<local>".to_string()));
        assert!(!items.contains(&"*".to_string()));
        assert!(!items.contains(&"172.2*".to_string()));
    }

    #[test]
    fn parses_macos_scutil_proxy() {
        let clash = "\
<dictionary> {
  ExceptionsList : <array> {
    0 : *zhihu.com
    1 : localhost
    2 : *.local
    3 : 127.*
  }
  HTTPEnable : 1
  HTTPPort : 7890
  HTTPProxy : 127.0.0.1
  HTTPSEnable : 1
  HTTPSPort : 7890
  HTTPSProxy : 127.0.0.1
  SOCKSEnable : 1
  SOCKSPort : 7890
  SOCKSProxy : 127.0.0.1
}";
        let (http, https, bypass) = parse_scutil_proxy(clash);
        assert_eq!(http.as_deref(), Some("http://127.0.0.1:7890"));
        assert_eq!(https.as_deref(), Some("http://127.0.0.1:7890"));
        assert_eq!(bypass, vec!["zhihu.com", "localhost", ".local", "127.0.0.0/8"]);

        let socks_only = "\
<dictionary> {
  HTTPEnable : 0
  HTTPSEnable : 0
  SOCKSEnable : 1
  SOCKSPort : 1080
  SOCKSProxy : 127.0.0.1
}";
        let (http, https, bypass) = parse_scutil_proxy(socks_only);
        assert_eq!(http.as_deref(), Some("socks5://127.0.0.1:1080"));
        assert_eq!(https.as_deref(), Some("socks5://127.0.0.1:1080"));
        assert!(bypass.is_empty());

        let disabled = "<dictionary> {\n  HTTPEnable : 0\n  HTTPSEnable : 0\n  SOCKSEnable : 0\n}";
        assert_eq!(parse_scutil_proxy(disabled), (None, None, Vec::new()));
    }

    #[test]
    fn rewrites_socks_schemes_for_remote_dns() {
        assert_eq!(for_reqwest("socks5://127.0.0.1:7897"), "socks5h://127.0.0.1:7897");
        assert_eq!(for_reqwest("SOCKS5://127.0.0.1:7897"), "socks5h://127.0.0.1:7897");
        assert_eq!(for_reqwest("socks4://127.0.0.1:1080"), "socks4a://127.0.0.1:1080");
        assert_eq!(for_reqwest("http://127.0.0.1:7897"), "http://127.0.0.1:7897");
    }

    #[tokio::test]
    async fn system_client_routes_windows_per_scheme_proxy_and_bypasses_loopback() {
        let proxy_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let proxy_port = proxy_listener.local_addr().unwrap().port();
        let direct_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let direct_port = direct_listener.local_addr().unwrap().port();

        let proxy_task = tokio::spawn(async move {
            let (mut sock, _) = proxy_listener.accept().await.unwrap();
            let mut buf = [0u8; 2048];
            let n = sock.read(&mut buf).await.unwrap();
            let req = String::from_utf8_lossy(&buf[..n]).to_string();
            sock.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 7\r\nConnection: close\r\n\r\nproxied").await.unwrap();
            req
        });

        let direct_task = tokio::spawn(async move {
            let (mut sock, _) = direct_listener.accept().await.unwrap();
            let mut buf = [0u8; 2048];
            let n = sock.read(&mut buf).await.unwrap();
            let req = String::from_utf8_lossy(&buf[..n]).to_string();
            sock.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 6\r\nConnection: close\r\n\r\ndirect").await.unwrap();
            req
        });

        let (http, https) = parse_windows_proxy_server(&format!("http=127.0.0.1:{proxy_port};https=127.0.0.1:{proxy_port}"));
        let cfg = SystemProxyConfig {
            http,
            https,
            no_proxy: build_no_proxy_string(None, &[]),
        };
        let client = build_system_client(&cfg);

        let proxied_body = client.get("http://example.invalid/ping").send().await.unwrap().text().await.unwrap();
        assert_eq!(proxied_body, "proxied");
        let proxy_req = proxy_task.await.unwrap();
        assert!(proxy_req.starts_with("GET http://example.invalid/ping HTTP/"), "unexpected proxy request: {proxy_req}");

        let direct_body = client.get(format!("http://127.0.0.1:{direct_port}/direct")).send().await.unwrap().text().await.unwrap();
        assert_eq!(direct_body, "direct");
        let direct_req = direct_task.await.unwrap();
        assert!(direct_req.starts_with("GET /direct HTTP/"), "unexpected direct request: {direct_req}");
    }

    #[test]
    #[ignore]
    fn reads_the_system_proxy() {
        println!("effective proxy: {:?}", super::effective_proxy());
    }

    /// Run with HTTPS_PROXY=http://127.0.0.1:9 (nothing listening): the request still gets through directly.
    #[tokio::test]
    #[ignore]
    async fn a_dead_system_proxy_falls_back_to_direct() {
        let res = super::get("https://42zhangjing.qiaomu.ai/data/episodes.json").await.unwrap();
        assert!(res.status().is_success());
        let err = super::client().get("https://42zhangjing.qiaomu.ai/").send().await.unwrap_err();
        println!("{}", super::describe(err));
    }
}
