// 跟读打分: the microphone, heard by the local speech model or a configured cloud ASR (such as DeepSeek).
// The listener repeats a sentence after the speaker; the interface asks what was heard and lights up the words
// they got. With a local model, audio never leaves the computer; when no local model is installed (or a cloud ASR
// engine is selected), configured cloud speech recognition is used so shadowing scoring works out of the box.
//
// The stream lives on its own thread (cpal streams aren't Send on every platform). It keeps the last 30 s at the
// device's own rate; `hear` resamples to 16 kHz for the model.
use crate::ctx::CoreCtx;
use anyhow::{anyhow, Context, Result};
use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use parking_lot::Mutex;
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{mpsc, Arc};

const KEEP_SECS: usize = 30;

struct Mic {
    stop: mpsc::Sender<()>,
    buf: Arc<Mutex<Vec<f32>>>,
    rate: u32,
}

static MIC: Mutex<Option<Mic>> = Mutex::new(None);

/// Opens the default microphone (again, if open) and starts sending its level as "shadow-level" events (0–1,
/// about 12 a second), which the interface uses to see speech start and stop.
pub fn start(on_level: impl Fn(f32) + Send + 'static) -> Result<()> {
    stop();
    let buf = Arc::new(Mutex::new(Vec::<f32>::new()));
    let level = Arc::new(AtomicU32::new(0));
    let (stop_tx, stop_rx) = mpsc::channel::<()>();
    let (ready_tx, ready_rx) = mpsc::channel::<Result<u32>>();
    let (b, lv) = (buf.clone(), level.clone());
    std::thread::spawn(move || {
        let opened = (|| -> Result<(cpal::Stream, u32)> {
            let dev = cpal::default_host().default_input_device().ok_or_else(|| anyhow!("没有找到麦克风"))?;
            let cfg = dev.default_input_config().context("麦克风打不开")?;
            let rate = cfg.sample_rate().0;
            let ch = cfg.channels().max(1) as usize;
            let keep = rate as usize * KEEP_SECS;
            let push = move |mono: &mut dyn Iterator<Item = f32>| {
                let mut peak = 0f32;
                let mut g = b.lock();
                for s in mono { peak = peak.max(s.abs()); g.push(s); }
                if g.len() > keep { let cut = g.len() - keep; g.drain(..cut); }
                // Highest peak since the level was last read.
                let was = f32::from_bits(lv.load(Ordering::Relaxed));
                if peak > was { lv.store(peak.to_bits(), Ordering::Relaxed); }
            };
            let err = |e| eprintln!("mic: {e}");
            let stream = match cfg.sample_format() {
                cpal::SampleFormat::F32 => dev.build_input_stream(&cfg.into(), move |d: &[f32], _: &_| push(&mut d.chunks(ch).map(|f| f.iter().sum::<f32>() / ch as f32)), err, None),
                cpal::SampleFormat::I16 => dev.build_input_stream(&cfg.into(), move |d: &[i16], _: &_| push(&mut d.chunks(ch).map(|f| f.iter().map(|&x| x as f32 / 32768.0).sum::<f32>() / ch as f32)), err, None),
                cpal::SampleFormat::I32 => dev.build_input_stream(&cfg.into(), move |d: &[i32], _: &_| push(&mut d.chunks(ch).map(|f| f.iter().map(|&x| x as f32 / 2_147_483_648.0).sum::<f32>() / ch as f32)), err, None),
                cpal::SampleFormat::U16 => dev.build_input_stream(&cfg.into(), move |d: &[u16], _: &_| push(&mut d.chunks(ch).map(|f| f.iter().map(|&x| (x as f32 - 32768.0) / 32768.0).sum::<f32>() / ch as f32)), err, None),
                other => return Err(anyhow!("不支持这个麦克风的格式：{}", format!("{other:?}"))),
            }.context("麦克风打不开")?;
            stream.play().context("麦克风打不开")?;
            Ok((stream, rate))
        })();
        let stream = match opened {
            Ok((s, rate)) => { let _ = ready_tx.send(Ok(rate)); s }
            Err(e) => { let _ = ready_tx.send(Err(e)); return; }
        };
        loop {
            match stop_rx.recv_timeout(std::time::Duration::from_millis(80)) {
                Err(mpsc::RecvTimeoutError::Timeout) => {
                    let peak = f32::from_bits(level.swap(0, Ordering::Relaxed));
                    on_level(peak);
                }
                _ => break,
            }
        }
        drop(stream);
    });
    let rate = ready_rx.recv().map_err(|_| anyhow!("麦克风打不开"))??;
    *MIC.lock() = Some(Mic { stop: stop_tx, buf, rate });
    Ok(())
}

