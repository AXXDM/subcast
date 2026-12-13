//! Shared subtitles (subcast.qiaomu.ai): before transcribing we ask whether someone else already
//! shared this episode's subtitles, which skips the whole download + ASR pass; after transcribing
//! we upload ours so later listeners skip it too. Reading is always on; uploading follows the
//! "shareTranscripts" setting (default on). Uploads are anonymous: a random install id, no account.
use crate::model::{Episode, Segment, Transcript};
use crate::net;
use serde::{Deserialize, Serialize};
use std::time::Duration;

const API: &str = "https://subcast.qiaomu.ai/api/v1/transcripts";

// i18n-ignore-start (character sets for Simplified vs Traditional Chinese script detection)
const SC_ONLY: &str = "这为义乐书买乱争亚产亲仅从仓仪们众会伟传伤伦伪侠侣侦侧侨储兑关兴养兽内冈册写军农决况凉减凭凯击则刚创删别剂剑剧劝办务动励劲劳势勋区医华协单卖卫却厅历压厌厕县参双变叙叹启吴响哑哔问间闻闷闹阅阁阀开闭闪闲团园围国图圆场坚坝坟坠垒垦垫坛块声处备够头夹夺奋奖奥妇妈妆娄娇娱婴孙学宝实审宪宫宽宾寻导寿将专尔尘尝尧尴尽层届属屡岁岂岗岛峡币帅师帐带帮广庆庐库应庙庞废张弥弯弹强归当录彻径态总怼恋恒恳恶恼惨惯愤懒戏战户扩扫扬抚抛抢护报担拟拥拨择挣挤挥损换摆摇摊携摄攒敌数斋斩断无旧时旷显晋晓暂术杀杂权条来杨枪标栈栏树样档桥桩梦检楼樱欢欧残毕氢汇汉汤沟没沪浅测济浓涛涨润涩涡溃满滥滨滩潜灭灯灵灾灿炉点炼烂热烧爱爷牵牺状犹独狭狮狱猎猪猫献环现琐琼电画畅疗疯瘫皱盘卢睁瞒瞩矫矿码砖础礼积称稳穷窃窑竞笔笼简筹签类紧纠红约级纪纯纳纵纷纸纹线组细终经结绕绘给绝统继绩绪续维综绿缓编缘罗罢习翘联聪肃肠肤肿胁脉脏脑脱脸腾舆舰舱艰艺节茎荣药莱获营萧萨葱蒋蓝虽蛮补装裤观规视览觉誉计订认讨让训议讯记讲许论设访证评识诉词译试诗诚话诞该详语误说请诸诺读谁课调谅谈谊谋谓谜谢谨艳贝负贡财责贤败货质贪贫购贯贴贵贷贸费贺贼资赏赔赖赚赛赞赠赢赵趋跃踪车轨转轮轰轻载较辅辆辈辉辞辩边达迁过迈运进远违连迟选逊递逻遗遥邓邮邻郑酿释鉴针钉钟钢钥钦钱钻铁铃铜铝铭银锁错锡锦键镜长门阳阴阵阶际陆陈险随隐隶难雏雾静韦韩韵页顶项顺须顾预领颇频颗题颜额风飘飞饥饭饮饰饱饼馆马驱驳验骑骗骚鱼鲁鲜鸟鸡鸣鸭鸿鹅麦黄齐齿龙龟";
const TC_ONLY: &str = "這為義樂書買亂爭亞產親僅從倉儀們眾會偉傳傷倫偽俠侶偵側僑儲兌關興養獸內岡冊寫軍農決況涼減憑凱擊則剛創刪別劑劍劇勸辦務動勵勁勞勢勳區醫華協單賣衛卻廳歷壓厭廁縣參雙變敘歎啟吳響啞嗶問間聞悶鬧閱閣閥開閉閃閒團園圍國圖圓場堅壩墳墜壘墾墊壇塊聲處備夠頭夾奪奮獎奧婦媽妝婁嬌娛嬰孫學寶實審憲宮寬賓尋導壽將專爾塵嘗堯尷盡層屆屬屢歲豈崗島峽幣帥師帳帶幫廣慶廬庫應廟龐廢張彌彎彈強歸當錄徹徑態總懟戀恆懇惡惱慘慣憤懶戲戰戶擴掃揚撫拋搶護報擔擬擁撥擇掙擠揮損換擺搖攤攜攝攢敵數齋斬斷無舊時曠顯晉曉暫術殺雜權條來楊槍標棧欄樹樣檔橋樁夢檢樓櫻歡歐殘畢氫匯漢湯溝沒滬淺測濟濃濤漲潤澀渦潰滿濫濱灘潛滅燈靈災燦爐點煉爛熱燒愛爺牽犧狀猶獨狹獅獄獵豬貓獻環現瑣瓊電畫暢療瘋癱皺盤盧睜瞞矚矯礦碼磚礎禮積稱穩窮竊窯競筆籠簡籌簽類緊糾紅約級紀純納縱紛紙紋線組細終經結繞繪給絕統繼績緒續維綜綠緩編緣羅罷習翹聯聰肅腸膚腫脅脈臟腦脫臉騰輿艦艙艱藝節莖榮藥萊獲營蕭薩蔥蔣藍雖蠻補裝褲觀規視覽覺譽計訂認討讓訓議訊記講許論設訪證評識訴詞譯試詩誠話誕該詳語誤說請諸諾讀誰課調諒談誼謀謂謎謝謹豔貝負貢財責賢敗貨質貪貧購貫貼貴貸貿費賀賊資賞賠賴賺賽讚贈贏趙趨躍蹤車軌轉輪轟輕載較輔輛輩輝辭辯邊達遷過邁運進遠違連遲選遜遞邏遺遙鄧郵鄰鄭釀釋鑑針釘鐘鋼鑰欽錢鑽鐵鈴銅鋁銘銀鎖錯錫錦鍵鏡長門陽陰陣階際陸陳險隨隱隸難雛霧靜韋韓韻頁頂項順須顧預領頗頻顆題顏額風飄飛饑飯飲飾飽餅館馬驅駁驗騎騙騷魚魯鮮鳥雞鳴鴨鴻鵝麥黃齊齒龍龜";
// i18n-ignore-end

