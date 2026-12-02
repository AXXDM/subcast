//! Lining subtitles up with the audio that actually plays. Podcast hosts re-cut episodes and swap the ads in them,
//! so the file someone transcribed (or our own earlier download) can differ from the one streaming now: the speech
//! is the same, shifted by whole blocks around the ad breaks. Subtitles remember the file they were made from
//! (`AudioRef`: size, length and acoustic fingerprint). When the playing file is a different one, a `TimeMap` says
//! which stretches the two share and where; the player converts between its own clock and subtitle time with it,
//! so the subtitles, translations and everything pointing into them keep their times.
use crate::{asr, net};
use anyhow::{anyhow, Result};
use base64::Engine;
use rusty_chromaprint::{Configuration, Fingerprinter};
use serde::{Deserialize, Serialize};
use std::path::Path;
use std::time::Duration;

/// chromaprint's default preset (2): one 32-bit item every 1366/11025 s, about 8 a second.
pub const FP_ALGO: &str = "chromaprint2";
pub const ITEM_SECS: f64 = 1366.0 / 11025.0;

/// The audio file an episode's subtitles were made from (blob "audio-ref").
#[derive(Serialize, Deserialize, Clone, Default, Debug)]
#[serde(rename_all = "camelCase")]
pub struct AudioRef {
    pub bytes: u64,
    #[serde(default)]
    pub etag: String,
    pub secs: f64,
    /// Its fingerprint (base64 of little-endian u32 items), once known here.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fp: Option<String>,
    /// The shared-library version the subtitles came from, whose fingerprint the server can send.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub shared_id: Option<String>,
    #[serde(default)]
    pub has_fp: bool,
}

/// A stretch both files share: subtitle time `ref_start..ref_end` plays from `play_start` in the playing file.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Piece {
    pub ref_start: f64,
    pub ref_end: f64,
    pub play_start: f64,
}

/// How subtitle time maps onto one playing file (blob "tmap"). Before the first piece and after the last, the
/// nearest piece's offset holds. Between pieces, whatever only one side has (an ad, a cut) is a gap.
#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct TimeMap {
    /// Size of the file this map is for.
    pub play_bytes: u64,
    /// same | fingerprint | probe | manual
    pub method: String,
    pub pieces: Vec<Piece>,
}

impl TimeMap {
    pub fn same(play_bytes: u64) -> Self { Self { play_bytes, method: "same".into(), pieces: vec![] } }

    /// Where subtitle time `t` plays in this map's file (src/lib/timemap.ts `toPlay` does the same for the player).
    pub fn to_play(&self, t: f64) -> f64 {
        let (Some(first), Some(last)) = (self.pieces.first(), self.pieces.last()) else { return t };
        if t < first.ref_start { return t + first.play_start - first.ref_start; }
        for (i, p) in self.pieces.iter().enumerate() {
            if t < p.ref_end { return p.play_start + (t - p.ref_start).max(0.0); }
            // Only in the subtitles' file (an old ad): carry on where the next shared stretch starts.
            if let Some(next) = self.pieces.get(i + 1) { if t < next.ref_start { return next.play_start; } }
        }
        t + last.play_start - last.ref_start
    }
}

pub fn encode_fp(items: &[u32]) -> String {
    let bytes: Vec<u8> = items.iter().flat_map(|x| x.to_le_bytes()).collect();
    base64::engine::general_purpose::STANDARD.encode(bytes)
}

pub fn decode_fp(b64: &str) -> Option<Vec<u32>> {
    let bytes = base64::engine::general_purpose::STANDARD.decode(b64).ok()?;
    (bytes.len() % 4 == 0).then(|| bytes.chunks_exact(4).map(|c| u32::from_le_bytes([c[0], c[1], c[2], c[3]])).collect())
}

/// The length (seconds) and fingerprint of an audio file, decoded at its own rate and mixed down to mono, so even a
/// three-hour episode never sits in memory.
pub fn fingerprint_file(path: &Path) -> Result<(f64, Vec<u32>)> {
    let config = Configuration::preset_test2();
    let mut printer = Fingerprinter::new(&config);
    let (mut rate, mut frames, mut failed) = (0u32, 0u64, false);
    let mut ints: Vec<i16> = Vec::new();
    asr::decode_mono(path, |r, samples| {
        if rate == 0 {
            rate = r;
            failed = printer.start(r, 1).is_err();
        }
        if failed || r != rate { return; }
        frames += samples.len() as u64;
        ints.clear();
        ints.extend(samples.iter().map(|x| (x.clamp(-1.0, 1.0) * 32767.0) as i16));
        printer.consume(&ints);
    })?;
    if rate == 0 || failed { return Err(anyhow!("无法计算音频指纹")); }
    printer.finish();
    Ok((frames as f64 / rate as f64, printer.fingerprint().to_vec()))
}

/// The fingerprint of a stretch of mono samples at `rate` Hz (a window cut from the playing file).
pub fn fingerprint_pcm(samples: &[f32], rate: u32) -> Result<Vec<u32>> {
    let config = Configuration::preset_test2();
    let mut printer = Fingerprinter::new(&config);
    printer.start(rate, 1).map_err(|_| anyhow!("无法计算音频指纹"))?;
    let ints: Vec<i16> = samples.iter().map(|x| (x.clamp(-1.0, 1.0) * 32767.0) as i16).collect();
    printer.consume(&ints);
    printer.finish();
    Ok(printer.fingerprint().to_vec())
}

/// Where a short window of the playing file (`window`, starting at `play_start` seconds) sits in the reference
/// fingerprint: the shared pieces, in the playing file's time. Empty when under ~8 s of it matches (music beds and
/// jingles repeat, so a short match proves nothing). A single piece already maps the whole file at its offset
/// (TimeMap holds the nearest offset before and after), which is the 2-second answer while the full file loads.
pub fn locate_window(reference: &[u32], window: &[u32], play_start: f64) -> Vec<Piece> {
    let Ok(pieces) = map_fingerprints(reference, window) else { return vec![] };
    let matched: f64 = pieces.iter().map(|p| p.ref_end - p.ref_start).sum();
    if matched < 8.0 { return vec![]; }
    pieces.into_iter().map(|p| Piece { play_start: p.play_start + play_start, ..p }).collect()
}

