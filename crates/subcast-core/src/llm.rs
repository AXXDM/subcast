//! Streaming chat with the user's own model service: OpenAI-compatible `/chat/completions` (DeepSeek, SiliconFlow,
//! OpenRouter, Ollama, OpenAI, Kimi…) or Anthropic's Messages API. Keys live in the system keychain.
use crate::net;
use anyhow::{anyhow, Result};
use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::sync::atomic::{AtomicBool, Ordering};

#[cfg(feature = "desktop")]
const KEYRING_SERVICE: &str = "ai.qiaomu.subcast";
static NO_KEYCHAIN: AtomicBool = AtomicBool::new(false);

pub fn set_no_keychain(skip: bool) {
    NO_KEYCHAIN.store(skip, Ordering::Relaxed);
}

fn skip_keychain() -> bool {
    NO_KEYCHAIN.load(Ordering::Relaxed)
        || std::env::var("SUBCAST_NO_KEYCHAIN")
            .is_ok_and(|v| matches!(v.trim().to_ascii_lowercase().as_str(), "1" | "true" | "yes"))
}

#[derive(Deserialize, Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Provider {
    pub id: String,
    pub protocol: String,
    pub base_url: String,
    pub model: String,
}

#[derive(Deserialize, Serialize, Clone, Debug)]
pub struct Message {
    pub role: String,
    pub content: String,
}

pub fn set_key(provider: &str, key: &str) -> Result<()> {
    store_key(provider, if key.is_empty() { None } else { Some(key) })
}

/// The OS keychain on desktop. Android has no keyring backend, so the phone keeps the key in its private
/// app data directory instead (mode 0600), which is the same place its library lives.
#[cfg(feature = "desktop")]
fn store_key(provider: &str, key: Option<&str>) -> Result<()> {
    let entry = keyring::Entry::new(KEYRING_SERVICE, provider)?;
    match key {
        None => {
            let _ = entry.delete_credential();
        }
        Some(k) => entry.set_password(k)?,
    }
    Ok(())
}

#[cfg(feature = "desktop")]
fn read_stored_key(provider: &str) -> Option<String> {
    keyring::Entry::new(KEYRING_SERVICE, provider)
        .ok()?
        .get_password()
        .ok()
        .filter(|k| !k.trim().is_empty())
}

#[cfg(not(feature = "desktop"))]
fn secret_path(provider: &str) -> Result<std::path::PathBuf> {
    let safe: String = provider
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c } else { '_' })
        .collect();
    let dir = crate::ctx::default_data_dir()?.join("secrets");
    std::fs::create_dir_all(&dir)?;
    Ok(dir.join(format!("{safe}.txt")))
}

#[cfg(not(feature = "desktop"))]
fn store_key(provider: &str, key: Option<&str>) -> Result<()> {
    let path = secret_path(provider)?;
    match key {
        None => {
            if path.exists() {
                std::fs::remove_file(&path)?;
            }
        }
        Some(k) => {
            std::fs::write(&path, k)?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let _ = std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600));
            }
        }
    }
    Ok(())
}

#[cfg(not(feature = "desktop"))]
fn read_stored_key(provider: &str) -> Option<String> {
    let path = secret_path(provider).ok()?;
    std::fs::read_to_string(path)
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

fn std_env_var(provider: &str) -> Option<&'static str> {
    match provider {
        "openai" | "asr.openai" | "tts.openai" => Some("OPENAI_API_KEY"),
        "anthropic" => Some("ANTHROPIC_API_KEY"),
        "deepseek" | "asr.deepseek" | "tts.deepseek" => Some("DEEPSEEK_API_KEY"),
        "openrouter" => Some("OPENROUTER_API_KEY"),
        "google-gemini" => Some("GEMINI_API_KEY"),
        "groq" | "asr.groq" => Some("GROQ_API_KEY"),
        "siliconflow" | "asr.siliconflow" | "tts.siliconflow" => Some("SILICONFLOW_API_KEY"),
        "xai" => Some("XAI_API_KEY"),
        "mistral" => Some("MISTRAL_API_KEY"),
        "moonshot" => Some("MOONSHOT_API_KEY"),
        "zhipu" | "asr.glm" => Some("ZHIPU_API_KEY"),
        "qwen-cn" | "tts.qwen" => Some("DASHSCOPE_API_KEY"),
        "tts.elevenlabs" => Some("ELEVENLABS_API_KEY"),
        _ => None,
    }
}

