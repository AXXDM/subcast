// Canonical language normalization and Simplified vs Traditional Chinese script detection.
// SC_ONLY and TC_ONLY are strictly disjoint (verified by Big5/GB2312 exclusivity and unit test):
// no character in SC_ONLY appears in standard Traditional Chinese, and vice versa.

export const SC_ONLY =
  '这为义乐书买乱争亚产亲仅从仓仪们众会伟传伤伦伪侠侣侦侧侨储兑关兴养兽内冈册写军农决况凉减凭凯击则刚创删别剂剑剧劝办务动励劲劳势勋区医华协单卖卫却厅历压厌厕县参双变叙叹启吴响哑哔问间闻闷闹阅阁阀开闭闪闲团园围国图圆场坚坝坟坠垒垦垫坛块声处备够头夹夺奋奖奥妇妈妆娄娇娱婴孙学宝实审宪宫宽宾寻导寿将专尔尘尝尧尴尽层届属屡岁岂岗岛峡币帅师帐带帮广庆庐库应庙庞废张弥弯弹强归当录彻径态总怼恋恒恳恶恼惨惯愤懒戏战户扩扫扬抚抛抢护报担拟拥拨择挣挤挥损换摆摇摊携摄攒敌数斋斩断无旧时旷显晋晓暂术杀杂权条来杨枪标栈栏树样档桥桩梦检楼樱欢欧残毕氢汇汉汤沟没沪浅测济浓涛涨润涩涡溃满滥滨滩潜灭灯灵灾灿炉点炼烂热烧爱爷牵牺状犹独狭狮狱猎猪猫献环现琐琼电画畅疗疯瘫皱盘卢睁瞒瞩矫矿码砖础礼积称稳穷窃窑竞笔笼简筹签类紧纠红约级纪纯纳纵纷纸纹线组细终经结绕绘给绝统继绩绪续维综绿缓编缘罗罢习翘联聪肃肠肤肿胁脉脏脑脱脸腾舆舰舱艰艺节茎荣药莱获营萧萨葱蒋蓝虽蛮补装裤观规视览觉誉计订认讨让训议讯记讲许论设访证评识诉词译试诗诚话诞该详语误说请诸诺读谁课调谅谈谊谋谓谜谢谨艳贝负贡财责贤败货质贪贫购贯贴贵贷贸费贺贼资赏赔赖赚赛赞赠赢赵趋跃踪车轨转轮轰轻载较辅辆辈辉辞辩边达迁过迈运进远违连迟选逊递逻遗遥邓邮邻郑酿释鉴针钉钟钢钥钦钱钻铁铃铜铝铭银锁错锡锦键镜长门阳阴阵阶际陆陈险随隐隶难雏雾静韦韩韵页顶项顺须顾预领颇频颗题颜额风飘飞饥饭饮饰饱饼馆马驱驳验骑骗骚鱼鲁鲜鸟鸡鸣鸭鸿鹅麦黄齐齿龙龟';