pub use crate::lang::{normalize_ui_lang, normalize_zh_lang};

pub fn detect_zh_script(text: &str) -> Option<&'static str> {
    let (mut sc, mut tc) = (0usize, 0usize);
    for ch in text.chars().take(8000) {
        if SC_ONLY.contains(ch) {
            sc += 1;
        } else if TC_ONLY.contains(ch) {
            tc += 1;
        }
    }
    if tc >= 5 && tc >= sc * 2 {
        Some("zh-TW")
    } else if sc >= 5 && sc >= tc * 2 {
        Some("zh-CN")
    } else {
        None
    }
}

pub fn detect_zh_script_segments(segs: &[Segment]) -> Option<&'static str> {
    let mut buf = String::new();
    for s in segs.iter().take(200) {
        if buf.chars().count() >= 8000 {
            break;
        }
        buf.push_str(&s.text);
        buf.push(' ');
    }
    detect_zh_script(&buf)
}

pub fn detect_zh_script_items(items: &[Option<String>]) -> Option<&'static str> {
    let mut buf = String::new();
    for item in items.iter().flatten().take(200) {
        if buf.chars().count() >= 8000 {
            break;
        }
        buf.push_str(item);
        buf.push(' ');
    }
    detect_zh_script(&buf)
}

fn sha1_hex(s: &str) -> String {
    use sha1::Digest;
    hex::encode(sha1::Sha1::digest(s.as_bytes()))
}

/// 1–4 keys that identify the same episode across installs (any one match is enough server-side).
pub fn keys(ep: &Episode) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    if let Some(v) = &ep.video_id { out.push(format!("yt:{v}")); }
    if matches!(ep.transcript_type.as_deref(), Some("qiaomu") | Some("qiaomu-rss") | Some("podscribe")) && !ep.guid.is_empty() {
        out.push(format!("qm:{}", ep.guid));
    }
    if !ep.guid.is_empty() { out.push(format!("guid:{}", sha1_hex(&ep.guid))); }
    if let Some(a) = &ep.audio_url { out.push(format!("audio:{}", sha1_hex(a))); }
    out.truncate(4);
    out
}