pub fn stop() {
    if let Some(m) = MIC.lock().take() { let _ = m.stop.send(()); }
}

/// Forgets what was recorded so far: called when the listener's turn starts (the speaker was playing until now).
pub fn clear() {
    if let Some(m) = MIC.lock().as_ref() { m.buf.lock().clear(); }
}

/// What was recorded since `clear`, at 16 kHz.
fn take() -> Option<Vec<f32>> {
    let g = MIC.lock();
    let m = g.as_ref()?;
    let raw = m.buf.lock().clone();
    Some(crate::asr::resample(&raw, m.rate, 16000))
}

#[derive(Clone)]
pub enum ShadowBackend {
    Local(crate::asr::Resolved),
    Cloud(crate::cloud::CloudAsr),
}

#[derive(serde::Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ShadowStatus {
    /// "local" | "cloud" | "none"
    pub kind: &'static str,
    pub id: Option<String>,
    pub name: Option<String>,
}

const CLOUD_FALLBACK_ORDER: &[&str] = &["deepseek", "doubao", "groq", "openai", "siliconflow", "glm", "stepfun"];

static CRISPASR_LOCK: once_cell::sync::Lazy<tokio::sync::Mutex<()>> =
    once_cell::sync::Lazy::new(|| tokio::sync::Mutex::new(()));

/// The installed local model to hear with: the one picked in settings, else any other installed one.
fn pick_local(data: &Path, wanted: &str) -> Option<crate::asr::Resolved> {
    let usable = |r: &crate::asr::Resolved| {
        r.path.is_file() && (r.engine != "qwen3" || crate::asr::crispasr_supported())
    };
    std::iter::once(wanted.to_string())
        .chain(crate::asr::MODELS.iter().map(|m| m.id.to_string()))
        .filter_map(|id| crate::asr::resolve(data, &id))
        .find(usable)
}

fn resolve_backend_with(
    data: &Path,
    s: &serde_json::Value,
    wanted_model: &str,
    has_key: impl Fn(&crate::cloud::CloudAsr) -> bool,
) -> Option<ShadowBackend> {
    let asr_engine = s["asrEngine"].as_str().unwrap_or("local");
    let effective_model = if wanted_model.trim().is_empty() {
        s["asrModel"].as_str().unwrap_or("qwen3-asr")
    } else {
        wanted_model
    };
    let cloud_ready = |id: &str, explicit: bool| -> Option<crate::cloud::CloudAsr> {
        let obj = &s["cloudAsr"][id];
        if !obj.is_object() { return None; }
        let cfg: crate::cloud::CloudAsr = serde_json::from_value(obj.clone()).ok()?;
        if cfg.base_url.trim().is_empty() { return None; }
        let ok = if cfg.needs_key.unwrap_or(true) { has_key(&cfg) } else { explicit };
        ok.then_some(cfg)
    };

    if asr_engine != "local" {
        return cloud_ready(asr_engine, true)
            .map(ShadowBackend::Cloud)
            .or_else(|| pick_local(data, effective_model).map(ShadowBackend::Local))
            .or_else(|| CLOUD_FALLBACK_ORDER.iter().find_map(|id| cloud_ready(id, false)).map(ShadowBackend::Cloud));
    }
    pick_local(data, effective_model)
        .map(ShadowBackend::Local)
        .or_else(|| CLOUD_FALLBACK_ORDER.iter().find_map(|id| cloud_ready(id, false)).map(ShadowBackend::Cloud))
}

