//! [INPUT]: depends on asr::{download, models_dir, find_crispasr, install_crispasr, write_wav} for files and the
//!          CrispASR program; depends on transcript::split_sentences_abbrev_safe and vad::tokenize_words_for_timing
//!          for sentence and token boundaries.
//! [OUTPUT]: provides the Qwen3-ForcedAligner model (spec, background download, status), CrispASR word-output
//!           parsers, `MAX_ALIGN_SECS`, `align_text`, `sentences_from_words`, `window_segments_for_alignment`,
//!           and `align_transcript_segments` (sentences timed by real words with byte offsets and confidence).
//! [POS]: the word-timing layer of subcast-core. asr.rs (Qwen3 `-am`) and cloud.rs (DeepSeek text) call it to
//!        time sentences; vad::align_sentences_to_audio stays the fallback. ops.rs owns the on/off setting.
//! [PROTOCOL]: Update this header on change, then check CLAUDE.md
//!
//! Qwen3-ASR and DeepSeek return text per chunk (≤30 s / 60 s), not per word. The forced aligner puts each word
//! of a known text on the audio (80 ms steps). Sentences then start and end where their first and last words do,
//! instead of where a speech-energy estimate puts them.
use crate::asr;
use crate::model::{Segment, WordTiming};
use anyhow::{anyhow, Context, Result};
use serde::Serialize;
use serde_json::Value;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

// ---- model ------------------------------------------------------------------------------------------

/// Hugging Face repository, file, size in bytes and SHA-256 of the Qwen3-ForcedAligner 0.6B q4_k GGUF.
pub const REPO: &str = "cstr/qwen3-forced-aligner-0.6b-GGUF";
pub const FILE: &str = "qwen3-forced-aligner-0.6b-q4_k.gguf";
pub const SIZE: u64 = 529_001_216;
const SHA256: &str = "a7bb4cbeacc6414f11a5d23dc7661a51a941a71e6d559dc7b408b52473f2ae84";

/// The program and model that time words, and the folder for their temporary files.
/// Built by ops.rs only when the setting is on and both files exist.
#[derive(Clone, Debug)]
pub struct Aligner {
    pub bin: PathBuf,
    pub model: PathBuf,
    pub work: PathBuf,
}

pub fn model_path(data: &Path) -> PathBuf { asr::models_dir(data).join(FILE) }

/// The model file, when it is complete. The size check is cheap; the hash is checked once, after download.
pub fn installed(data: &Path) -> Option<PathBuf> {
    let p = model_path(data);
    std::fs::metadata(&p).ok().filter(|m| m.len() == SIZE).map(|_| p)
}

// ---- background download ----------------------------------------------------------------------------

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    /// The user's switch (setting `asrAlign`, on by default).
    pub enabled: bool,
    /// "ready" | "downloading" | "failed" | "missing" (not downloaded, nothing running) | "unneeded" (no Qwen3-ASR
    /// model and no DeepSeek recognition: nothing would use it).
    pub state: &'static str,
    pub received: u64,
    pub total: Option<u64>,
    pub error: Option<String>,
    pub size_mb: u32,
}

#[derive(Default)]
struct Dl {
    running: bool,
    received: u64,
    total: Option<u64>,
    error: Option<String>,
    cancel: Option<Arc<AtomicBool>>,
}

static DL: parking_lot::Mutex<Dl> = parking_lot::Mutex::new(Dl { running: false, received: 0, total: None, error: None, cancel: None });

pub fn status(data: &Path, enabled: bool, needed: bool) -> Status {
    let d = DL.lock();
    let state = if installed(data).is_some() { "ready" }
        else if d.running { "downloading" }
        else if d.error.is_some() { "failed" }
        else if needed { "missing" }
        else { "unneeded" };
    Status { enabled, state, received: d.received, total: d.total, error: d.error.clone(), size_mb: (SIZE / 1_048_576) as u32 }
}

