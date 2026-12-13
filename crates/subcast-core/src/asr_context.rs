//! What an episode says about itself (title, show, show notes, chapters), turned into background text a recogniser
//! can use to spell names and terms right. Rules only, no model. Ported from qiaomu-clipper's asr_context.py, where
//! it was tried on a real episode (a guest named 曾鸣): without background Whisper wrote 曾敏 and Qwen3-ASR wrote
//! 曾明; with the show notes both wrote 曾鸣, and Doubao fixed the host's name.
//!
//! Each recogniser reads it differently: Qwen3-ASR (CrispASR `--context`) and Doubao (`corpus.context`) take a
//! longer background; Whisper-style prompts are only weighed at their end, so they get a short one with the title
//! last. Background in another script than the speech pulls it the wrong way, so it is dropped then.
//! Hotwords come from the episode glossary (blob "ctx"), the show glossary (blob "show-ctx") and the built-in AI
//! vocabulary (`ai_lexicon.json`), see `hotwords`.
use once_cell::sync::Lazy;
use regex::Regex;

// CrispASR re-prefills --context on every ~30s internal slice without cross-slice KV caching; keep it concise
// and let --hotwords carry long lists of proper nouns.
pub const BUDGET_QWEN: usize = 240;
pub const BUDGET_DOUBAO: usize = 700;
pub const BUDGET_PROMPT: usize = 160;
/// CrispASR `--hotwords` is one comma-separated list; asr.rs passes at most this many.
pub const HOTWORD_CAP: usize = 60;

#[derive(Default, Clone, Debug)]
pub struct Meta {
    pub title: String,
    pub show: String,
    pub description: String,
    pub chapters: Vec<String>,
}

static TAGS: Lazy<Regex> = Lazy::new(|| Regex::new(r"<[^>]+>").unwrap());
static URL: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?i)(?:https?://|www\.)\S+|\b[\w.+-]+@[\w-]+\.[\w.-]+\b").unwrap());
static EMOJI: Lazy<Regex> = Lazy::new(|| Regex::new("[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}\u{200D}\u{2B50}\u{2B06}]").unwrap());
static STAMP: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?:^|[^\d:])((?:\d{1,2}:)?\d{1,2}:\d{2}(?::\d{2})?)(?:$|[^\d:])").unwrap());
static HASHTAG: Lazy<Regex> = Lazy::new(|| Regex::new(r"[#＃]([^\s#＃]+)").unwrap());
/// Lines that ask for something or advertise: they say nothing about what is spoken.
static BOILERPLATE: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?i)关注|订阅|转发|点赞|三连|投币|收藏|商务合作|合作联系|联系方式|微信|公众号|小红书|微博|抖音|赞助|广告|优惠|折扣|下载|APP|扫码|二维码|加群|入群|社群|版权|转载|免责|follow|subscribe|sponsor|patreon|discount|promo code|affiliate|business inquir|copyright|all rights|link in|click|my (?:course|book|newsletter)|instagram|twitter|facebook|tiktok|discord|spotify|apple podcasts").unwrap());
static BULLET: Lazy<Regex> = Lazy::new(|| Regex::new(r"^[\s\-–—•·*▪■●◆▶►>]+").unwrap());
static SPACES: Lazy<Regex> = Lazy::new(|| Regex::new(r"\s+").unwrap());
static WORDY: Lazy<Regex> = Lazy::new(|| Regex::new(r"[\w一-鿿]").unwrap());

/// The built-in AI vocabulary (`ai_lexicon.json`, shared with src/lib/proofread.ts): (right spelling, core).
static LEXICON: Lazy<Vec<(String, bool)>> = Lazy::new(|| {
    let v: serde_json::Value = serde_json::from_str(include_str!("ai_lexicon.json")).unwrap_or_default();
    v["terms"].as_array().into_iter().flatten()
        .filter_map(|x| Some((x["t"].as_str()?.trim().to_string(), x["core"].as_bool().unwrap_or(false))))
        .filter(|(t, _)| !t.is_empty())
        .collect()
});
/// Words that mark an episode as being about AI: then the core vocabulary joins its hotwords.
static AI_TOPIC: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?i)\bA\.?I\b|\bAGI\b|\bLLMs?\b|\bGPT|\bagents?\b|人工智能|大模型|智能体|机器学习|OpenAI|Anthropic|Claude|DeepSeek|Gemini|ChatGPT").unwrap());

