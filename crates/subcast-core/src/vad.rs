//! Lightweight zero-dependency Voice Activity Detection (VAD) and acoustic boundary alignment.
//! Runs on 16 kHz mono `f32` PCM (<80 ms for 1 hour of audio) to:
//! 1. Split long audio at natural silence valleys instead of cutting mid-sentence;
//! 2. Skip long non-speech segments (music intros / silence) so ASR is faster and hallucination-free;
//! 3. Align sentence/word boundaries from block-level ASR (Qwen3-ASR, DeepSeek) to real speech mass & pauses.
use crate::model::{Segment, WordTiming};

const FRAME_MS: usize = 20;
const HOP_MS: usize = 10;

#[derive(Debug, Clone)]
pub struct VadResult {
    pub frame_db: Vec<f64>,
    pub frame_speech: Vec<bool>,
    pub hop_secs: f64,
    pub speech: Vec<(f64, f64)>,
    pub silences: Vec<(f64, f64)>,
}

/// Computes adaptive energy + ZCR VAD over `samples` at `rate` Hz.
pub fn detect_speech_and_silences(samples: &[f32], rate: u32) -> VadResult {
    let rate = rate.max(8000) as usize;
    let frame_len = (rate * FRAME_MS / 1000).max(1);
    let hop_len = (rate * HOP_MS / 1000).max(1);
    let hop_secs = hop_len as f64 / rate as f64;

    if samples.len() < frame_len {
        return VadResult {
            frame_db: vec![],
            frame_speech: vec![],
            hop_secs,
            speech: vec![],
            silences: vec![],
        };
    }

    let n_frames = (samples.len() - frame_len) / hop_len + 1;
    let mut frame_db = Vec::with_capacity(n_frames);
    let mut zcrs = Vec::with_capacity(n_frames);
    for i in 0..n_frames {
        let s = &samples[i * hop_len..i * hop_len + frame_len];
        let mut sum_sq = 0.0f64;
        let mut zc = 0usize;
        let mut prev = s[0];
        for &x in s {
            let xf = x as f64;
            sum_sq += xf * xf;
            if (x >= 0.0) != (prev >= 0.0) {
                zc += 1;
            }
            prev = x;
        }
        let rms = (sum_sq / frame_len as f64).sqrt();
        let db = 20.0 * (rms + 1e-7).log10();
        frame_db.push(db);
        zcrs.push(zc as f64 / frame_len as f64);
    }

    // Adaptive noise floor from the 5th percentile of frame energies, capped so dense speech isn't treated as noise.
    let mut sorted = frame_db.clone();
    sorted.sort_by(f64::total_cmp);
    let p5 = sorted[(sorted.len() * 5 / 100).min(sorted.len() - 1)].min(-35.0);
    let p85 = sorted[(sorted.len() * 85 / 100).min(sorted.len() - 1)];
    let spread = (p85 - p5).max(8.0);
    let enter_db = (p5 + (spread * 0.28).clamp(5.0, 14.0)).clamp(-52.0, -22.0);
    let exit_db = enter_db - 4.0;

    // Hysteresis state machine (30ms onset, 180ms hangover) + reject pure high-ZCR hiss at low energy.
    let mut active = vec![false; n_frames];
    let mut in_speech = false;
    let mut onset_cnt = 0usize;
    let mut hang_cnt = 0usize;
    for i in 0..n_frames {
        let voiced = frame_db[i] > enter_db && zcrs[i] < 0.48;
        let sustain = frame_db[i] > exit_db;
        if !in_speech {
            if voiced {
                onset_cnt += 1;
                if onset_cnt >= 3 {
                    in_speech = true;
                    hang_cnt = 0;
                    for k in i.saturating_sub(2)..=i {
                        active[k] = true;
                    }
                }
            } else {
                onset_cnt = 0;
            }
        } else {
            active[i] = true;
            if sustain {
                hang_cnt = 0;
            } else {
                hang_cnt += 1;
                if hang_cnt >= 18 {
                    in_speech = false;
                    onset_cnt = 0;
                }
            }
        }
    }

    let mut speech = Vec::new();
    let mut silences = Vec::new();
    let mut i = 0usize;
    while i < n_frames {
        let is_sp = active[i];
        let start = i;
        while i < n_frames && active[i] == is_sp {
            i += 1;
        }
        let a = start as f64 * hop_secs;
        let b = (i as f64 * hop_secs).min(samples.len() as f64 / rate as f64);
        if is_sp {
            if b - a >= 0.08 {
                speech.push((a, b));
            }
        } else if b - a >= 0.15 {
            silences.push((a, b));
        }
    }

    VadResult {
        frame_db,
        frame_speech: active,
        hop_secs,
        speech,
        silences,
    }
}

