// Run: node src/lib/refine.test.ts (Node 22.6+ runs TypeScript directly).
import { test } from "node:test";
import assert from "node:assert/strict";
import type { Segment } from "./api.ts";
import {
  canSwap, caughtUp, checkCandidate, consistencyPass, defaultRefineConcurrency, findInconsistent, groupScenes, overSpeed,
  parseCritic, refineScene, sceneOrder, sceneReady, type RefineAsk, type RefineLine,
} from "./refine.ts";
import { stripLeadingSpeakerDash } from "./lineProtocol.ts";

/** n segments of `len` seconds, back to back with `gap` seconds between; every `endEvery`-th ends a sentence. */
function segs(n: number, len = 4, gap = 0.2, endEvery = 3, pauses: Record<number, number> = {}): Segment[] {
  const out: Segment[] = [];
  let t = 0;
  for (let i = 0; i < n; i++) {
    out.push({ start: t, end: t + len, text: `line ${i} words here${(i + 1) % endEvery === 0 ? "." : ""}` });
    t += len + gap + (pauses[i] ?? 0);
  }
  return out;
}

test("scenes cover every line once, in order, within the length limits", () => {
  const s = segs(300);
  const scenes = groupScenes(s);
  assert.equal(scenes[0].first, 0);
  assert.equal(scenes[scenes.length - 1].last, 299);
  for (let i = 1; i < scenes.length; i++) assert.equal(scenes[i].first, scenes[i - 1].last + 1);
  for (const sc of scenes.slice(0, -1)) {
    assert.ok(sc.end - sc.start >= 120, `scene too short: ${sc.end - sc.start}`);
    assert.ok(sc.end - sc.start <= 300 + 4, `scene too long: ${sc.end - sc.start}`);
  }
});

test("a scene ends at a sentence end followed by a long pause once it is long enough", () => {
  const s = segs(120, 4, 0.2, 3, { 35: 2 }); // line 35 ends a sentence (36 % 3 == 0) and a 2.2s pause follows
  const scenes = groupScenes(s);
  assert.equal(scenes[0].last, 35);
});

test("a forced cut prefers a sentence end", () => {
  const s = segs(200, 4, 0.2, 7);
  for (const sc of groupScenes(s).slice(0, -1)) assert.match(s[sc.last].text, /\.$/);
});

test("a short tail joins the scene before it", () => {
  const s = segs(80); // ~334s: one scene would pass 300s, the 5-line remainder is too short to stand alone
  const scenes = groupScenes(s);
  assert.ok(scenes.every((sc) => sc.end - sc.start >= 60), JSON.stringify(scenes));
});

test("refine order starts at the playhead scene and wraps to the start", () => {
  const scenes = [0, 1, 2, 3].map((i) => ({ first: i * 10, last: i * 10 + 9, start: i * 100, end: i * 100 + 100 }));
  assert.deepEqual(sceneOrder(scenes, 150), [1, 2, 3, 0]);
  assert.deepEqual(sceneOrder(scenes, 0), [0, 1, 2, 3]);
  assert.deepEqual(sceneOrder(scenes, 999), [0, 1, 2, 3]);
});

test("fast tier caught up only when the lines ahead are translated; scenes wait for drafts", () => {
  const s = segs(30);
  const items: (string | null)[] = s.map(() => "译文");
  assert.equal(caughtUp(s, items, 10), true);
  items[5] = null; // starts at 21s, within 60s of the playhead
  assert.equal(caughtUp(s, items, 10), false);
  assert.equal(caughtUp(s, items, 90), true);
  const sc = { first: 0, last: 9, start: 0, end: 42 };
  assert.equal(sceneReady(sc, s, items, true), false);
  assert.equal(sceneReady(sc, s, items, false), true);
});

test("a line on screen or about to show is not swapped", () => {
  const seg = { start: 10, end: 14, text: "x" };
  assert.equal(canSwap(seg, 12), false);
  assert.equal(canSwap(seg, 8.5), false);
  assert.equal(canSwap(seg, 7), true);
  assert.equal(canSwap(seg, 14.3), false);
  assert.equal(canSwap(seg, 15), true);
});

test("reading speed counts characters but not spaces", () => {
  assert.equal(overSpeed("一二三四五六七八九十", 1), true);
  assert.equal(overSpeed("一二三 四五六", 1), false);
  assert.equal(overSpeed("任何", 0), false);
});

