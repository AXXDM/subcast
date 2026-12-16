#[cfg(feature = "desktop")]
pub mod agents;
#[cfg(feature = "desktop")]
pub mod ai;
pub mod ai_sync;
#[cfg(feature = "desktop")]
pub mod align;
#[cfg(feature = "desktop")]
pub mod anki;
#[cfg(feature = "desktop")]
pub mod asr;
#[cfg(feature = "desktop")]
pub mod asr_context;
#[cfg(feature = "desktop")]
pub mod clip;
pub mod curated_video;
#[cfg(feature = "desktop")]
pub mod cloud;
pub mod ctx;
pub mod db;
#[cfg(feature = "desktop")]
pub mod dub;
pub mod edge_tts;
#[cfg(feature = "desktop")]
pub mod fastclip;
pub mod feeds;
#[cfg(feature = "desktop")]
pub mod highlights;
#[cfg(feature = "desktop")]
pub mod hlsproxy;
pub mod import;
pub mod lang;
pub mod llm;
#[cfg(feature = "desktop")]
pub mod local_tts;
#[cfg(feature = "desktop")]
pub mod mcp_targets;
pub mod model;
pub mod net;
#[cfg(feature = "desktop")]
pub mod netcheck;
#[cfg(feature = "desktop")]
pub mod offline;
pub mod ops;
pub mod picks;
pub mod qiaomu;
#[cfg(feature = "desktop")]
pub mod quark;
#[cfg(feature = "desktop")]
pub mod render;
pub mod resolver;
pub mod settings;
#[cfg(feature = "desktop")]
pub mod shadow;
#[cfg(feature = "desktop")]
pub mod shared;
#[cfg(feature = "desktop")]
pub mod speech;
#[cfg(feature = "desktop")]
pub mod subexport;
pub mod sync;
pub mod transcript;
pub mod translate;
pub mod vad;
#[cfg(feature = "desktop")]
pub mod videoclip;
#[cfg(feature = "desktop")]
pub mod vocab;
#[cfg(feature = "desktop")]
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