fn env_key_for(provider: &str) -> Option<String> {
    let suffix: String = provider
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c.to_ascii_uppercase() } else { '_' })
        .collect();
    let prefixed = format!("SUBCAST_API_KEY_{suffix}");
    if let Ok(v) = std::env::var(&prefixed) {
        let t = v.trim();
        if !t.is_empty() {
            return Some(t.to_string());
        }
    }
    if let Some(name) = std_env_var(provider) {
        if let Ok(v) = std::env::var(name) {
            let t = v.trim();
            if !t.is_empty() {
                return Some(t.to_string());
            }
        }
    }
    None
}

pub fn get_key(provider: &str) -> Option<String> {
    if let Some(v) = env_key_for(provider) {
        return Some(v);
    }
    if skip_keychain() {
        return None;
    }
    read_stored_key(provider)
}

pub fn key_source(provider: &str) -> Option<&'static str> {
    if env_key_for(provider).is_some() {
        return Some("env");
    }
    if skip_keychain() {
        return None;
    }
    if read_stored_key(provider).is_some() {
        return Some("keyring");
    }
    None
}

/// OpenCode Go/Zen refuses requests without this header (it drives prompt-cache routing).
/// Any stable value passes; a per-install id from the keychain gives the best cache affinity.
fn opencode_session() -> &'static str {
    static ID: once_cell::sync::Lazy<String> = once_cell::sync::Lazy::new(|| {
        if let Some(v) = read_stored_key("opencode-session") { return v; }
        let v = uuid::Uuid::new_v4().to_string();
        let _ = store_key("opencode-session", Some(&v));
        v
    });
    &ID
}

fn needs_opencode_session(base_url: &str) -> bool { base_url.contains("opencode.ai") }

fn openai_url(base: &str) -> String {
    let b = base.trim().trim_end_matches('/');
    if b.ends_with("/chat/completions") { b.to_string() } else { format!("{b}/chat/completions") }
}

fn anthropic_url(base: &str) -> String {
    let b = base.trim().trim_end_matches('/');
    let b = if b.is_empty() { "https://api.anthropic.com" } else { b };
    if b.ends_with("/messages") { b.to_string() } else if b.ends_with("/v1") { format!("{b}/messages") } else { format!("{b}/v1/messages") }
}

fn api_error(status: u16, body: &str) -> anyhow::Error {
    let msg = serde_json::from_str::<Value>(body)
        .ok()
        .and_then(|v| v["error"]["message"].as_str().or_else(|| v["error"].as_str()).or_else(|| v["message"].as_str()).map(String::from))
        .unwrap_or_else(|| body.chars().take(200).collect());
    match status {
        401 | 403 => anyhow!("API Key 无效或没有权限：{msg}"),
        404 => anyhow!("模型或地址不存在：{msg}"),
        429 => anyhow!("请求太频繁或额度不足：{msg}"),
        _ => anyhow!("模型服务出错（{status}）：{msg}"),
    }
}