/// The pieces two fingerprints share, in order. Each offset at which many items agree is scanned for runs where
/// the two match bit for bit (mostly); runs shorter than a few seconds are dropped (jingles and music beds repeat),
/// then the longest chain that moves forward in both files is kept.
pub fn map_fingerprints(reference: &[u32], playing: &[u32]) -> Result<Vec<Piece>> {
    let segs = matching_runs(reference, playing);
    // Heaviest increasing chain (both offsets move forward, no overlap), O(n²) over a handful of runs.
    let n = segs.len();
    let mut best: Vec<usize> = segs.iter().map(|s| s.2).collect();
    let mut prev: Vec<Option<usize>> = vec![None; n];
    for i in 0..n {
        for j in 0..i {
            let (a, b) = (segs[j], segs[i]);
            if a.0 + a.2 <= b.0 + 8 && a.1 + a.2 <= b.1 + 8 && best[j] + b.2 > best[i] {
                best[i] = best[j] + b.2;
                prev[i] = Some(j);
            }
        }
    }
    let Some(mut at) = (0..n).max_by_key(|&i| best[i]) else { return Ok(vec![]) };
    let mut chain = vec![segs[at]];
    while let Some(p) = prev[at] { chain.push(segs[p]); at = p; }
    chain.reverse();
    let pieces = chain.iter().map(|&(r, p, len)| Piece {
        ref_start: r as f64 * ITEM_SECS,
        ref_end: (r + len) as f64 * ITEM_SECS,
        play_start: p as f64 * ITEM_SECS,
    }).collect();
    Ok(merge(pieces))
}

/// `(reference index, playing index, length)` of every run where the fingerprints match, sorted by reference index.
fn matching_runs(a: &[u32], b: &[u32]) -> Vec<(usize, usize, usize)> {
    const MIN_ITEMS: usize = 40; // about 5 s
    const WINDOW: usize = 16;
    const MAX_BITS: f64 = 10.0; // average differing bits (of 32) for "the same sound"
    if a.len() < MIN_ITEMS || b.len() < MIN_ITEMS { return vec![]; }
    // Votes for each offset (b index − a index), from items whose top 16 bits agree.
    let mut by_hash: std::collections::HashMap<u32, Vec<usize>> = std::collections::HashMap::new();
    for (i, x) in a.iter().enumerate() { by_hash.entry(x >> 16).or_default().push(i); }
    let shift = a.len();
    let mut votes = vec![0u32; a.len() + b.len()];
    for (j, y) in b.iter().enumerate() {
        if let Some(is) = by_hash.get(&(y >> 16)) {
            // A hash shared by a huge share of items (silence) says nothing about where things line up.
            if is.len() > 128 { continue; }
            for &i in is { votes[j + shift - i] += 1; }
        }
    }
    let mut peaks: Vec<(u32, usize)> = (0..votes.len())
        .filter(|&d| votes[d] >= 10 && (d == 0 || votes[d - 1] <= votes[d]) && (d + 1 == votes.len() || votes[d + 1] < votes[d]))
        .map(|d| (votes[d], d)).collect();
    peaks.sort_unstable_by(|x, y| y.cmp(x));
    peaks.truncate(24);
    let mut runs = Vec::new();
    for (_, d) in peaks {
        let off = d as isize - shift as isize; // b = a + off
        let a0 = (-off).max(0) as usize;
        let len = a.len().saturating_sub(a0).min((b.len() as isize - (a0 as isize + off)).max(0) as usize);
        if len < MIN_ITEMS { continue; }
        let bits: Vec<f64> = (0..len).map(|k| (a[a0 + k] ^ b[(a0 as isize + off) as usize + k]).count_ones() as f64).collect();
        // O(N) prefix-sum sliding average over WINDOW items marks where the two sound the same.
        let mut prefix = Vec::with_capacity(len + 1);
        prefix.push(0.0f64);
        for &bit in &bits { prefix.push(prefix.last().unwrap() + bit); }
        let mut good = vec![false; len];
        for k in 0..len {
            let lo = k.saturating_sub(WINDOW / 2);
            let hi = (lo + WINDOW).min(len);
            let sum = prefix[hi] - prefix[lo];
            good[k] = sum / (hi - lo) as f64 <= MAX_BITS;
        }
        let mut k = 0;
        while k < len {
            if !good[k] { k += 1; continue; }
            let s = k;
            while k < len && good[k] { k += 1; }
            if k - s >= MIN_ITEMS { runs.push((a0 + s, (a0 as isize + off) as usize + s, k - s)); }
        }
    }
    runs.sort();
    runs.dedup();
    runs
}

/// Joins neighbouring pieces with the same offset (a match the matcher split in two).
fn merge(pieces: Vec<Piece>) -> Vec<Piece> {
    let mut out: Vec<Piece> = Vec::new();
    for p in pieces {
        if let Some(last) = out.last_mut() {
            let same_offset = ((p.play_start - p.ref_start) - (last.play_start - last.ref_start)).abs() < 0.5;
            if same_offset && p.ref_start - last.ref_end < 30.0 { last.ref_end = last.ref_end.max(p.ref_end); continue; }
        }
        out.push(p);
    }
    out
}

/// Offsets closer than this are the same one: recognisers time words to within a couple of seconds, and ad breaks
/// move the speech by much more.
pub const ANCHOR_TOLERANCE: f64 = 4.0;