#[derive(Deserialize)]
pub struct SharedTranslation {
    pub lang: String,
    #[serde(default)]
    pub tier: Option<String>,
    #[serde(default, rename = "promptVersion")]
    pub prompt_version: Option<u32>,
    pub items: Vec<Option<String>>,
}

/// The audio file a shared version was made from (servers from 0.3.0 on).
#[derive(Deserialize, Default)]
pub struct SharedAudio {
    pub bytes: u64,
    #[serde(default)]
    pub etag: String,
    pub secs: f64,
    #[serde(default)]
    pub fp: bool,
}

#[derive(Deserialize)]
pub struct Shared {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub audio: Option<SharedAudio>,
    pub source: String,
    pub language: String,
    pub segments: Vec<Segment>,
    pub translation: Option<SharedTranslation>,
}

/// The best shared version for these keys and target language, if the server has one. Network problems are
/// silent: they just mean "transcribe it yourself".
pub async fn lookup(keys: &[String], lang: &str) -> Option<Shared> {
    if keys.is_empty() { return None; }
    let mut qs = keys.iter().map(|k| format!("key={}", urlencoding::encode(k))).collect::<Vec<_>>().join("&");
    if !lang.is_empty() {
        qs.push_str(&format!("&lang={}", urlencoding::encode(lang)));
    }
    let resp = net::client().get(format!("{API}?{qs}")).timeout(Duration::from_secs(8)).send().await.ok()?;
    if !resp.status().is_success() { return None; }
    let hit: Shared = resp.json().await.ok()?;
    (!hit.segments.is_empty()).then_some(hit)
}

/// Which of these key lists (one per episode) the shared library has subtitles for, by index. One
/// request for a whole list of episodes; an older server or a network problem just means "none known".
pub async fn existing(lists: &[Vec<String>], lang: &str) -> Vec<bool> {
    let mut out = vec![false; lists.len()];
    let all: Vec<&String> = lists.iter().flatten().collect();
    for chunk in all.chunks(400) {
        let body = serde_json::json!({ "keys": chunk, "lang": lang });
        let Ok(resp) = net::client().post(format!("{API}/exists")).json(&body).timeout(Duration::from_secs(8)).send().await else { break };
        if !resp.status().is_success() { break; }
        #[derive(Deserialize)]
        struct Found { found: Vec<String> }
        let Ok(f) = resp.json::<Found>().await else { break };
        // The server normalizes keys (lowercased hashes); ours are already in that form.
        for (i, keys) in lists.iter().enumerate() { if keys.iter().any(|k| f.found.contains(k)) { out[i] = true; } }
    }
    out
}

const GUIDES: &str = "https://subcast.qiaomu.ai/api/v1/guides";
const ARTICLES: &str = "https://subcast.qiaomu.ai/api/v1/articles";
const CHAPTERS: &str = "https://subcast.qiaomu.ai/api/v1/chapters";

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SharedChapter {
    pub start: f64,
    pub title: String,
}

async fn lookup_doc(endpoint: &str, keys: &[String], lang: &str) -> Option<String> {
    if keys.is_empty() { return None; }
    let mut qs = keys.iter().map(|k| format!("key={}", urlencoding::encode(k))).collect::<Vec<_>>().join("&");
    if !lang.is_empty() {
        qs.push_str(&format!("&lang={}", urlencoding::encode(lang)));
    }
    let resp = net::client().get(format!("{endpoint}?{qs}")).timeout(Duration::from_secs(8)).send().await.ok()?;
    if !resp.status().is_success() { return None; }
    #[derive(Deserialize)]
    struct Hit { text: String }
    let hit: Hit = resp.json().await.ok()?;
    (!hit.text.trim().is_empty()).then_some(hit.text)
}

