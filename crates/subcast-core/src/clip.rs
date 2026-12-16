//! One sentence of an episode in the speaker's own voice, kept as a small local file for the word book.
//! HTTP range requests fetch the bytes around the sentence. Sources that ignore ranges are downloaded once
//! into the audio cache, so their sentences can be cut locally too.
use std::collections::HashMap;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::{Arc, atomic::AtomicBool};

use anyhow::{anyhow, bail, Context, Result};
use sha1::{Digest, Sha1};
use symphonia::core::{audio::SampleBuffer, codecs::{DecoderOptions, CODEC_TYPE_NULL}, errors::Error, formats::{FormatOptions, SeekMode, SeekTo}, io::{MediaSource, MediaSourceStream}, meta::MetadataOptions, probe::Hint, units::Time};

use crate::asr::Resampler;

/// Lead-in and tail around the sentence, so the first and last words aren't clipped.
const BEFORE: f64 = 0.25;
const AFTER: f64 = 0.35;
/// Sentences are short; anything longer is a bad timestamp, not a sentence.
const MAX_LEN: f64 = 40.0;
const RATE: u32 = 16000;
const CHUNK: u64 = 96 * 1024;
/** Bytes fetched over the network for clips since launch (tests read it). */
pub static FETCHED: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

pub fn dir(data: &Path) -> PathBuf { data.join("clips") }

/// Where the clip for `[start, end]` of an episode lives (whether or not it has been made yet).
pub fn path_for(data: &Path, episode_id: &str, start: f64, end: f64) -> PathBuf {
    let key = format!("{episode_id}|{:.2}|{:.2}", start, end);
    let hash = Sha1::digest(key.as_bytes());
    let name: String = hash.iter().take(10).map(|b| format!("{b:02x}")).collect();
    dir(data).join(format!("{name}.wav"))
}

/// Where to read the episode from: a downloaded file, or a URL fetched in ranges.
pub enum Source { File(PathBuf), Url(String) }

#[derive(Debug)]
struct RangeUnavailable;

impl std::fmt::Display for RangeUnavailable {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("这个音频地址不支持分段读取") // i18n-ignore (the interface falls back to the system voice)
    }
}

impl std::error::Error for RangeUnavailable {}

/// Concurrent sentences from the same episode share one completed download. Use a unique staging file so
/// a failed download cannot be mistaken for cached audio or overwrite another operation's partial file.
async fn cached_source(data: &Path, episode_id: &str, url: &str) -> Result<PathBuf> {
    static DOWNLOADS: once_cell::sync::Lazy<parking_lot::Mutex<HashMap<PathBuf, Arc<tokio::sync::Mutex<()>>>>>
        = once_cell::sync::Lazy::new(Default::default);
    let key = crate::offline::cache_path(data, episode_id, url);
    let lock = DOWNLOADS.lock().entry(key).or_default().clone();
    let _held = lock.lock().await;
    if let Some(saved) = crate::offline::cached(data, episode_id) { return Ok(saved.path.into()); }
    let temp = crate::offline::cache_dir(data).join(format!(".clip-{}.{}", uuid::Uuid::new_v4(), crate::offline::audio_ext(url)));
    let result = async {
        crate::asr::download(url, &temp, &AtomicBool::new(false), |_, _| {}).await?;
        crate::offline::keep_cached(data, episode_id, &temp).map(|s| PathBuf::from(s.path))
    }.await;
    let _ = tokio::fs::remove_file(&temp).await;
    let _ = tokio::fs::remove_file(temp.with_extension("part")).await;
    result
}

fn cut_file(path: &Path, start: f64, end: f64) -> Result<Vec<f32>> {
    let ext = path.extension().and_then(|e| e.to_str());
    cut(Box::new(std::fs::File::open(path)?), ext, start, end)
}