/// Pieces from matched points `(subtitle time, playing time)`: runs of points with the same offset become pieces,
/// and the change between two runs is placed halfway between their nearest points. A point that disagrees with
/// both neighbours while they agree with each other is a phrase said twice, not a cut, and is dropped.
pub fn map_anchors(anchors: &[(f64, f64)]) -> Vec<Piece> {
    let mut pts: Vec<(f64, f64)> = anchors.to_vec();
    pts.sort_by(|a, b| a.1.total_cmp(&b.1));
    let off = |p: (f64, f64)| p.1 - p.0;
    let close = |a: (f64, f64), b: (f64, f64)| (off(a) - off(b)).abs() < ANCHOR_TOLERANCE;
    let pts: Vec<(f64, f64)> = (0..pts.len()).filter(|&i| {
        let (prev, next) = (i.checked_sub(1).map(|j| pts[j]), pts.get(i + 1).copied());
        match (prev, next) {
            (Some(a), Some(b)) => close(pts[i], a) || close(pts[i], b) || !close(a, b),
            // At either end: alone against two that agree.
            (None, Some(b)) => close(pts[i], b) || pts.get(i + 2).is_none_or(|&c| !close(b, c)),
            (Some(a), None) => close(pts[i], a) || i < 2 || !close(a, pts[i - 2]),
            (None, None) => true,
        }
    }).map(|i| pts[i]).collect();
    let mut runs: Vec<Vec<(f64, f64)>> = Vec::new();
    for p in pts {
        match runs.last_mut() {
            Some(run) if (run.iter().map(|&q| off(q)).sum::<f64>() / run.len() as f64 - off(p)).abs() < ANCHOR_TOLERANCE => run.push(p),
            _ => runs.push(vec![p]),
        }
    }
    let offset = |run: &[(f64, f64)]| { let mut o: Vec<f64> = run.iter().map(|q| q.1 - q.0).collect(); o.sort_by(f64::total_cmp); o[o.len() / 2] };
    let mut out: Vec<Piece> = Vec::new();
    for (i, run) in runs.iter().enumerate() {
        let off = offset(run);
        let first_play = run[0].1;
        let last_play = run[run.len() - 1].1;
        let start_play = if i == 0 { first_play } else { (runs[i - 1][runs[i - 1].len() - 1].1 + first_play) / 2.0 };
        let end_play = if i + 1 == runs.len() { last_play } else { (last_play + runs[i + 1][0].1) / 2.0 };
        let mut ref_start = start_play - off;
        let mut play_start = start_play;
        if let Some(prev) = out.last() {
            // Subtitle time only moves forward: a later run that starts "earlier" leaves a gap in the playing file.
            if ref_start < prev.ref_end { ref_start = prev.ref_end; play_start = ref_start + off; }
        }
        out.push(Piece { ref_start, ref_end: (end_play - off).max(ref_start), play_start });
    }
    out
}

/// The size and ETag of the file an address serves (after redirects), without downloading it.
pub async fn remote_size(url: &str) -> Option<(u64, String)> {
    let client = net::client();
    let etag = |h: &reqwest::header::HeaderMap| h.get("etag").and_then(|v| v.to_str().ok()).unwrap_or("").to_string();
    if let Ok(r) = client.head(url).timeout(Duration::from_secs(15)).send().await {
        let len = r.headers().get("content-length").and_then(|v| v.to_str().ok()).and_then(|v| v.parse::<u64>().ok());
        if r.status().is_success() && len.is_some_and(|n| n > 0) { return Some((len.unwrap(), etag(r.headers()))); }
    }
    // Some hosts refuse HEAD: one byte of the file says its size in Content-Range.
    let r = client.get(url).header("Range", "bytes=0-0").timeout(Duration::from_secs(15)).send().await.ok()?;
    let total = r.headers().get("content-range").and_then(|v| v.to_str().ok()).and_then(|v| v.rsplit('/').next()).and_then(|v| v.parse::<u64>().ok());
    let tag = etag(r.headers());
    total.filter(|&n| n > 0).map(|n| (n, tag))
}

// ---- lining up by listening ------------------------------------------------------------------------------
// For subtitles that don't say which file they were made from (shared before 0.3.0, publishers' own): a few
// short stretches of the playing file are transcribed and found in the subtitles' text.

/// Seconds of audio per probe, each in its own 30 s slot (speech recognisers work in 30 s windows, so a probe
/// never straddles two of them).
pub const PROBE_SECS: f64 = 24.0;
pub const SLOT_SECS: f64 = 30.0;

/// Normalizes common CJK simplified/traditional variants and high-frequency homophone particles so ASR slips don't break n-grams.
fn normalize_cjk(c: char) -> char {
    match c {
        '這' => '这', '個' => '个', '們' => '们', '說' => '说', '會' => '会',
        '來' => '来', '時' => '时', '學' => '学', '為' => '为', '與' => '与',
        '體' => '体', '國' => '国', '問' => '问', '題' => '题', '經' => '经',
        '對' => '对', '開' => '开', '關' => '关', '點' => '点', '沒' => '没',
        '麼' => '么', '讓' => '让', '還' => '还', '進' => '进', '實' => '实',
        '得' | '地' => '的',
        '她' | '它' => '他',
        '哪' => '那',
        '再' => '在',
        '作' => '做',
        '象' => '像',
        '煜' => '玉',
        _ => c,
    }
}

/// Words (and normalized single CJK characters) of a text, lowercased, each with its share of the way through the text.
fn tokens(text: &str) -> Vec<(String, f64)> {
    let n = text.chars().count().max(1) as f64;
    let mut out = Vec::new();
    let mut cur = String::new();
    let mut at = 0usize;
    for (i, raw_c) in text.chars().enumerate() {
        let c = if ('\u{FF01}'..='\u{FF5E}').contains(&raw_c) {
            char::from_u32(raw_c as u32 - 0xFEE0).unwrap_or(raw_c)
        } else {
            raw_c
        };
        let cjk = ('\u{3040}'..='\u{30ff}').contains(&c) || ('\u{4e00}'..='\u{9fff}').contains(&c) || ('\u{ac00}'..='\u{d7af}').contains(&c);
        if c.is_alphanumeric() && !cjk {
            if cur.is_empty() { at = i; }
            cur.extend(c.to_lowercase());
            continue;
        }
        if !cur.is_empty() { out.push((std::mem::take(&mut cur), at as f64 / n)); }
        if cjk { out.push((normalize_cjk(c).to_string(), i as f64 / n)); }
    }
    if !cur.is_empty() { out.push((cur, at as f64 / n)); }
    out
}

/// Timed tokens of timed lines.
fn timed_tokens(lines: &[crate::model::Segment]) -> Vec<(String, f64)> {
    lines.iter().flat_map(|s| tokens(&s.text).into_iter().map(move |(w, f)| (w, s.start + f * (s.end - s.start).max(0.0)))).collect()
}