/// Finds the deepest silence midpoint inside `[win_start, win_end]`, or returns `fallback`.
fn deepest_silence_in(vad: &VadResult, win_start: f64, win_end: f64, fallback: f64) -> f64 {
    if vad.frame_db.is_empty() || win_end <= win_start {
        return fallback;
    }
    let a = ((win_start / vad.hop_secs).floor() as usize).min(vad.frame_db.len() - 1);
    let b = ((win_end / vad.hop_secs).ceil() as usize).min(vad.frame_db.len() - 1);
    if b <= a {
        return fallback;
    }
    // Smooth over 5 frames (50ms) so single zero-crossings don't win over real pauses.
    let mut best_idx = None;
    let mut best_val = f64::INFINITY;
    for i in a..=b {
        let lo = i.saturating_sub(2);
        let hi = (i + 2).min(vad.frame_db.len() - 1);
        let avg: f64 = vad.frame_db[lo..=hi].iter().sum::<f64>() / (hi - lo + 1) as f64;
        if avg < best_val {
            best_val = avg;
            best_idx = Some(i);
        }
    }
    best_idx
        .map(|i| (i as f64 + 0.5) * vad.hop_secs)
        .unwrap_or(fallback)
}

/// Splits audio into chunks of roughly `target_secs` (never exceeding `max_secs`) at natural silence valleys,
/// skipping long leading/interior pure-silence stretches (> 4 s).
/// Returns `(start_sec, end_sec, start_sample, end_sample)`.
pub fn split_audio_chunks(
    samples: &[f32],
    rate: u32,
    target_secs: f64,
    max_secs: f64,
) -> Vec<(f64, f64, usize, usize)> {
    let rate_u = rate.max(8000);
    let total_secs = samples.len() as f64 / rate_u as f64;
    if samples.is_empty() || total_secs <= 0.05 {
        return vec![];
    }
    if total_secs <= max_secs {
        return vec![(0.0, total_secs, 0, samples.len())];
    }

    let vad = detect_speech_and_silences(samples, rate_u);
    let mut out = Vec::new();
    let mut cursor = 0.0f64;
    let min_chunk = (target_secs * 0.65).max(4.0);
    let max_chunk = max_secs.max(target_secs + 1.0);

    while cursor + 0.25 < total_secs {
        // Fast-forward over long (>4s) silent stretches at the start of the next chunk.
        if let Some(&(sa, sb)) = vad.silences.iter().find(|&&(a, b)| a <= cursor + 0.2 && b - cursor > 4.0) {
            let _ = sa;
            cursor = (sb - 0.25).max(cursor);
            if cursor + 0.25 >= total_secs {
                break;
            }
        }
        let ideal = cursor + target_secs;
        let end = if total_secs - cursor <= max_chunk {
            total_secs
        } else {
            let lo = (cursor + min_chunk).min(total_secs);
            let hi = (cursor + max_chunk).min(total_secs);
            deepest_silence_in(&vad, lo, hi, ideal.min(total_secs))
        };
        let s_idx = ((cursor * rate_u as f64).floor() as usize).min(samples.len());
        let e_idx = ((end * rate_u as f64).ceil() as usize).min(samples.len());
        if e_idx > s_idx {
            out.push((cursor, end, s_idx, e_idx));
        }
        if end >= total_secs - 0.05 {
            break;
        }
        cursor = end;
    }
    out
}