/// Makes the clip unless it exists, and returns its path.
pub async fn make(data: &Path, source: Source, episode_id: &str, start: f64, end: f64) -> Result<PathBuf> {
    let out = path_for(data, episode_id, start, end);
    if out.exists() { return Ok(out); }
    if !(end > start) || end - start > MAX_LEN { bail!("这一句的时间不对"); } // i18n-ignore (never shown: the interface falls back to the system voice)
    std::fs::create_dir_all(dir(data))?;
    let rt = tokio::runtime::Handle::current();
    let cache_data = data.to_path_buf();
    let episode_id = episode_id.to_string();
    let samples = tokio::task::spawn_blocking(move || -> Result<Vec<f32>> {
        match source {
            Source::File(p) => cut_file(&p, start, end),
            Source::Url(u) => {
                if let Some(saved) = crate::offline::cached(&cache_data, &episode_id) {
                    return cut_file(Path::new(&saved.path), start, end);
                }
                let ext = ext_of(&u);
                match Ranged::open(rt.clone(), u.clone()) {
                    Ok(source) => cut(Box::new(source), ext.as_deref(), start, end),
                    Err(error) if error.is::<RangeUnavailable>() => {
                        let path = rt.block_on(cached_source(&cache_data, &episode_id, &u))?;
                        cut_file(&path, start, end)
                    }
                    Err(error) => Err(error),
                }
            }
        }
    }).await??;
    if samples.len() < (RATE as usize) / 10 { bail!("没有截到声音"); } // i18n-ignore (never shown: the interface falls back to the system voice)
    // Written beside, then renamed: a half-written file is never taken for a clip.
    let tmp = out.with_extension(format!("{}.part", uuid::Uuid::new_v4()));
    let result = crate::asr::write_wav(&tmp, &samples).and_then(|_| std::fs::rename(&tmp, &out).map_err(Into::into));
    if result.is_err() { let _ = std::fs::remove_file(&tmp); }
    result?;
    Ok(out)
}

/// The file extension in a URL's path, as a hint for the decoder (YouTube's progressive streams are MP4).
fn ext_of(url: &str) -> Option<String> {
    if url.contains("googlevideo.com") { return Some("mp4".into()); }
    let path = url.split(['?', '#']).next()?;
    let ext = path.rsplit('/').next()?.rsplit_once('.')?.1.to_ascii_lowercase();
    (ext.len() <= 4 && ext.chars().all(|c| c.is_ascii_alphanumeric())).then_some(ext)
}

/// Decodes `[start - BEFORE, end + AFTER]` of the first audio track, mixed to mono at 16 kHz.
pub fn cut(src: Box<dyn MediaSource>, ext: Option<&str>, start: f64, end: f64) -> Result<Vec<f32>> {
    cut_window(src, ext, start, end, true)
}

/// Decodes `[start, end]` of the first audio track without lead-in/tail padding or fade, for alignment probes.
pub fn cut_exact(src: Box<dyn MediaSource>, ext: Option<&str>, start: f64, end: f64) -> Result<Vec<f32>> {
    cut_window(src, ext, start, end, false)
}

fn cut_window(src: Box<dyn MediaSource>, ext: Option<&str>, start: f64, end: f64, clip_pad: bool) -> Result<Vec<f32>> {
    let mss = MediaSourceStream::new(src, Default::default());
    let mut hint = Hint::new();
    if let Some(e) = ext { hint.with_extension(e); }
    let probed = symphonia::default::get_probe().format(&hint, mss, &FormatOptions::default(), &MetadataOptions::default()).map_err(|e| anyhow!("无法识别音频格式：{e}"))?; // i18n-ignore (never shown: the interface falls back to the system voice)
    let mut format = probed.format;
    // Video files carry a video track too: the audio one is the one with a sample rate.
    let track = format.tracks().iter().find(|t| t.codec_params.codec != CODEC_TYPE_NULL && t.codec_params.sample_rate.is_some()).ok_or_else(|| anyhow!("没有音轨"))?; // i18n-ignore (never shown: the interface falls back to the system voice)
    let (id, rate, tb) = (track.id, track.codec_params.sample_rate.unwrap_or(44100), track.codec_params.time_base);
    let mut decoder = symphonia::default::get_codecs().make(&track.codec_params, &DecoderOptions::default()).map_err(|e| anyhow!("不支持的音频编码：{e}"))?; // i18n-ignore (never shown: the interface falls back to the system voice)
    decode_segment(format.as_mut(), decoder.as_mut(), id, rate, tb, start, end, clip_pad)
}

