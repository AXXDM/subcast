//! Subtitle formats (WebVTT, SRT, Podcasting 2.0 JSON, YouTube json3) and the clean-up that turns caption
//! fragments into readable sentences.
use crate::model::{Segment, WordTiming};
use regex::Regex;

fn clock(stamp: &str) -> Option<f64> {
    let stamp = stamp.trim().replace(',', ".");
    let parts: Vec<&str> = stamp.split(':').collect();
    let mut total = 0.0;
    for p in &parts {
        total = total * 60.0 + p.trim().parse::<f64>().ok()?;
    }
    if parts.len() > 3 { None } else { Some(total) }
}

fn strip_tags(text: &str) -> String {
    static TAG: once_cell::sync::Lazy<Regex> = once_cell::sync::Lazy::new(|| Regex::new(r"<[^>]+>").unwrap());
    let t = TAG.replace_all(text, "");
    decode_entities(&t).split_whitespace().collect::<Vec<_>>().join(" ")
}

pub fn decode_entities(text: &str) -> String {
    static NUM: once_cell::sync::Lazy<Regex> = once_cell::sync::Lazy::new(|| Regex::new(r"&#(x?)([0-9a-fA-F]+);").unwrap());
    let t = NUM.replace_all(text, |c: &regex::Captures| {
        let radix = if c[1].is_empty() { 10 } else { 16 };
        u32::from_str_radix(&c[2], radix).ok().and_then(char::from_u32).map(|c| c.to_string()).unwrap_or_default()
    });
    t.replace("&quot;", "\"").replace("&apos;", "'").replace("&lt;", "<").replace("&gt;", ">").replace("&nbsp;", " ").replace("&amp;", "&")
}

fn parse_vtt_inline_words(raw: &str, cue_start: f64, cue_end: f64) -> Option<Vec<WordTiming>> {
    static INLINE: once_cell::sync::Lazy<Regex> =
        once_cell::sync::Lazy::new(|| Regex::new(r"<(\d{1,2}:)?\d{2}:\d{2}[.,]\d{3}>").unwrap());
    let matches: Vec<_> = INLINE.find_iter(raw).collect();
    if matches.is_empty() {
        return None;
    }
    let mut pieces: Vec<(f64, String)> = Vec::new();
    let head = strip_tags(&raw[..matches[0].start()]);
    if !head.is_empty() {
        if let Some(t0) = clock(matches[0].as_str().trim_matches(&['<', '>'][..])) {
            pieces.push((cue_start.min(t0).max(0.0), head));
        }
    }
    for (i, m) in matches.iter().enumerate() {
        let Some(ws) = clock(m.as_str().trim_matches(&['<', '>'][..])) else { continue };
        let end_byte = matches.get(i + 1).map(|n| n.start()).unwrap_or(raw.len());
        let w = strip_tags(&raw[m.end()..end_byte]);
        if !w.is_empty() {
            pieces.push((ws, w));
        }
    }
    if pieces.is_empty() {
        return None;
    }
    let mut words = Vec::with_capacity(pieces.len());
    for (i, (ws, w)) in pieces.iter().enumerate() {
        let we = pieces.get(i + 1).map(|p| p.0).unwrap_or(cue_end).max(*ws + 0.04);
        words.push(WordTiming::new(*ws, we, w.clone()));
    }
    Some(words)
}

/// The voice of a WebVTT cue (`<v Name>` or `<v.class Name>`), if it names one.
fn vtt_voice(raw: &str) -> Option<String> {
    static VOICE: once_cell::sync::Lazy<Regex> =
        once_cell::sync::Lazy::new(|| Regex::new(r"<v(?:\.[^\s>]*)?\s+([^>]+)>").unwrap());
    let name = strip_tags(VOICE.captures(raw)?.get(1)?.as_str());
    let name = name.trim();
    (!name.is_empty()).then(|| name.to_string())
}