/// Starts the background download unless one runs or the model is there. Returns at once.
/// Retries over both hosts with growing pauses; `cancel_download` stops it and leaves no partial file.
pub fn start_download(data: PathBuf, mirror_first: bool) {
    // Called from sync code too (settings saved from a blocking thread, the CLI): no runtime, no download.
    let Ok(rt) = tokio::runtime::Handle::try_current() else { return };
    if installed(&data).is_some() { return; }
    let cancel = {
        let mut d = DL.lock();
        if d.running { return; }
        let c = Arc::new(AtomicBool::new(false));
        *d = Dl { running: true, cancel: Some(c.clone()), ..Default::default() };
        c
    };
    rt.spawn(async move {
        let r = download_with_retries(&data, mirror_first, &cancel).await;
        let mut d = DL.lock();
        d.running = false;
        d.cancel = None;
        d.error = match r { Ok(()) => None, Err(_) if cancel.load(Ordering::Relaxed) => None, Err(e) => Some(e.to_string()) };
    });
}

pub fn cancel_download() {
    if let Some(c) = DL.lock().cancel.as_ref() { c.store(true, Ordering::Relaxed); }
}

async fn download_with_retries(data: &Path, mirror_first: bool, cancel: &AtomicBool) -> Result<()> {
    let dest = model_path(data);
    // The finished file appears under its own name only after its hash matches, so `installed` never sees half.
    let tmp = dest.with_extension("gguf.tmp");
    let hosts = if mirror_first { ["hf-mirror.com", "huggingface.co"] } else { ["huggingface.co", "hf-mirror.com"] };
    let mut err = anyhow!("下载失败");
    for round in 0..3u64 {
        if round > 0 { pause(Duration::from_secs(30 * round * round), cancel).await; }
        for host in hosts {
            if cancel.load(Ordering::Relaxed) { return Err(anyhow!("已取消")); }
            let url = format!("https://{host}/{REPO}/resolve/main/{FILE}");
            let got = asr::download(&url, &tmp, cancel, |received, total| {
                let mut d = DL.lock();
                d.received = received;
                d.total = total;
            }).await;
            match got {
                Ok(()) if verify(&tmp).await => {
                    tokio::fs::rename(&tmp, &dest).await?;
                    // DeepSeek users may never have run Qwen3-ASR: the aligner needs the CrispASR program too.
                    if asr::find_crispasr(data).is_none() {
                        let _ = asr::install_crispasr(data, cancel, |_, _| {}).await;
                    }
                    return Ok(());
                }
                Ok(()) => { let _ = tokio::fs::remove_file(&tmp).await; err = anyhow!("下载的文件校验不符"); } // i18n-ignore (logged, not shown)
                Err(e) if cancel.load(Ordering::Relaxed) => return Err(e),
                Err(e) => err = e,
            }
        }
    }
    Err(err)
}

async fn pause(d: Duration, cancel: &AtomicBool) {
    let until = std::time::Instant::now() + d;
    while std::time::Instant::now() < until && !cancel.load(Ordering::Relaxed) {
        tokio::time::sleep(Duration::from_millis(500)).await;
    }
}

pub(crate) async fn verify(path: &Path) -> bool {
    let p = path.to_path_buf();
    tokio::task::spawn_blocking(move || -> Result<bool> {
        use sha2::{Digest, Sha256};
        use std::io::Read;
        let mut f = std::fs::File::open(&p)?;
        let mut h = Sha256::new();
        let mut buf = vec![0u8; 1 << 20];
        loop {
            let n = f.read(&mut buf)?;
            if n == 0 { break; }
            h.update(&buf[..n]);
        }
        Ok(hex::encode(h.finalize()) == SHA256)
    }).await.ok().and_then(Result::ok).unwrap_or(false)
}

// ---- CrispASR output --------------------------------------------------------------------------------

/// Words of one `-ojf` transcription item (`-am` given). Offsets are milliseconds from the start of the file.
pub fn words_from_item(item: &Value, offset: f64) -> Vec<WordTiming> {
    item["words"].as_array().into_iter().flatten().filter_map(|w| {
        let text = w["text"].as_str()?.trim();
        if text.is_empty() { return None; }
        let s = offset + w["offsets"]["from"].as_f64()? / 1000.0;
        let e = offset + w["offsets"]["to"].as_f64().unwrap_or(0.0) / 1000.0;
        let score = w["score"].as_f64().or_else(|| w["p"].as_f64()).map(|x| x as f32);
        Some(WordTiming { s, e: e.max(s), w: text.to_string(), score, sb: None, eb: None })
    }).collect()
}