/// Whether `hay` (lowercase) names `term` (lowercase). Latin terms must stand as whole words ("AI" is not in "said").
fn names(hay: &str, term: &str) -> bool {
    let latin = |c: Option<char>| c.is_some_and(|c| c.is_ascii_alphanumeric());
    hay.match_indices(term).any(|(i, _)| !latin(hay[..i].chars().next_back()) && !latin(hay[i + term.len()..].chars().next()))
}

/// Lexicon hotwords for an episode whose title, show and notes are `about`: the terms they name, then, when the
/// episode is about AI, the core terms.
pub fn lexicon_hotwords(about: &str) -> Vec<String> {
    let hay = about.to_lowercase();
    let named = LEXICON.iter().filter(|(t, _)| names(&hay, &t.to_lowercase())).map(|(t, _)| t.clone());
    let core: Vec<String> = if AI_TOPIC.is_match(about) { LEXICON.iter().filter(|(_, c)| *c).map(|(t, _)| t.clone()).collect() } else { vec![] };
    named.chain(core).collect()
}

fn unescape(s: &str) -> String {
    s.replace("&nbsp;", " ").replace("&amp;", "&").replace("&lt;", "<").replace("&gt;", ">").replace("&quot;", "\"").replace("&#39;", "'").replace("&#x27;", "'")
}

pub fn clean_line(line: &str) -> String {
    let s = unescape(&TAGS.replace_all(&unescape(line), " "));
    let s = URL.replace_all(&s, " ");
    let s = EMOJI.replace_all(&s, " ");
    let s = HASHTAG.replace_all(&s, "$1");
    let s = STAMP.replace_all(&s, |c: &regex::Captures| c[0].replace(&c[1], " "));
    let s = BULLET.replace(&s, "");
    let s: String = s.chars().map(|c| if c.is_control() { ' ' } else { c }).collect();
    SPACES.replace_all(&s, " ").trim_matches(|c: char| " \t|｜-–—:：,，;；".contains(c)).to_string()
}

/// Show-notes lines worth reading: cleaned, no boilerplate, no duplicates.
pub fn clean_lines(text: &str) -> Vec<String> {
    let text = Regex::new(r"(?i)</(?:p|li|h\d|blockquote|div)>|<br\s*/?>").unwrap().replace_all(text, "\n");
    let mut seen = std::collections::HashSet::new();
    text.split(['\r', '\n']).filter_map(|raw| {
        let line = clean_line(raw);
        if line.chars().count() < 2 || BOILERPLATE.is_match(&line) || !WORDY.is_match(&line) { return None; }
        let key: String = line.chars().filter(|c| c.is_alphanumeric()).collect::<String>().to_lowercase();
        seen.insert(key).then_some(line)
    }).collect()
}

fn compose(m: &Meta) -> (Vec<String>, Vec<String>, Vec<String>) {
    let head: Vec<String> = [clean_line(&m.title), clean_line(&m.show)].into_iter().filter(|x| !x.is_empty()).collect();
    let chapters = m.chapters.iter().take(40).map(|c| clean_line(c)).filter(|c| c.chars().count() >= 2).collect();
    (head, chapters, clean_lines(&m.description))
}

fn take_chars(s: &str, n: usize) -> String { s.chars().take(n).collect() }