/// Streams one reply; `on_delta` gets each piece of text. Returns the whole text.
/// Copes with what different providers and models do: newer reasoning models that refuse `max_tokens`
/// (retried with `max_completion_tokens`), models without JSON mode (retried without it), replies sent as one
/// JSON body instead of a stream, content given as an array of parts, and thinking that arrives separately or
/// inline as <think>…</think> (never shown; reported if it was all that came).
/// `quick`: a task that needs no deep thinking (extraction, formatting). Where a provider lets the caller turn
/// thinking off or down, it is asked to, so the token budget goes to the answer; a provider that rejects the
/// parameter gets the request again without it.
pub async fn chat(p: &Provider, system: &str, messages: &[Message], max_tokens: u32, json_mode: bool, quick: bool, cancel: &AtomicBool, mut on_delta: impl FnMut(&str)) -> Result<String> {
    let key = get_key(&p.id);
    let anthropic = p.protocol == "anthropic";
    if anthropic && key.is_none() { return Err(anyhow!("请先在设置里填写 API Key")); }
    let (mut completion_tokens, mut json) = (false, json_mode);
    let mut think_off = if quick { think_off_param(p) } else { None };
    let mut tries = 0;
    let res = loop {
        tries += 1;
        let req = if anthropic {
            let msgs: Vec<Value> = messages.iter().map(|m| json!({"role": m.role, "content": m.content})).collect();
            net::client()
                .post(anthropic_url(&p.base_url))
                .header("x-api-key", key.clone().unwrap_or_default())
                .header("anthropic-version", "2023-06-01")
                .json(&json!({ "model": p.model, "max_tokens": max_tokens, "system": system, "messages": msgs, "stream": true }))
        } else {
            let mut msgs = vec![json!({"role": "system", "content": system})];
            msgs.extend(messages.iter().map(|m| json!({"role": m.role, "content": m.content})));
            let mut body = json!({ "model": p.model, "messages": msgs, "stream": true });
            body[if completion_tokens { "max_completion_tokens" } else { "max_tokens" }] = json!(max_tokens);
            if json { body["response_format"] = json!({"type": "json_object"}); }
            if let Some((k, v)) = &think_off { body[*k] = v.clone(); }
            let mut r = net::client().post(openai_url(&p.base_url)).json(&body);
            if needs_opencode_session(&p.base_url) { r = r.header("x-opencode-session", opencode_session()); }
            if let Some(k) = key.as_ref().filter(|k| !k.is_empty()) { r = r.bearer_auth(k); }
            r
        };
        let res = req.send().await.map_err(|e| anyhow!("连不上模型服务：{e}"))?;
        let status = res.status();
        if status.is_success() { break res; }
        let body = res.text().await.unwrap_or_default();
        let l = body.to_lowercase();
        if !anthropic && matches!(status.as_u16(), 400 | 422) && tries < 4 {
            if !completion_tokens && l.contains("max_completion_tokens") { completion_tokens = true; continue; }
            if json && (l.contains("response_format") || l.contains("json_object") || l.contains("json mode")) { json = false; continue; }
            if let Some((k, _)) = think_off { if l.contains(k) || l.contains("unrecognized") || l.contains("unknown") || l.contains("extra") { think_off = None; continue; } }
        }
        return Err(api_error(status.as_u16(), &body));
    };
    let mut stream = res.bytes_stream();
    let mut lines = LineBuf::default();
    let mut full = String::new();
    let mut think = ThinkFilter::default();
    let (mut thought, mut cut, mut streamed) = (false, false, false);
    let mut raw = String::new();
    while let Some(chunk) = stream.next().await {
        if cancel.load(Ordering::Relaxed) { return Err(anyhow!("已停止")); }
        lines.push(&chunk.map_err(|e| anyhow!("连接中断：{e}"))?);
        while let Some(line) = lines.next_line() {
            let line = line.trim().to_string();
            let Some(data) = line.strip_prefix("data:") else { if !streamed && raw.len() < 4_000_000 { raw.push_str(&line); raw.push('\n'); } continue };
            streamed = true;
            let data = data.trim();
            if data == "[DONE]" { return finish(full, thought || think.saw, cut); }
            let Ok(v) = serde_json::from_str::<Value>(data) else { continue };
            let piece = if anthropic {
                if v["delta"]["thinking"].is_string() { thought = true; }
                if v["delta"]["stop_reason"].as_str() == Some("max_tokens") { cut = true; }
                match v["type"].as_str() {
                    Some("content_block_delta") => v["delta"]["text"].as_str().map(String::from),
                    Some("error") => return Err(anyhow!("模型服务出错：{}", v["error"]["message"].as_str().unwrap_or("未知错误"))),
                    _ => None,
                }
            } else {
                if let Some(e) = v["error"]["message"].as_str() { return Err(anyhow!("模型服务出错：{e}")); }
                let d = &v["choices"][0]["delta"];
                if d["reasoning_content"].as_str().is_some_and(|x| !x.is_empty()) || d["reasoning"].as_str().is_some_and(|x| !x.is_empty()) { thought = true; }
                if v["choices"][0]["finish_reason"].as_str() == Some("length") { cut = true; }
                text_of(&d["content"])
            };
            if let Some(piece) = piece.map(|x| think.feed(&x)).filter(|p| !p.is_empty()) {
                full.push_str(&piece);
                on_delta(&piece);
            }
        }
    }
    // Not a stream after all: one JSON body (OpenAI-style message or Anthropic content blocks).
    if !streamed {
        let rest = lines.rest();
        let v: Value = serde_json::from_str(format!("{raw}{rest}").trim()).unwrap_or(Value::Null);
        if let Some(e) = v["error"]["message"].as_str() { return Err(anyhow!("模型服务出错：{e}")); }
        let msg = &v["choices"][0]["message"];
        if msg["reasoning_content"].is_string() || msg["reasoning"].is_string() { thought = true; }
        if v["choices"][0]["finish_reason"].as_str() == Some("length") || v["stop_reason"].as_str() == Some("max_tokens") { cut = true; }
        let text = text_of(&msg["content"]).or_else(|| text_of(&v["content"])).unwrap_or_default();
        let text = think.feed(&text);
        if !text.is_empty() { on_delta(&text); full.push_str(&text); }
    }
    finish(full, thought || think.saw, cut)
}

