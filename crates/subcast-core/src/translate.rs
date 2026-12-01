//! Free machine translation for when the user has not set up a model of their own: Google Translate's public
//! `client=gtx` endpoint (the same one elon.qiaomu.ai uses). Mainland China often cannot reach googleapis.com
//! directly, so a small rate-limited relay on elon.qiaomu.ai is tried second. Results are cached in SQLite.
use crate::net;
use anyhow::{anyhow, Result};
use futures_util::stream::{self, StreamExt};
use serde_json::Value;

const DIRECT: &str = "https://translate.googleapis.com/translate_a/single";
const RELAY: &str = "https://elon.qiaomu.ai/api/tr";
/// The relay rejects query strings of 1200+ characters, so its chunks stay small.
const RELAY_CHUNK: usize = 300;
const DIRECT_CHUNK: usize = 3500;

fn parse(v: &Value) -> Option<String> {
    let parts = v.get(0)?.as_array()?;
    let text: String = parts.iter().filter_map(|p| p.get(0).and_then(Value::as_str)).collect();
    (!text.is_empty()).then_some(text)
}

async fn direct(text: &str, tl: &str) -> Result<String> {
    let res = net::client()
        .post(DIRECT)
        .query(&[("client", "gtx"), ("sl", "auto"), ("dt", "t"), ("tl", tl)])
        .form(&[("q", text)])
        .timeout(std::time::Duration::from_secs(12))
        .send()
        .await?;
    if !res.status().is_success() { return Err(anyhow!("谷歌翻译返回 {}", res.status().as_u16())); }
    parse(&res.json().await?).ok_or_else(|| anyhow!("谷歌翻译没有返回内容"))
}

async fn relay(text: &str, tl: &str) -> Result<String> {
    let res = net::client()
        .get(RELAY)
        .query(&[("tl", tl), ("q", text)])
        .timeout(std::time::Duration::from_secs(10))
        .send()
        .await?;
    if !res.status().is_success() { return Err(anyhow!("翻译服务返回 {}", res.status().as_u16())); }
    parse(&res.json().await?).ok_or_else(|| anyhow!("翻译服务没有返回内容"))
}

/// Groups lines into requests of at most `max` characters (a single longer line goes alone, cut if needed).
fn chunks(lines: &[String], max: usize) -> Vec<Vec<String>> {
    let mut out: Vec<Vec<String>> = Vec::new();
    let mut cur: Vec<String> = Vec::new();
    let mut size = 0;
    for l in lines {
        let l: String = l.replace('\n', " ").chars().take(max).collect();
        let n = l.chars().count() + 1;
        if !cur.is_empty() && size + n > max { out.push(std::mem::take(&mut cur)); size = 0; }
        size += n;
        cur.push(l);
    }
    if !cur.is_empty() { out.push(cur); }
    out
}

fn parse_marker_at(bytes: &[u8], i: usize) -> Option<(usize, usize)> {
    // Matches `[N]` or UTF-8 `【N】` (optionally with spaces around N).
    let (after_open, full_width) = if bytes[i] == b'[' {
        (i + 1, false)
    } else if bytes[i..].starts_with("【".as_bytes()) {
        (i + "【".len(), true)
    } else {
        return None;
    };
    let mut j = after_open;
    while j < bytes.len() && bytes[j] == b' ' { j += 1; }
    let d_start = j;
    while j < bytes.len() && bytes[j].is_ascii_digit() { j += 1; }
    if j == d_start { return None; }
    let idx: usize = std::str::from_utf8(&bytes[d_start..j]).ok()?.parse().ok()?;
    while j < bytes.len() && bytes[j] == b' ' { j += 1; }
    let end = if !full_width && bytes.get(j) == Some(&b']') {
        j + 1
    } else if full_width && bytes[j..].starts_with("】".as_bytes()) {
        j + "】".len()
    } else {
        return None;
    };
    Some((idx, end))
}

/// Parses `[0] ... [1] ...` anchored output even if the translator merged lines onto one line or wrapped them.
fn parse_anchored(text: &str, count: usize) -> Option<Vec<String>> {
    if count <= 1 { return None; }
    let bytes = text.as_bytes();
    let mut hits: Vec<(usize, usize, usize)> = Vec::new();
    let mut expected = 0usize;
    let mut i = 0usize;
    while i < bytes.len() && expected < count {
        if let Some((idx, end)) = parse_marker_at(bytes, i) {
            if idx == expected {
                hits.push((idx, i, end));
                expected += 1;
                i = end;
                continue;
            }
        }
        let ch_len = text[i..].chars().next().map_or(1, char::len_utf8);
        i += ch_len;
    }
    if hits.len() != count { return None; }
    let mut out = Vec::with_capacity(count);
    for k in 0..hits.len() {
        let content_start = hits[k].2;
        let content_end = if k + 1 < hits.len() { hits[k + 1].1 } else { text.len() };
        let piece = text[content_start..content_end]
            .lines()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .collect::<Vec<_>>()
            .join(" ");
        out.push(piece);
    }
    Some(out)
}