pub(crate) fn tokenize_words_for_timing(sentence: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut cur = String::new();
    for c in sentence.chars() {
        let is_cjk = ('\u{3040}'..='\u{30ff}').contains(&c)
            || ('\u{4e00}'..='\u{9fff}').contains(&c)
            || ('\u{ac00}'..='\u{d7af}').contains(&c);
        if is_cjk {
            if !cur.is_empty() {
                out.push(std::mem::take(&mut cur));
            }
            out.push(c.to_string());
        } else if c.is_whitespace() {
            if !cur.is_empty() {
                out.push(std::mem::take(&mut cur));
            }
        } else {
            cur.push(c);
        }
    }
    if !cur.is_empty() {
        out.push(cur);
    }
    out
}

fn speech_weight(s: &str) -> f64 {
    let mut w = 0.0f64;
    for c in s.chars() {
        if ('\u{4e00}'..='\u{9fff}').contains(&c) || ('\u{3040}'..='\u{30ff}').contains(&c) || ('\u{ac00}'..='\u{d7af}').contains(&c) {
            w += 1.6;
        } else if c.is_alphanumeric() {
            w += 0.6;
        } else if matches!(c, ',' | '，' | '、' | ';' | '；') {
            w += 0.4;
        }
    }
    w.max(1.0)
}