/// Fuzzy sliding-window fallback when n-grams fail (e.g., noisy transcripts with many filler/homophone differences).
fn fuzzy_window_anchor(reference: &[(String, f64)], ref_words: &[String], got: &[(String, f64)], got_words: &[String], start: f64, lo: f64) -> Option<(f64, f64)> {
    if got_words.len() < 6 || ref_words.len() < 6 { return None; }
    let mut got_freq: std::collections::HashMap<&str, usize> = std::collections::HashMap::new();
    for w in got_words { *got_freq.entry(w.as_str()).or_default() += 1; }
    let w = got_words.len().clamp(6, 48).min(ref_words.len());
    let stride = (w / 4).max(2);
    let total_got = got_words.len() as f64;
    let mut scored: Vec<(f64, usize)> = Vec::new();
    let mut seen: std::collections::HashMap<&str, usize> = std::collections::HashMap::with_capacity(w);
    for i in (0..=ref_words.len().saturating_sub(w)).step_by(stride) {
        seen.clear();
        let win = &ref_words[i..i + w];
        let mut overlap = 0usize;
        for token in win {
            if let Some(&cap) = got_freq.get(token.as_str()) {
                let c = seen.entry(token.as_str()).or_default();
                if *c < cap { *c += 1; overlap += 1; }
            }
        }
        let dice = (2.0 * overlap as f64) / (win.len() as f64 + total_got);
        scored.push((dice, i));
    }
    scored.sort_by(|a, b| b.0.total_cmp(&a.0));
    let (best_dice, best_idx) = *scored.first()?;
    if best_dice < 0.42 { return None; }
    let second_dice = scored.iter().skip(1).find(|&&(_, idx)| idx.abs_diff(best_idx) >= w).map(|x| x.0).unwrap_or(0.0);
    if best_dice - second_dice < 0.08 { return None; }
    let play = start + (got[0].1 - lo);
    Some((reference[best_idx].1, play))
}

/// Matched points `(subtitle time, playing time)`, one per probe that could be placed: uses normalized multi-scale
/// 4-gram / 3-gram / skip-1 bigram RANSAC consensus voting with a fuzzy sliding-window rescue pass.
pub fn probe_anchors(subtitles: &[crate::model::Segment], heard: &[crate::model::Segment], starts: &[f64]) -> Vec<(f64, f64)> {
    let reference = timed_tokens(subtitles);
    let words: Vec<String> = reference.iter().map(|(w, _)| w.clone()).collect();
    let mut idx4: std::collections::HashMap<&[String], Vec<usize>> = std::collections::HashMap::new();
    let mut idx3: std::collections::HashMap<&[String], Vec<usize>> = std::collections::HashMap::new();
    let mut idx_skip: std::collections::HashMap<(&str, &str), Vec<usize>> = std::collections::HashMap::new();
    for i in 0..words.len().saturating_sub(3) { idx4.entry(&words[i..i + 4]).or_default().push(i); }
    for i in 0..words.len().saturating_sub(2) {
        idx3.entry(&words[i..i + 3]).or_default().push(i);
        idx_skip.entry((words[i].as_str(), words[i + 2].as_str())).or_default().push(i);
    }
    let mut out = Vec::new();
    for (slot, &start) in starts.iter().enumerate() {
        let lo = slot as f64 * SLOT_SECS;
        let lines: Vec<crate::model::Segment> = heard.iter().filter(|s| s.start >= lo && s.start < lo + SLOT_SECS).cloned().collect();
        let got = timed_tokens(&lines);
        let got_words: Vec<String> = got.iter().map(|(w, _)| w.clone()).collect();
        let mut pairs: Vec<(f64, f64, f64)> = Vec::new();
        for j in 0..got_words.len().saturating_sub(3) {
            if let Some(hits) = idx4.get(&got_words[j..j + 4]) {
                if hits.len() <= 5 {
                    let play = start + (got[j].1 - lo);
                    for &h in hits { pairs.push((reference[h].1, play, 3.0)); }
                }
            }
        }
        for j in 0..got_words.len().saturating_sub(2) {
            let play = start + (got[j].1 - lo);
            if let Some(hits) = idx3.get(&got_words[j..j + 3]) {
                if hits.len() <= 8 {
                    for &h in hits { pairs.push((reference[h].1, play, 1.5)); }
                }
            }
            if let Some(hits) = idx_skip.get(&(got_words[j].as_str(), got_words[j + 2].as_str())) {
                if hits.len() <= 8 {
                    for &h in hits { pairs.push((reference[h].1, play, 1.0)); }
                }
            }
        }
        // Weighted RANSAC consensus kernel (±2.0 s).
        let mut best_off = 0.0f64;
        let mut best_w = 0.0f64;
        for &(r, p, _) in &pairs {
            let cand = p - r;
            let w: f64 = pairs.iter().filter(|&&(r2, p2, _)| ((p2 - r2) - cand).abs() <= 2.0).map(|x| x.2).sum();
            if w > best_w { best_w = w; best_off = cand; }
        }
        let mut near: Vec<(f64, f64)> = pairs.into_iter().filter(|&(r, p, _)| (p - r - best_off).abs() <= 2.0).map(|(r, p, _)| (r, p)).collect();
        if best_w >= 4.5 && near.len() >= 3 {
            near.sort_by(|a, b| (a.1 - a.0).total_cmp(&(b.1 - b.0)));
            out.push(near[near.len() / 2]);
        } else if let Some(fuzzy) = fuzzy_window_anchor(&reference, &words, &got, &got_words, start, lo) {
            out.push(fuzzy);
        }
    }
    out
}

/// Playhead-first probe positions (at most two 24 s slots) for immediate sync in ~2–3 seconds.
pub fn quick_probe_starts(secs: f64, playhead: Option<f64>) -> Vec<f64> {
    if secs <= PROBE_SECS + 1.0 { return if secs >= 8.0 { vec![0.0] } else { vec![] }; }
    let max_start = (secs - PROBE_SECS).max(0.0);
    let raw = match playhead {
        Some(t) if t > 25.0 => {
            if t + PROBE_SECS + 10.0 <= secs { vec![(t - 10.0).max(0.0), (t + 45.0).min(max_start)] }
            else { vec![(t - 55.0).max(0.0), (t - 10.0).clamp(0.0, max_start)] }
        }
        _ => vec![15.0_f64.min(secs / 5.0).min(max_start), 85.0_f64.min(max_start)],
    };
    let mut out: Vec<f64> = Vec::new();
    for s in raw {
        let clamped = s.clamp(0.0, max_start);
        if out.iter().all(|&x| (x - clamped).abs() >= PROBE_SECS) { out.push(clamped); }
    }
    out
}