export const TC_ONLY =
  '這為義樂書買亂爭亞產親僅從倉儀們眾會偉傳傷倫偽俠侶偵側僑儲兌關興養獸內岡冊寫軍農決況涼減憑凱擊則剛創刪別劑劍劇勸辦務動勵勁勞勢勳區醫華協單賣衛卻廳歷壓厭廁縣參雙變敘歎啟吳響啞嗶問間聞悶鬧閱閣閥開閉閃閒團園圍國圖圓場堅壩墳墜壘墾墊壇塊聲處備夠頭夾奪奮獎奧婦媽妝婁嬌娛嬰孫學寶實審憲宮寬賓尋導壽將專爾塵嘗堯尷盡層屆屬屢歲豈崗島峽幣帥師帳帶幫廣慶廬庫應廟龐廢張彌彎彈強歸當錄徹徑態總懟戀恆懇惡惱慘慣憤懶戲戰戶擴掃揚撫拋搶護報擔擬擁撥擇掙擠揮損換擺搖攤攜攝攢敵數齋斬斷無舊時曠顯晉曉暫術殺雜權條來楊槍標棧欄樹樣檔橋樁夢檢樓櫻歡歐殘畢氫匯漢湯溝沒滬淺測濟濃濤漲潤澀渦潰滿濫濱灘潛滅燈靈災燦爐點煉爛熱燒愛爺牽犧狀猶獨狹獅獄獵豬貓獻環現瑣瓊電畫暢療瘋癱皺盤盧睜瞞矚矯礦碼磚礎禮積稱穩窮竊窯競筆籠簡籌簽類緊糾紅約級紀純納縱紛紙紋線組細終經結繞繪給絕統繼績緒續維綜綠緩編緣羅罷習翹聯聰肅腸膚腫脅脈臟腦脫臉騰輿艦艙艱藝節莖榮藥萊獲營蕭薩蔥蔣藍雖蠻補裝褲觀規視覽覺譽計訂認討讓訓議訊記講許論設訪證評識訴詞譯試詩誠話誕該詳語誤說請諸諾讀誰課調諒談誼謀謂謎謝謹豔貝負貢財責賢敗貨質貪貧購貫貼貴貸貿費賀賊資賞賠賴賺賽讚贈贏趙趨躍蹤車軌轉輪轟輕載較輔輛輩輝辭辯邊達遷過邁運進遠違連遲選遜遞邏遺遙鄧郵鄰鄭釀釋鑑針釘鐘鋼鑰欽錢鑽鐵鈴銅鋁銘銀鎖錯錫錦鍵鏡長門陽陰陣階際陸陳險隨隱隸難雛霧靜韋韓韻頁頂項順須顧預領頗頻顆題顏額風飄飛饑飯飲飾飽餅館馬驅駁驗騎騙騷魚魯鮮鳥雞鳴鴨鴻鵝麥黃齊齒龍龜';

const SC_SET = new Set(SC_ONLY);
const TC_SET = new Set(TC_ONLY);

export function detectZhScript(text) {
  if (typeof text !== 'string' || !text) return null;
  let sc = 0;
  let tc = 0;
  const limit = Math.min(text.length, 8000);
  for (let i = 0; i < limit; i++) {
    const ch = text[i];
    if (SC_SET.has(ch)) sc++;
    else if (TC_SET.has(ch)) tc++;
  }
  if (tc >= 5 && tc >= sc * 2) return 'zh-TW';
  if (sc >= 5 && sc >= tc * 2) return 'zh-CN';
  return null;
}

export function normalizeZhLang(raw) {
  if (typeof raw !== 'string') return null;
  const l = raw.trim().toLowerCase().replace(/_/g, '-');
  if (l === 'zh' || l === 'zh-cn' || l === 'zh-hans' || l === 'zh-sg') return 'zh-CN';
  if (l === 'zh-tw' || l === 'zh-hant' || l === 'zh-hk' || l === 'zh-mo') return 'zh-TW';
  return null;
}

export function normalizeGuideLang(raw) {
  if (typeof raw !== 'string') return null;
  const l = raw.trim().toLowerCase().replace(/_/g, '-');
  if (!l) return null;
  if (l === 'zh' || l.startsWith('zh-')) return normalizeZhLang(l);
  if (l === 'en' || l.startsWith('en-')) return 'en';
  if (l === 'ja' || l.startsWith('ja-')) return 'ja';
  return null;
}

export function resolveChineseLang(declared, text) {
  if (typeof declared === 'string' && declared.toLowerCase().startsWith('zh')) {
    return detectZhScript(text) || normalizeZhLang(declared) || 'zh-CN';
  }
  if (declared === 'auto' && typeof text === 'string' && (text.match(/[\u4e00-\u9fff]/g) ?? []).length >= 10) {
    return detectZhScript(text) || 'zh-CN';
  }
  return declared;
}
