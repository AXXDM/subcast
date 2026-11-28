const COMMANDS: &[&str] = &[
    "list_shows",
    "list_episodes",
    "recent_episodes",
    "episode",
    "add_subscription",
    "preview_show",
    "refresh_show",
    "refresh_all",
    "remove_show",
    "set_progress",
    "set_watched",
    "search_show",
    "load_transcript",
    "youtube_tracks",
    "use_youtube_track",
    "fetch_official_transcript",
    "bilingual_lines",
    "translate_transcript",
    "get_settings",
    "set_settings",
    "set_api_key",
    "has_api_key",
    "ask",
    "app_info",
];

fn main() {
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(tauri_build::AppManifest::new().commands(COMMANDS)))
        .expect("failed to run tauri-build");
}
