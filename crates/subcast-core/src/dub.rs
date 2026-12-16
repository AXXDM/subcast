//! [INPUT]: ops::learn_clip for the original sentence; asr decode/write_wav for the reference clip; llm::get_key
//!          for the Ark key; net::client for HTTP; speech::audio_duration for the result's length.
//! [OUTPUT]: line (one dubbed sentence), test (a key-and-model check), cache_dir, clear_cache, DubRequest, DubResult.
//! [POS]: AI 配音 in subcast-core. Seed-Audio 1.5 (火山方舟 /contents/generations, TA2A) re-voices one sentence in
//!        Chinese, with that sentence's own original audio as @音频1, so voice and tone follow the speaker line by
//!        line without speaker separation. The interface owns the prompt and the schedule (src/lib/dub.ts);
//!        this module only cuts the reference, calls the model and caches the file.
//! [PROTOCOL]: Update this header on change, then check CLAUDE.md
use std::path::{Path, PathBuf};
use std::time::Duration;

use anyhow::{anyhow, Result};
use base64::Engine;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use crate::{asr, ctx::CoreCtx, llm, net, ops, speech};

pub const ENDPOINT: &str = "https://ark.cn-beijing.volces.com/api/v3/contents/generations";
pub const DEFAULT_MODEL: &str = "doubao-seed-audio-1-5-261128";
/// The model takes 2–30 s of reference audio.
const REF_MIN: f64 = 2.1;
const REF_MAX: f64 = 29.0;
/// Margin kept around the sentence; learn_clip adds 0.25 s before and 0.35 s after.
const MARGIN: f64 = 0.12;

#[derive(Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct DubRequest {
    pub episode_id: String,
    /// The sentence on the subtitle clock.
    pub start: f64,
    pub end: f64,
    /// The whole prompt, the Chinese line inside it (the interface builds it from the template in settings).
    pub prompt: String,
    #[serde(default)]
    pub model: Option<String>,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct DubResult {
    pub path: String,
    pub seconds: f64,
}

pub fn cache_dir(data: &Path) -> PathBuf { data.join("dub-cache") }

pub fn clear_cache(data: &Path) -> Result<()> {
    let dir = cache_dir(data);
    if dir.exists() { std::fs::remove_dir_all(&dir)?; }
    Ok(())
}

/// The Ark key: AI 配音's own, else the one saved for 豆包（火山方舟） under AI models.
fn key() -> Result<String> {
    ["dub.ark", "doubao"].iter()
        .find_map(|a| llm::get_key(a).map(|k| k.trim().to_string()).filter(|k| !k.is_empty()))
        .ok_or_else(|| anyhow!("请先在「设置 › AI 配音」填写火山方舟 API Key"))
}

fn model_of(m: &Option<String>) -> String {
    m.as_deref().map(str::trim).filter(|m| !m.is_empty()).unwrap_or(DEFAULT_MODEL).to_string()
}

/// Turns Ark's errors into what the user can act on.
fn ark_err(status: u16, body: &str) -> anyhow::Error {
    let v: Value = serde_json::from_str(body).unwrap_or(Value::Null);
    let code = v["error"]["code"].as_str().unwrap_or_default();
    let msg = v["error"]["message"].as_str().map(String::from).unwrap_or_else(|| body.chars().take(180).collect());
    match code {
        "ModelNotOpen" => anyhow!("火山方舟账号还没开通 Seed-Audio 模型：到「设置 › AI 配音」点「去开通」"),
        "AuthenticationError" => anyhow!("火山方舟拒绝了这个 API Key。AI 配音要用方舟的 Key，不是豆包语音的 Key"),
        "InvalidEndpointOrModel.NotFound" => anyhow!("找不到这个模型或接入点，请检查「设置 › AI 配音」里的模型 ID"),
        _ if status == 429 => anyhow!("AI 配音请求太频繁或额度不足（{msg}）"),
        _ => anyhow!("AI 配音出错（HTTP {status}）：{msg}"),
    }
}

/// One call to Seed-Audio; returns the produced audio's bytes.
async fn generate(model: &str, content: Value) -> Result<Vec<u8>> {
    let body = json!({ "model": model, "content": content, "output_format": "mp3", "audio_config": { "sample_rate": 24000 } });
    let resp = net::client().post(ENDPOINT)
        .bearer_auth(key()?)
        .json(&body)
        .timeout(Duration::from_secs(300))
        .send().await.map_err(net::describe)?;
    let status = resp.status().as_u16();
    let text = resp.text().await.map_err(net::describe)?;
    if status != 200 { return Err(ark_err(status, &text)); }
    let v: Value = serde_json::from_str(&text)?;
    let url = v["content"]["audios"][0]["url"].as_str().ok_or_else(|| anyhow!("AI 配音没有返回音频"))?;
    // The link lives 24 h; fetch it now.
    let audio = net::client().get(url).timeout(Duration::from_secs(120)).send().await.map_err(net::describe)?;
    let status = audio.status().as_u16();
    if status != 200 { return Err(anyhow!("下载配音失败（HTTP {status}）")); }
    Ok(audio.bytes().await.map_err(net::describe)?.to_vec())
}