async fn upload_doc(endpoint: &str, keys: &[String], title: &str, show: &str, lang: &str, model: &str, text: &str, install: String) -> anyhow::Result<String> {
    let body = serde_json::json!({ "keys": keys, "title": title, "show": show, "lang": lang, "model": model, "text": text,
        "client": { "app": "subcast", "version": env!("CARGO_PKG_VERSION"), "install": install } });
    let resp = net::client().post(endpoint).json(&body).timeout(Duration::from_secs(20)).send().await?;
    if !resp.status().is_success() { anyhow::bail!("shared docs: HTTP {}", resp.status()); }
    let v: serde_json::Value = resp.json().await?;
    Ok(v["action"].as_str().unwrap_or("").to_string())
}

/// Someone's 导读 for this episode in `lang` (Markdown), if shared.
pub async fn lookup_guide(keys: &[String], lang: &str) -> Option<String> {
    lookup_doc(GUIDES, keys, lang).await
}

/// Shares a 导读 we made (anonymous, like transcripts). Returns the server's action.
pub async fn upload_guide(keys: &[String], title: &str, show: &str, lang: &str, model: &str, text: &str, install: String) -> anyhow::Result<String> {
    upload_doc(GUIDES, keys, title, show, lang, model, text, install).await
}

/// Someone's 精读长文 for this episode in `lang` (Markdown), if shared.
pub async fn lookup_article(keys: &[String], lang: &str) -> Option<String> {
    lookup_doc(ARTICLES, keys, lang).await
}

/// Shares a 精读长文 we made (anonymous, like guides). Returns the server's action.
pub async fn upload_article(keys: &[String], title: &str, show: &str, lang: &str, model: &str, text: &str, install: String) -> anyhow::Result<String> {
    upload_doc(ARTICLES, keys, title, show, lang, model, text, install).await
}

/// Someone's AI chapters for this episode in `lang`, if shared.
pub async fn lookup_chapters(keys: &[String], lang: &str) -> Option<Vec<SharedChapter>> {
    if keys.is_empty() { return None; }
    let mut qs = keys.iter().map(|k| format!("key={}", urlencoding::encode(k))).collect::<Vec<_>>().join("&");
    if !lang.is_empty() {
        qs.push_str(&format!("&lang={}", urlencoding::encode(lang)));
    }
    let resp = net::client().get(format!("{CHAPTERS}?{qs}")).timeout(Duration::from_secs(8)).send().await.ok()?;
    if !resp.status().is_success() { return None; }
    #[derive(Deserialize)]
    struct Hit { chapters: Vec<SharedChapter> }
    let hit: Hit = resp.json().await.ok()?;
    (hit.chapters.len() >= 2).then_some(hit.chapters)
}

/// Shares AI-generated chapters for this episode (anonymous, per-language).
pub async fn upload_chapters(
    keys: &[String],
    title: &str,
    show: &str,
    lang: &str,
    model: &str,
    chapters: &[SharedChapter],
    install: String,
) -> anyhow::Result<String> {
    let body = serde_json::json!({
        "keys": keys,
        "title": title,
        "show": show,
        "lang": lang,
        "model": model,
        "chapters": chapters,
        "client": { "app": "subcast", "version": env!("CARGO_PKG_VERSION"), "install": install }
    });
    let resp = net::client().post(CHAPTERS).json(&body).timeout(Duration::from_secs(15)).send().await?;
    if !resp.status().is_success() { anyhow::bail!("shared chapters: HTTP {}", resp.status()); }
    let v: serde_json::Value = resp.json().await?;
    Ok(v["action"].as_str().unwrap_or("").to_string())
}

#[derive(Serialize)]
struct UploadTranslation {
    lang: String,
    engine: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    tier: Option<String>,
    #[serde(rename = "promptVersion", skip_serializing_if = "Option::is_none")]
    prompt_version: Option<u32>,
    #[serde(skip_serializing_if = "String::is_empty")]
    model: String,
    items: Vec<Option<String>>,
}

#[derive(Serialize)]
struct ClientInfo {
    app: &'static str,
    version: &'static str,
    install: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct UploadAudio<'a> {
    bytes: u64,
    etag: &'a str,
    secs: f64,
    fp_algo: &'static str,
    fp: &'a str,
}