/// For recognisers that read it whole (Qwen3-ASR, Doubao): who and what first, then as much of the rest as fits.
pub fn background(m: &Meta, limit: usize) -> String {
    let (head, chapters, description) = compose(m);
    let mut parts = Vec::new();
    if !head.is_empty() { parts.push(head.join("。")); }
    if !chapters.is_empty() {
        let mut chap = format!("章节：{}", chapters.join("；")); // i18n-ignore (sent to the recogniser)
        if !description.is_empty() {
            let chap_cap = (limit / 3).max(40);
            if chap.chars().count() > chap_cap {
                chap = format!("{}…", take_chars(&chap, chap_cap - 1));
            }
        }
        parts.push(chap);
    }
    parts.extend(description);
    let mut out = String::new();
    for part in parts {
        let used = out.chars().count();
        if limit < used + 9 { break; }
        let room = limit - used - 1;
        if !out.is_empty() { out.push('\n'); }
        if part.chars().count() <= room { out.push_str(&part) } else { out.push_str(&take_chars(&part, room - 1)); out.push('…'); }
    }
    out.trim().to_string()
}

/// For Whisper-style prompts, weighed at their end: the description (trimmed) first, then who and what last.
pub fn prompt(m: &Meta, limit: usize) -> String {
    let (head, _, description) = compose(m);
    let lead = take_chars(&description.join(" "), limit);
    let tail = if head.is_empty() { String::new() } else { format!("{}。", head.join("。")) };
    let text = SPACES.replace_all(&format!("{lead} {tail}"), " ").trim().to_string();
    let n = text.chars().count();
    if n <= limit { text } else { format!("…{}", text.chars().skip(n - (limit - 1)).collect::<String>()) }
}

/// Doubao's `corpus.context`: a JSON string whose context_data holds the background.
pub fn doubao(m: &Meta, hotwords: &[String]) -> String {
    let text = background(m, BUDGET_DOUBAO);
    let words: Vec<serde_json::Value> = hotwords.iter()
        .filter(|w| { let n = w.chars().count(); n >= 2 && if w.chars().any(|c| ('\u{4e00}'..='\u{9fff}').contains(&c)) { n <= 10 } else { n <= 30 } })
        .take(100).map(|w| serde_json::json!({ "word": w })).collect();
    if text.is_empty() && words.is_empty() { return String::new(); }
    let mut v = serde_json::json!({ "context_type": "dialog_ctx", "context_data": [{ "text": text }] });
    if !words.is_empty() { v["hotwords"] = serde_json::Value::Array(words); }
    v.to_string()
}

/// Hotwords from the episode glossary (blob "ctx") and the show glossary (blob "show-ctx", written by the front
/// end's showGlossary.ts): episode terms first (user terms lead there), then episode speakers, then show terms and
/// speakers, which help most before an episode has a ctx of its own; the built-in AI vocabulary fills what is left
/// (`lexicon_hotwords` of `about`, the episode's title, show and notes). Source forms only; a word with a comma
/// would split the CrispASR list, so it is dropped. Case-insensitive duplicates go; at most HOTWORD_CAP words.
pub fn hotwords(episode_ctx: Option<&str>, show_ctx: Option<&str>, about: &str) -> Vec<String> {
    let parse = |s: Option<&str>| s.and_then(|s| serde_json::from_str::<serde_json::Value>(s).ok()).unwrap_or_default();
    let (ep, show) = (parse(episode_ctx), parse(show_ctx));
    let field = |v: &serde_json::Value, list: &str, key: &str| -> Vec<String> {
        v[list].as_array().into_iter().flatten().filter_map(|x| x[key].as_str().map(|s| s.trim().to_string())).collect()
    };
    let mut seen = std::collections::HashSet::new();
    [field(&ep, "terms", "src"), field(&ep, "speakers", "name"), field(&show, "terms", "src"), field(&show, "speakers", "name"), lexicon_hotwords(about)]
        .into_iter()
        .flatten()
        .filter(|w| w.chars().count() >= 2 && !w.contains(',') && !w.contains('，'))
        .filter(|w| seen.insert(w.to_lowercase()))
        .take(HOTWORD_CAP)
        .collect()
}

