//! [INPUT]: depends on asr (CrispASR runs, Silero), vad (energy timing, chunks, speech onsets) and wordalign.
//! [OUTPUT]: provides ignored tests: `phase0_compare` prints the 期 0 numbers of the subtitle plan;
//!           `downloaded_model_checks_out` hashes the installed aligner model.
//! [POS]: test-only measurement harness of subcast-core (compiled under cfg(test)); not part of the app.
//! [PROTOCOL]: Update this header on change, then check CLAUDE.md
//!
//! Run: SUBCAST_P0_WAV=<16 kHz mono wav> SUBCAST_DATA=<app data dir> [SUBCAST_P0_REF=<whisper -ojf json>] \
//!      cargo test -p subcast-core --lib wordalign_eval -- --ignored --nocapture
//! It compares sentence times on one excerpt:
//!   (a) today's Qwen3 path (VAD slices + speech-energy estimate), (b) Qwen3 with `-am` word times,
//!   (c) DeepSeek-like 60 s chunks: the same text timed by the energy estimate vs `--align-only`.
use crate::{asr, vad, wordalign};
use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicBool;
use std::sync::Arc;
use std::time::Instant;

fn stats(mut v: Vec<f64>) -> String {
    if v.is_empty() { return "n=0".into(); }
    v.sort_by(|a, b| a.partial_cmp(b).unwrap());
    let q = |p: f64| v[((v.len() - 1) as f64 * p).round() as usize];
    format!("n={} median={:.0}ms p95={:.0}ms max={:.0}ms", v.len(), q(0.5) * 1000.0, q(0.95) * 1000.0, v[v.len() - 1] * 1000.0)
}

fn norm(s: &str) -> String { s.chars().filter(|c| c.is_alphanumeric()).flat_map(char::to_lowercase).collect() }

fn nearest(onsets: &[f64], t: f64) -> f64 { onsets.iter().map(|o| (o - t).abs()).fold(f64::INFINITY, f64::min) }

/// Speech onsets after short pauses: ≥150 ms of non-speech frames, then ≥100 ms of speech (10 ms hops).
/// vad.rs merges speech into long stretches; sentence starts need the short pauses between phrases.
fn fine_onsets(samples: &[f32]) -> Vec<f64> {
    let v = vad::detect_speech_and_silences(samples, 16_000);
    let f = &v.frame_speech;
    let (gap, run) = ((0.15 / v.hop_secs) as usize, (0.10 / v.hop_secs) as usize);
    let mut out = vec![];
    let mut quiet = gap; // the start of the file counts as after a pause
    for i in 0..f.len() {
        if !f[i] { quiet += 1; continue; }
        if quiet >= gap && f[i..(i + run).min(f.len())].iter().all(|&x| x) { out.push(i as f64 * v.hop_secs); }
        quiet = 0;
    }
    out
}

/// Reference word starts from an independent model: whisper.cpp `-ojf` token times (Whisper medium), tokens
/// joined into words at leading spaces. (start seconds, normalized word)
fn whisper_words(path: &str) -> Vec<(f64, String)> {
    let v: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
    let mut out: Vec<(f64, String)> = vec![];
    for seg in v["transcription"].as_array().into_iter().flatten() {
        for tok in seg["tokens"].as_array().into_iter().flatten() {
            let text = tok["text"].as_str().unwrap_or("");
            if text.starts_with("[_") || text.starts_with("<|") { continue; }
            let s = tok["offsets"]["from"].as_f64().unwrap_or(0.0) / 1000.0;
            match out.last_mut() {
                Some(last) if !text.starts_with(' ') => last.1.push_str(&norm(text)),
                _ => out.push((s, norm(text))),
            }
        }
    }
    out.retain(|w| !w.1.is_empty());
    out
}

