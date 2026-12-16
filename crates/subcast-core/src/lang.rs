//! UI-language normalisation. Pure string work, so the phone and the desktop agree on it
//! without pulling in the desktop-only `shared` module (which needs audio fingerprints).

pub fn normalize_zh_lang(raw: &str) -> Option<&'static str> {
    let l = raw.trim().to_ascii_lowercase().replace('_', "-");
    match l.as_str() {
        "zh" | "zh-cn" | "zh-hans" | "zh-sg" => Some("zh-CN"),
        "zh-tw" | "zh-hant" | "zh-hk" | "zh-mo" => Some("zh-TW"),
        _ => None,
    }
}

pub fn normalize_ui_lang(raw: &str) -> String {
    let l = raw.trim().to_ascii_lowercase().replace('_', "-");
    if l.is_empty() || l == "auto" {
        return "zh-CN".into();
    }
    if l == "zh" || l.starts_with("zh-") {
        return normalize_zh_lang(&l).unwrap_or("zh-CN").to_string();
    }
    if l == "en" || l.starts_with("en-") {
        return "en".into();
    }
    if l == "ja" || l.starts_with("ja-") {
        return "ja".into();
    }
    "zh-CN".into()
}
