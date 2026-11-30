//! SubCast for Android: a thin client over the same `subcast-core` library the desktop app uses.
//!
//! It deliberately leaves out everything that needs a local toolchain (yt-dlp, ffmpeg, whisper.cpp, HLS proxy),
//! which Android 10+ cannot run from an app's private directory anyway. What stays: subscriptions, YouTube
//! timedtext subtitles, AI translation and AI Q&A.

use std::sync::Arc;

use anyhow::Result;
use serde::Serialize;
use serde_json::Value;
use subcast_core::{
    CoreCtx, NoopSink,
    db,
    llm::{self, Message},
    model::{Episode, Show, Transcript},
    ops,
    settings,
};
use tauri::Manager;

struct AppState {
    ctx: Arc<CoreCtx>,
}

/// Runs a core call on the async runtime and turns a panic into a rejected promise instead of a hang.
async fn guarded<T, F>(fut: F) -> Result<T, String>
where
    T: Send + 'static,
    F: std::future::Future<Output = Result<T>> + Send + 'static,
{
    match tauri::async_runtime::spawn(fut).await {
        Ok(Ok(v)) => Ok(v),
        Ok(Err(e)) => Err(format!("{e:#}")),
        Err(e) => Err(format!("内部错误：{e}")),
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct AppInfo {
    version: String,
    data_dir: String,
    shows: usize,
    episodes: usize,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct KeyState {
    has: bool,
    source: Option<String>,
}

#[tauri::command]
async fn list_shows(state: tauri::State<'_, AppState>) -> Result<Vec<Show>, String> {
    let ctx = state.ctx.clone();
    guarded(async move { db::list_shows(&ctx.db.lock()) }).await
}

#[tauri::command]
async fn list_episodes(
    state: tauri::State<'_, AppState>,
    show_id: String,
    limit: Option<i64>,
) -> Result<Vec<Episode>, String> {
    let ctx = state.ctx.clone();
    guarded(async move {
        db::list_episodes(&ctx.db.lock(), Some(show_id.as_str()), limit.unwrap_or(300))
    })
    .await
}

#[tauri::command]
async fn recent_episodes(state: tauri::State<'_, AppState>, limit: Option<i64>) -> Result<Vec<Episode>, String> {
    let ctx = state.ctx.clone();
    guarded(async move { db::list_episodes(&ctx.db.lock(), None, limit.unwrap_or(120)) }).await
}

#[tauri::command]
async fn episode(state: tauri::State<'_, AppState>, episode_id: String) -> Result<Option<Episode>, String> {
    let ctx = state.ctx.clone();
    guarded(async move { db::get_episode(&ctx.db.lock(), &episode_id) }).await
}

#[tauri::command]
async fn add_subscription(
    state: tauri::State<'_, AppState>,
    input: String,
) -> Result<ops::Added, String> {
    let ctx = state.ctx.clone();
    guarded(async move { ops::add_subscription(&ctx, input.trim()).await }).await
}

#[tauri::command]
async fn preview_show(state: tauri::State<'_, AppState>, input: String) -> Result<ops::Preview, String> {
    let ctx = state.ctx.clone();
    guarded(async move {
        if let Some(p) = ops::cached_show(&ctx, &input)? {
            return Ok(p);
        }
        ops::preview_show(&ctx, &input).await
    })
    .await
}

#[tauri::command]
async fn refresh_show(state: tauri::State<'_, AppState>, id: String) -> Result<Show, String> {
    let ctx = state.ctx.clone();
    guarded(async move { ops::refresh_show(&ctx, &id).await }).await
}

#[tauri::command]
async fn refresh_all(state: tauri::State<'_, AppState>) -> Result<ops::Refreshed, String> {
    let ctx = state.ctx.clone();
    guarded(async move { ops::refresh_all(&ctx).await }).await
}

#[tauri::command]
async fn remove_show(state: tauri::State<'_, AppState>, id: String) -> Result<(), String> {
    let ctx = state.ctx.clone();
    guarded(async move {
        db::delete_show(&ctx.db.lock(), &id, None)?;
        Ok(())
    })
    .await
}

#[tauri::command]
async fn set_progress(state: tauri::State<'_, AppState>, id: String, seconds: f64) -> Result<(), String> {
    let ctx = state.ctx.clone();
    guarded(async move {
        db::set_progress(&ctx.db.lock(), &id, seconds)?;
        Ok(())
    })
    .await
}

#[tauri::command]
async fn set_watched(
    state: tauri::State<'_, AppState>,
    id: String,
    watched: Option<String>,
) -> Result<(), String> {
    let ctx = state.ctx.clone();
    guarded(async move {
        db::set_watched(&ctx.db.lock(), &id, watched.as_deref())?;
        Ok(())
    })
    .await
}

#[tauri::command]
async fn search_show(
    state: tauri::State<'_, AppState>,
    show_id: String,
    query: String,
) -> Result<Vec<ops::ShowHit>, String> {
    let ctx = state.ctx.clone();
    guarded(async move { ops::search_show(&ctx, &show_id, &query).await }).await
}

#[tauri::command]
async fn load_transcript(
    state: tauri::State<'_, AppState>,
    episode_id: String,
) -> Result<Option<Transcript>, String> {
    let ctx = state.ctx.clone();
    guarded(async move { db::get_transcript(&ctx.db.lock(), &episode_id) }).await
}

#[tauri::command]
async fn youtube_tracks(
    state: tauri::State<'_, AppState>,
    episode_id: String,
) -> Result<Vec<ops::TrackChoice>, String> {
    let ctx = state.ctx.clone();
    guarded(async move { ops::youtube_tracks(&ctx, &episode_id).await }).await
}

#[tauri::command]
async fn use_youtube_track(
    state: tauri::State<'_, AppState>,
    episode_id: String,
    language: String,
    auto: bool,
) -> Result<Transcript, String> {
    let ctx = state.ctx.clone();
    guarded(async move { ops::use_youtube_track(&ctx, &episode_id, &language, auto, None).await }).await
}

#[tauri::command]
async fn fetch_official_transcript(
    state: tauri::State<'_, AppState>,
    episode_id: String,
) -> Result<Option<Transcript>, String> {
    let ctx = state.ctx.clone();
    guarded(async move { ops::fetch_official_transcript(&ctx, &episode_id, None).await }).await
}

/// The Chinese lines already stored for a transcript, aligned to its segment order.
#[tauri::command]
async fn bilingual_lines(
    state: tauri::State<'_, AppState>,
    episode_id: String,
) -> Result<Option<Vec<Option<String>>>, String> {
    let ctx = state.ctx.clone();
    guarded(async move {
        let raw = db::get_blob(&ctx.db.lock(), &episode_id, "zh")?;
        Ok(raw.and_then(|s| serde_json::from_str::<Vec<Option<String>>>(&s).ok()))
    })
    .await
}

#[tauri::command]
async fn translate_transcript(
    state: tauri::State<'_, AppState>,
    episode_id: String,
    target: Option<String>,
) -> Result<Vec<Option<String>>, String> {
    let ctx = state.ctx.clone();
    guarded(async move {
        let t = db::get_transcript(&ctx.db.lock(), &episode_id)?
            .ok_or_else(|| anyhow::anyhow!("这集还没有字幕"))?;
        let texts: Vec<String> = t.segments.iter().map(|s| s.text.clone()).collect();
        if texts.is_empty() {
            return Ok(Vec::new());
        }
        let lines = ops::translate_texts(&ctx, &texts, target.as_deref()).await?;
        let items: Vec<Option<String>> = lines
            .into_iter()
            .map(|s| {
                let s = s.trim().to_string();
                if s.is_empty() { None } else { Some(s) }
            })
            .collect();
        let conn = ctx.db.lock();
        db::set_blob(&conn, &episode_id, "zh", &serde_json::to_string(&items)?)?;
        db::set_blob(&conn, &episode_id, "zh-engine", "ai")?;
        Ok(items)
    })
    .await
}

#[tauri::command]
async fn get_settings(state: tauri::State<'_, AppState>) -> Result<Value, String> {
    let ctx = state.ctx.clone();
    guarded(async move { ops::get_settings(&ctx) }).await
}

#[tauri::command]
async fn set_settings(state: tauri::State<'_, AppState>, settings: Value) -> Result<Value, String> {
    let ctx = state.ctx.clone();
    guarded(async move {
        ops::set_settings(&ctx, &settings)?;
        ops::get_settings(&ctx)
    })
    .await
}

#[tauri::command]
async fn set_api_key(
    state: tauri::State<'_, AppState>,
    provider: String,
    key: String,
) -> Result<(), String> {
    let _ = &state;
    guarded(async move {
        llm::set_key(&provider, key.trim())?;
        Ok(())
    })
    .await
}

#[tauri::command]
async fn has_api_key(state: tauri::State<'_, AppState>, provider: String) -> Result<KeyState, String> {
    let _ = &state;
    guarded(async move {
        Ok(KeyState {
            has: llm::get_key(&provider).is_some(),
            source: llm::key_source(&provider).map(|s| s.to_string()),
        })
    })
    .await
}

/// One question about one episode, answered from its transcript. Non-streaming: a phone screen changes too much
/// while a stream is being tapped through to make partial text worth the extra moving parts.
#[tauri::command]
async fn ask(
    state: tauri::State<'_, AppState>,
    episode_id: String,
    question: String,
    history: Option<Vec<Message>>,
) -> Result<String, String> {
    let ctx = state.ctx.clone();
    guarded(async move {
        let ep = db::get_episode(&ctx.db.lock(), &episode_id)?
            .ok_or_else(|| anyhow::anyhow!("节目不存在"))?;
        let mut system = String::from(
            "你是 SubCast 的节目助理。用户在手机上听/看一集节目，会就内容向你提问。\n\
             要求：用简体中文回答；先给结论再给依据；引用字幕时带上时间点，写成 [mm:ss]；\n\
             字幕里没有依据的内容要明确说「字幕里没有提到」，不要编造。",
        );
        system.push_str(&format!("\n\n节目：《{}》", ep.title));
        if let Some(author) = &ep.show_title {
            system.push_str(&format!("（{author}）"));
        }
        if let Some(notes) = ep.notes.as_deref().filter(|n| !n.trim().is_empty()) {
            system.push_str("\n\n节目简介：");
            system.push_str(&notes.chars().take(1200).collect::<String>());
        }
        if let Some(t) = db::get_transcript(&ctx.db.lock(), &episode_id)? {
            system.push_str("\n\n字幕（方括号里是秒数）：\n");
            let mut budget = 60_000usize;
            for seg in t.segments.iter() {
                let line = format!("[{:.0}] {}\n", seg.start, seg.text);
                if line.len() > budget {
                    break;
                }
                budget -= line.len();
                system.push_str(&line);
            }
        } else {
            system.push_str("\n\n（这一集还没有字幕，只能根据简介回答，并说明这一点。）");
        }
        let provider = settings::resolve_chat_provider(&ctx, None, None)?;
        let mut messages = history.unwrap_or_default();
        messages.retain(|m| !m.content.trim().is_empty());
        messages.push(Message {
            role: "user".into(),
            content: question,
        });
        let rid = format!(
            "mobile-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_millis())
                .unwrap_or(0)
        );
        ops::llm_chat(
            &ctx,
            &rid,
            &provider.provider,
            &system,
            &messages,
            Some(2000),
            None,
            None,
            &NoopSink,
        )
        .await
    })
    .await
}

#[tauri::command]
async fn app_info(state: tauri::State<'_, AppState>) -> Result<AppInfo, String> {
    let ctx = state.ctx.clone();
    guarded(async move {
        let (shows, episodes) = {
            let conn = ctx.db.lock();
            let shows = db::list_shows(&conn)?.len();
            let episodes: i64 = conn.query_row("SELECT COUNT(*) FROM episodes", [], |r| r.get(0))?;
            (shows, episodes as usize)
        };
        Ok(AppInfo {
            version: env!("CARGO_PKG_VERSION").to_string(),
            data_dir: ctx.data.to_string_lossy().into_owned(),
            shows,
            episodes,
        })
    })
    .await
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .setup(|app| {
            let dir = app.path().app_data_dir()?;
            std::fs::create_dir_all(&dir)?;
            // `dirs` has no Android backend; the core reads the data directory from here.
            unsafe { std::env::set_var("SUBCAST_DATA_DIR", &dir) };
            let ctx = CoreCtx::open(Some(dir))?;
            app.manage(AppState { ctx: Arc::new(ctx) });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            list_shows,
            list_episodes,
            recent_episodes,
            episode,
            add_subscription,
            preview_show,
            refresh_show,
            refresh_all,
            remove_show,
            set_progress,
            set_watched,
            search_show,
            load_transcript,
            youtube_tracks,
            use_youtube_track,
            fetch_official_transcript,
            bilingual_lines,
            translate_transcript,
            get_settings,
            set_settings,
            set_api_key,
            has_api_key,
            ask,
            app_info
        ])
        .run(tauri::generate_context!())
        .expect("error while running SubCast");
}