fn decode_segment(
    format: &mut dyn symphonia::core::formats::FormatReader,
    decoder: &mut dyn symphonia::core::codecs::Decoder,
    id: u32,
    rate: u32,
    tb: Option<symphonia::core::units::TimeBase>,
    start: f64,
    end: f64,
    clip_pad: bool,
) -> Result<Vec<f32>> {
    let from = if clip_pad { (start - BEFORE).max(0.0) } else { start.max(0.0) };
    let to = if clip_pad { end + AFTER } else { end };
    // Without a seek the decoder would read the whole episode up to the sentence: give up instead.
    if from > 1.0 {
        let t = Time::new(from.floor() as u64, from.fract());
        format.seek(SeekMode::Coarse, SeekTo::Time { time: t, track_id: Some(id) }).map_err(|e| anyhow!("这个音频不能跳转：{e}"))?; // i18n-ignore (never shown: the interface falls back to the system voice)
        decoder.reset();
    }
    let secs = |ts: u64| match tb { Some(tb) => { let t = tb.calc_time(ts); t.seconds as f64 + t.frac } None => ts as f64 / rate as f64 };
    let mut r = Resampler::new(rate, RATE);
    let mut buf: Option<SampleBuffer<f32>> = None;
    let mut first_sample_t: Option<f64> = None;
    loop {
        let packet = match format.next_packet() {
            Ok(p) => p,
            Err(Error::IoError(e)) if e.kind() == std::io::ErrorKind::UnexpectedEof => break,
            Err(Error::ResetRequired) => break,
            Err(e) => return Err(anyhow!("读取音频失败：{e}")), // i18n-ignore (never shown: the interface falls back to the system voice)
        };
        if packet.track_id() != id { continue; }
        let t0 = secs(packet.ts());
        if t0 > to { break; }
        let decoded = match decoder.decode(&packet) {
            Ok(d) => d,
            Err(Error::DecodeError(_)) => continue,
            Err(e) => return Err(anyhow!("解码失败：{e}")), // i18n-ignore (never shown: the interface falls back to the system voice)
        };
        let spec = *decoded.spec();
        let channels = spec.channels.count().max(1);
        if buf.as_ref().is_none_or(|b| b.capacity() < decoded.capacity() * channels) { buf = Some(SampleBuffer::new(decoded.capacity() as u64, spec)); }
        let b = buf.as_mut().unwrap();
        b.copy_interleaved_ref(decoded);
        for (i, frame) in b.samples().chunks(channels).enumerate() {
            let t = t0 + i as f64 / spec.rate as f64;
            if t >= from && t <= to {
                if first_sample_t.is_none() {
                    first_sample_t = Some(t);
                }
                r.push(frame.iter().sum::<f32>() / channels as f32);
            }
        }
    }
    let mut out = r.finish();
    // Coarse seek can overshoot `from`; pad leading silence so out[0] always corresponds to `from`.
    if let Some(t_first) = first_sample_t {
        let gap_secs = t_first - from;
        if gap_secs > 0.05 && gap_secs < (to - from) {
            let pad = (gap_secs * RATE as f64).round() as usize;
            let mut padded = vec![0.0f32; pad + out.len()];
            padded[pad..].copy_from_slice(&out);
            out = padded;
        }
    }
    if clip_pad {
        // Short fades, so the clip doesn't start or stop with a click.
        let fade = (RATE as usize / 50).min(out.len() / 2);
        let n = out.len();
        for i in 0..fade { let g = i as f32 / fade as f32; out[i] *= g; out[n - 1 - i] *= g; }
    }
    Ok(out)
}