/// Whether background text suits the spoken language: a Chinese prompt on English audio pulls it the wrong way.
pub fn fits_language(text: &str, language: &str) -> bool {
    let total = text.chars().count();
    let cjk = text.chars().filter(|c| ('\u{4e00}'..='\u{9fff}').contains(c)).count() * 100 > total * 15;
    text.is_empty() || (language == "en" && !cjk) || (matches!(language, "zh" | "ja" | "ko") && cjk) || !matches!(language, "en" | "zh" | "ja" | "ko")
}

/// The language background text is written in, for "auto": Chinese when CJK dominates, else English.
pub fn script_of(text: &str) -> &'static str {
    let total = text.chars().count().max(1);
    if text.chars().filter(|c| ('\u{4e00}'..='\u{9fff}').contains(c)).count() * 100 > total * 15 { "zh" } else { "en" }
}

/// When a recogniser echoes its prompt on silence or music, the cue is the prompt, not speech: drop it.
pub fn is_echo(cue: &str, background: &str) -> bool {
    let norm = |s: &str| s.chars().filter(|c| c.is_alphanumeric()).collect::<String>().to_lowercase();
    let (c, b) = (norm(cue), norm(background));
    let n = c.chars().count();
    if n < 8 || b.is_empty() { return false; }
    let cs: Vec<char> = c.chars().collect();
    let grams: Vec<String> = cs.windows(4).map(|w| w.iter().collect()).collect();
    let hit = grams.iter().filter(|g| b.contains(g.as_str())).count();
    hit * 100 >= grams.len() * 60
}

