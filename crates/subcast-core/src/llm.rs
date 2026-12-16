//! Streaming chat with the user's own model service: OpenAI-compatible `/chat/completions` (DeepSeek, SiliconFlow,
//! OpenRouter, Ollama, OpenAI, Kimi…) or Anthropic's Messages API. Keys live in the system keychain.
//!
//! Prefix caching: OpenAI-compatible services (DeepSeek, OpenAI) cache an identical prefix by themselves, so the
//! front end keeps each episode's translation system prompt byte-stable (ai.ts `translationSystem`). Anthropic
//! needs an explicit breakpoint: a long system prompt goes as one text block with `cache_control`. User messages
//! are never marked. Each reply's token usage, cache reads and writes included, goes to stderr (`llm usage …`).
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

fn is_keychain_duplicate_msg(msg: &str) -> bool {
    let lower = msg.to_ascii_lowercase();
    lower.contains("already exists") || lower.contains("-25299") || lower.contains("duplicate")
}

#[cfg(feature = "desktop")]
fn is_keychain_duplicate(err: &keyring::Error) -> bool {
    is_keychain_duplicate_msg(&err.to_string())
}

#[cfg(all(feature = "desktop", target_os = "macos"))]
fn macos_delete_keychain(provider: &str) {
    let _ = std::process::Command::new("/usr/bin/security")
        .args(["delete-generic-password", "-s", KEYRING_SERVICE, "-a", provider])
        .output();
}

pub fn set_key(provider: &str, key: &str) -> Result<()> {
    store_key(provider, if key.is_empty() { None } else { Some(key) })
}