fn cut_multi(src: Box<dyn MediaSource>, ext: Option<&str>, windows: &[(f64, f64)]) -> Result<(Option<f64>, Vec<Vec<f32>>)> {
    let mss = MediaSourceStream::new(src, Default::default());
    let mut hint = Hint::new();
    if let Some(e) = ext { hint.with_extension(e); }
    let probed = symphonia::default::get_probe().format(&hint, mss, &FormatOptions::default(), &MetadataOptions::default()).map_err(|e| anyhow!("无法识别音频格式：{e}"))?; // i18n-ignore
    let mut format = probed.format;
    let track = format.tracks().iter().find(|t| t.codec_params.codec != CODEC_TYPE_NULL && t.codec_params.sample_rate.is_some()).ok_or_else(|| anyhow!("没有音轨"))?; // i18n-ignore
    let (id, rate, tb) = (track.id, track.codec_params.sample_rate.unwrap_or(44100), track.codec_params.time_base);
    let duration_secs = track.codec_params.n_frames.and_then(|n| {
        tb.map(|t| { let tm = t.calc_time(n); tm.seconds as f64 + tm.frac })
            .or_else(|| (rate > 0).then(|| n as f64 / rate as f64))
    });
    let mut decoder = symphonia::default::get_codecs().make(&track.codec_params, &DecoderOptions::default()).map_err(|e| anyhow!("不支持的音频编码：{e}"))?; // i18n-ignore
    let mut order: Vec<(usize, f64, f64)> = windows.iter().enumerate().map(|(i, &(s, e))| (i, s, e)).collect();
    order.sort_by(|a, b| a.1.total_cmp(&b.1));
    let mut out = vec![Vec::new(); windows.len()];
    for (idx, start, end) in order {
        out[idx] = decode_segment(format.as_mut(), decoder.as_mut(), id, rate, tb, start, end, false).unwrap_or_default();
    }
    Ok((duration_secs, out))
}

/// Fetches only the requested `[start, end]` windows from a remote URL via HTTP Range requests, reusing one
/// header probe and chunk cache across all seeks. Returns `(duration_secs, total_bytes, pcm_16k_windows)`.
pub fn cut_url_windows(rt: tokio::runtime::Handle, url: String, windows: &[(f64, f64)]) -> Result<(Option<f64>, u64, Vec<Vec<f32>>)> {
    let ranged = Ranged::open(rt, url)?;
    let total_bytes = ranged.len;
    let ext = ext_of(&ranged.url);
    let (dur, pcms) = cut_multi(Box::new(ranged), ext.as_deref(), windows)?;
    Ok((dur, total_bytes, pcms))
}

/// Extracts exact `[start, end]` 16 kHz mono windows from a local audio file, sharing one FormatReader pass.
pub fn cut_file_windows(path: &Path, windows: &[(f64, f64)]) -> Result<Vec<Vec<f32>>> {
    let ext = path.extension().and_then(|e| e.to_str()).map(str::to_string);
    let (_, pcms) = cut_multi(Box::new(std::fs::File::open(path)?), ext.as_deref(), windows)?;
    Ok(pcms)
}

/// A remote file read through HTTP range requests in 96 KB pieces, two at a time, for the decoder (which only needs the
/// container's index and the bytes around the sentence).
struct Ranged { rt: tokio::runtime::Handle, /** After redirects (podcast hosts bounce through trackers on every request). */ url: String, len: u64, pos: u64, chunks: HashMap<u64, Vec<u8>> }

impl Ranged {
    fn open(rt: tokio::runtime::Handle, url: String) -> Result<Self> {
        let mut me = Self { rt, url, len: 0, pos: 0, chunks: HashMap::new() };
        let (first, total, landed) = me.fetch(0, CHUNK - 1)?;
        me.len = total.ok_or(RangeUnavailable)?;
        me.url = landed;
        me.chunks.insert(0, first);
        Ok(me)
    }