/// `--align-only --align-format json` output: `[{"start":0.0,"end":0.16,"word":"Have"}, …]` in seconds.
pub fn parse_align_only(body: &str, offset: f64) -> Result<Vec<WordTiming>> {
    let v: Value = serde_json::from_str(body.trim()).context("对齐结果无法解析")?; // i18n-ignore (logged, not shown)
    let arr = v.as_array().ok_or_else(|| anyhow!("对齐结果无法解析"))?; // i18n-ignore (logged, not shown)
    Ok(arr.iter().filter_map(|w| {
        let text = w["word"].as_str()?.trim();
        if text.is_empty() { return None; }
        let s = offset + w["start"].as_f64()?;
        let e = offset + w["end"].as_f64().unwrap_or(0.0);
        let score = w["score"].as_f64().or_else(|| w["p"].as_f64()).map(|x| x as f32);
        Some(WordTiming { s, e: e.max(s), w: text.to_string(), score, sb: None, eb: None })
    }).collect())
}

// ---- align-only ---------------------------------------------------------------------------------------

/// One aligner at a time: each run loads 0.5 GB onto the GPU, and a run takes well under a second per minute.
static ONE_AT_A_TIME: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(1);

/// Times the words of `text` on 16 kHz `pcm` (CrispASR `--align-only`). Times are `offset` + seconds into `pcm`.
/// Gives up after a deadline that scales with the audio, so a stuck run can't hold the transcription back.
pub async fn align_text(al: &Aligner, pcm: &[f32], text: &str, offset: f64) -> Result<Vec<WordTiming>> {
    let work = al.work.as_path();
    let secs = pcm.len() as f64 / 16_000.0;
    let _slot = ONE_AT_A_TIME.acquire().await?;
    let id = uuid::Uuid::new_v4().simple().to_string();
    let wav = work.join(format!("align-{id}.wav"));
    let txt = work.join(format!("align-{id}.txt"));
    tokio::fs::create_dir_all(work).await?;
    let pcm_owned = pcm.to_vec();
    let wav_w = wav.clone();
    tokio::task::spawn_blocking(move || asr::write_wav(&wav_w, &pcm_owned)).await??;
    tokio::fs::write(&txt, text).await?;
    if cfg!(windows) { asr::place_runtime(&al.bin); }
    let mut cmd = tokio::process::Command::new(&al.bin);
    cmd.arg("--align-only").arg("-am").arg(&al.model).arg("-f").arg(&wav).arg("--text-file").arg(&txt)
        .args(["--align-granularity", "word", "--align-format", "json", "-np"])
        .kill_on_drop(true).stdin(std::process::Stdio::null()).stdout(std::process::Stdio::piped()).stderr(std::process::Stdio::piped());
    #[cfg(windows)]
    { cmd.creation_flags(0x08000000); }
    let deadline = Duration::from_secs_f64(15.0 + secs * 0.5);
    let out = tokio::time::timeout(deadline, cmd.output()).await;
    let _ = tokio::fs::remove_file(&wav).await;
    let _ = tokio::fs::remove_file(&txt).await;
    let out = out.map_err(|_| anyhow!("对齐超时"))?.context("无法启动对齐程序")?; // i18n-ignore (logged, not shown)
    if !out.status.success() { return Err(anyhow!("对齐失败（{}）", out.status)); } // i18n-ignore (logged, not shown)
    parse_align_only(&String::from_utf8_lossy(&out.stdout), offset)
}

// ---- sentences ----------------------------------------------------------------------------------------

/// The letters and digits of a token, lower-cased: what the aligner's words and the text's tokens share.
fn key(s: &str) -> Vec<char> { s.chars().filter(|c| c.is_alphanumeric()).flat_map(char::to_lowercase).collect() }

/// Whether word times look real: in order, spread over time, not collapsed onto one instant.
fn plausible(words: &[WordTiming]) -> bool {
    if words.len() < 2 { return words.len() == 1; }
    let ordered = words.windows(2).all(|p| p[1].s + 0.05 >= p[0].s);
    let stuck = words.windows(2).filter(|p| (p[1].s - p[0].s).abs() < 1e-6).count();
    ordered && stuck * 2 < words.len() && words.last().unwrap().e > words[0].s
}