/// P2: Millisecond-level VAD speech-envelope cross-correlation around a coarse probe anchor `(ref_t, play_t)`.
/// Computes frame-wise log-RMS speech activity on `pcm_16k` (20 ms frames) vs. subtitle intervals and refines
/// the offset up to ±2.5 s when a sharp Pearson NCC peak passes confidence checks.
pub fn refine_anchor_vad(subtitles: &[crate::model::Segment], pcm_16k: &[f32], play_start: f64, anchor: (f64, f64)) -> (f64, f64) {
    const FRAME: usize = 320; // 20 ms at 16 kHz -> 50 fps
    const FPS: f64 = 50.0;
    const MAX_LAG: isize = 125; // ±2.5 s search window
    const PEAK_SEP: isize = 18; // ignore secondary lobes within ±0.36 s
    let n_frames = pcm_16k.len() / FRAME;
    if n_frames < 300 || subtitles.is_empty() { return anchor; }

    let log_rms: Vec<f64> = (0..n_frames).map(|k| {
        let slice = &pcm_16k[k * FRAME..(k + 1) * FRAME];
        let sq: f64 = slice.iter().map(|&x| (x as f64) * (x as f64)).sum();
        (sq / FRAME as f64).sqrt().max(1e-6).ln()
    }).collect();
    let mut sorted = log_rms.clone();
    sorted.sort_by(f64::total_cmp);
    let p15 = sorted[(n_frames * 15) / 100];
    let p85 = sorted[(n_frames * 85) / 100];
    let span = p85 - p15;
    if span < 0.6 { return anchor; }
    let th = p15 + 0.30 * span;
    let raw_a: Vec<f64> = log_rms.iter().map(|&e| ((e - th) / (0.25 * span)).clamp(0.0, 1.0)).collect();
    let audio_env: Vec<f64> = (0..n_frames).map(|k| {
        let l = if k > 0 { raw_a[k - 1] } else { raw_a[k] };
        let r = if k + 1 < n_frames { raw_a[k + 1] } else { raw_a[k] };
        0.25 * l + 0.5 * raw_a[k] + 0.25 * r
    }).collect();
    let audio_ratio = audio_env.iter().sum::<f64>() / n_frames as f64;
    if !(0.12..=0.92).contains(&audio_ratio) { return anchor; }

    let off0 = anchor.1 - anchor.0;
    let ref_win_start = play_start - off0;
    let pad = MAX_LAG as usize;
    let total_sub = n_frames + 2 * pad;
    let mut raw_s = vec![0.0f64; total_sub];
    for seg in subtitles {
        if let Some(words) = &seg.words {
            if !words.is_empty() {
                for w in words {
                    let s_idx = ((w.s - ref_win_start) * FPS + pad as f64).floor() as isize;
                    let e_idx = ((w.e - ref_win_start) * FPS + pad as f64).ceil() as isize;
                    if e_idx < 0 || s_idx >= total_sub as isize { continue; }
                    let lo = s_idx.max(0) as usize;
                    let hi = e_idx.min(total_sub as isize - 1) as usize;
                    for v in &mut raw_s[lo..=hi] { *v = 1.0; }
                }
                continue;
            }
        }
        // Leave a small 0.2s boundary dip between contiguous segments so back-to-back cues keep modulation.
        let seg_s = if seg.end - seg.start > 1.2 { seg.start + 0.1 } else { seg.start };
        let seg_e = if seg.end - seg.start > 1.2 { seg.end - 0.1 } else { seg.end };
        let s_idx = ((seg_s - ref_win_start) * FPS + pad as f64).floor() as isize;
        let e_idx = ((seg_e - ref_win_start) * FPS + pad as f64).ceil() as isize;
        if e_idx < 0 || s_idx >= total_sub as isize { continue; }
        let lo = s_idx.max(0) as usize;
        let hi = e_idx.min(total_sub as isize - 1) as usize;
        for v in &mut raw_s[lo..=hi] { *v = 1.0; }
    }
    let sub_env: Vec<f64> = (0..total_sub).map(|k| {
        let l = if k > 0 { raw_s[k - 1] } else { raw_s[k] };
        let r = if k + 1 < total_sub { raw_s[k + 1] } else { raw_s[k] };
        0.25 * l + 0.5 * raw_s[k] + 0.25 * r
    }).collect();
    let sub_ratio = sub_env[pad..pad + n_frames].iter().sum::<f64>() / n_frames as f64;
    if !(0.10..=0.97).contains(&sub_ratio) { return anchor; }

    let mean_a = audio_ratio;
    let var_a: f64 = audio_env.iter().map(|&a| (a - mean_a) * (a - mean_a)).sum();
    if var_a < 1e-6 { return anchor; }

    let mut scores = Vec::with_capacity((2 * MAX_LAG + 1) as usize);
    for lag in -MAX_LAG..=MAX_LAG {
        // Sub index corresponding to audio frame k under delta = lag / FPS: (k + pad - lag).
        let s0 = (pad as isize - lag) as usize;
        let sub_slice = &sub_env[s0..s0 + n_frames];
        let mean_s = sub_slice.iter().sum::<f64>() / n_frames as f64;
        let mut cov = 0.0f64;
        let mut var_s = 0.0f64;
        for (&a, &s) in audio_env.iter().zip(sub_slice.iter()) {
            let da = a - mean_a;
            let ds = s - mean_s;
            cov += da * ds;
            var_s += ds * ds;
        }
        let r = if var_s > 1e-6 { cov / (var_a * var_s).sqrt() } else { 0.0 };
        scores.push((lag, r));
    }
    let Some(&(best_lag, best_r)) = scores.iter().max_by(|a, b| a.1.total_cmp(&b.1)) else { return anchor; };
    let r_zero = scores.iter().find(|&&(l, _)| l == 0).map(|x| x.1).unwrap_or(0.0);
    let second_r = scores.iter().filter(|&&(l, _)| (l - best_lag).abs() > PEAK_SEP).map(|x| x.1).fold(f64::NEG_INFINITY, f64::max);
    if best_r < 0.30 || (best_r - second_r) < 0.04 || best_r < r_zero + 0.015 {
        return anchor;
    }
    // Parabolic sub-frame interpolation (±5–10 ms precision).
    let mut sub_lag = best_lag as f64;
    if let (Some(&(_, yl)), Some(&(_, yc)), Some(&(_, yr))) = (
        scores.iter().find(|&&(l, _)| l == best_lag - 1),
        scores.iter().find(|&&(l, _)| l == best_lag),
        scores.iter().find(|&&(l, _)| l == best_lag + 1),
    ) {
        let denom = yl - 2.0 * yc + yr;
        if denom.abs() > 1e-6 {
            sub_lag += (0.5 * (yl - yr) / denom).clamp(-0.5, 0.5);
        }
    }
    (anchor.0, anchor.1 + sub_lag / FPS)
}