    /// Bytes `a..=b` and the file's total length (from Content-Range).
    fn fetch(&self, a: u64, b: u64) -> Result<(Vec<u8>, Option<u64>, String)> {
        let url = self.url.clone();
        self.rt.block_on(async move {
            let mut last = None;
            for attempt in 0..3u64 {
                if attempt > 0 { tokio::time::sleep(std::time::Duration::from_millis(300 * attempt)).await; }
                let res = crate::net::client().get(&url).header(reqwest::header::RANGE, format!("bytes={a}-{b}"))
                    .timeout(std::time::Duration::from_secs(20)).send().await;
                match res {
                    Ok(r) if r.status().as_u16() == 206 => {
                        let landed = r.url().to_string();
                        let total = r.headers().get(reqwest::header::CONTENT_RANGE).and_then(|v| v.to_str().ok())
                            .and_then(|v| v.rsplit('/').next()).and_then(|v| v.trim().parse::<u64>().ok());
                        let bytes = r.bytes().await.context("读取音频失败")?.to_vec(); // i18n-ignore (never shown: the interface falls back to the system voice)
                        FETCHED.fetch_add(bytes.len() as u64, std::sync::atomic::Ordering::Relaxed);
                        return Ok((bytes, total, landed));
                    }
                    Ok(r) if r.status().as_u16() == 200 => return Err(RangeUnavailable.into()),
                    Ok(r) if r.status().is_server_error() || r.status().as_u16() == 429 => last = Some(anyhow!("音频地址返回 {}", r.status().as_u16())), // i18n-ignore (never shown: the interface falls back to the system voice)
                    Ok(r) => bail!("这个音频地址不支持分段读取（{}）", r.status().as_u16()), // i18n-ignore (never shown: the interface falls back to the system voice)
                    Err(e) => last = Some(e.into()),
                }
            }
            Err(last.unwrap_or_else(|| anyhow!("读取音频失败"))) // i18n-ignore (never shown: the interface falls back to the system voice)
        })
    }

    fn chunk(&mut self, i: u64) -> std::io::Result<&Vec<u8>> {
        if !self.chunks.contains_key(&i) {
            // Reads run forward, so the next piece is fetched alongside: on a slow line the wait is mostly
            // latency, and two requests at once cost about as much as one.
            let want: Vec<u64> = [i, i + 1].into_iter().filter(|j| j * CHUNK < self.len && !self.chunks.contains_key(j)).collect();
            let jobs: Vec<_> = want.iter().map(|&j| {
                let me = Self { rt: self.rt.clone(), url: self.url.clone(), len: self.len, pos: 0, chunks: HashMap::new() };
                std::thread::spawn(move || { let a = j * CHUNK; me.fetch(a, (a + CHUNK).min(me.len) - 1).map(|r| (j, r.0)) })
            }).collect();
            let mut failed = None;
            for job in jobs {
                match job.join() {
                    Ok(Ok((j, bytes))) => { self.chunks.insert(j, bytes); }
                    Ok(Err(err)) => { failed.get_or_insert(err.to_string()); }
                    Err(_) => { failed.get_or_insert("读取音频失败".into()); } // i18n-ignore (never shown: the interface falls back to the system voice)
                }
            }
            // Only the piece asked for matters; a failed look-ahead is fetched again when it is reached.
            if !self.chunks.contains_key(&i) { return Err(std::io::Error::other(failed.unwrap_or_default())); }
        }
        Ok(&self.chunks[&i])
    }
}

impl Read for Ranged {
    fn read(&mut self, out: &mut [u8]) -> std::io::Result<usize> {
        if self.pos >= self.len || out.is_empty() { return Ok(0); }
        let i = self.pos / CHUNK;
        let off = (self.pos - i * CHUNK) as usize;
        let c = self.chunk(i)?;
        if off >= c.len() { return Ok(0); }
        let n = (c.len() - off).min(out.len());
        out[..n].copy_from_slice(&c[off..off + n]);
        self.pos += n as u64;
        Ok(n)
    }
}

impl Seek for Ranged {
    fn seek(&mut self, to: SeekFrom) -> std::io::Result<u64> {
        let p = match to { SeekFrom::Start(p) => p as i128, SeekFrom::End(d) => self.len as i128 + d as i128, SeekFrom::Current(d) => self.pos as i128 + d as i128 };
        if p < 0 { return Err(std::io::Error::new(std::io::ErrorKind::InvalidInput, "seek before start")); }
        self.pos = p as u64;
        Ok(self.pos)
    }
}