/// Splits `text` into sentences timed by `words` (the aligner's words for that same text). Each sentence runs from
/// its first word's start to its last word's end, and carries its own tokens as word timings.
/// Tokens are matched on letters and digits, so punctuation and CJK-per-character splits don't matter.
/// None when the words don't cover the text (another text, a garbled run): the caller falls back.
pub fn sentences_from_words(text: &str, words: &[WordTiming]) -> Option<Vec<Segment>> {
    if !plausible(words) { return None; }
    // Each aligner key character -> index of its word.
    let owner: Vec<usize> = words.iter().enumerate().flat_map(|(i, w)| std::iter::repeat(i).take(key(&w.w).len())).collect();
    let parts = crate::transcript::split_sentences_abbrev_safe(text);
    let toks: Vec<Vec<String>> = parts.iter().map(|p| crate::vad::tokenize_words_for_timing(p)).collect();
    let text_keys: usize = toks.iter().flatten().map(|t| key(t).len()).sum();
    // The same text gives the same letters; allow a little slack for symbols the aligner drops or spells out.
    if owner.is_empty() || text_keys.abs_diff(owner.len()) * 20 > text_keys.max(1) { return None; }
    let at = |k: usize| owner[k.min(owner.len() - 1)];
    let mut pos = 0usize;
    let mut last_end = words[0].s;
    let mut last_start = words[0].s;
    let mut out = Vec::with_capacity(parts.len());
    for (part, ptoks) in parts.into_iter().zip(toks) {
        let mut timed: Vec<WordTiming> = Vec::with_capacity(ptoks.len());
        let mut byte_pos = 0usize;
        for tok in ptoks {
            let n = key(&tok).len();
            let (s, e, score) = if n == 0 {
                (last_end, last_end, None) // punctuation alone: no sound of its own
            } else {
                let lo = at(pos);
                let hi = at(pos + n - 1);
                let (a, b) = (&words[lo], &words[hi]);
                let sc = words[lo..=hi].iter().filter_map(|w| w.score).reduce(f32::min);
                (a.s, b.e.max(a.s), sc)
            };
            pos += n;
            let s = s.max(last_start); // keep order when the aligner overlaps neighbours
            last_start = s;
            last_end = e.max(s);
            let (sb, eb) = if let Some(rel) = part[byte_pos..].find(&tok) {
                let start_b = byte_pos + rel;
                let end_b = start_b + tok.len();
                byte_pos = end_b;
                (Some(start_b as u32), Some(end_b as u32))
            } else {
                (None, None)
            };
            timed.push(WordTiming { s, e: e.max(s + 0.02), w: tok, score, sb, eb });
        }
        let Some(first) = timed.iter().find(|w| key(&w.w).len() > 0).or(timed.first()) else { continue };
        let start = first.s;
        let end = timed.last().map(|w| w.e).unwrap_or(start).max(start + 0.1);
        out.push(Segment { start, end, text: part, words: Some(timed), speaker: None });
    }
    (!out.is_empty()).then_some(out)
}

/// Keep each Qwen3-ForcedAligner call <= 90 s so it stays well clear of the 4.5-5 min accuracy degradation zone.
pub const MAX_ALIGN_SECS: f64 = 90.0;

/// Groups consecutive segments into `[first, last]` inclusive windows whose span `end - start` stays within `max_secs`.
pub fn window_segments_for_alignment(segs: &[Segment], max_secs: f64) -> Vec<(usize, usize)> {
    let mut windows = Vec::new();
    if segs.is_empty() { return windows; }
    let mut first = 0usize;
    for i in 0..segs.len() {
        let span = segs[i].end - segs[first].start;
        if i > first && span > max_secs {
            windows.push((first, i - 1));
            first = i;
        }
    }
    windows.push((first, segs.len() - 1));
    windows
}