pub fn resolve_backend(ctx: &CoreCtx, wanted_model: &str) -> Option<ShadowBackend> {
    let s = crate::settings::load_effective(ctx).unwrap_or_else(|_| crate::settings::defaults_json());
    resolve_backend_with(&ctx.data, &s, wanted_model, |cfg| crate::cloud::resolve_api_key(cfg).is_some())
}

fn status_from_backend(backend: Option<&ShadowBackend>) -> ShadowStatus {
    match backend {
        Some(ShadowBackend::Local(r)) => ShadowStatus {
            kind: "local",
            id: Some(r.id.clone()),
            name: None,
        },
        Some(ShadowBackend::Cloud(c)) => {
            let name = crate::settings::ASR_PRESETS
                .iter()
                .find(|p| p.id == c.id)
                .map(|p| p.name.to_string())
                .unwrap_or_else(|| c.id.clone());
            ShadowStatus {
                kind: "cloud",
                id: Some(c.id.clone()),
                name: Some(name),
            }
        }
        None => ShadowStatus {
            kind: "none",
            id: None,
            name: None,
        },
    }
}

pub fn status(ctx: &CoreCtx, wanted_model: &str) -> ShadowStatus {
    status_from_backend(resolve_backend(ctx, wanted_model).as_ref())
}

pub fn ready(ctx: &CoreCtx, wanted_model: &str) -> bool {
    resolve_backend(ctx, wanted_model).is_some()
}

/// Text of what the listener said since their turn started; "" for less than half a second of sound.
pub async fn hear(ctx: &CoreCtx, wanted_model: &str, language: &str) -> Result<String> {
    let pcm = take().ok_or_else(|| anyhow!("麦克风没有打开"))?;
    if pcm.len() < 8000 { return Ok(String::new()); }
    let backend = resolve_backend(ctx, wanted_model)
        .ok_or_else(|| anyhow!("先在「语音识别」里下载本机模型，或配置 DeepSeek 等云端 API Key，即可跟读打分"))?;
    match backend {
        ShadowBackend::Cloud(cfg) => crate::cloud::recognize_utterance(&cfg, &pcm, language).await,
        ShadowBackend::Local(model) => {
            let work = ctx.data.join("work").join(format!("shadow-{}", uuid::Uuid::new_v4().simple()));
            tokio::fs::create_dir_all(&work).await?;
            let wav = work.join("said.wav");
            crate::asr::write_wav(&wav, &pcm)?;
            let cancel = Arc::new(AtomicBool::new(false));
            let heard = if model.engine == "qwen3" {
                let bin = match crate::asr::find_crispasr(&ctx.data) {
                    Some(p) => p,
                    None => {
                        let _g = CRISPASR_LOCK.lock().await;
                        match crate::asr::find_crispasr(&ctx.data) {
                            Some(p) => p,
                            None => crate::asr::install_crispasr(&ctx.data, &cancel, |_, _| {}).await?,
                        }
                    }
                };
                crate::asr::run_crispasr(&bin, &model.path, &wav, language, &crate::asr::AsrContext::default(), cancel, |_| {}).await
            } else {
                crate::asr::run_worker(&wav, &model.path, language, "", cancel, |_| {}).await.map(|r| r.segments)
            };
            let _ = tokio::fs::remove_dir_all(&work).await;
            Ok(heard?.into_iter().map(|s| s.text).collect::<Vec<_>>().join(" "))
        }
    }
}