/// Where to listen first: every `step` seconds through a file of `secs`.
pub fn probe_starts(secs: f64, step: f64) -> Vec<f64> {
    let mut v = Vec::new();
    let mut t = 15.0_f64.min(secs / 4.0);
    while t + PROBE_SECS <= secs { v.push(t); t += step; }
    v
}

/// Where to listen again: between neighbouring probes that disagree, so the change lands within a few seconds.
pub fn refine_starts(anchors: &[(f64, f64)]) -> Vec<f64> {
    let mut pts = anchors.to_vec();
    pts.sort_by(|a, b| a.1.total_cmp(&b.1));
    let mut v = Vec::new();
    for w in pts.windows(2) {
        let (a, b) = (w[0], w[1]);
        if ((b.1 - b.0) - (a.1 - a.0)).abs() < ANCHOR_TOLERANCE || b.1 - a.1 < PROBE_SECS * 1.5 { continue; }
        let n = (((b.1 - a.1) / PROBE_SECS).floor() as usize).clamp(1, 4);
        for k in 1..=n { v.push(a.1 + (b.1 - a.1) * k as f64 / (n + 1) as f64 - PROBE_SECS / 2.0); }
    }
    v
}

#[cfg(test)]
mod tests {
    use super::*;

    fn noise(n: usize, seed: u32) -> Vec<u32> {
        let mut x = seed.wrapping_mul(2654435761).wrapping_add(1);
        (0..n).map(|_| { x ^= x << 13; x ^= x >> 17; x ^= x << 5; x }).collect()
    }

    #[test]
    fn fingerprints_find_an_inserted_ad() {
        // Subtitles' file: 3000 items of speech. Playing file: a 400-item ad replaces nothing, inserted at 1000.
        let speech = noise(3000, 7);
        let ad = noise(400, 99);
        let playing: Vec<u32> = [&speech[..1000], &ad[..], &speech[1000..]].concat();
        let pieces = map_fingerprints(&speech, &playing).unwrap();
        assert_eq!(pieces.len(), 2, "{pieces:?}");
        let (a, b) = (&pieces[0], &pieces[1]);
        assert!(a.ref_start < 1.0 && (a.play_start - a.ref_start).abs() < 0.2, "{a:?}");
        assert!((b.ref_start - 1000.0 * ITEM_SECS).abs() < 2.0, "{b:?}");
        assert!(((b.play_start - b.ref_start) - 400.0 * ITEM_SECS).abs() < 0.2, "{b:?}");
    }

    #[test]
    fn fingerprints_find_a_replaced_ad() {
        // An old 300-item ad at 1200 becomes a 500-item one; the episode opens with a new 100-item spot.
        let a = noise(1200, 1);
        let old_ad = noise(300, 2);
        let b = noise(1500, 3);
        let reference: Vec<u32> = [&a[..], &old_ad[..], &b[..]].concat();
        let playing: Vec<u32> = [&noise(100, 4)[..], &a[..], &noise(500, 5)[..], &b[..]].concat();
        let pieces = map_fingerprints(&reference, &playing).unwrap();
        assert_eq!(pieces.len(), 2, "{pieces:?}");
        assert!(((pieces[0].play_start - pieces[0].ref_start) - 100.0 * ITEM_SECS).abs() < 0.2);
        assert!(((pieces[1].play_start - pieces[1].ref_start) - 300.0 * ITEM_SECS).abs() < 0.2);
        assert!(pieces[1].ref_start >= 1490.0 * ITEM_SECS, "the old ad is a gap in the subtitles: {pieces:?}");
    }

    #[test]
    fn identical_files_are_one_piece() {
        let f = noise(2000, 11);
        let pieces = map_fingerprints(&f, &f).unwrap();
        assert_eq!(pieces.len(), 1);
        assert_eq!(pieces[0].play_start, pieces[0].ref_start);
    }

    #[test]
    fn anchors_make_pieces() {
        // Offset 0 until ~830 s, then +16.5 s (a longer mid-roll), as in a real re-cut episode.
        let pts = [(100.0, 100.0), (300.0, 300.2), (800.0, 800.0), (950.0, 966.5), (1500.0, 1516.4)];
        let pieces = map_anchors(&pts);
        assert_eq!(pieces.len(), 2, "{pieces:?}");
        assert!((pieces[1].play_start - pieces[1].ref_start - 16.5).abs() < 0.2);
        assert!(pieces[1].ref_start >= pieces[0].ref_end);
        // The other way round: the playing file lost 20 s.
        let pieces = map_anchors(&[(100.0, 100.0), (500.0, 500.0), (700.0, 680.0), (900.0, 880.0)]);
        assert_eq!(pieces.len(), 2);
        assert!((pieces[1].ref_start - pieces[0].ref_end - 20.0).abs() < 0.5, "{pieces:?}");
    }

    #[test]
    fn maps_subtitle_time_to_the_playing_file() {
        let m = TimeMap { play_bytes: 1, method: "fingerprint".into(), pieces: vec![
            Piece { ref_start: 10.0, ref_end: 100.0, play_start: 10.0 },
            Piece { ref_start: 130.0, ref_end: 300.0, play_start: 150.0 },
        ] };
        assert_eq!(m.to_play(5.0), 5.0);
        assert_eq!(m.to_play(50.0), 50.0);
        assert_eq!(m.to_play(110.0), 150.0, "a stretch only the subtitles have jumps to what comes next");
        assert_eq!(m.to_play(200.0), 220.0);
        assert_eq!(m.to_play(400.0), 420.0);
        assert_eq!(TimeMap::same(1).to_play(42.0), 42.0);
    }