/// Aligns existing transcript cues against 16 kHz `pcm` in <= `MAX_ALIGN_SECS` windows to restore word timestamps
/// and clean sentence splits; falls back to the original segments for any window that fails alignment.
pub async fn align_transcript_segments(al: &Aligner, pcm: &[f32], segs: &[Segment]) -> Vec<Segment> {
    if segs.is_empty() || pcm.is_empty() { return segs.to_vec(); }
    let total_secs = pcm.len() as f64 / 16_000.0;
    let mut out = Vec::with_capacity(segs.len());
    for (first, last) in window_segments_for_alignment(segs, MAX_ALIGN_SECS) {
        let win_segs = &segs[first..=last];
        let win_start = (win_segs.first().unwrap().start - 1.0).max(0.0);
        let win_end = (win_segs.last().unwrap().end + 1.0).min(total_secs);
        let s_idx = ((win_start * 16_000.0) as usize).min(pcm.len());
        let e_idx = ((win_end * 16_000.0) as usize).min(pcm.len());
        if e_idx <= s_idx + 800 {
            out.extend_from_slice(win_segs);
            continue;
        }
        let text: String = win_segs.iter().map(|s| s.text.trim()).filter(|t| !t.is_empty()).collect::<Vec<_>>().join(" ");
        let uniform_speaker = win_segs.first().and_then(|s| s.speaker.as_ref()).filter(|sp| win_segs.iter().all(|w| w.speaker.as_ref() == Some(*sp))).cloned();
        match align_text(al, &pcm[s_idx..e_idx], &text, win_start).await {
            Ok(words) => if let Some(mut timed) = sentences_from_words(&text, &words) {
                if let Some(sp) = uniform_speaker {
                    for s in &mut timed { s.speaker = Some(sp.clone()); }
                }
                out.extend(timed);
                continue;
            },
            Err(e) => eprintln!("[wordalign] window {first}..={last}: {e:#}"),
        }
        out.extend_from_slice(win_segs);
    }
    out
}

