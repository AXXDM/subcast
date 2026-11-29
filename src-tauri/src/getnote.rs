//! Transcription through Get笔记 (biji.com), via its `getnote` CLI.
//!
//! Get笔记 fetches the episode link and transcribes it on its own servers. The verbatim text, stamped
//! `[mm:ss - mm:ss]` per line, is only in `getnote note original` — `getnote note <id>` returns a summary.

use std::path::PathBuf;
use std::time::Duration;
use subcast_core::model::Segment;

/// GUI apps get a minimal PATH (no /opt/homebrew/bin), so look in the usual install places too.
fn dirs_to_search() -> Vec<PathBuf> {
    let mut dirs: Vec<PathBuf> = std::env::var("PATH")
        .unwrap_or_default()
        .split(':')
        .filter(|d| !d.is_empty())
        .map(PathBuf::from)
        .collect();
    for d in ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin"] {
        dirs.push(PathBuf::from(d));
    }
    if let Some(home) = dirs::home_dir() {
        dirs.push(home.join(".local/bin"));
        dirs.push(home.join(".getnote/bin"));
    }
    dirs
}

fn bin() -> Option<PathBuf> {
    dirs_to_search().into_iter().map(|d| d.join("getnote")).find(|p| p.is_file())
}

fn tail(out: &str, err: &str) -> String {
    let text = if out.trim().is_empty() { err } else { out };
    text.trim().chars().take(300).collect()
}

async fn run(args: &[&str]) -> Result<serde_json::Value, String> {
    let bin = bin().ok_or("没有找到 getnote 命令行。先安装 getnote CLI 并登录（getnote auth login）。")?;
    // `getnote` is a Node launcher: without these dirs on PATH the child dies with "env: node: not found".
    let path = dirs_to_search().iter().map(|d| d.to_string_lossy().into_owned()).collect::<Vec<_>>().join(":");
    let out = tokio::process::Command::new(bin)
        .args(args)
        .arg("-o")
        .arg("json")
        .env("PATH", path)
        .output()
        .await
        .map_err(|e| format!("运行 getnote 失败：{e}"))?;
    let stdout = String::from_utf8_lossy(&out.stdout);
    let start = stdout.find('{').ok_or_else(|| format!("getnote 没有返回结果：{}", tail(&stdout, &String::from_utf8_lossy(&out.stderr))))?;
    serde_json::from_str(&stdout[start..]).map_err(|e| format!("getnote 返回无法解析：{e}"))
}

/// Saves the link as one note (getnote transcribes it server-side) and waits for the transcript.
pub async fn transcribe(link: &str, title: &str, note: Option<String>) -> Result<(String, Vec<Segment>), String> {
    let note = match note {
        Some(n) if !n.is_empty() => n,
        _ => save(link, title).await?,
    };
    let v = run(&["note", "original", &note]).await?;
    let segments = parse(v["data"]["original"].as_str().unwrap_or_default());
    if segments.is_empty() {
        return Err("Get笔记 没有返回带时间戳的逐字稿（这条笔记可能只生成了摘要）。".into());
    }
    Ok((note, segments))
}

async fn save(link: &str, title: &str) -> Result<String, String> {
    let heading = format!("SubCast 转写：{title}");
    let v = run(&["save", link, "--title", &heading]).await?;
    let data = &v["data"];
    let task = data["task_id"].as_str().ok_or_else(|| format!("Get笔记 保存链接失败：{}", tail(&v.to_string(), "")))?.to_string();
    let mut note = data["note_id"].as_str().map(str::to_string);
    for _ in 0..84 {
        tokio::time::sleep(Duration::from_secs(5)).await;
        let t = run(&["task", &task]).await?;
        let d = &t["data"];
        match d["status"].as_str() {
            Some("success") => {
                if let Some(n) = d["note_id"].as_str() {
                    note = Some(n.to_string());
                }
                return note.ok_or_else(|| "Get笔记 转写完成，但没有拿到笔记 id".to_string());
            }
            Some("failed") => return Err(format!("Get笔记 处理失败：{}", d["error_msg"].as_str().unwrap_or("原因未知"))),
            _ => {}
        }
    }
    Err("等待 Get笔记 转写超时（7 分钟）。稍后可以再点一次，会复用同一个云端任务。".into())
}

/// `[00:11 - 00:13] 文本`, or `[2:19:46 - 2:19:48] 文本` (Get笔记 drops the hour's leading zero).
fn clock(s: &str) -> Option<f64> {
    let parts: Vec<f64> = s.split(':').map(|p| p.trim().parse::<f64>()).collect::<Result<_, _>>().ok()?;
    match parts.as_slice() {
        [m, s] => Some(m * 60.0 + s),
        [h, m, s] => Some(h * 3600.0 + m * 60.0 + s),
        _ => None,
    }
}

pub fn parse(text: &str) -> Vec<Segment> {
    let mut segments: Vec<Segment> = Vec::new();
    for line in text.lines() {
        let line = line.trim();
        let Some(rest) = line.strip_prefix('[') else { continue };
        let Some(close) = rest.find(']') else { continue };
        let Some((a, b)) = rest[..close].split_once(" - ").or_else(|| rest[..close].split_once('-')) else { continue };
        let (Some(start), Some(end)) = (clock(a), clock(b)) else { continue };
        let body = rest[close + 1..].trim();
        if body.is_empty() || start < 0.0 || end < start {
            continue;
        }
        if segments.last().is_some_and(|p| p.start == start && p.text == body) {
            continue;
        }
        segments.push(Segment { start, end: end.max(start + 0.5), text: body.to_string() });
    }
    segments
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_both_stamp_shapes() {
        let text = "[00:11 - 00:13] 大家好\n[2:19:46 - 2:19:48] 拜拜\n没有时间戳的一行\n[00:20 - 00:22] 拜拜\n[00:20 - 00:22] 拜拜";
        let s = parse(text);
        assert_eq!(s.len(), 3);
        assert_eq!((s[0].start, s[0].end, s[0].text.as_str()), (11.0, 13.0, "大家好"));
        assert_eq!(s[1].start, 8386.0);
        assert_eq!(s[2].start, 20.0);
    }
}