async fn translate_group(lines: &[String], tl: &str, use_relay: bool) -> Result<Vec<String>> {
    if lines.len() == 1 {
        let text = if use_relay { relay(&lines[0], tl).await? } else { direct(&lines[0], tl).await? };
        return Ok(vec![text.trim().to_string()]);
    }
    let joined = lines
        .iter()
        .enumerate()
        .map(|(i, l)| format!("[{i}] {l}"))
        .collect::<Vec<_>>()
        .join("\n");
    let text = if use_relay { relay(&joined, tl).await? } else { direct(&joined, tl).await? };
    if let Some(parsed) = parse_anchored(&text, lines.len()) {
        return Ok(parsed);
    }
    let parts: Vec<String> = text
        .split('\n')
        .map(|s| {
            let trimmed = s.trim();
            if let Some((_, end)) = (!trimmed.is_empty()).then(|| parse_marker_at(trimmed.as_bytes(), 0)).flatten() {
                trimmed[end..].trim().to_string()
            } else {
                trimmed.to_string()
            }
        })
        .collect();
    if parts.len() == lines.len() {
        return Ok(parts);
    }
    // Marker count/lines mismatched: fall back concurrently per line without anchors.
    let single_tl = tl.to_string();
    let results: Vec<Result<String>> = stream::iter(lines.iter().cloned())
        .map(|l| {
            let tl = single_tl.clone();
            async move {
                let t = if use_relay { relay(&l, &tl).await? } else { direct(&l, &tl).await? };
                Ok(t.trim().to_string())
            }
        })
        .buffered(4)
        .collect()
        .await;
    results.into_iter().collect()
}

/// Translates each line into `tl` ("zh-CN" or "en"). Lines come back concurrently and in the same order.
pub async fn translate_lines(lines: &[String], tl: &str) -> Result<Vec<String>> {
    if lines.is_empty() { return Ok(vec![]); }
    let groups = chunks(lines, DIRECT_CHUNK);
    if groups.is_empty() { return Ok(vec![]); }
    let mut out = Vec::with_capacity(lines.len());
    let mut use_relay = false;

    // Probe chunk 0 to lock direct vs relay routing quickly before fanning out.
    let first = &groups[0];
    match translate_group(first, tl, false).await {
        Ok(t) => out.extend(t),
        Err(_) => {
            use_relay = true;
            let relay_groups = chunks(first, RELAY_CHUNK);
            let relay_res: Vec<Result<Vec<String>>> = stream::iter(relay_groups)
                .map(|small| async move {
                    translate_group(&small, tl, true)
                        .await
                        .map_err(|e| anyhow!("翻译失败（{e}），请检查网络或在设置里配置代理"))
                })
                .buffered(4)
                .collect()
                .await;
            for r in relay_res { out.extend(r?); }
        }
    }

    if groups.len() == 1 {
        return Ok(out);
    }

    if !use_relay {
        let rest_results: Vec<Result<Vec<String>>> = stream::iter(groups.into_iter().skip(1))
            .map(|group| async move {
                match translate_group(&group, tl, false).await {
                    Ok(t) => Ok(t),
                    Err(_) => {
                        let mut fallback = Vec::with_capacity(group.len());
                        for small in chunks(&group, RELAY_CHUNK) {
                            fallback.extend(
                                translate_group(&small, tl, true)
                                    .await
                                    .map_err(|e| anyhow!("翻译失败（{e}），请检查网络或在设置里配置代理"))?,
                            );
                        }
                        Ok(fallback)
                    }
                }
            })
            .buffered(6)
            .collect()
            .await;
        for r in rest_results { out.extend(r?); }
    } else {
        let remaining_lines: Vec<String> = groups.into_iter().skip(1).flatten().collect();
        let relay_groups = chunks(&remaining_lines, RELAY_CHUNK);
        let relay_res: Vec<Result<Vec<String>>> = stream::iter(relay_groups)
            .map(|small| async move {
                translate_group(&small, tl, true)
                    .await
                    .map_err(|e| anyhow!("翻译失败（{e}），请检查网络或在设置里配置代理"))
            })
            .buffered(4)
            .collect()
            .await;
        for r in relay_res { out.extend(r?); }
    }

    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn chunking() {
        let lines: Vec<String> = (0..10).map(|i| format!("line number {i}")).collect();
        let c = chunks(&lines, 40);
        assert!(c.len() > 1);
        assert_eq!(c.iter().map(Vec::len).sum::<usize>(), 10);
    }
    #[test]
    fn anchored_parsing_recovers_merged_and_cjk_brackets() {
        let merged = "[0] 第一句\n而且换行了 【 1 】 第二句 [2] 第三句";
        let got = parse_anchored(merged, 3).expect("should parse all 3 anchors");
        assert_eq!(got, vec!["第一句 而且换行了", "第二句", "第三句"]);
        assert!(parse_anchored("[0] only one", 2).is_none());
    }
    #[tokio::test]
    #[ignore]
    async fn live() {
        let lines = vec!["Recursive self-improvement has started".to_string(), "Powering AI-Driven Drug Discovery".to_string()];
        let t = translate_lines(&lines, "zh-CN").await.unwrap();
        println!("{t:?}");
        assert_eq!(t.len(), 2);
        let r = translate_group(&lines, "zh-CN", true).await.unwrap();
        println!("relay {r:?}");
    }
}