    #[test]
    fn probes_find_their_place() {
        use crate::model::Segment;
        let text = "the quick brown fox jumps over the lazy dog while the band plays a slow tune for everyone in the hall tonight";
        let words: Vec<&str> = text.split(' ').collect();
        // Subtitles: one line per 4 words, 2 s each.
        let subs: Vec<Segment> = words.chunks(4).enumerate().map(|(i, c)| Segment { speaker: None, start: i as f64 * 2.0, end: i as f64 * 2.0 + 2.0, text: c.join(" "), words: None }).collect();
        // Heard: the same speech 30 s later in the playing file (probe at 30 s), as one line in slot 0.
        let heard = vec![Segment { speaker: None, start: 0.0, end: subs.last().unwrap().end, text: text.to_string(), words: None }];
        let a = probe_anchors(&subs, &heard, &[30.0]);
        assert_eq!(a.len(), 1);
        assert!(((a[0].1 - a[0].0) - 30.0).abs() < 1.0, "{a:?}");
        assert!(refine_starts(&[(100.0, 100.0), (190.0, 206.0)]).len() >= 1);
        assert!(refine_starts(&[(100.0, 100.0), (190.0, 192.5)]).is_empty(), "timing jitter is not a cut");
        // A phrase said twice lands far away once; it is not a cut.
        let p = map_anchors(&[(100.0, 100.0), (200.0, 201.5), (300.0, -74.0 + 374.0 + 300.0), (400.0, 399.0), (500.0, 516.5), (600.0, 617.0)]);
        assert_eq!(p.len(), 2, "{p:?}");
        assert_eq!(tokens("Hello, 世界!")[1].0, "世");
    }

    #[test]
    fn fp_round_trip() {
        let f = noise(10, 3);
        assert_eq!(decode_fp(&encode_fp(&f)).unwrap(), f);
    }

    #[test]
    fn probe_anchors_survives_cjk_homophones_and_fillers() {
        use crate::model::Segment;
        let subs = vec![
            Segment { speaker: None, start: 10.0, end: 12.0, text: "大家好我是小俊".into(), words: None },
            Segment { speaker: None, start: 12.0, end: 18.0, text: "今天来到芝加哥采访刚刚获得菲尔兹奖的数学家邓煜".into(), words: None },
            Segment { speaker: None, start: 18.0, end: 24.0, text: "他们开始问他会是最后一批纯人类的得主吗我觉得恐怕是的".into(), words: None },
        ];
        // Heard starts right before "今天" at slot offset ~2.0 s inside probe starting at 24.0 s -> true offset ~14.0 s.
        let heard = vec![
            Segment { speaker: None, start: 1.6, end: 8.6, text: "那个今天来到芝加哥采访刚刚获得菲尔兹奖得数学家邓玉她会是最后一批".into(), words: None },
        ];
        let a = probe_anchors(&subs, &heard, &[24.0]);
        assert_eq!(a.len(), 1, "{a:?}");
        assert!(((a[0].1 - a[0].0) - 14.0).abs() < 1.5, "got offset {}", a[0].1 - a[0].0);
    }

    #[test]
    fn probe_anchors_fuzzy_rescues_noisy_probe() {
        use crate::model::Segment;
        let subs = vec![
            Segment { speaker: None, start: 100.0, end: 106.0, text: "welcome back everyone to another episode covering distributed systems consensus".into(), words: None },
            Segment { speaker: None, start: 106.0, end: 114.0, text: "today our guest explains paxos raft replication latency budgets and storage".into(), words: None },
            Segment { speaker: None, start: 200.0, end: 210.0, text: "completely different topic about gardening tomatoes in early spring weather".into(), words: None },
        ];
        // Every 3rd word slightly altered so 3-grams & 4-grams fail, yet vocabulary overlap clearly matches [100..114].
        let heard = vec![
            Segment { speaker: None, start: 1.0, end: 9.0, text: "guests explain raft paxos replication latency budget storage distributed system consensus".into(), words: None },
        ];
        let a = probe_anchors(&subs, &heard, &[120.0]);
        assert_eq!(a.len(), 1, "{a:?}");
        assert!(((a[0].1 - a[0].0) - 20.0).abs() < 12.0, "fuzzy anchor landed at {}", a[0].0);
    }

    #[test]
    fn vad_refines_coarse_offset_to_sub_100ms() {
        use crate::model::Segment;
        // 22 s window at ref 100..122 with distinct asymmetric speech bursts separated by pauses.
        let bursts = [
            (101.20, 102.60),
            (103.50, 106.80),
            (108.10, 109.40),
            (111.00, 114.70),
            (116.20, 118.90),
        ];
        let subs: Vec<Segment> = bursts.iter().enumerate().map(|(i, &(s, e))| Segment { speaker: None,
            start: s, end: e, text: format!("burst {i}"), words: None,
        }).collect();
        // Playing audio starts at play_start = 112.0 with true offset = +12.34 s (so play = ref + 12.34).
        let true_off = 12.34;
        let play_start = 112.0;
        let n_samples = 22 * 16000;
        let mut pcm = vec![0.0f32; n_samples];
        for (i, sample) in pcm.iter_mut().enumerate() {
            let play_t = play_start + i as f64 / 16000.0;
            let ref_t = play_t - true_off;
            let active = bursts.iter().any(|&(s, e)| ref_t >= s && ref_t <= e);
            let tone = (2.0 * std::f64::consts::PI * 320.0 * (i as f64 / 16000.0)).sin() as f32;
            *sample = if active { 0.35 * tone } else { 0.002 * tone };
        }
        // Coarse anchors shifted +1.34 s and -0.86 s from true offset: VAD should snap both within < 60 ms.
        for coarse_err in [-1.34, 0.86] {
            let coarse = (105.0, 105.0 + true_off + coarse_err);
            let refined = refine_anchor_vad(&subs, &pcm, play_start, coarse);
            let err = ((refined.1 - refined.0) - true_off).abs();
            assert!(err < 0.06, "expected < 60ms, got {err:.4}s (refined off={:.4})", refined.1 - refined.0);
        }
        // Flat constant noise must never perturb a valid anchor.
        let flat = vec![0.05f32; n_samples];
        let unchanged = refine_anchor_vad(&subs, &flat, play_start, (105.0, 117.34));
        assert_eq!(unchanged, (105.0, 117.34));
    }
}

/// Real audio: `SUBCAST_ALIGN_A` is an episode, `SUBCAST_ALIGN_B` the same episode re-cut (an ad inserted at 600 s,
/// 20 s removed at 1200 s, re-encoded), e.g. made with ffmpeg from A.
#[cfg(test)]
mod real {
    use super::*;