/// WebVTT and SRT share the `start --> end` cue line.
pub fn parse_cues(body: &str) -> Vec<Segment> {
    let mut out = Vec::new();
    let body = body.replace("\r\n", "\n");
    for block in body.split("\n\n") {
        let lines: Vec<&str> = block.lines().collect();
        let Some(idx) = lines.iter().position(|l| l.contains("-->")) else { continue };
        let mut it = lines[idx].split("-->");
        let (Some(a), Some(b)) = (it.next(), it.next()) else { continue };
        let b = b.split_whitespace().next().unwrap_or("");
        let (Some(start), Some(end)) = (clock(a), clock(b)) else { continue };
        let raw_body = lines[idx + 1..].join(" ");
        let words = parse_vtt_inline_words(&raw_body, start, end).map(|mut ws| {
            for w in &mut ws {
                w.s = w.s.max(start);
                w.e = w.e.max(w.s + 0.04).min(end.max(w.s + 0.04));
            }
            ws
        });
        let text = strip_tags(&raw_body);
        if !text.is_empty() {
            out.push(Segment { speaker: vtt_voice(&raw_body), start, end, text, words });
        }
    }
    out
}

/// Podcasting 2.0 JSON transcript: {"segments":[{"startTime":..,"endTime":..,"body":".."}]}
pub fn parse_podcast_json(body: &str) -> Vec<Segment> {
    let Ok(v) = serde_json::from_str::<serde_json::Value>(body) else { return vec![] };
    v["segments"]
        .as_array()
        .map(|a| {
            a.iter()
                .filter_map(|s| {
                    let text = s["body"].as_str()?.trim().to_string();
                    let start = s["startTime"].as_f64()?;
                    let end = s["endTime"].as_f64().unwrap_or(start + 2.0);
                    let speaker = s["speaker"].as_str().map(str::trim).filter(|x| !x.is_empty()).map(String::from);
                    (!text.is_empty()).then_some(Segment { speaker, start, end, text, words: None })
                })
                .collect()
        })
        .unwrap_or_default()
}