/// The request field that turns thinking off (or as low as it goes) for this provider and model, if it has one.
fn think_off_param(p: &Provider) -> Option<(&'static str, Value)> {
    let base = p.base_url.to_lowercase();
    let model = p.model.to_lowercase();
    if base.contains("deepseek.com") || (model.contains("deepseek") && !base.contains("openrouter")) {
        Some(("thinking", json!({"type": "disabled"})))
    } else if base.contains("dashscope") || model.starts_with("qwen3") || model.starts_with("qwq") {
        Some(("enable_thinking", json!(false)))
    } else if base.contains("bigmodel.cn") || model.starts_with("glm-4.5") || model.starts_with("glm-4.6") || model.starts_with("glm-5") {
        Some(("thinking", json!({"type": "disabled"})))
    } else if base.contains("volces.com") || model.starts_with("doubao-seed") {
        Some(("thinking", json!({"type": "disabled"})))
    } else if base.contains("api.openai.com") && (model.starts_with('o') || model.starts_with("gpt-5")) {
        Some(("reasoning_effort", json!("low")))
    } else {
        None
    }
}

/// Message content as text: a string, or an array of parts ({type:"text", text}).
fn text_of(v: &Value) -> Option<String> {
    if let Some(s) = v.as_str() { return Some(s.to_string()); }
    let parts = v.as_array()?;
    Some(parts.iter().filter(|x| x["type"].as_str().is_none_or(|t| t == "text" || t == "output_text")).filter_map(|x| x["text"].as_str()).collect())
}

fn finish(full: String, thought: bool, cut: bool) -> Result<String> {
    if !full.trim().is_empty() { return Ok(full.trim_start().to_string()); }
    if thought || cut { return Err(anyhow!("模型把篇幅都用在了思考上，没有写出正文。请重试，或换一个不带深度思考的模型")); }
    Err(anyhow!("模型没有返回内容"))
}

/// Drops <think>…</think> (some models and relays put their reasoning in the content) across stream pieces.
#[derive(Default)]
struct ThinkFilter { inside: bool, pending: String, saw: bool }

