pub mod agents;
pub mod ai;
pub mod ai_sync;
pub mod align;
pub mod anki;
pub mod asr;
pub mod asr_context;
pub mod clip;
pub mod curated_video;
pub mod cloud;
pub mod ctx;
pub mod db;
pub mod dub;
pub mod edge_tts;
pub mod fastclip;
pub mod feeds;
pub mod highlights;
pub mod hlsproxy;
pub mod import;
pub mod llm;
pub mod mcp_targets;
pub mod local_tts;
pub mod model;
pub mod net;
pub mod netcheck;
pub mod offline;
pub mod ops;
pub mod picks;
pub mod qiaomu;
pub mod render;
pub mod resolver;
pub mod settings;
pub mod shadow;
pub mod shared;
pub mod speech;
pub mod subexport;
pub mod sync;
pub mod transcript;
pub mod translate;
pub mod vad;
pub mod videoclip;
pub mod vocab;
pub mod wordalign;
#[cfg(test)]
mod wordalign_eval;
pub mod youtube;

pub use ctx::{CoreCtx, FnSink, NoopSink, ProgressEvent, ProgressSink};
pub use model::*;

/// Suppresses OS missing-DLL / critical error modal popups on Windows for this process and child processes.
#[cfg(windows)]
pub fn suppress_windows_error_dialogs() {
    const MODE: u32 = 0x0001 | 0x0002 | 0x8000;
    unsafe extern "system" {
        fn SetErrorMode(uMode: u32) -> u32;
    }
    unsafe {
        SetErrorMode(MODE);
    }
}

/// No-op on non-Windows platforms.
#[cfg(not(windows))]
pub fn suppress_windows_error_dialogs() {}