test("deterministic checks keep the draft when a rewrite breaks it", () => {
  const src = "We raised 30 million dollars in 2021.";
  const base = "我们在2021年融了3000万美元。";
  assert.equal(checkCandidate(src, base, "我们2021年融到了3000万美元。"), null);
  assert.equal(checkCandidate(src, base, ""), "empty");
  assert.equal(checkCandidate(src, base, "ZH: 我们融了钱"), "protocol leak");
  assert.equal(checkCandidate(src, base, "We raised 30 million dollars in 2021."), "untranslated");
  assert.equal(checkCandidate(src, base, "我们融了 lots of money from investors 3000万 2021"), "untranslated English run");
  assert.equal(checkCandidate(src, base, "融资。"), "length ratio");
  assert.equal(checkCandidate(src, base, "我们在2021年融了三千万美元。"), "number 3000 lost");
});

test("critic lines parse by id; OK and unknown ids are ignored", () => {
  const got = parseCritic("```\n12|accuracy|漏了否定\nOK\n13 | Terminology | 用「英伟达」\n99|style|x\n14|ok\n```", [12, 13, 14]);
  assert.deepEqual(got.get(12), { category: "accuracy", note: "漏了否定" });
  assert.deepEqual(got.get(13), { category: "terminology", note: "用「英伟达」" });
  assert.deepEqual(got.get(14), { category: "ok", note: "" });
  assert.equal(got.has(99), false);
  assert.equal(parseCritic("OK", [1]).size, 0);
});

test("consistency flags lines that leave the glossary rendering, only for terms said twice", () => {
  const ctx = {
    summary: "",
    speakers: [{ name: "Dario Amodei", zh: "达里奥·阿莫迪" }],
    terms: [{ src: "AGI", zh: "通用人工智能" }, { src: "Nvidia", zh: "英伟达" }, { src: "bank", zh: "银行", meaning: "money" }, { src: "bank", zh: "河岸", meaning: "river" }],
  };
  const lines = [
    { id: 1, src: "AGI is near.", zh: "通用人工智能近了。" },
    { id: 2, src: "Some say AGI never comes.", zh: "有人说 AGI 永远不会来。" },
    { id: 3, src: "Nvidia sells chips.", zh: "英伟达卖芯片。" },
    { id: 4, src: "the bank", zh: "河岸" },
    { id: 5, src: "the bank again", zh: "银行" },
    { id: 6, src: "Dario Amodei said so.", zh: "Dario 这么说。" },
    { id: 7, src: "As Dario Amodei wrote", zh: "正如达里奥·阿莫迪所写" },
  ];
  assert.deepEqual(findInconsistent(lines, ctx), [{ id: 2, term: "AGI", want: "通用人工智能" }, { id: 6, term: "Dario Amodei", want: "达里奥·阿莫迪" }]);
  assert.deepEqual(findInconsistent(lines, null), []);
});

// ---- passes with a scripted model ------------------------------------------------------------------------------

const line = (id: number, src: string, draft: string, start = id * 3, end = id * 3 + 3): RefineLine => ({ id, src, draft, start, end });

/** A model that answers by matching the system prompt's first words. */
function scripted(answers: Record<string, string | ((user: string) => string)>, log: string[] = []): RefineAsk {
  return async (role, system, user) => {
    const key = Object.keys(answers).find((k) => system.startsWith(k));
    log.push(`${role}:${key}`);
    if (!key) throw new Error(`unexpected prompt: ${system.slice(0, 40)}`);
    const a = answers[key];
    return typeof a === "function" ? a(user) : a;
  };
}

test("a scene is rewritten, reviewed, revised and checked", async () => {
  const lines = [line(1, "That's not gonna fly.", "那不会飞。"), line(2, "I wouldn't bet on it.", "我会押注它。"), line(3, "We had 3 offers.", "我们有3个报价。")];
  const log: string[] = [];
  const ask = scripted({
    "You rewrite": "1|这事行不通。\n2|我会押注它。\n3|我们收到了三个报价。", // 3 loses its number: rejected
    "You are a strict reviewer": (user) => (user.includes("我会押注它") ? "2|accuracy|漏了否定" : "OK"),
    "You fix": "2|这事我可不敢打包票。",
  }, log);
  const { out, stats, ok } = await refineScene(lines, ask, { variant: "zh-CN", brief: "" });
  assert.equal(ok, true);
  assert.equal(out.get(1), "这事行不通。");
  assert.equal(out.get(2), "这事我可不敢打包票。");
  assert.equal(out.get(3), "我们有3个报价。");
  assert.equal(stats.rejected, 1);
  assert.equal(stats.revised, 1);
  assert.deepEqual(log, ["writer:You rewrite", "reviewer:You are a strict reviewer", "writer:You fix", "reviewer:You are a strict reviewer"]);
});