fn save(data: &Path, key: &str, bytes: &[u8]) -> Result<DubResult> {
    let dir = cache_dir(data);
    std::fs::create_dir_all(&dir)?;
    let path = dir.join(format!("{key}.mp3"));
    std::fs::write(&path, bytes)?;
    Ok(DubResult { path: path.to_string_lossy().into_owned(), seconds: speech::audio_duration(bytes, "mp3") })
}

/// The original sentence as a 2–29 s mono WAV, base64 data URL.
async fn reference(ctx: &CoreCtx, req: &DubRequest) -> Result<String> {
    // learn_clip widens by 0.25/0.35 s; narrow first so the margin stays small and off the next speaker.
    let (a, b) = if req.end - req.start > 0.8 { (req.start + 0.25 - MARGIN, req.end - 0.35 + MARGIN) } else { (req.start, req.end) };
    let clip = ops::learn_clip(ctx, &req.episode_id, a, b).await?;
    let mut pcm = asr::decode_16k_mono(Path::new(&clip))?;
    pcm.truncate((REF_MAX * 16000.0) as usize);
    let min = (REF_MIN * 16000.0) as usize;
    if pcm.len() < min { pcm.resize(min, 0.0); }
    let tmp = ctx.data.join("work").join(format!("dub-ref-{}.wav", uuid::Uuid::new_v4().simple()));
    std::fs::create_dir_all(tmp.parent().unwrap())?;
    asr::write_wav(&tmp, &pcm)?;
    let bytes = std::fs::read(&tmp);
    let _ = std::fs::remove_file(&tmp);
    Ok(format!("data:audio/wav;base64,{}", base64::engine::general_purpose::STANDARD.encode(bytes?)))
}

/// Dubs one sentence; the same sentence, prompt and model come from the cache (no second charge).
pub async fn line(ctx: &CoreCtx, req: DubRequest) -> Result<DubResult> {
    if req.prompt.trim().is_empty() { return Err(anyhow!("没有要配音的台词")); }
    let model = model_of(&req.model);
    let key: String = Sha256::digest(format!("{model}|{}|{:.2}|{:.2}|{}", req.episode_id, req.start, req.end, req.prompt).as_bytes())
        .iter().take(12).map(|b| format!("{b:02x}")).collect();
    let cached = cache_dir(&ctx.data).join(format!("{key}.mp3"));
    if let Ok(bytes) = std::fs::read(&cached) {
        return Ok(DubResult { path: cached.to_string_lossy().into_owned(), seconds: speech::audio_duration(&bytes, "mp3") });
    }
    let reference = reference(ctx, &req).await?;
    let content = json!([
        { "type": "text", "text": req.prompt },
        { "type": "audio_url", "role": "reference_audio", "audio_url": { "url": reference } },
    ]);
    let bytes = generate(&model, content).await?;
    save(&ctx.data, &key, &bytes)
}

/// Checks the key, the model and that it is activated, with one short line and no reference.
pub async fn test(data: &Path, model: Option<String>) -> Result<DubResult> {
    let model = model_of(&model);
    // i18n-ignore-start (a prompt for the model)
    let content = json!([{ "type": "text", "text": "只需要人声，无背景音。一位声音温和的主持人自然地说：“你好，AI 配音已经可以用了。”" }]);
    // i18n-ignore-end
    let bytes = generate(&model, content).await?;
    save(data, "test", &bytes)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn errors_say_what_to_do() {
        let e = ark_err(404, r#"{"error":{"code":"ModelNotOpen","message":"not activated"}}"#).to_string();
        assert!(e.contains("开通"));
        let e = ark_err(401, r#"{"error":{"code":"AuthenticationError","message":"The API key doesn't exist"}}"#).to_string();
        assert!(e.contains("方舟"));
        assert!(ark_err(500, "oops").to_string().contains("500"));
    }

    /// Live: SUBCAST_API_KEY_DUB_ARK=<ark key> cargo test -p subcast-core --lib dub::tests::live -- --ignored
    #[tokio::test]
    #[ignore]
    async fn live_test_call() {
        let dir = std::env::temp_dir().join(format!("subcast-dub-{}", uuid::Uuid::new_v4().simple()));
        let r = test(&dir, None).await.expect("Seed-Audio call");
        assert!(std::path::Path::new(&r.path).is_file() && r.seconds > 0.5, "{r:?}");
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn blank_model_means_default() {
        assert_eq!(model_of(&None), DEFAULT_MODEL);
        assert_eq!(model_of(&Some("  ".into())), DEFAULT_MODEL);
        assert_eq!(model_of(&Some("ep-123".into())), "ep-123");
    }
}