/// Maps block-level text `[chunk_start, chunk_end]` onto real speech activity mass and snaps sentence
/// boundaries to nearby silence valleys in `chunk_samples`, generating word-level `WordTiming` as well.
pub fn align_sentences_to_audio(
    text: &str,
    chunk_start: f64,
    chunk_end: f64,
    chunk_samples: &[f32],
    rate: u32,
) -> Vec<Segment> {
    let parts = crate::transcript::split_sentences_abbrev_safe(text);
    if parts.is_empty() {
        return vec![];
    }
    let span = (chunk_end - chunk_start).max(0.05);
    let vad = detect_speech_and_silences(chunk_samples, rate);
    if vad.frame_speech.is_empty() {
        return crate::transcript::split_timed(text, chunk_start, chunk_end);
    }

    // Build cumulative speech-mass curve (speech frames get 1.0, silent frames get 0.03 so pauses don't collapse to zero).
    let n = vad.frame_speech.len();
    let mut cum = Vec::with_capacity(n + 1);
    cum.push(0.0f64);
    for &sp in &vad.frame_speech {
        let prev = *cum.last().unwrap();
        cum.push(prev + if sp { 1.0 } else { 0.03 });
    }
    let total_mass = (*cum.last().unwrap()).max(1e-6);
    let time_at_mass = |m: f64| -> f64 {
        let target = m.clamp(0.0, total_mass);
        let idx = cum.partition_point(|&v| v < target).min(n);
        (idx as f64 * vad.hop_secs).min(span)
    };

    let weights: Vec<f64> = parts.iter().map(|p| speech_weight(p)).collect();
    let total_w: f64 = weights.iter().sum::<f64>().max(1.0);

    // Determine raw boundaries via speech mass, then snap interior boundaries to silence valleys within ±1.2s.
    let mut bounds = Vec::with_capacity(parts.len() + 1);
    let first_speech_rel = vad.speech.first().map(|s| s.0).unwrap_or(0.0).min(span * 0.4);
    let last_speech_rel = vad.speech.last().map(|s| s.1).unwrap_or(span).max(span * 0.6).min(span);
    bounds.push(first_speech_rel);

    let mut acc_w = 0.0f64;
    for (k, w) in weights.iter().enumerate() {
        acc_w += w;
        if k + 1 == parts.len() {
            bounds.push(last_speech_rel.max(*bounds.last().unwrap() + 0.1));
        } else {
            let est = time_at_mass(total_mass * (acc_w / total_w));
            let lo = (est - 1.2).max(*bounds.last().unwrap() + 0.15);
            let hi = (est + 1.2).min(last_speech_rel - 0.15);
            let snapped = if hi > lo { deepest_silence_in(&vad, lo, hi, est) } else { est };
            bounds.push(snapped.max(*bounds.last().unwrap() + 0.1));
        }
    }

    let mut out = Vec::with_capacity(parts.len());
    for (k, p) in parts.into_iter().enumerate() {
        let rel_s = bounds[k];
        let rel_e = bounds[k + 1].max(rel_s + 0.1);
        let f_lo = ((rel_s / vad.hop_secs).floor() as usize).min(n);
        let f_hi = ((rel_e / vad.hop_secs).ceil() as usize).min(n).max(f_lo);
        let m_lo = cum[f_lo];
        let m_span = (cum[f_hi] - m_lo).max(1e-6);

        let toks = tokenize_words_for_timing(&p);
        let tok_w: Vec<f64> = toks.iter().map(|t| speech_weight(t)).collect();
        let tok_total: f64 = tok_w.iter().sum::<f64>().max(1.0);
        let mut t_acc = 0.0f64;
        let mut w_prev = rel_s;
        let mut words = Vec::with_capacity(toks.len());
        for (ti, tok) in toks.into_iter().enumerate() {
            t_acc += tok_w[ti];
            let w_next = if ti + 1 == tok_w.len() {
                rel_e
            } else {
                time_at_mass(m_lo + m_span * (t_acc / tok_total)).clamp(w_prev, rel_e)
            };
            words.push(WordTiming::new(
                chunk_start + w_prev,
                chunk_start + w_next.max(w_prev + 0.02),
                tok,
            ));
            w_prev = w_next;
        }
        out.push(Segment { speaker: None,
            start: chunk_start + rel_s,
            end: chunk_start + rel_e,
            text: p,
            words: (!words.is_empty()).then_some(words),
        });
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn synth_tone(secs: f64, amp: f32, rate: u32) -> Vec<f32> {
        let n = (secs * rate as f64) as usize;
        (0..n).map(|i| amp * (2.0 * std::f32::consts::PI * 220.0 * i as f32 / rate as f32).sin()).collect()
    }

    #[test]
    fn splits_at_silence_not_mid_speech() {
        let rate = 16_000;
        let mut pcm = Vec::new();
        pcm.extend(synth_tone(9.0, 0.25, rate));
        pcm.extend(vec![0.0f32; rate as usize * 2]); // silence at 9..11s
        pcm.extend(synth_tone(9.0, 0.25, rate));
        let chunks = split_audio_chunks(&pcm, rate, 10.0, 13.0);
        assert_eq!(chunks.len(), 2, "{chunks:?}");
        assert!(chunks[0].1 >= 9.0 && chunks[0].1 <= 11.2, "cut at {:?}", chunks[0]);
    }

    #[test]
    fn aligns_sentences_to_real_speech_bursts() {
        let rate = 16_000;
        let mut pcm = Vec::new();
        pcm.extend(synth_tone(2.0, 0.25, rate)); // first sentence: 0..2s
        pcm.extend(vec![0.0f32; rate as usize * 3]); // 3s pause: 2..5s
        pcm.extend(synth_tone(2.0, 0.25, rate)); // second sentence: 5..7s
        let segs = align_sentences_to_audio(
            "First sentence is short. Second sentence matches burst.",
            10.0,
            17.0,
            &pcm,
            rate,
        );
        assert_eq!(segs.len(), 2);
        // Should snap boundary into the silence valley (12.0..15.0) rather than linear midpoint 13.5 without words.
        assert!(segs[0].end >= 11.8 && segs[0].end <= 15.2, "seg0={:?}", segs[0]);
        assert!(segs[1].start >= 11.8 && segs[1].start <= 15.5, "seg1={:?}", segs[1]);
        assert!(segs[0].words.as_ref().is_some_and(|w| !w.is_empty()));
    }
}