impl ThinkFilter {
    fn feed(&mut self, piece: &str) -> String {
        let mut s = std::mem::take(&mut self.pending) + piece;
        let mut out = String::new();
        loop {
            let tag = if self.inside { "</think>" } else { "<think>" };
            if let Some(i) = s.find(tag) {
                if !self.inside { out.push_str(&s[..i]); }
                self.inside = !self.inside;
                if self.inside { self.saw = true; }
                s = s[i + tag.len()..].to_string();
                continue;
            }
            // Keep a possible partial tag for the next piece.
            let keep = (1..tag.len()).rev().find(|&n| s.len() >= n && s.is_char_boundary(s.len() - n) && tag.starts_with(&s[s.len() - n..])).unwrap_or(0);
            let (now, later) = s.split_at(s.len() - keep);
            if !self.inside { out.push_str(now); }
            self.pending = later.to_string();
            return out;
        }
    }
}

/// Bytes from a stream, handed out as whole lines. Decoding per network chunk would split a Chinese
/// character (3 bytes in UTF-8) that straddles two chunks into "��"; a line is only decoded once complete.
#[derive(Default)]
struct LineBuf { bytes: Vec<u8> }

impl LineBuf {
    fn push(&mut self, chunk: &[u8]) { self.bytes.extend_from_slice(chunk); }
    fn next_line(&mut self) -> Option<String> {
        let pos = self.bytes.iter().position(|&b| b == b'\n')?;
        let line: Vec<u8> = self.bytes.drain(..=pos).collect();
        Some(String::from_utf8_lossy(&line[..pos]).into_owned())
    }
    /// What's left without a final newline.
    fn rest(&mut self) -> String { String::from_utf8_lossy(&std::mem::take(&mut self.bytes)).into_owned() }
}

#[cfg(test)]
mod line_buf_tests {
    use super::LineBuf;
    #[test]
    fn a_character_split_across_chunks_stays_whole() {
        let text = "data: 黄仁勋能\n\ndata: [DONE]\n".as_bytes();
        let mut b = LineBuf::default();
        let mut got = Vec::new();
        // Split inside 仁 (bytes 9..12) and again inside 勋.
        for part in [&text[..10], &text[10..14], &text[14..]] {
            b.push(part);
            while let Some(l) = b.next_line() { got.push(l); }
        }
        assert_eq!(got, ["data: 黄仁勋能", "", "data: [DONE]"]);
        assert!(!got.concat().contains('\u{FFFD}'));
    }
}

#[cfg(test)]
mod reply_tests {
    use super::*;
    #[test]
    fn think_tags_are_dropped_across_pieces() {
        let mut f = ThinkFilter::default();
        let out: String = ["<thi", "nk>let me see</th", "ink>\n答案", "是 <b>42</b>"].iter().map(|p| f.feed(p)).collect();
        assert_eq!(out, "\n答案是 <b>42</b>");
        assert!(f.saw);
        let mut g = ThinkFilter::default();
        assert_eq!(g.feed("a < b"), "a < b");
        assert_eq!(g.feed(" x <"), " x ");
        assert_eq!(g.feed(" ok"), "< ok");
    }
    #[test]
    fn content_as_parts_and_empty_answers() {
        assert_eq!(text_of(&json!([{ "type": "text", "text": "你" }, { "type": "image_url" }, { "text": "好" }])).unwrap(), "你好");
        assert!(finish(String::new(), true, false).unwrap_err().to_string().contains("思考"));
        assert_eq!(finish("  \n答".into(), false, false).unwrap(), "答");
    }
}

#[cfg(test)]
mod think_off_tests {
    use super::*;
    fn p(base: &str, model: &str) -> Provider { Provider { id: "x".into(), protocol: "openai".into(), base_url: base.into(), model: model.into() } }
    #[test]
    fn picks_the_switch_per_provider() {
        assert_eq!(think_off_param(&p("https://api.deepseek.com", "deepseek-v4-flash")).unwrap().0, "thinking");
        assert_eq!(think_off_param(&p("https://dashscope.aliyuncs.com/compatible-mode/v1", "qwen-plus")).unwrap().0, "enable_thinking");
        assert_eq!(think_off_param(&p("https://api.openai.com/v1", "gpt-5-mini")).unwrap().1, json!("low"));
        assert!(think_off_param(&p("https://api.openai.com/v1", "gpt-4.1")).is_none());
        assert!(think_off_param(&p("https://openrouter.ai/api/v1", "anthropic/claude-sonnet")).is_none());
    }
}