    #[test]
    #[ignore]
    fn real_recut_episode() {
        let (Ok(a), Ok(b)) = (std::env::var("SUBCAST_ALIGN_A"), std::env::var("SUBCAST_ALIGN_B")) else { return };
        let t = std::time::Instant::now();
        let (sa, fa) = fingerprint_file(Path::new(&a)).unwrap();
        let (sb, fb) = fingerprint_file(Path::new(&b)).unwrap();
        eprintln!("fingerprints: {:.0}s / {:.0}s, {} / {} items, {:?}", sa, sb, fa.len(), fb.len(), t.elapsed());
        let t = std::time::Instant::now();
        let pieces = map_fingerprints(&fa, &fb).unwrap();
        eprintln!("matched in {:?}", t.elapsed());
        for p in &pieces { eprintln!("  ref {:7.1}–{:7.1}  offset {:+.2}", p.ref_start, p.ref_end, p.play_start - p.ref_start); }
        let off_at = |r: f64| pieces.iter().find(|p| p.ref_start <= r && r < p.ref_end).map(|p| p.play_start - p.ref_start);
        assert!(off_at(300.0).is_some_and(|o| o.abs() < 0.3));
        assert!(off_at(900.0).is_some_and(|o| (o - 37.3).abs() < 0.3));
        assert!(off_at(1500.0).is_some_and(|o| (o - 17.3).abs() < 0.3));
    }
}

/// Real audio, by listening: `SUBCAST_PROBE_AUDIO` (the playing file), `SUBCAST_PROBE_SUBS` (the subtitles' segments
/// as JSON, made from another cut), `SUBCAST_PROBE_BIN` and `SUBCAST_PROBE_MODEL` (CrispASR and a Qwen3-ASR model).
#[cfg(test)]
mod real_probe {
    use super::*;
    use crate::model::Segment;

    #[tokio::test]
    #[ignore]
    async fn real_probe_alignment() {
        let var = |k: &str| std::env::var(k).ok();
        let (Some(audio), Some(subs), Some(bin), Some(model)) = (var("SUBCAST_PROBE_AUDIO"), var("SUBCAST_PROBE_SUBS"), var("SUBCAST_PROBE_BIN"), var("SUBCAST_PROBE_MODEL")) else { return };
        let subs: Vec<Segment> = serde_json::from_str(&std::fs::read_to_string(subs).unwrap()).unwrap();
        let path = std::path::PathBuf::from(&audio);
        let (secs, _) = fingerprint_file(&path).unwrap();
        let work = std::env::temp_dir().join(format!("subcast-probe-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&work).unwrap();
        let t0 = std::time::Instant::now();
        let mut anchors = Vec::new();
        let mut starts = probe_starts(secs, 90.0);
        for round in 0..2 {
            if starts.is_empty() { break; }
            let slot = (SLOT_SECS * 16000.0) as usize;
            let mut all = Vec::new();
            for &s in &starts {
                let mut v = crate::clip::cut(Box::new(std::fs::File::open(&path).unwrap()), Some("mp3"), s, s + PROBE_SECS).unwrap_or_default();
                v.resize(slot, 0.0);
                all.extend(v);
            }
            let wav = work.join(format!("p{round}.wav"));
            crate::asr::write_wav(&wav, &all).unwrap();
            let heard = crate::asr::run_crispasr(Path::new(&bin), Path::new(&model), &wav, "en", &Default::default(), Default::default(), |_| {}).await.unwrap();
            let got = probe_anchors(&subs, &heard, &starts);
            eprintln!("round {round}: {} probes, {} placed, {:?}", starts.len(), got.len(), t0.elapsed());
            for (r, p) in &got { eprintln!("  play {p:7.1}  subs {r:7.1}  offset {:+.2}", p - r); }
            anchors.extend(got);
            starts = refine_starts(&anchors);
        }
        let pieces = map_anchors(&anchors);
        for p in &pieces { eprintln!("  ref {:7.1}–{:7.1}  offset {:+.2}", p.ref_start, p.ref_end, p.play_start - p.ref_start); }
        let _ = std::fs::remove_dir_all(&work);
        let off = |r: f64| pieces.iter().rev().find(|p| p.ref_start <= r).map(|p| p.play_start - p.ref_start).unwrap();
        assert!(off(400.0).abs() < 2.0);
        assert!((off(1300.0) - 16.5).abs() < 2.0);
    }
}


#[cfg(test)]
mod window_tests {
    use super::*;

    /// A deterministic, non-repeating "voice": a few tones whose mix changes every 0.3 s.
    fn speechy(secs: f64, seed: u32, rate: u32) -> Vec<f32> {
        let n = (secs * rate as f64) as usize;
        let mut out = Vec::with_capacity(n);
        let mut x = seed.wrapping_mul(2654435761);
        let mut f = [220.0f32, 330.0, 550.0];
        let step = (0.3 * rate as f64) as usize;
        for i in 0..n {
            if i % step == 0 {
                for k in 0..3 { x ^= x << 13; x ^= x >> 17; x ^= x << 5; f[k] = 150.0 + (x % 1800) as f32; }
            }
            let t = i as f32 / rate as f32;
            out.push(0.25 * ((f[0] * t * 6.2832).sin() + (f[1] * t * 6.2832).sin() * 0.6 + (f[2] * t * 6.2832).sin() * 0.3));
        }
        out
    }

    #[test]
    fn a_window_finds_its_offset_after_an_inserted_ad() {
        let rate = 16_000;
        let body = speechy(240.0, 7, rate);
        let reference = fingerprint_pcm(&body, rate).unwrap();
        // The playing file: a 45 s ad, then the same body.
        let mut playing = speechy(45.0, 99, rate);
        playing.extend_from_slice(&body);
        // A 30 s window at 120..150 s of the playing file (75..105 s of the body).
        let (a, b) = (120 * rate as usize, 150 * rate as usize);
        let window = fingerprint_pcm(&playing[a..b], rate).unwrap();
        let pieces = locate_window(&reference, &window, 120.0);
        assert!(!pieces.is_empty(), "no match");
        let off = pieces[0].play_start - pieces[0].ref_start;
        assert!((off - 45.0).abs() < 0.5, "offset {off}");
        let map = TimeMap { play_bytes: 0, method: "window".into(), pieces };
        assert!((map.to_play(10.0) - 55.0).abs() < 0.5);
        // A window of something the reference never had matches nothing.
        let ad = fingerprint_pcm(&playing[..30 * rate as usize], rate).unwrap();
        assert!(locate_window(&reference, &ad, 0.0).is_empty());
    }
}