impl MediaSource for Ranged {
    fn is_seekable(&self) -> bool { true }
    fn byte_len(&self) -> Option<u64> { Some(self.len) }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Arc, atomic::{AtomicBool, AtomicUsize, Ordering}};

    struct AudioServer {
        data: PathBuf,
        url: String,
        full_requests: Arc<AtomicUsize>,
        fail_download: Arc<AtomicBool>,
        stopped: Arc<AtomicBool>,
        worker: Option<std::thread::JoinHandle<()>>,
    }

    impl AudioServer {
        fn new(status: u16) -> Self {
            let data = std::env::temp_dir().join(format!("subcast-clip-{}", uuid::Uuid::new_v4()));
            std::fs::create_dir_all(&data).unwrap();
            let fixture = data.join("fixture.wav");
            let samples: Vec<f32> = (0..128_000).map(|i| (i as f32 / 40.0).sin() * 0.5).collect();
            crate::asr::write_wav(&fixture, &samples).unwrap();
            let bytes = std::fs::read(fixture).unwrap();
            let server = tiny_http::Server::http("127.0.0.1:0").unwrap();
            let url = format!("http://{}/audio.wav", server.server_addr());
            let full_requests = Arc::new(AtomicUsize::new(0));
            let fail_download = Arc::new(AtomicBool::new(false));
            let stopped = Arc::new(AtomicBool::new(false));
            let (full, fail, stop) = (full_requests.clone(), fail_download.clone(), stopped.clone());
            let worker = std::thread::spawn(move || {
                while !stop.load(Ordering::Relaxed) {
                    let Some(request) = server.recv_timeout(std::time::Duration::from_millis(100)).unwrap() else { continue; };
                    let range = request.headers().iter().find(|h| h.field.equiv("Range")).map(|h| h.value.as_str());
                    let response = if range.is_none() {
                        full.fetch_add(1, Ordering::Relaxed);
                        let code = if fail.load(Ordering::Relaxed) { 400 } else if status == 206 { 200 } else { status };
                        tiny_http::Response::from_data(bytes.clone()).with_status_code(code)
                    } else if status == 206 {
                        let (a, b) = range.unwrap().strip_prefix("bytes=").unwrap().split_once('-').unwrap();
                        let a: usize = a.parse().unwrap();
                        let b = b.parse::<usize>().unwrap().min(bytes.len() - 1);
                        tiny_http::Response::from_data(bytes[a..=b].to_vec()).with_status_code(206)
                            .with_header(tiny_http::Header::from_bytes("Content-Range", format!("bytes {a}-{b}/{}", bytes.len())).unwrap())
                    } else {
                        tiny_http::Response::from_data(bytes.clone()).with_status_code(status)
                    };
                    // A range probe may reject a 200 response before consuming the body.
                    let _ = request.respond(response);
                }
            });
            Self { data, url, full_requests, fail_download, stopped, worker: Some(worker) }
        }
    }

    impl Drop for AudioServer {
        fn drop(&mut self) {
            self.stopped.store(true, Ordering::Relaxed);
            self.worker.take().unwrap().join().unwrap();
            let _ = std::fs::remove_dir_all(&self.data);
        }
    }

    fn assert_audible_clip(path: &Path) {
        let samples = cut_exact(Box::new(std::fs::File::open(path).unwrap()), Some("wav"), 0.0, 3.0).unwrap();
        assert!((41_500..=41_700).contains(&samples.len()), "{} samples", samples.len());
        assert!(samples.iter().any(|s| s.abs() > 0.1));
    }

    #[tokio::test]
    async fn ignored_ranges_share_one_download_and_export_sentence_audio() {
        let server = AudioServer::new(200);
        let first = make(&server.data, Source::Url(server.url.clone()), "episode", 2.0, 4.0);
        let second = make(&server.data, Source::Url(server.url.clone()), "episode", 4.0, 6.0);
        let (first, second) = tokio::join!(first, second);
        let first = first.expect("a downloadable audio file must support sentence clips");
        let second = second.expect("another sentence must reuse the same download");
        assert_audible_clip(&first);
        assert_audible_clip(&second);
        let repeated = make(&server.data, Source::Url(server.url.clone()), "episode", 2.0, 4.0).await.unwrap();
        assert_eq!(repeated, first);
        assert_eq!(server.full_requests.load(Ordering::Relaxed), 1);

        let note = crate::anki::Note {
            id: "word".into(), word: "word".into(), ipa: String::new(), meaning: String::new(),
            context: String::new(), sentence: "A word in context".into(), translation: String::new(),
            source: String::new(), tags: String::new(), clip: Some(first.to_string_lossy().into_owned()),
        };
        let package = server.data.join("words.apkg");
        assert_eq!(crate::anki::write(&package, "Words", "Words", &[note]).unwrap(), 1);
        let mut archive = zip::ZipArchive::new(std::fs::File::open(package).unwrap()).unwrap();
        assert!(archive.by_name("0").unwrap().size() > 80_000);
    }

    #[tokio::test]
    async fn supported_ranges_keep_the_partial_download_path() {
        let server = AudioServer::new(206);
        let path = make(&server.data, Source::Url(server.url.clone()), "episode", 2.0, 4.0).await.unwrap();
        assert_audible_clip(&path);
        assert_eq!(server.full_requests.load(Ordering::Relaxed), 0);
    }

    #[tokio::test]
    async fn forbidden_audio_does_not_trigger_a_full_download() {
        let server = AudioServer::new(403);
        let error = make(&server.data, Source::Url(server.url.clone()), "episode", 2.0, 4.0).await.unwrap_err();
        assert!(error.to_string().contains("403"));
        assert_eq!(server.full_requests.load(Ordering::Relaxed), 0);
        assert!(!path_for(&server.data, "episode", 2.0, 4.0).exists());
    }

    #[tokio::test]
    async fn failed_full_download_can_be_retried_without_a_partial_cache() {
        let server = AudioServer::new(200);
        server.fail_download.store(true, Ordering::Relaxed);
        assert!(make(&server.data, Source::Url(server.url.clone()), "episode", 2.0, 4.0).await.is_err());
        assert!(crate::offline::cached(&server.data, "episode").is_none());
        server.fail_download.store(false, Ordering::Relaxed);
        let path = make(&server.data, Source::Url(server.url.clone()), "episode", 2.0, 4.0).await.unwrap();
        assert_audible_clip(&path);
    }

    #[test]
    fn names_and_hints() {
        let d = Path::new("/d");
        assert_eq!(path_for(d, "e", 1.0, 2.0), path_for(d, "e", 1.001, 2.004));
        assert_ne!(path_for(d, "e", 1.0, 2.0), path_for(d, "e", 1.0, 2.5));
        assert_eq!(ext_of("https://x.com/a/b.MP3?x=1").as_deref(), Some("mp3"));
        assert_eq!(ext_of("https://rr1.googlevideo.com/videoplayback?id=1").as_deref(), Some("mp4"));
        assert_eq!(ext_of("https://x.com/feed/episode"), None);
    }

    /// A real episode, cut from the middle: `CLIP_URL=… cargo test --lib clip::tests::cuts_a_remote_sentence -- --ignored --nocapture`
    #[test]
    #[ignore]
    fn cuts_a_remote_sentence() {
        let url = std::env::var("CLIP_URL").expect("CLIP_URL");
        let at: f64 = std::env::var("CLIP_AT").ok().and_then(|s| s.parse().ok()).unwrap_or(1800.0);
        let rt = tokio::runtime::Runtime::new().unwrap();
        let data = std::env::temp_dir().join("subcast-clip-test");
        let _ = std::fs::remove_dir_all(&data);
        let t = std::time::Instant::now();
        let p = rt.block_on(make(&data, Source::Url(url), "test", at, at + 5.0)).unwrap();
        let size = std::fs::metadata(&p).unwrap().len();
        eprintln!("{} bytes in {:?}, fetched {} → {}", size, t.elapsed(), FETCHED.load(std::sync::atomic::Ordering::Relaxed), p.display());
        assert!(size > 100_000);
    }
}