/// The server takes only start, end and text per line, and rejects any other field (400 unknown_field).
/// Word timings and speaker labels stay on this device.
#[derive(Serialize)]
struct UploadSegment<'a> {
    start: f64,
    end: f64,
    text: &'a str,
}

fn upload_segments(segments: &[Segment]) -> Vec<UploadSegment<'_>> {
    segments.iter().map(|s| UploadSegment { start: s.start, end: s.end, text: &s.text }).collect()
}

#[derive(Serialize)]
struct Upload<'a> {
    keys: &'a [String],
    title: &'a str,
    show: &'a str,
    duration: f64,
    source: &'a str,
    model: &'a str,
    language: &'a str,
    segments: &'a [UploadSegment<'a>],
    translation: Option<UploadTranslation>,
    client: ClientInfo,
    #[serde(skip_serializing_if = "Option::is_none")]
    audio: Option<UploadAudio<'a>>,
}

#[derive(Deserialize)]
struct UploadReply {
    action: Option<String>,
}

/// What the upload is for: the engine that produced the subtitles, for quality scoring.
pub struct UploadMeta {
    pub title: String,
    pub show: String,
    pub duration: f64,
    pub source: String,
    pub model: String,
    pub language: String,
    pub install: String,
    /// Cached Chinese translations, one per segment, when at least 60% of the lines have one.
    pub translation: Option<(String, Vec<Option<String>>)>,
    /// The audio the segments were timed against, with its fingerprint.
    pub audio: Option<crate::align::AudioRef>,
}

/// Upload the transcript we just made. Returns the server's action ("created", "confirmed", …).
pub async fn upload(keys: &[String], meta: UploadMeta, segments: &[Segment]) -> anyhow::Result<String> {
    upload_with(keys, meta, segments, "google", "").await
}

/// Like `upload`, naming the translation's engine (llm | google) and model.
pub async fn upload_with(keys: &[String], meta: UploadMeta, segments: &[Segment], engine: &str, tr_model: &str) -> anyhow::Result<String> {
    upload_with_tier(keys, meta, segments, engine, tr_model, None, None).await
}

/// Like `upload_with`, also tagging translation `tier` (google | fast | refined) and `prompt_version`.
pub async fn upload_with_tier(
    keys: &[String],
    meta: UploadMeta,
    segments: &[Segment],
    engine: &str,
    tr_model: &str,
    tier: Option<&str>,
    prompt_version: Option<u32>,
) -> anyhow::Result<String> {
    let audio = meta.audio.as_ref().and_then(|a| Some(UploadAudio {
        bytes: a.bytes, etag: &a.etag, secs: a.secs, fp_algo: crate::align::FP_ALGO, fp: a.fp.as_deref()?,
    }));
    let slim = upload_segments(segments);
    let send = |t: Option<String>, pv: Option<u32>, tr: Option<(String, Vec<Option<String>>)>| {
        let body = Upload {
            keys,
            title: &meta.title,
            show: &meta.show,
            duration: meta.duration,
            source: &meta.source,
            model: &meta.model,
            language: &meta.language,
            segments: &slim,
            translation: tr.map(|(lang, items)| UploadTranslation {
                lang, engine: engine.into(), tier: t, prompt_version: pv, model: tr_model.into(), items,
            }),
            client: ClientInfo { app: "subcast", version: env!("CARGO_PKG_VERSION"), install: meta.install.clone() },
            audio: audio.as_ref().map(|a| UploadAudio { bytes: a.bytes, etag: a.etag, secs: a.secs, fp_algo: a.fp_algo, fp: a.fp }),
        };
        net::client().post(API).json(&body).timeout(Duration::from_secs(30)).send()
    };
    let tr_orig = meta.translation;
    let resp = send(tier.map(str::to_string), prompt_version, tr_orig.clone()).await?;
    let resp = if resp.status().as_u16() == 400 && (tier.is_some() || prompt_version.is_some()) {
        let text = resp.text().await.unwrap_or_default();
        if text.contains("unknown field") {
            send(None, None, tr_orig).await?
        } else {
            anyhow::bail!("shared transcripts: HTTP 400 {text}");
        }
    } else {
        resp
    };
    if !resp.status().is_success() { anyhow::bail!("shared transcripts: HTTP {}", resp.status()); }
    let reply: UploadReply = resp.json().await?;
    Ok(reply.action.unwrap_or_default())
}