/// The OS keychain on desktop. Android has no keyring backend, so the phone keeps the key in its private
/// app data directory instead (mode 0600), which is the same place its library lives.
#[cfg(feature = "desktop")]
fn store_key(provider: &str, key: Option<&str>) -> Result<()> {
    let entry = keyring::Entry::new(KEYRING_SERVICE, provider)?;
    let Some(key) = key.filter(|k| !k.is_empty()) else {
        if let Err(err) = entry.delete_credential() {
            #[cfg(all(feature = "desktop", target_os = "macos"))]
            if !matches!(err, keyring::Error::NoEntry) {
                macos_delete_keychain(provider);
            }
            let _ = err;
        }
        return Ok(());
    };
    match entry.set_password(key) {
        Ok(()) => Ok(()),
        Err(e) if is_keychain_duplicate(&e) => {
            let _ = entry.delete_credential();
            match entry.set_password(key) {
                Ok(()) => Ok(()),
                #[cfg(all(feature = "desktop", target_os = "macos"))]
                Err(e2) if is_keychain_duplicate(&e2) => {
                    macos_delete_keychain(provider);
                    entry.set_password(key).map_err(|e3| {
                        let _ = e3;
                        anyhow!("无法覆盖系统钥匙串中的旧密钥，请在「钥匙串访问」中删除 {KEYRING_SERVICE} 的 {provider} 条目后重试")
                    })
                }
                Err(e2) => Err(e2.into()),
            }
        }
        Err(e) => Err(e.into()),
    }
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

// ---- prompt caching ------------------------------------------------------------------------------------------

/// Anthropic's minimum cacheable prefix in tokens (prompt caching docs, 2026-11): 512 on the 5.x generation,
/// 1024 on Opus 4.8 / 4.1 / 4 and Sonnet 4.x / 5, 2048 on Opus 4.7 and Haiku 3.5, 4096 on Opus 4.5 / 4.6 and
/// Haiku 4.5. Unknown names (relays, aliases) get the largest value.
fn cache_min_tokens(model: &str) -> usize {
    let m = model.to_ascii_lowercase();
    let has = |xs: &[&str]| xs.iter().any(|x| m.contains(x));
    if has(&["opus-4-5", "opus-4.5", "opus-4-6", "opus-4.6", "haiku-4-5", "haiku-4.5"]) { 4096 }
    else if has(&["opus-4-7", "opus-4.7", "haiku-3-5", "3-5-haiku"]) { 2048 }
    else if has(&["opus-5", "fable", "mythos", "sonnet-5-5", "sonnet-5.5", "haiku-5"]) { 512 }
    else if has(&["opus-4", "sonnet-4", "sonnet-5"]) { 1024 }
    else { 4096 }
}

/// English runs about 4 characters per token; Chinese about 1 or fewer, so a character count only undercounts
/// tokens. Marking `chars >= tokens × 4` means a marked prompt is surely long enough. A shorter one would not be
/// cached anyway (the API skips it silently), so leaving it unmarked loses nothing.
const CACHE_CHARS_PER_TOKEN: usize = 4;

fn cache_system(model: &str, system: &str) -> bool {
    system.chars().count() >= cache_min_tokens(model) * CACHE_CHARS_PER_TOKEN
}

/// Anthropic `system`: a plain string, or one text block with a 5-minute cache breakpoint when long enough.
fn anthropic_system(model: &str, system: &str) -> Value {
    if cache_system(model, system) {
        json!([{ "type": "text", "text": system, "cache_control": { "type": "ephemeral" } }])
    } else {
        json!(system)
    }
}

/// OpenAI and DeepSeek report usage in a stream only when asked; other gateways may reject the field.
fn wants_stream_usage(base_url: &str) -> bool {
    let b = base_url.to_ascii_lowercase();
    b.contains("api.deepseek.com") || b.contains("api.openai.com")
}

/// Token usage of one reply. Anthropic sends it in `message_start` (input, cache) and `message_delta` (output);
/// OpenAI-compatible services in the last chunk (`prompt_tokens_details.cached_tokens`, or DeepSeek's
/// `prompt_cache_hit_tokens` / `prompt_cache_miss_tokens`).
#[derive(Default, Debug, Clone, Copy, PartialEq, Eq)]
struct Usage { input: u64, output: u64, cache_read: u64, cache_write: u64 }

impl Usage {
    /// Takes whatever usage an event or a whole reply carries. Counts are cumulative, so the largest wins.
    fn absorb(&mut self, event: &Value) {
        for u in [&event["message"]["usage"], &event["usage"]] {
            if !u.is_object() { continue; }
            let n = |keys: &[&str]| keys.iter().find_map(|k| k.split('.').fold(Some(u), |v, part| v.map(|v| &v[part])).and_then(Value::as_u64));
            let hit = n(&["cache_read_input_tokens", "prompt_cache_hit_tokens", "prompt_tokens_details.cached_tokens"]);
            // Anthropic's input_tokens excludes cache reads and writes; OpenAI's prompt_tokens includes cached ones.
            let input = n(&["input_tokens"]).or_else(|| n(&["prompt_tokens"]).map(|p| p.saturating_sub(hit.unwrap_or(0))));
            let set = |field: &mut u64, v: Option<u64>| if let Some(v) = v { *field = (*field).max(v) };
            set(&mut self.input, input);
            set(&mut self.output, n(&["output_tokens", "completion_tokens"]));
            set(&mut self.cache_read, hit);
            set(&mut self.cache_write, n(&["cache_creation_input_tokens"]));
        }
    }

    fn line(&self, model: &str) -> Option<String> {
        if *self == Usage::default() { return None; }
        let prompt = self.input + self.cache_read + self.cache_write;
        let hit = if prompt > 0 { self.cache_read * 100 / prompt } else { 0 };
        Some(format!("llm usage {model}: input={} cache_read={} cache_write={} output={} hit={hit}%", self.input, self.cache_read, self.cache_write, self.output))
    }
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

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum ThinkingCtrl {
    None,
    ThinkingDisabled,
    EnableThinkingFalse,
    EffortNone,
    EffortLow,
}

fn initial_thinking_ctrl(base_url: &str, model: &str, mode: &str) -> ThinkingCtrl {
    if mode != "off" {
        return ThinkingCtrl::None;
    }
    let b = base_url.to_lowercase();
    let m = model.to_lowercase();
    if b.contains("volces.com")
        || b.contains("ark.")
        || b.contains("bigmodel.cn")
        || m.contains("doubao")
        || m.contains("seed")
        || m.contains("glm")
    {
        ThinkingCtrl::ThinkingDisabled
    } else if b.contains("dashscope") || b.contains("siliconflow") || m.contains("qwen") || m.contains("hunyuan") || b.contains("hunyuan") {
        ThinkingCtrl::EnableThinkingFalse
    } else if b.contains("deepseek.com") && m == "deepseek-chat" {
        ThinkingCtrl::None
    } else {
        ThinkingCtrl::EffortNone
    }
}

fn is_reasoning_exhausted_error(msg: &str) -> bool {
    let l = msg.to_lowercase();
    msg.contains("思考") // i18n-ignore
        || l.contains("spent on reasoning")
        || l.contains("cut at its length")
        || (l.contains("empty reply") && l.contains("reasoning"))
}

fn step_down_budget(budget: &mut u32, omit_max_tokens: &mut bool, anthropic: bool) -> bool {
    if *budget > 32_768 { *budget = 32_768; return true; }
    if *budget > 16_384 { *budget = 16_384; return true; }
    if *budget > 8_192 { *budget = 8_192; return true; }
    if *budget > 4_096 { *budget = 4_096; return true; }
    if !anthropic && !*omit_max_tokens { *omit_max_tokens = true; return true; }
    false
}

/// Streams one reply; `on_delta` gets each piece of text. Returns the whole text.
/// Preserves the legacy `quick` signature while delegating to `chat_with_thinking`.
pub async fn chat(
    p: &Provider,
    system: &str,
    messages: &[Message],
    max_tokens: u32,
    json_mode: bool,
    quick: bool,
    cancel: &AtomicBool,
    on_delta: impl FnMut(&str),
) -> Result<String> {
    let mode = if quick { "off" } else { "auto" };
    chat_with_thinking(p, system, messages, max_tokens, json_mode, mode, cancel, on_delta).await
}

/// Streams one reply with reasoning/thinking control (`thinking_mode`: `"off" | "auto" | "high"`),
/// raising output budgets for reasoning models, stepping down caps on HTTP 400/422, and retrying if hidden
/// thinking still consumes all output tokens.
pub async fn chat_with_thinking(
    p: &Provider,
    system: &str,
    messages: &[Message],
    max_tokens: u32,
    json_mode: bool,
    thinking_mode: &str,
    cancel: &AtomicBool,
    mut on_delta: impl FnMut(&str),
) -> Result<String> {
    let key = get_key(&p.id);
    let anthropic = p.protocol == "anthropic";
    if anthropic && key.is_none() {
        return Err(anyhow!("请先在设置里填写 API Key"));
    }
    let mut completion_tokens = false;
    let mut json = json_mode;
    let mut thinking_ctrl = if anthropic {
        ThinkingCtrl::None
    } else {
        initial_thinking_ctrl(&p.base_url, &p.model, thinking_mode)
    };
    let mut budget = match thinking_mode {
        "high" => max_tokens.max(65_536),
        "off" => max_tokens,
        _ => max_tokens.max(32_768),
    };
    let mut omit_max_tokens = false;
    let mut stream_usage = !anthropic && wants_stream_usage(&p.base_url);

    for attempt in 0..3 {
        let mut tries = 0;
        let res = loop {
            tries += 1;
            let req = if anthropic {
                let msgs: Vec<Value> = messages
                    .iter()
                    .map(|m| json!({"role": m.role, "content": m.content}))
                    .collect();
                let mut body = json!({
                    "model": p.model,
                    "max_tokens": budget,
                    "system": anthropic_system(&p.model, system),
                    "messages": msgs,
                    "stream": true
                });
                if thinking_mode == "high" {
                    body["thinking"] = json!({ "type": "enabled", "budget_tokens": 16_384 });
                }
                net::client()
                    .post(anthropic_url(&p.base_url))
                    .header("x-api-key", key.clone().unwrap_or_default())
                    .header("anthropic-version", "2023-06-01")
                    .json(&body)
            } else {
                let mut msgs = vec![json!({"role": "system", "content": system})];
                msgs.extend(
                    messages
                        .iter()
                        .map(|m| json!({"role": m.role, "content": m.content})),
                );
                let effective_model = crate::settings::normalize_model_id(&p.id, &p.base_url, &p.model);
                let mut body = json!({ "model": effective_model, "messages": msgs, "stream": true });
                if stream_usage {
                    body["stream_options"] = json!({ "include_usage": true });
                }
                if !omit_max_tokens {
                    body[if completion_tokens {
                        "max_completion_tokens"
                    } else {
                        "max_tokens"
                    }] = json!(budget);
                }
                if json {
                    body["response_format"] = json!({"type": "json_object"});
                }
                match thinking_ctrl {
                    ThinkingCtrl::None => {}
                    ThinkingCtrl::ThinkingDisabled => {
                        body["thinking"] = json!({"type": "disabled"});
                    }
                    ThinkingCtrl::EnableThinkingFalse => {
                        body["enable_thinking"] = json!(false);
                    }
                    ThinkingCtrl::EffortNone => {
                        body["reasoning_effort"] = json!("none");
                    }
                    ThinkingCtrl::EffortLow => {
                        body["reasoning_effort"] = json!("low");
                    }
                }
                let mut r = net::client().post(openai_url(&p.base_url)).json(&body);
                if needs_opencode_session(&p.base_url) {
                    r = r.header("x-opencode-session", opencode_session());
                }
                if let Some(k) = key.as_ref().filter(|k| !k.is_empty()) {
                    r = r.bearer_auth(k);
                }
                r
            };
            let res = req.send().await.map_err(|e| anyhow!("连不上模型服务：{e}"))?;
            let status = res.status();
            if status.is_success() {
                break res;
            }
            let body = res.text().await.unwrap_or_default();
            let l = body.to_lowercase();
            if matches!(status.as_u16(), 400 | 422) && tries < 6 {
                if stream_usage && l.contains("stream_options") {
                    stream_usage = false;
                    continue;
                }
                if !anthropic && !completion_tokens && l.contains("max_completion_tokens") {
                    completion_tokens = true;
                    continue;
                }
                if !anthropic
                    && json
                    && (l.contains("response_format")
                        || l.contains("json_object")
                        || l.contains("json mode"))
                {
                    json = false;
                    continue;
                }
                if !anthropic
                    && thinking_ctrl != ThinkingCtrl::None
                    && (l.contains("thinking")
                        || l.contains("reasoning")
                        || l.contains("unknown")
                        || l.contains("unsupported")
                        || l.contains("extra")
                        || l.contains("invalid")
                        || l.contains("unrecognized")
                        || l.contains("supported values"))
                {
                    thinking_ctrl = if thinking_ctrl == ThinkingCtrl::EffortNone
                        && (l.contains("none")
                            || l.contains("reasoning_effort")
                            || l.contains("supported values"))
                    {
                        ThinkingCtrl::EffortLow
                    } else {
                        ThinkingCtrl::None
                    };
                    continue;
                }
                if (l.contains("max_tokens")
                    || l.contains("max_completion_tokens")
                    || l.contains("max_output")
                    || l.contains("range")
                    || l.contains("exceed")
                    || l.contains("must be")
                    || l.contains("at most")
                    || l.contains("less than")
                    || l.contains("maximum"))
                    && step_down_budget(&mut budget, &mut omit_max_tokens, anthropic)
                {
                    continue;
                }
            }
            return Err(api_error(status.as_u16(), &body));
        };

        let mut stream = res.bytes_stream();
        let mut lines = LineBuf::default();
        let mut full = String::new();
        let mut think = ThinkFilter::default();
        let (mut thought, mut cut, mut streamed) = (false, false, false);
        let mut raw = String::new();
        let mut stream_err: Option<anyhow::Error> = None;
        let mut usage = Usage::default();
        while let Some(chunk) = stream.next().await {
            if cancel.load(Ordering::Relaxed) {
                return Err(anyhow!("已停止"));
            }
            lines.push(&chunk.map_err(|e| anyhow!("连接中断：{e}"))?);
            while let Some(line) = lines.next_line() {
                let line = line.trim().to_string();
                let Some(data) = line.strip_prefix("data:") else {
                    if !streamed && raw.len() < 4_000_000 {
                        raw.push_str(&line);
                        raw.push('\n');
                    }
                    continue;
                };
                streamed = true;
                let data = data.trim();
                if data == "[DONE]" {
                    break;
                }
                let Ok(v) = serde_json::from_str::<Value>(data) else {
                    continue;
                };
                usage.absorb(&v);
                let piece = if anthropic {
                    if v["delta"]["thinking"].is_string() {
                        thought = true;
                    }
                    if v["delta"]["stop_reason"].as_str() == Some("max_tokens") {
                        cut = true;
                    }
                    match v["type"].as_str() {
                        Some("content_block_delta") => v["delta"]["text"].as_str().map(String::from),
                        Some("error") => {
                            let em = v["error"]["message"].as_str().unwrap_or("未知错误");
                            if is_reasoning_exhausted_error(em) && attempt < 2 && !cancel.load(Ordering::Relaxed) {
                                stream_err = Some(anyhow!("模型服务出错：{}", em));
                                break;
                            }
                            return Err(anyhow!("模型服务出错：{}", em));
                        }
                        _ => None,
                    }
                } else {
                    if let Some(e) = v["error"]["message"].as_str() {
                        if is_reasoning_exhausted_error(e) && attempt < 2 && !cancel.load(Ordering::Relaxed) {
                            stream_err = Some(anyhow!("模型服务出错：{e}"));
                            break;
                        }
                        return Err(anyhow!("模型服务出错：{e}"));
                    }
                    let d = &v["choices"][0]["delta"];
                    if d["reasoning_content"]
                        .as_str()
                        .is_some_and(|x| !x.is_empty())
                        || d["reasoning"].as_str().is_some_and(|x| !x.is_empty())
                    {
                        thought = true;
                    }
                    if v["choices"][0]["finish_reason"].as_str() == Some("length") {
                        cut = true;
                    }
                    text_of(&d["content"])
                };
                if let Some(piece) = piece.map(|x| think.feed(&x)).filter(|p| !p.is_empty()) {
                    full.push_str(&piece);
                    on_delta(&piece);
                }
            }
            if stream_err.is_some() { break; }
        }
        // Not a stream after all: one JSON body (OpenAI-style message or Anthropic content blocks).
        if stream_err.is_none() && !streamed {
            let rest = lines.rest();
            let v: Value = serde_json::from_str(format!("{raw}{rest}").trim()).unwrap_or(Value::Null);
            usage.absorb(&v);
            if let Some(e) = v["error"]["message"].as_str() {
                if is_reasoning_exhausted_error(e) && attempt < 2 && !cancel.load(Ordering::Relaxed) {
                    stream_err = Some(anyhow!("模型服务出错：{e}"));
                } else {
                    return Err(anyhow!("模型服务出错：{e}"));
                }
            } else {
                let msg = &v["choices"][0]["message"];
                if msg["reasoning_content"].is_string() || msg["reasoning"].is_string() {
                    thought = true;
                }
                if v["choices"][0]["finish_reason"].as_str() == Some("length")
                    || v["stop_reason"].as_str() == Some("max_tokens")
                {
                    cut = true;
                }
                let text = text_of(&msg["content"])
                    .or_else(|| text_of(&v["content"]))
                    .unwrap_or_default();
                let text = think.feed(&text);
                if !text.is_empty() {
                    on_delta(&text);
                    full.push_str(&text);
                }
            }
        }

        let outcome = match stream_err {
            Some(err) => Err(err),
            None => finish(full, thought || think.saw, cut),
        };
        if let Some(line) = usage.line(&p.model) {
            eprintln!("{line}");
        }
        match outcome {
            Ok(out) => return Ok(out),
            Err(err)
                if attempt < 2
                    && !cancel.load(Ordering::Relaxed)
                    && is_reasoning_exhausted_error(&err.to_string()) =>
            {
                if !omit_max_tokens && budget < 65_536 {
                    budget = 65_536;
                    continue;
                }
                if !anthropic && !omit_max_tokens {
                    omit_max_tokens = true;
                    if thinking_mode != "high" && thinking_ctrl == ThinkingCtrl::None {
                        thinking_ctrl = ThinkingCtrl::EffortLow;
                    }
                    continue;
                }
                if !anthropic && thinking_mode != "high" && thinking_ctrl != ThinkingCtrl::EffortLow {
                    thinking_ctrl = ThinkingCtrl::EffortLow;
                    continue;
                }
                return Err(err);
            }
            Err(err) => return Err(err),
        }
    }
    unreachable!()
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
mod cache_tests {
    use super::*;
    #[test]
    fn anthropic_stream_usage() {
        let mut u = Usage::default();
        u.absorb(&json!({"type":"message_start","message":{"usage":{"input_tokens":12,"cache_creation_input_tokens":0,"cache_read_input_tokens":2048,"output_tokens":1}}}));
        u.absorb(&json!({"type":"content_block_delta","delta":{"text":"你好"}}));
        u.absorb(&json!({"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":321}}));
        assert_eq!(u, Usage { input: 12, output: 321, cache_read: 2048, cache_write: 0 });
        assert_eq!(u.line("claude-opus-5-5").unwrap(), "llm usage claude-opus-5-5: input=12 cache_read=2048 cache_write=0 output=321 hit=99%");
        let mut w = Usage::default();
        w.absorb(&json!({"type":"message_start","message":{"usage":{"input_tokens":5,"cache_creation_input_tokens":1500}}}));
        assert_eq!(w.cache_write, 1500);
    }
    #[test]
    fn deepseek_and_openai_usage() {
        let mut d = Usage::default();
        d.absorb(&json!({"choices":[{"delta":{"content":"x"}}],"usage":null}));
        assert_eq!(d, Usage::default());
        d.absorb(&json!({"choices":[],"usage":{"prompt_tokens":3000,"completion_tokens":400,"prompt_cache_hit_tokens":2560,"prompt_cache_miss_tokens":440}}));
        assert_eq!(d, Usage { input: 440, output: 400, cache_read: 2560, cache_write: 0 });
        let mut o = Usage::default();
        o.absorb(&json!({"usage":{"prompt_tokens":2000,"completion_tokens":50,"prompt_tokens_details":{"cached_tokens":1792}}}));
        assert_eq!(o, Usage { input: 208, output: 50, cache_read: 1792, cache_write: 0 });
        assert!(Usage::default().line("m").is_none());
    }
    #[test]
    fn system_breakpoint_only_when_long_enough() {
        let short = "rules ".repeat(100);
        assert!(anthropic_system("claude-opus-5-5", &short).is_string());
        let long = "rules ".repeat(400); // 2400 chars ≥ 512 × 4
        let v = anthropic_system("claude-opus-5-5", &long);
        assert_eq!(v[0]["cache_control"]["type"], "ephemeral");
        assert_eq!(v[0]["text"], long.as_str());
        assert!(anthropic_system("claude-haiku-4-5", &long).is_string());
        assert!(anthropic_system("some-relay-alias", &long).is_string());
        assert_eq!(cache_min_tokens("claude-sonnet-5"), 1024);
        assert_eq!(cache_min_tokens("claude-sonnet-5-5"), 512);
        assert_eq!(cache_min_tokens("claude-opus-4-7"), 2048);
        assert!(wants_stream_usage("https://api.deepseek.com/v1") && !wants_stream_usage("http://127.0.0.1:11434/v1"));
    }
}

#[cfg(test)]
mod think_off_tests {
    use super::*;
    #[test]
    fn thinking_ctrl_and_budget_step_down() {
        assert_eq!(initial_thinking_ctrl("https://ark.cn-beijing.volces.com/api/v3", "doubao-seed-1-6", "off"), ThinkingCtrl::ThinkingDisabled);
        assert_eq!(initial_thinking_ctrl("https://dashscope.aliyuncs.com/compatible-mode/v1", "qwen3-max", "off"), ThinkingCtrl::EnableThinkingFalse);
        assert_eq!(initial_thinking_ctrl("http://127.0.0.1:3425/v1", "hunyuan-4", "off"), ThinkingCtrl::EnableThinkingFalse);
        assert_eq!(initial_thinking_ctrl("https://api.openai.com/v1", "gpt-5", "off"), ThinkingCtrl::EffortNone);
        assert_eq!(initial_thinking_ctrl("https://api.openai.com/v1", "gpt-5", "high"), ThinkingCtrl::None);
        assert!(is_reasoning_exhausted_error("混元: an empty reply (the model answered nothing; try again) — cut at its length, the whole output spent on reasoning (the request's limit was 8000 tokens)"));
        assert!(!is_reasoning_exhausted_error("API Key invalid"));

        let mut b = 65_536;
        let mut omit = false;
        assert!(step_down_budget(&mut b, &mut omit, false) && b == 32_768 && !omit);
        assert!(step_down_budget(&mut b, &mut omit, false) && b == 16_384 && !omit);
        assert!(step_down_budget(&mut b, &mut omit, false) && b == 8_192 && !omit);
        assert!(step_down_budget(&mut b, &mut omit, false) && b == 4_096 && !omit);
        assert!(step_down_budget(&mut b, &mut omit, false) && omit);
        assert!(!step_down_budget(&mut b, &mut omit, false));
    }
    #[test]
    fn keychain_duplicate_error_detection() {
        assert!(is_keychain_duplicate_msg("Platform secure storage failure: The specified item already exists in the keychain."));
        assert!(is_keychain_duplicate_msg("OSStatus error -25299"));
        assert!(!is_keychain_duplicate_msg("User interaction is not allowed"));
    }
}