#[cfg(test)]
mod live {
    /// Prints the background built from a real episode's notes (SUBCAST_TEST_META: "title|notes" as sqlite printed it).
    #[test]
    #[ignore]
    fn build_from_real_notes() {
        let raw = std::fs::read_to_string(std::env::var("SUBCAST_TEST_META").unwrap()).unwrap();
        let (title, notes) = raw.split_once('|').unwrap();
        let m = super::Meta { title: title.into(), show: "词元之外 Next Token".into(), description: notes.into(), chapters: vec![] };
        std::fs::write("/tmp/asr-ab/context.txt", super::background(&m, super::BUDGET_QWEN)).unwrap();
        println!("{}", super::background(&m, super::BUDGET_QWEN));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn meta() -> Meta {
        Meta {
            title: "EP12 曾鸣：AI 时代的组织".into(),
            show: "乔木播客".into(),
            description: "<p>本期嘉宾：曾鸣，湖畔大学教育长</p><p>00:12 开场</p><p>关注我们的公众号获取更多</p><p>https://x.com/abc 链接</p><p>本期嘉宾：曾鸣，湖畔大学教育长</p><li>聊到 OpenAI 和 Anthropic 🚀</li>".into(),
            chapters: vec!["智能商业".into(), "".into()],
        }
    }
    #[test]
    fn cleans_notes() {
        let lines = clean_lines(&meta().description);
        assert_eq!(lines, vec!["本期嘉宾：曾鸣，湖畔大学教育长", "开场", "链接", "聊到 OpenAI 和 Anthropic"]);
    }
    #[test]
    fn background_puts_identity_first_and_fits() {
        let b = background(&meta(), BUDGET_QWEN);
        assert!(b.starts_with("EP12 曾鸣：AI 时代的组织。乔木播客\n章节：智能商业"), "{b}");
        assert!(b.contains("曾鸣，湖畔大学"));
        assert!(background(&meta(), 30).chars().count() <= 30);
    }
    #[test]
    fn background_reserves_room_for_description_when_chapters_are_long() {
        let m = Meta {
            title: "EP36 AI 在用：艺术家".into(),
            show: "诗梳风".into(),
            description: "今天的嘉宾是多媒体艺术家胡介鸣。胡老师 1957 年生于上海。".into(),
            chapters: (1..=14)
                .map(|i| format!("第{i}章：从画画到电脑交互装置与生成艺术的深度探讨内容"))
                .collect(),
        };
        let b = background(&m, BUDGET_QWEN);
        assert!(b.chars().count() <= BUDGET_QWEN);
        assert!(b.contains("胡介鸣"), "{b}");
        assert!(b.contains("章节："), "{b}");
    }
    #[test]
    fn prompt_ends_with_the_title() {
        let p = prompt(&meta(), 40);
        assert!(p.chars().count() <= 40);
        assert!(p.ends_with("EP12 曾鸣：AI 时代的组织。乔木播客。"), "{p}");
    }
    #[test]
    fn doubao_context_is_a_json_string() {
        let v: serde_json::Value = serde_json::from_str(&doubao(&meta(), &["曾鸣".into(), "Anthropic".into(), "这是一个超过十个字的中文热词啊".into()])).unwrap();
        assert_eq!(v["context_type"], "dialog_ctx");
        assert_eq!(v["hotwords"].as_array().unwrap().len(), 2);
    }
    #[test]
    fn hotwords_merge_episode_and_show_glossaries() {
        let ep = r#"{"terms":[{"src":"Claude Code","zh":"Claude Code","user":true},{"src":"a, b","zh":"x"}],"speakers":[{"name":"Dario Amodei"}]}"#;
        let show = r#"{"v":1,"terms":[{"src":"claude code","zh":"Claude Code","n":3},{"src":"TSMC","zh":"台积电","n":2}],"speakers":[{"name":"Lex Fridman","n":5}]}"#;
        assert_eq!(hotwords(Some(ep), Some(show), ""), ["Claude Code", "Dario Amodei", "TSMC", "Lex Fridman"]);
        assert_eq!(hotwords(None, Some(show), ""), ["claude code", "TSMC", "Lex Fridman"]);
        assert!(hotwords(Some("not json"), None, "").is_empty());
        let many = format!(r#"{{"terms":[{}]}}"#, (0..90).map(|i| format!(r#"{{"src":"term{i}"}}"#)).collect::<Vec<_>>().join(","));
        assert_eq!(hotwords(None, Some(&many), "").len(), HOTWORD_CAP);
    }
    #[test]
    fn lexicon_fills_ai_episodes_only() {
        // Named terms come first, whole words only ("said" holds no "AI").
        let named = lexicon_hotwords("A cooking show: she said Cursor was her favourite editor.");
        assert_eq!(named, ["Cursor"]);
        // An AI episode also gets the core terms; the glossary still leads and the cap holds.
        let ai = hotwords(Some(r#"{"terms":[{"src":"Next Token"}]}"#), None, "年终总结：AI 奇点已过？与归藏聊 Agent 和 Claude Code");
        assert_eq!(ai[0], "Next Token");
        for w in ["归藏", "Claude Code", "Anthropic", "DeepSeek"] { assert!(ai.iter().any(|x| x == w), "{w} missing"); }
        assert!(ai.len() <= HOTWORD_CAP);
        assert_eq!(ai.iter().filter(|x| x.as_str() == "Claude Code").count(), 1);
        assert!(lexicon_hotwords("A history of the Roman empire").is_empty());
    }

    #[test]
    fn language_and_echo() {
        assert!(!fits_language("本期嘉宾：曾鸣，湖畔大学教育长", "en"));
        assert!(fits_language("Guest: Dario Amodei, CEO of Anthropic", "en"));
        assert!(fits_language("本期嘉宾：曾鸣", "zh"));
        assert!(is_echo("本期嘉宾曾鸣湖畔大学教育长", "EP12 曾鸣：AI 时代的组织。本期嘉宾：曾鸣，湖畔大学教育长"));
        assert!(!is_echo("我们今天聊一聊组织的变化", "EP12 曾鸣：AI 时代的组织。本期嘉宾：曾鸣，湖畔大学教育长"));
    }
}