/// The fingerprint of the audio a shared version was made from.
pub async fn fingerprint(id: &str) -> Option<Vec<u32>> {
    if id.is_empty() { return None; }
    let resp = net::client().get(format!("{API}/{}/fingerprint", urlencoding::encode(id))).timeout(Duration::from_secs(20)).send().await.ok()?;
    if !resp.status().is_success() { return None; }
    #[derive(Deserialize)]
    struct Fp { algo: String, fp: String }
    let f: Fp = resp.json().await.ok()?;
    (f.algo == crate::align::FP_ALGO).then(|| crate::align::decode_fp(&f.fp)).flatten()
}

/// The transcript we hand back when the shared library has this episode. Translation items, when
/// present, are dropped into the same cache translate_texts uses, so the subtitle tab shows them.
pub fn into_transcript(episode_id: &str, hit: Shared) -> Transcript {
    Transcript { episode_id: episode_id.into(), source: format!("shared:{}", hit.source), language: hit.language, segments: hit.segments }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn upload_sends_only_start_end_text() {
        let seg = Segment {
            start: 1.0,
            end: 2.0,
            text: "你好".into(),
            words: Some(vec![crate::model::WordTiming { s: 1.0, e: 2.0, w: "你好".into(), score: None, sb: None, eb: None }]),
            speaker: Some("A".into()),
        };
        let v = serde_json::to_value(upload_segments(&[seg])).unwrap();
        assert_eq!(v, serde_json::json!([{ "start": 1.0, "end": 2.0, "text": "你好" }]));
    }

    #[test]
    fn episode_keys() {
        let ep = Episode {
            guid: "abc123".into(),
            audio_url: Some("https://media.example.com/ep1.mp3".into()),
            video_id: Some("tBMlXQIrYK4".into()),
            transcript_type: Some("qiaomu-rss".into()),
            ..Default::default()
        };
        let ks = keys(&ep);
        assert_eq!(ks.len(), 4, "{ks:?}");
        assert_eq!(ks[0], "yt:tBMlXQIrYK4");
        assert_eq!(ks[1], "qm:abc123");
        assert!(ks[2].starts_with("guid:") && ks[2].len() == 5 + 40);
        assert!(ks[3].starts_with("audio:") && ks[3].len() == 6 + 40);
        // A plain podcast episode: guid + audio only.
        let ep2 = Episode { guid: "g".into(), audio_url: Some("a".into()), ..Default::default() };
        assert_eq!(keys(&ep2).len(), 2);
        // No identifiers at all: no keys, no lookup.
        assert!(keys(&Episode::default()).is_empty());
    }

    #[test]
    fn script_detection_and_lang_normalization() {
        for ch in SC_ONLY.chars() {
            assert!(!TC_ONLY.contains(ch), "overlap char {ch}");
        }
        assert_eq!(normalize_zh_lang("zh"), Some("zh-CN"));
        assert_eq!(normalize_zh_lang("zh-Hans"), Some("zh-CN"));
        assert_eq!(normalize_zh_lang("zh_TW"), Some("zh-TW"));
        assert_eq!(normalize_zh_lang("zh-Hant"), Some("zh-TW"));
        assert_eq!(normalize_zh_lang("en"), None);
        assert_eq!(normalize_ui_lang("auto"), "zh-CN");
        assert_eq!(normalize_ui_lang("zh-Hant"), "zh-TW");
        assert_eq!(normalize_ui_lang("en-US"), "en");
        assert_eq!(
            detect_zh_script("这期节目讨论人工智能与软件开发的发展趋势，以及开源社区如何协作。"),
            Some("zh-CN")
        );
        assert_eq!(
            detect_zh_script("這期節目討論人工智慧與軟體開發的發展趨勢，以及開源社群如何協作。"),
            Some("zh-TW")
        );
        assert_eq!(detect_zh_script("Hello world from SubCast"), None);
    }
}