/// Distance from each sentence start to the reference start of its first word (same word, nearest within 5 s).
fn ref_err(refw: &[(f64, String)], segs: &[crate::model::Segment]) -> String {
    let d: Vec<f64> = segs.iter().filter_map(|s| {
        let first = s.text.split_whitespace().map(norm).find(|w| !w.is_empty())?;
        refw.iter().filter(|w| w.1 == first).map(|w| (w.0 - s.start).abs()).filter(|d| *d <= 5.0).min_by(|a, b| a.partial_cmp(b).unwrap())
    }).collect();
    format!("{} (of {})", stats(d), segs.len())
}

/// Distance from each start to the nearest onset, counting only starts with an onset within 1 s
/// (a sentence that begins without a pause has no onset to check against).
fn onset_err(onsets: &[f64], starts: impl Iterator<Item = f64>) -> String {
    let all: Vec<f64> = starts.map(|t| nearest(onsets, t)).collect();
    let n = all.len();
    let near: Vec<f64> = all.into_iter().filter(|d| *d <= 1.0).collect();
    format!("{} (of {n})", stats(near))
}

#[tokio::test]
#[ignore]
async fn phase0_compare() {
    let (Ok(wav), Ok(data)) = (std::env::var("SUBCAST_P0_WAV"), std::env::var("SUBCAST_DATA")) else { return };
    let (wav, data) = (PathBuf::from(wav), PathBuf::from(data));
    let samples = asr::decode_16k_mono(&wav).unwrap();
    let secs = samples.len() as f64 / 16_000.0;
    let bin = asr::find_crispasr(&data).expect("CrispASR");
    let model = asr::models_dir(&data).join("qwen3-asr-0.6b-q8_0.gguf");
    let work = std::env::temp_dir().join(format!("subcast-p0-{}", std::process::id()));
    std::fs::create_dir_all(&work).unwrap();
    let al = wordalign::Aligner { bin: bin.clone(), model: wordalign::installed(&data).expect("aligner model"), work: work.clone() };
    let base = asr::AsrContext { vad_model: asr::ensure_silero(&data).await, ..Default::default() };
    let never = Arc::new(AtomicBool::new(false));
    let onsets = fine_onsets(&samples);
    let refw = std::env::var("SUBCAST_P0_REF").map(|p| whisper_words(&p)).unwrap_or_default();
    println!("excerpt {secs:.1}s, {} VAD speech onsets", onsets.len());

    // (a) and (b): the local Qwen3 path, without and with the aligner.
    let t = Instant::now();
    let a = asr::run_crispasr_stream(&bin, &model, &samples, &work, "en", &base, never.clone(), |_| {}, |_| {}).await.unwrap();
    let ta = t.elapsed().as_secs_f64();
    let ctx_b = asr::AsrContext { aligner: Some(al.clone()), ..base.clone() };
    let t = Instant::now();
    let b = asr::run_crispasr_stream(&bin, &model, &samples, &work, "en", &ctx_b, never.clone(), |_| {}, |_| {}).await.unwrap();
    let tb = t.elapsed().as_secs_f64();
    println!("(a) Qwen3 + energy: {} sentences, {ta:.1}s wall ({:.1}x realtime)", a.len(), secs / ta);
    println!("(b) Qwen3 + -am:    {} sentences, {tb:.1}s wall ({:.1}x realtime), +{:.0}% time", b.len(), secs / tb, (tb / ta - 1.0) * 100.0);
    let (mut ds, mut de) = (vec![], vec![]);
    for sb in &b {
        if let Some(sa) = a.iter().find(|sa| norm(&sa.text) == norm(&sb.text)) {
            ds.push((sa.start - sb.start).abs());
            de.push((sa.end - sb.end).abs());
        }
    }
    println!("(a) vs (b), same sentences: start {}; end {}", stats(ds), stats(de));
    println!("start to onset ≤1 s: (a) {}; (b) {}", onset_err(&onsets, a.iter().map(|s| s.start)), onset_err(&onsets, b.iter().map(|s| s.start)));
    println!("start vs Whisper first-word start: (a) {}; (b) {}", ref_err(&refw, &a), ref_err(&refw, &b));

    // (c): DeepSeek-like 60 s chunks. Text from a plain Qwen3 run over each chunk stands in for DeepSeek's text.
    let (mut energy, mut forced) = (vec![], vec![]);
    let (mut align_secs, mut fell_back) = (0.0, 0usize);
    for (ci, (off, end, si, ei)) in vad::split_audio_chunks(&samples, 16_000, 60.0, 81.0).into_iter().enumerate() {
        let pcm = &samples[si..ei];
        let cw = work.join(format!("p0-{ci}.wav"));
        asr::write_wav(&cw, pcm).unwrap();
        let v = asr::crispasr_json(&bin, &model, &cw, "en", &asr::AsrContext::default(), None, &never, &mut |_| {}).await.unwrap();
        let text: Vec<&str> = v["transcription"].as_array().unwrap().iter().filter_map(|t| t["text"].as_str()).map(str::trim).collect();
        let text = text.join(" ");
        let e = vad::align_sentences_to_audio(&text, off, end, pcm, 16_000);
        let t = Instant::now();
        let words = wordalign::align_text(&al, pcm, &text, off).await;
        align_secs += t.elapsed().as_secs_f64();
        match words.ok().and_then(|w| wordalign::sentences_from_words(&text, &w)) {
            Some(f) if f.len() == e.len() => { energy.extend(e); forced.extend(f); }
            _ => fell_back += 1,
        }
    }
    println!("(c) --align-only: {align_secs:.1}s for {secs:.0}s of audio ({:.0}x realtime), {fell_back} chunk(s) fell back", secs / align_secs.max(1e-3));
    let ds: Vec<f64> = energy.iter().zip(&forced).map(|(e, f)| (e.start - f.start).abs()).collect();
    let de: Vec<f64> = energy.iter().zip(&forced).map(|(e, f)| (e.end - f.end).abs()).collect();
    println!("(c) energy vs forced, same sentences: start {}; end {}", stats(ds), stats(de));
    println!("start to onset ≤1 s: energy {}; forced {}", onset_err(&onsets, energy.iter().map(|s| s.start)), onset_err(&onsets, forced.iter().map(|s| s.start)));
    println!("start vs Whisper first-word start: energy {}; forced {}", ref_err(&refw, &energy), ref_err(&refw, &forced));
    // Two aligner runs over different slicing (Qwen3 -am in VAD slices vs --align-only over 60 s chunks).
    let mut dbc = vec![];
    for f in &forced {
        if let Some(sb) = b.iter().find(|sb| norm(&sb.text) == norm(&f.text)) { dbc.push((sb.start - f.start).abs()); }
    }
    println!("(b) vs (c) forced, same sentences: start {}", stats(dbc));
    println!("spot check (s): Whisper first word | forced start | energy start | text");
    let step = (forced.len() / 10).max(1);
    for i in (0..forced.len()).step_by(step).take(10) {
        let (f, e) = (&forced[i], &energy[i]);
        let first = f.text.split_whitespace().map(norm).find(|w| !w.is_empty()).unwrap_or_default();
        let r = refw.iter().filter(|w| w.1 == first).map(|w| w.0).min_by(|x, y| (x - f.start).abs().partial_cmp(&(y - f.start).abs()).unwrap()).unwrap_or(f64::NAN);
        println!("{r:7.2} | {:7.2} | {:7.2} | {}", f.start, e.start, f.text.chars().take(50).collect::<String>());
    }
    let _ = std::fs::remove_dir_all(Path::new(&work));
}

/// The installed model passes the same size and SHA-256 checks as a fresh background download.
#[tokio::test]
#[ignore]
async fn downloaded_model_checks_out() {
    let Ok(data) = std::env::var("SUBCAST_DATA") else { return };
    let p = wordalign::installed(Path::new(&data)).expect("aligner model of the right size");
    assert!(wordalign::verify(&p).await);
}