test("a failed request keeps the drafts; cancelling throws", async () => {
  const lines = [line(1, "Hello there, friend.", "你好，朋友。")];
  const failing: RefineAsk = async () => { throw new Error("HTTP 500"); };
  const { out, ok, stats } = await refineScene(lines, failing, { variant: "zh-CN", brief: "" });
  assert.equal(out.get(1), "你好，朋友。");
  assert.equal(ok, false);
  assert.deepEqual(stats.errors, ["HTTP 500"]);
  const ctrl = new AbortController();
  ctrl.abort();
  const aborted: RefineAsk = async () => { throw new Error("aborted"); };
  await assert.rejects(refineScene(lines, aborted, { variant: "zh-CN", brief: "", signal: ctrl.signal }));
});

test("display fit keeps a trimmed line only when the reviewer confirms nothing was lost", async () => {
  const long = "所以基本上我们最后最终做的事情就是提高了价格然后看看会怎么样。";
  const lines = [line(1, "So basically what we ended up doing was raising prices and seeing.", long, 0, 2), line(2, "And then we waited a while.", "然后我们又等了很久很久很久很久很久很久。", 2, 3)];
  const ask = scripted({
    "You rewrite": "1|" + long + "\n2|然后我们又等了很久很久很久很久很久很久。",
    "You are a strict reviewer": "OK",
    "You shorten": "1|所以我们最后涨了价，看看反应。\n2|然后等了很久。",
    "You check": "1|ok\n2|lost|漏了“我们”",
  });
  const { out, stats } = await refineScene(lines, ask, { variant: "zh-CN", brief: "" });
  assert.equal(out.get(1), "所以我们最后涨了价，看看反应。");
  assert.equal(out.get(2), "然后我们又等了很久很久很久很久很久很久。");
  assert.equal(stats.trimmed, 1);
});

test("consistency pass fixes only lines that end up using the wanted rendering", async () => {
  const ctx = { summary: "", speakers: [], terms: [{ src: "AGI", zh: "通用人工智能" }] };
  const lines = [line(1, "AGI is near.", "通用人工智能近了。"), line(2, "Some say AGI never comes.", "有人说 AGI 永远不会来。"), line(3, "AGI, really?", "AGI，真的吗？")];
  const ask = scripted({ "You fix": "2|有人说通用人工智能永远不会来。\n3|AGI，真的？" });
  const fixed = await consistencyPass(lines, ask, { variant: "zh-CN", brief: "", ctx });
  assert.deepEqual([...fixed], [[2, "有人说通用人工智能永远不会来。"]]);
});

test("stripLeadingSpeakerDash removes speaker change dashes but keeps negative numbers", () => {
  assert.equal(stripLeadingSpeakerDash("- 它们本来不该上网。"), "它们本来不该上网。");
  assert.equal(stripLeadingSpeakerDash("-所以有多个智能体"), "所以有多个智能体");
  assert.equal(stripLeadingSpeakerDash("— 我同意。"), "我同意。");
  assert.equal(stripLeadingSpeakerDash("-5℃ 左右"), "-5℃ 左右");
});

test("defaultRefineConcurrency adapts to provider class", () => {
  assert.equal(defaultRefineConcurrency({ id: "deepseek", baseUrl: "https://api.deepseek.com/v1" }), 5);
  assert.equal(defaultRefineConcurrency({ id: "ollama", group: "local" }), 1);
  assert.equal(defaultRefineConcurrency({ id: "cli-claude", protocol: "cli" }), 2);
  assert.equal(defaultRefineConcurrency(null), 3);
});

test("second critic round runs for accuracy flags and skips fluency-only scenes", async () => {
  const lines = [line(1, "That is good.", "那很好。")];
  const fluencyLog: string[] = [];
  const askFluency = scripted({
    "You rewrite": "1|那不错。",
    "You are a strict reviewer": "1|fluency|有点生硬",
    "You fix": "1|挺不错的。",
  }, fluencyLog);
  await refineScene(lines, askFluency, { variant: "zh-CN", brief: "" });
  assert.deepEqual(fluencyLog, ["writer:You rewrite", "reviewer:You are a strict reviewer", "writer:You fix"]);

  const accLog: string[] = [];
  const askAcc = scripted({
    "You rewrite": "1|那不好。",
    "You are a strict reviewer": (u) => (u.includes("那不好") ? "1|accuracy|漏了肯定" : "OK"),
    "You fix": "1|那挺好的。",
  }, accLog);
  await refineScene(lines, askAcc, { variant: "zh-CN", brief: "" });
  assert.deepEqual(accLog, ["writer:You rewrite", "reviewer:You are a strict reviewer", "writer:You fix", "reviewer:You are a strict reviewer"]);
});