/// YouTube timedtext: json3 events, or srv3/classic XML.
pub fn parse_youtube(body: &str) -> Vec<Segment> {
    let trimmed = body.trim();
    let mut out = Vec::new();
    if trimmed.starts_with('{') {
        if let Ok(v) = serde_json::from_str::<serde_json::Value>(trimmed) {
            for ev in v["events"].as_array().into_iter().flatten() {
                let Some(t) = ev["tStartMs"].as_f64() else { continue };
                let d = ev["dDurationMs"].as_f64().unwrap_or(0.0);
                let seg_arr = ev["segs"].as_array();
                let text: String = seg_arr.into_iter().flatten().filter_map(|s| s["utf8"].as_str()).collect();
                let text = strip_tags(&text);
                if !text.is_empty() {
                    let mut words: Vec<WordTiming> = Vec::new();
                    if let Some(arr) = seg_arr {
                        let ev_end = (t + d) / 1000.0;
                        let raw_pieces: Vec<(f64, String)> = arr.iter().filter_map(|s| {
                            let w = strip_tags(s["utf8"].as_str()?);
                            if w.is_empty() { return None; }
                            let off = s["tOffsetMs"].as_f64().unwrap_or(0.0);
                            Some(((t + off) / 1000.0, w))
                        }).collect();
                        for (idx, (ws, w)) in raw_pieces.iter().enumerate() {
                            let we = raw_pieces.get(idx + 1).map(|p| p.0).unwrap_or(ev_end).max(*ws + 0.04);
                            words.push(WordTiming::new(*ws, we, w.clone()));
                        }
                    }
                    out.push(Segment { speaker: None,
                        start: t / 1000.0,
                        end: (t + d) / 1000.0,
                        text,
                        words: (!words.is_empty()).then_some(words),
                    });
                }
            }
        }
        return out;
    }
    if trimmed.starts_with("WEBVTT") || trimmed.contains("-->") {
        return parse_cues(trimmed);
    }
    static P: once_cell::sync::Lazy<Regex> =
        once_cell::sync::Lazy::new(|| Regex::new(r#"(?s)<(text|p)\b([^>]*)>(.*?)</(?:text|p)>"#).unwrap());
    static A: once_cell::sync::Lazy<Regex> = once_cell::sync::Lazy::new(|| Regex::new(r#"\b(start|dur|t|d)="([\d.]+)""#).unwrap());
    static S_TAG: once_cell::sync::Lazy<Regex> =
        once_cell::sync::Lazy::new(|| Regex::new(r#"(?s)<s\b([^>]*)>(.*?)</s>"#).unwrap());
    static S_OFF: once_cell::sync::Lazy<Regex> = once_cell::sync::Lazy::new(|| Regex::new(r#"\bt="([\d.]+)""#).unwrap());
    for c in P.captures_iter(trimmed) {
        let classic = &c[1] == "text";
        let (mut start, mut dur) = (None, 0.0);
        for a in A.captures_iter(&c[2]) {
            let v: f64 = a[2].parse().unwrap_or(0.0);
            match &a[1] {
                "start" if classic => start = Some(v),
                "dur" if classic => dur = v,
                "t" if !classic => start = Some(v / 1000.0),
                "d" if !classic => dur = v / 1000.0,
                _ => {}
            }
        }
        let inner = &c[3];
        let text = strip_tags(inner);
        if let (Some(s), false) = (start, text.is_empty()) {
            let end = s + dur;
            let raw_pieces: Vec<(f64, String)> = if !classic {
                S_TAG.captures_iter(inner).filter_map(|sc| {
                    let w = strip_tags(&sc[2]);
                    if w.is_empty() { return None; }
                    let off = S_OFF.captures(&sc[1]).and_then(|o| o[1].parse::<f64>().ok()).unwrap_or(0.0);
                    Some((s + off / 1000.0, w))
                }).collect()
            } else {
                Vec::new()
            };
            let words = if !raw_pieces.is_empty() {
                let mut ws = Vec::with_capacity(raw_pieces.len());
                for (idx, (wst, w)) in raw_pieces.iter().enumerate() {
                    let we = raw_pieces.get(idx + 1).map(|p| p.0).unwrap_or(end).max(*wst + 0.04);
                    ws.push(WordTiming::new(*wst, we, w.clone()));
                }
                Some(ws)
            } else {
                None
            };
            out.push(Segment { speaker: None, start: s, end, text, words });
        }
    }
    out
}

// i18n-ignore-start
const HALLUCINATIONS: &[&str] = &[
    "谢谢观看", "感谢观看", "请不吝点赞", "字幕由", "字幕by", "订阅", "字幕志愿者", "优优独播剧场", "明镜与点点", "请订阅", "请点赞", "欢迎订阅",
    "thanks for watching", "thank you for watching", "subtitles by", "amara.org",
    "ご視聴ありがとうございました", "チャンネル登録", "시청해 주셔서 감사합니다",
];
// i18n-ignore-end

fn is_repetition_loop(text: &str) -> bool {
    let chars: Vec<char> = text.chars().collect();
    if chars.len() < 16 { return false; }
    for unit_len in 2..=12usize {
        if chars.len() < unit_len * 4 { continue; }
        let mut i = 0;
        let mut max_run = 0usize;
        while i + unit_len <= chars.len() {
            let pat = &chars[i..i + unit_len];
            if pat.iter().all(|c| c.is_whitespace()) { i += 1; continue; }
            let mut reps = 1usize;
            while i + (reps + 1) * unit_len <= chars.len()
                && &chars[i + reps * unit_len..i + (reps + 1) * unit_len] == pat
            {
                reps += 1;
            }
            if reps >= 4 {
                max_run = max_run.max(reps * unit_len);
                i += reps * unit_len;
            } else {
                i += 1;
            }
        }
        if max_run * 10 >= chars.len() * 6 {
            return true;
        }
    }
    false
}

/// Strips the overlapping suffix of `prev` from the start of `cur` in YouTube rolling WebVTT captions.
fn trim_rolling_overlap(prev: &str, cur: &str) -> Option<String> {
    let p_chars: Vec<char> = prev.chars().collect();
    let c_chars: Vec<char> = cur.chars().collect();
    let max_ov = p_chars.len().min(c_chars.len());
    // Require at least 8 chars (or full prev if >=4 chars) to avoid accidental short-word stripping.
    let min_ov = if p_chars.len() >= 8 { 8 } else { p_chars.len().max(4) };
    for ov in (min_ov..=max_ov).rev() {
        if p_chars[p_chars.len() - ov..] == c_chars[..ov] {
            let at_boundary = (ov == p_chars.len() || p_chars[p_chars.len() - ov - 1].is_whitespace() || p_chars[p_chars.len() - ov] > '\u{2e80}')
                && (ov == c_chars.len() || c_chars[ov].is_whitespace() || c_chars[ov - 1] > '\u{2e80}');
            if at_boundary {
                let rest: String = c_chars[ov..].iter().collect();
                return Some(rest.trim().to_string());
            }
        }
    }
    None
}

/// Drops music cues, rolling cue duplicates, repetition loops, and lines Whisper invents over silence.
pub fn clean(segments: Vec<Segment>) -> Vec<Segment> {
    static MUSIC: once_cell::sync::Lazy<Regex> =
        once_cell::sync::Lazy::new(|| Regex::new(r"(?i)^\s*[\[\(（【]?\s*(music|音乐|applause|掌声|laughter|笑声|♪+)\s*[\]\)）】]?\s*$").unwrap());
    let mut out: Vec<Segment> = Vec::new();
    for s in segments {
        let mut text = s.text.replace('♪', "").replace("[]", "").replace("()", "").trim().to_string();
        if text.is_empty() || MUSIC.is_match(&text) || is_repetition_loop(&text) {
            continue;
        }
        let low = text.to_lowercase();
        if s.end - s.start < 4.0 && text.chars().count() < 30 && HALLUCINATIONS.iter().any(|h| low.contains(h)) {
            continue;
        }
        if let Some(prev) = out.last_mut() {
            if prev.text == text {
                continue;
            }
            if s.start - prev.start < 6.0 {
                if (s.start - prev.start).abs() < 0.25 && text.starts_with(&prev.text) && text.len() > prev.text.len() {
                    prev.text = text;
                    prev.end = prev.end.max(s.end);
                    if s.words.is_some() { prev.words = s.words; }
                    continue;
                }
                if let Some(trimmed) = trim_rolling_overlap(&prev.text, &text) {
                    if trimmed.is_empty() {
                        prev.end = prev.end.max(s.end);
                        continue;
                    }
                    text = trimmed;
                }
            }
        }
        out.push(Segment { text, ..s });
    }
    out
}

fn ends_sentence(text: &str) -> bool {
    text.trim_end().ends_with(['.', '?', '!', '。', '？', '！', '…', '"', '”'])
}

/// Joins caption fragments into sentence-sized blocks: broken at sentence ends, long pauses, or a size limit
/// (auto captions often have no punctuation at all, so natural pauses >0.65s after >=4s / >=25 chars break cleanly).
pub fn resegment(segments: Vec<Segment>) -> Vec<Segment> {
    let punctuated = segments.iter().filter(|s| ends_sentence(&s.text)).count() * 6 >= segments.len().max(1);
    let (max_len, max_secs) = if punctuated { (320, 30.0) } else { (140, 10.0) };
    let mut out: Vec<Segment> = Vec::new();
    let mut cur: Option<Segment> = None;
    for s in segments {
        match cur.as_mut() {
            Some(c) => {
                // YouTube json3 cues carry trailing on-screen display duration; use the last word's spoken end
                // when available so real speech pauses aren't masked by overlapping dDurationMs.
                let effective_end = c.words.as_ref().and_then(|ws| ws.last()).map(|w| {
                    let est = (w.w.chars().count() as f64 * 0.12).clamp(0.4, 1.5);
                    (w.s + est).min(c.end)
                }).unwrap_or(c.end);
                let gap = s.start - effective_end;
                let cjk = s.text.chars().next().is_some_and(|ch| ch > '\u{2e80}');
                let cur_chars = c.text.chars().count();
                let cur_dur = effective_end - c.start;
                let too_long = cur_chars > max_len || s.end - c.start > max_secs;
                let pause_break = !punctuated && gap > 0.65 && (cur_dur >= 4.0 || cur_chars >= 25);
                // A new voice always starts a new line: a sentence is never split across two speakers' labels.
                let new_voice = s.speaker.is_some() && s.speaker != c.speaker;
                if (punctuated && ends_sentence(&c.text) && cur_dur > 1.2) || gap > 2.0 || pause_break || too_long || new_voice {
                    out.push(cur.take().unwrap());
                    cur = Some(s);
                } else {
                    if !cjk { c.text.push(' '); }
                    c.text.push_str(&s.text);
                    c.end = c.end.max(s.end);
                    match (&mut c.words, s.words) {
                        (Some(cw), Some(sw)) => cw.extend(sw),
                        (None, Some(sw)) => c.words = Some(sw),
                        _ => {}
                    }
                }
            }
            None => cur = Some(s),
        }
    }
    if let Some(c) = cur {
        out.push(c);
    }
    // End times of auto captions run into the next cue; trim them and their trailing word timings.
    for i in 0..out.len().saturating_sub(1) {
        let next = out[i + 1].start;
        if out[i].end > next {
            out[i].end = next.max(out[i].start);
        }
        if let Some(words) = out[i].words.as_mut() {
            for w in words.iter_mut() {
                if w.s > next { w.s = next; }
                if w.e > next { w.e = next.max(w.s); }
            }
        }
    }
    out
}

fn is_abbrev_before_dot(chars: &[char], dot_idx: usize) -> bool {
    let mut start = dot_idx;
    while start > 0 && (chars[start - 1].is_ascii_alphabetic() || chars[start - 1] == '.') {
        start -= 1;
    }
    let token: String = chars[start..=dot_idx].iter().collect();
    let low = token.to_ascii_lowercase();
    if matches!(
        low.as_str(),
        "dr." | "mr." | "mrs." | "ms." | "prof." | "sr." | "jr." | "st." | "vs."
            | "etc." | "e.g." | "i.e." | "no." | "fig." | "inc." | "ltd." | "u.s."
            | "u.k." | "a.m." | "p.m." | "vol." | "approx." | "est."
    ) {
        return true;
    }
    // Single uppercase initial (e.g. "J. K. Rowling") or multi-dot acronym ("U.S.A.")
    if token.len() == 2 && chars[start].is_ascii_uppercase() {
        return true;
    }
    if token.matches('.').count() >= 2 && token.len() <= 8 {
        return true;
    }
    false
}

fn split_long_unpunctuated(s: String) -> Vec<String> {
    if s.chars().count() <= 180 {
        return vec![s];
    }
    let chars: Vec<char> = s.chars().collect();
    let mut out = Vec::new();
    let mut start = 0usize;
    while chars.len() - start > 180 {
        let limit = (start + 160).min(chars.len());
        let search_lo = start + 80;
        let cut = (search_lo..limit).rev().find(|&i| matches!(chars[i], ',' | '，' | '、' | ';' | '；'))
            .map(|i| i + 1)
            .or_else(|| (search_lo..limit).rev().find(|&i| chars[i].is_whitespace()).map(|i| i + 1))
            .unwrap_or(limit);
        let piece: String = chars[start..cut].iter().collect();
        let trimmed = piece.trim().to_string();
        if !trimmed.is_empty() { out.push(trimmed); }
        start = cut;
    }
    let rest: String = chars[start..].iter().collect();
    let trimmed = rest.trim().to_string();
    if !trimmed.is_empty() { out.push(trimmed); }
    out
}

/// Abbreviation-safe sentence splitter shared between `split_timed` and `vad::align_sentences_to_audio`.
pub fn split_sentences_abbrev_safe(text: &str) -> Vec<String> {
    let chars: Vec<char> = text.chars().collect();
    let mut raw: Vec<String> = Vec::new();
    let mut cur = String::new();
    for (i, &c) in chars.iter().enumerate() {
        cur.push(c);
        let next = chars.get(i + 1).copied();
        let ends = match c {
            '。' | '？' | '！' | '；' => !matches!(next, Some('”' | '"')),
            '.' => next.is_none_or(char::is_whitespace) && !is_abbrev_before_dot(&chars, i),
            '?' | '!' => next.is_none_or(char::is_whitespace),
            '"' | '”' => i > 0 && matches!(chars[i - 1], '.' | '?' | '!' | '。' | '？' | '！'),
            _ => false,
        };
        if ends { raw.push(cur.trim().to_string()); cur.clear(); }
    }
    if !cur.trim().is_empty() { raw.push(cur.trim().to_string()); }
    let short = |t: &str| t.chars().count() < if t.chars().any(|c| c > '\u{2e80}') { 6 } else { 12 };
    let mut parts: Vec<String> = Vec::new();
    for r in raw.into_iter().filter(|r| !r.is_empty()) {
        match parts.last_mut() {
            Some(last) if short(&r) || short(last) => {
                if !last.ends_with(|c: char| c > '\u{2e80}') { last.push(' '); }
                last.push_str(&r);
            }
            _ => parts.push(r),
        }
    }
    parts.into_iter().flat_map(split_long_unpunctuated).collect()
}

/// Splits a block of text with one time range into sentences, spreading the time by length
/// (Qwen3-ASR gives text per ~30 s slice, not per sentence).
pub fn split_timed(text: &str, start: f64, end: f64) -> Vec<Segment> {
    let parts = split_sentences_abbrev_safe(text);
    let total: usize = parts.iter().map(|p| p.chars().count()).sum::<usize>().max(1);
    let span = (end - start).max(0.0);
    let mut t = start;
    parts.into_iter().map(|p| {
        let d = span * p.chars().count() as f64 / total as f64;
        let s = Segment { speaker: None, start: t, end: t + d, text: p, words: None };
        t += d;
        s
    }).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn vtt() {
        let s = parse_cues("WEBVTT\n\n00:00:01.000 --> 00:00:03.500\n<v Joe>Hello there.\n\n2\n00:01:02,000 --> 00:01:04,000\nNext");
        assert_eq!(s[0].speaker.as_deref(), Some("Joe"));
        assert_eq!(s[1].speaker, None);
        assert_eq!(s.len(), 2);
        assert_eq!(s[0].text, "Hello there.");
        assert!((s[1].start - 62.0).abs() < 1e-6);
    }
    #[test]
    fn srv3() {
        let s = parse_youtube(r#"<timedtext><body><p t="320" d="1000">[Music]</p><p t="18800" d="7160"><s>We&#39;re</s><s t="239"> no</s></p></body></timedtext>"#);
        assert_eq!(s.len(), 2);
        assert_eq!(s[1].text, "We're no");
        assert_eq!(clean(s).len(), 1);
    }
    #[test]
    fn youtube_webvtt() {
        let vtt = "WEBVTT\nX-TIMESTAMP-MAP=LOCAL:00:00.000,MPEGTS:26999999\nKind: captions\n\n00:00:00.000 --> 00:00:02.887\n第一个基本概念就是关于计算\n\n00:00:04.507 --> 00:00:05.000\n有种说法";
        let s = parse_youtube(vtt);
        assert_eq!(s.len(), 2);
        assert_eq!(s[0].text, "第一个基本概念就是关于计算");
        assert!((s[1].end - 5.0).abs() < 1e-6);
    }
    #[test]
    fn timed_split() {
        let s = split_timed("This is the first sentence. And a second one here? Yes. 第三句中文内容在这里。", 10.0, 40.0);
        assert_eq!(s.len(), 3);
        assert_eq!(s[1].text, "And a second one here? Yes.");
        assert!((s[0].start - 10.0).abs() < 1e-9 && (s[2].end - 40.0).abs() < 1e-6);
    }
    #[test]
    fn merge() {
        let segs = vec![
            Segment { speaker: None, start: 0.0, end: 2.0, text: "so what we found".into(), words: None },
            Segment { speaker: None, start: 2.0, end: 4.0, text: "is that it works".into(), words: None },
            Segment { speaker: None, start: 10.0, end: 12.0, text: "next idea".into(), words: None },
        ];
        let m = resegment(segs);
        assert_eq!(m.len(), 2);
        assert_eq!(m[0].text, "so what we found is that it works");
    }
    #[test]
    fn json3_words_and_pause_resegment() {
        let j = r#"{"events":[
            {"tStartMs":1000,"dDurationMs":2000,"segs":[{"utf8":"hello "},{"utf8":"world","tOffsetMs":600}]},
            {"tStartMs":3200,"dDurationMs":2500,"segs":[{"utf8":"this continues for a longer stretch","tOffsetMs":0}]},
            {"tStartMs":6500,"dDurationMs":1500,"segs":[{"utf8":"after pause","tOffsetMs":200}]}
        ]}"#;
        let s = parse_youtube(j);
        assert_eq!(s.len(), 3);
        let words = s[0].words.as_ref().expect("json3 word timings");
        assert_eq!(words.len(), 2);
        assert_eq!(words[0].w, "hello");
        assert!((words[0].s - 1.0).abs() < 1e-6);
        assert!((words[1].s - 1.6).abs() < 1e-6);
        // Pause between 3.2+2.5=5.7 and 6.5 is 0.8s (>0.65s) with cur_dur >= 4.0s (4.7s) -> breaks!
        let m = resegment(s);
        assert_eq!(m.len(), 2);
        assert!(m[0].words.as_ref().map(|w| w.len()).unwrap_or(0) >= 3);
        assert_eq!(m[1].text, "after pause");
    }

    #[test]
    fn rolling_vtt_dedup_and_inline_words() {
        let vtt = "WEBVTT\n\n00:00:01.000 --> 00:00:03.000\nhello <00:00:01.500><c>world</c>\n\n00:00:02.900 --> 00:00:05.000\nhello world how are you\n";
        let cues = parse_cues(vtt);
        assert_eq!(cues.len(), 2);
        assert!(cues[0].words.as_ref().is_some_and(|w| w.len() == 2));
        let cleaned = clean(cues);
        assert_eq!(cleaned.len(), 2);
        assert_eq!(cleaned[1].text, "how are you");
    }

    #[test]
    fn vtt_inline_head_word_starts_at_cue_start() {
        let vtt = "WEBVTT\n\n00:00:00.100 --> 00:00:01.400\nDoes<00:00:00.560><c> fast</c><00:00:00.800><c> charging</c>\n";
        let cues = parse_cues(vtt);
        assert_eq!(cues.len(), 1);
        let ws = cues[0].words.as_ref().expect("inline words");
        assert_eq!(ws.len(), 3);
        assert_eq!(ws[0].w, "Does");
        assert!((ws[0].s - 0.1).abs() < 1e-6);
        assert_eq!(ws[1].w, "fast");
        assert!((ws[1].s - 0.56).abs() < 1e-6);
        assert_eq!(ws[2].w, "charging");
        assert!((ws[2].s - 0.8).abs() < 1e-6);
    }

    #[test]
    fn srv3_parses_word_offsets() {
        let s = parse_youtube(r#"<timedtext><body><p t="1000" d="4000"><s>Hello</s><s t="500"> world</s></p></body></timedtext>"#);
        assert_eq!(s.len(), 1);
        let ws = s[0].words.as_ref().expect("srv3 words");
        assert_eq!(ws.len(), 2);
        assert!((ws[0].s - 1.0).abs() < 1e-6);
        assert!((ws[1].s - 1.5).abs() < 1e-6);
    }

    #[test]
    fn abbrev_safe_splitting_and_repetition_filter() {
        let parts = split_sentences_abbrev_safe("Dr. Smith met Mr. Musk in the U.S. yesterday. It was great!");
        assert_eq!(parts.len(), 2, "{parts:?}");
        assert_eq!(parts[0], "Dr. Smith met Mr. Musk in the U.S. yesterday.");
        let rep = vec![Segment { speaker: None, start: 0.0, end: 5.0, text: "然后然后然后然后然后然后然后然后".into(), words: None }];
        assert!(clean(rep).is_empty());
    }
}

#[cfg(test)]
mod speaker_tests {
    use super::*;

    #[test]
    fn speakers_come_from_vtt_and_podcast_json_and_split_lines() {
        let vtt = "WEBVTT\n\n00:00:01.000 --> 00:00:02.000\n<v.host Ann Lee>So what happened\n\n00:00:02.100 --> 00:00:03.000\n<v Bob>We shipped it.";
        let segs = resegment(parse_cues(vtt));
        assert_eq!(segs.len(), 2, "{segs:?}");
        assert_eq!(segs[0].speaker.as_deref(), Some("Ann Lee"));
        assert_eq!(segs[1].speaker.as_deref(), Some("Bob"));
        let json = r#"{"segments":[{"startTime":0,"endTime":1,"body":"Hi","speaker":"Host"},{"startTime":1,"endTime":2,"body":"there"}]}"#;
        let j = parse_podcast_json(json);
        assert_eq!(j[0].speaker.as_deref(), Some("Host"));
        assert_eq!(j[1].speaker, None);
    }
}