/// Sentences for a chunk of recognised `text` on `pcm` (starting at `offset`): timed by the aligner when it is
/// given and succeeds, by the speech-energy estimate otherwise. Used by the cloud recognisers that return text only.
pub async fn time_chunk_text(al: Option<&Aligner>, text: &str, offset: f64, pcm: &[f32], rate: u32) -> Vec<Segment> {
    let len = pcm.len() as f64 / rate as f64;
    if let Some(al) = al.filter(|_| rate == 16_000 && len > 0.5) {
        match align_text(al, pcm, text, offset).await {
            Ok(words) => if let Some(segs) = sentences_from_words(text, &words) { return segs; },
            Err(e) => eprintln!("[wordalign] {e:#}"),
        }
    }
    crate::vad::align_sentences_to_audio(text, offset, offset + len, pcm, rate)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn w(s: f64, e: f64, t: &str) -> WordTiming { WordTiming::new(s, e, t.into()) }

    #[test]
    fn parses_align_only_json() {
        let body = r#"[
  {"end":0.16,"start":0.0,"word":"Have","score":0.95},
  {"end":0.16,"start":0.16,"word":"a"},
  {"end":1.12,"start":0.64,"word":"sex."},
  {"end":1.2,"start":1.2,"word":"  "}
]"#;
        let ws = parse_align_only(body, 10.0).unwrap();
        assert_eq!(ws.len(), 3);
        assert_eq!(ws[0].w, "Have");
        assert_eq!(ws[0].score, Some(0.95));
        assert!((ws[0].s - 10.0).abs() < 1e-9 && (ws[0].e - 10.16).abs() < 1e-9);
        assert!((ws[2].s - 10.64).abs() < 1e-9 && (ws[2].e - 11.12).abs() < 1e-9);
        assert!(parse_align_only("not json", 0.0).is_err());
    }

    #[test]
    fn parses_full_json_item_words() {
        let item: Value = serde_json::from_str(r#"{"offsets":{"from":28000,"to":56160},"text":"Curious. Yeah.",
            "words":[{"text":"Curious.","t0":2800,"t1":2864,"offsets":{"from":28000,"to":28640}},
                     {"text":"Yeah.","t0":2900,"t1":2920,"offsets":{"from":29000,"to":29200}}]}"#).unwrap();
        let ws = words_from_item(&item, 100.0);
        assert_eq!(ws, vec![w(128.0, 128.64, "Curious."), w(129.0, 129.2, "Yeah.")]);
        assert!(words_from_item(&serde_json::json!({"text": "x"}), 0.0).is_empty());
    }

    #[test]
    fn builds_sentences_from_real_word_times() {
        let text = "Have a lot of fun today. I'm available for that, sure.";
        let words = vec![
            w(0.0, 0.16, "Have"), w(0.16, 0.2, "a"), w(0.2, 0.48, "lot"), w(0.48, 0.56, "of"), w(0.64, 0.9, "fun"), w(0.9, 1.12, "today."),
            w(3.36, 3.52, "I'm"), w(3.52, 4.0, "available"), w(4.0, 4.16, "for"), w(4.16, 4.4, "that,"), w(4.5, 4.8, "sure."),
        ];
        let segs = sentences_from_words(text, &words).unwrap();
        assert_eq!(segs.len(), 2);
        assert_eq!(segs[0].text, "Have a lot of fun today.");
        assert!((segs[0].start - 0.0).abs() < 1e-9 && (segs[0].end - 1.12).abs() < 1e-9);
        // The second sentence starts where its first word is heard, after the 2 s pause.
        assert!((segs[1].start - 3.36).abs() < 1e-9 && (segs[1].end - 4.8).abs() < 1e-9);
        let ws = segs[1].words.as_ref().unwrap();
        assert_eq!(ws.len(), 5);
        assert_eq!(ws[3].w, "that,");
    }

    #[test]
    fn matches_cjk_characters_to_per_character_words() {
        let text = "方式，嗯，因为我们只能聚焦在这一点上面。我需要设定一个目标来完成这个思考。";
        let chars: Vec<char> = text.chars().filter(|c| c.is_alphanumeric()).collect();
        let words: Vec<WordTiming> = chars.iter().enumerate().map(|(i, c)| w(i as f64 * 0.2, i as f64 * 0.2 + 0.15, &c.to_string())).collect();
        let segs = sentences_from_words(text, &words).unwrap();
        assert_eq!(segs.len(), 2);
        assert!(segs[0].text.ends_with('。'));
        let n0 = segs[0].text.chars().filter(|c| c.is_alphanumeric()).count();
        assert!((segs[1].start - n0 as f64 * 0.2).abs() < 1e-9);
    }

    #[test]
    fn refuses_words_of_another_text_or_collapsed_times() {
        let words = vec![w(0.0, 0.2, "Totally"), w(0.2, 0.4, "different"), w(0.4, 0.6, "words.")];
        assert!(sentences_from_words("Have a lot of fun today with everyone here.", &words).is_none());
        let stuck = vec![w(1.0, 1.0, "Have"), w(1.0, 1.0, "a"), w(1.0, 1.0, "lot"), w(1.0, 1.0, "of"), w(1.0, 1.0, "fun.")];
        assert!(sentences_from_words("Have a lot of fun.", &stuck).is_none());
        assert!(sentences_from_words("Hello there.", &[]).is_none());
    }

    #[test]
    fn punctuation_only_tokens_keep_order() {
        let text = "We waited — then left.";
        let words = vec![w(0.0, 0.3, "We"), w(0.3, 0.8, "waited"), w(1.5, 1.8, "then"), w(1.8, 2.1, "left.")];
        let segs = sentences_from_words(text, &words).unwrap();
        let ws = segs[0].words.as_ref().unwrap();
        assert_eq!(ws.len(), 5);
        assert!(ws.windows(2).all(|p| p[1].s >= p[0].s));
        assert!((segs[0].start - 0.0).abs() < 1e-9 && (segs[0].end - 2.1).abs() < 1e-9);
    }

    #[test]
    fn byte_offsets_and_alignment_windows_stay_exact() {
        let text = "Hello, 世界!";
        let mut words = vec![w(0.0, 0.3, "Hello"), w(0.4, 0.7, "世"), w(0.7, 1.0, "界")];
        words[0].score = Some(0.91);
        words[1].score = Some(0.84);
        let segs = sentences_from_words(text, &words).unwrap();
        for wt in segs[0].words.as_ref().unwrap() {
            let sb = wt.sb.unwrap() as usize;
            let eb = wt.eb.unwrap() as usize;
            assert_eq!(&segs[0].text[sb..eb], wt.w);
        }
        let segs_300: Vec<Segment> = (0..30).map(|i| Segment {
            start: i as f64 * 10.0, end: (i + 1) as f64 * 10.0, text: format!("Seg {i}"), words: None, speaker: None,
        }).collect();
        let wins = window_segments_for_alignment(&segs_300, MAX_ALIGN_SECS);
        assert!(wins.len() >= 4);
        for (a, b) in &wins {
            assert!(segs_300[*b].end - segs_300[*a].start <= MAX_ALIGN_SECS);
        }
    }
}