/// System Settings › Privacy › Microphone, for a microphone that only gives silence (access turned off).
pub fn open_mic_settings() {
    #[cfg(target_os = "macos")]
    { let _ = std::process::Command::new("open").arg("x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone").spawn(); }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let mut cmd = std::process::Command::new("cmd");
        cmd.args(["/C", "start", "", "ms-settings:privacy-microphone"])
            .creation_flags(0x08000000);
        let _ = cmd.spawn();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolves_cloud_and_local_backends_correctly() {
        let dir = std::env::temp_dir().join(format!("subcast-shadow-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(crate::asr::models_dir(&dir)).unwrap();
        let defs = crate::settings::defaults_json();

        // 1. Default asrEngine="local", no local model, no API keys -> None (must not pick local-server).
        let none = resolve_backend_with(&dir, &defs, "qwen3-asr", |_| false);
        assert_eq!(status_from_backend(none.as_ref()).kind, "none");

        // 2. Default asrEngine="local", no local model, DeepSeek key configured -> falls back to Cloud(deepseek).
        let ds_fallback = resolve_backend_with(&dir, &defs, "qwen3-asr", |cfg| cfg.id == "deepseek");
        assert_eq!(
            status_from_backend(ds_fallback.as_ref()),
            ShadowStatus { kind: "cloud", id: Some("deepseek".into()), name: Some("DeepSeek".into()) }
        );

        // 3. Explicit asrEngine="deepseek" with DeepSeek key -> Cloud(deepseek).
        let mut ds_explicit = defs.clone();
        ds_explicit["asrEngine"] = serde_json::json!("deepseek");
        let ds = resolve_backend_with(&dir, &ds_explicit, "qwen3-asr", |cfg| cfg.id == "deepseek");
        assert_eq!(
            status_from_backend(ds.as_ref()),
            ShadowStatus { kind: "cloud", id: Some("deepseek".into()), name: Some("DeepSeek".into()) }
        );

        // 4. Explicit asrEngine="local-server" (needsKey=false) -> Cloud(local-server).
        let mut local_srv = defs.clone();
        local_srv["asrEngine"] = serde_json::json!("local-server");
        let ls = resolve_backend_with(&dir, &local_srv, "qwen3-asr", |_| false);
        assert_eq!(
            status_from_backend(ls.as_ref()),
            ShadowStatus { kind: "cloud", id: Some("local-server".into()), name: Some("本机识别服务".into()) }
        );

        // 5. Installed local model + asrEngine="local" + DeepSeek key -> prefers Local.
        let model_path = crate::asr::resolve(&dir, "base").unwrap().path;
        std::fs::write(&model_path, b"dummy").unwrap();
        let local_pref = resolve_backend_with(&dir, &defs, "qwen3-asr", |cfg| cfg.id == "deepseek");
        assert_eq!(
            status_from_backend(local_pref.as_ref()),
            ShadowStatus { kind: "local", id: Some("base".into()), name: None }
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Real microphone and model: `say` speaks a sentence through the speakers while the microphone records, then
    /// the local model hears it. Needs microphone access for the test runner and an installed model.
    /// cargo test --lib shadow::tests::mic_hears_say -- --ignored --nocapture
    #[tokio::test]
    #[ignore]
    async fn mic_hears_say() {
        let data = dirs::data_dir().unwrap().join("ai.qiaomu.subcast");
        let ctx = CoreCtx::open(Some(data)).unwrap();
        super::start(|_| {}).expect("mic");
        super::clear();
        let st = std::process::Command::new("say").args(["-v", "Samantha", "I guess I really want us to be about technology companies again."]).status().unwrap();
        assert!(st.success());
        std::thread::sleep(std::time::Duration::from_millis(400));
        let pcm = super::take().unwrap();
        let peak = pcm.iter().fold(0f32, |m, x| m.max(x.abs()));
        println!("recorded {:.1}s, peak {peak:.3}", pcm.len() as f32 / 16000.0);
        let t0 = std::time::Instant::now();
        let text = super::hear(&ctx, "qwen3-asr", "en").await.unwrap();
        println!("heard in {:?}: {text}", t0.elapsed());
        super::stop();
    }
}
