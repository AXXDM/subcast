//! Dev probe: proves the Rust path (creds → list → signed dlink → loopback Range proxy) on a real account.
//! `cargo run -p subcast-core --example quark_probe --features desktop`
use std::time::Duration;

fn is_media(name: &str) -> bool {
    let n = name.to_ascii_lowercase();
    [".mp4", ".m4v", ".mov", ".mkv", ".webm", ".flv", ".avi", ".ts"].iter().any(|e| n.ends_with(e))
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let creds = subcast_core::quark::creds()?;
    let root = subcast_core::quark::list(&creds, "0").await?;
    println!("root: {} entries", root.len());
    for e in root.iter().take(8) {
        println!("  {} {}", if e.is_dir { "DIR " } else { "FILE" }, e.name);
    }

    // Breadth-first, a few levels deep, until a playable file turns up.
    let mut queue: Vec<(String, usize)> = vec![("0".into(), 0)];
    let mut found = None;
    while let Some((fid, depth)) = queue.pop() {
        if depth > 3 {
            continue;
        }
        for e in subcast_core::quark::list(&creds, &fid).await? {
            if e.is_dir {
                queue.push((e.fid.clone(), depth + 1));
            } else if is_media(&e.name) {
                found = Some(e);
                break;
            }
        }
        if found.is_some() {
            break;
        }
    }
    let Some(entry) = found else {
        println!("no media file within depth 3");
        return Ok(());
    };
    println!("media: {} ({} bytes)", entry.name, entry.size);

    let url = subcast_core::quark::stream_url(&entry.fid).await?;
    println!("proxy: {url}");
    let out = tokio::process::Command::new("curl")
        .args(["-sS", "-m", "25", "-r", "0-1023", "-o", "/tmp/quark-probe.bin", "-w", "%{http_code} %{size_download}", &url])
        .output()
        .await?;
    println!("curl: {} {}", String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr));
    let head = tokio::process::Command::new("file").arg("/tmp/quark-probe.bin").output().await?;
    println!("file: {}", String::from_utf8_lossy(&head.stdout).trim());
    tokio::time::sleep(Duration::from_millis(200)).await;
    Ok(())
}
