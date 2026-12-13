use serde::{Deserialize, Serialize};

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct Show {
    pub id: String,
    /// youtube | podcast | xiaoyuzhou | single
    pub kind: String,
    pub title: String,
    pub author: Option<String>,
    pub cover: Option<String>,
    pub feed_url: String,
    pub link: Option<String>,
    pub description: Option<String>,
    pub updated_at: i64,
    #[serde(default)]
    pub unplayed: i64,
    #[serde(default)]
    pub new_count: i64,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct Episode {
    pub id: String,
    pub show_id: String,
    pub guid: String,
    pub title: String,
    pub published: Option<i64>,
    pub duration: Option<f64>,
    pub audio_url: Option<String>,
    pub video_id: Option<String>,
    pub link: Option<String>,
    pub cover: Option<String>,
    pub notes: Option<String>,
    pub transcript_url: Option<String>,
    pub transcript_type: Option<String>,
    #[serde(default)]
    pub progress: f64,
    #[serde(default)]
    pub has_transcript: bool,
    #[serde(default)]
    pub show_title: Option<String>,
    /// Has a 乔木精读 / 乔木改写 article.
    #[serde(default)]
    pub deep: bool,
    /// User/ended override for watched state: "done" | "unseen" | None (auto from progress).
    #[serde(default)]
    pub watched_override: Option<String>,
    /// A video that lives in a cloud drive, as `quark:<fid>`. Set for imports that are not downloaded;
    /// playback resolves a fresh direct link and streams it through the loopback proxy.
    #[serde(default)]
    pub cloud: Option<String>,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct WordTiming {
    pub s: f64,
    pub e: f64,
    pub w: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub score: Option<f32>,
    /// UTF-8 byte range [sb, eb) inside the parent Segment.text, when mapped losslessly.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sb: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub eb: Option<u32>,
}

impl WordTiming {
    pub fn new(s: f64, e: f64, w: String) -> Self {
        Self { s, e, w, score: None, sb: None, eb: None }
    }
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct Segment {
    pub start: f64,
    pub end: f64,
    pub text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub words: Option<Vec<WordTiming>>,
    /// Who speaks this line, when the source says so: WebVTT `<v Name>`, Podcasting 2.0 JSON `speaker`, or a
    /// cloud recogniser's speaker labels. Absent otherwise (most sources): nothing is guessed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub speaker: Option<String>,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Transcript {
    pub episode_id: String,
    /// youtube | youtube-auto | rss | whisper | cloud
    pub source: String,
    pub language: String,
    pub segments: Vec<Segment>,
}

pub fn short_hash(text: &str, len: usize) -> String {
    use sha1::{Digest, Sha1};
    let digest = Sha1::digest(text.as_bytes());
    hex::encode(digest)[..len].to_string()
}

pub fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}
