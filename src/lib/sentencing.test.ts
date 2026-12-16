// Run: node src/lib/sentencing.test.ts (Node 22.6+ runs TypeScript directly).
import { test } from "node:test";
import assert from "node:assert/strict";
import type { Segment } from "./api.ts";
import {
  buildUnits, buildUserMessage, enforceHardRules, hardRuleViolations, needsSentencing, parseGroups, ruleSplit,
  sentenceChunk, sentenceSegments, spansToSegments, validateGroups, type Ask,
} from "./sentencing.ts";

/** 一条 cue 里的词：每词 0.3s，pauses 指定某词之后的额外静音（秒）。 */
function cue(words: string, t0: number, pauses: Record<number, number> = {}): Segment {
  let t = t0;
  const ws = words.split(" ").map((w, i) => {
    const s = t;
    t += 0.3 + (pauses[i] ?? 0);
    return { s, e: s + 0.3, w };
  });
  // 和 YouTube 一样：段内词的 e 是下一词的 s，末词的 e 是 cue 显示结束（与下一条重叠）。
  ws.forEach((w, i) => { if (i + 1 < ws.length) w.e = ws[i + 1].s; });
  ws[ws.length - 1].e = t + 2;
  return { start: t0, end: t + 2, text: words, words: ws };
}

const units = buildUnits([cue("so we started in 2019", 0, { 4: 1.2 }), cue("and honestly nobody cared", 2.8)]);

test("units carry pauses only from real silence, not from the overlapping display end", () => {
  assert.equal(units.length, 9);
  assert.ok(units[4].gapAfter > 1, String(units[4].gapAfter));
  assert.ok(units[0].gapAfter < 0.05);
  const msg = buildUserMessage(units, 0);
  assert.match(msg, /"id":4,"w":"2019","pauseMs":1\d{3}/);
  assert.doesNotMatch(msg, /"id":0,[^}]*pauseMs/);
});

test("parses the protocol, also from fenced or truncated answers", () => {
  assert.deepEqual(parseGroups('{"g":[{"e":4,"p":"So we started in 2019."}]}'), [{ e: 4, p: "So we started in 2019." }]);
  assert.deepEqual(parseGroups('```json\n{"g":[{"e":4,"p":"A."},{"e":8,"p":"B."}]}\n```'), [{ e: 4, p: "A." }, { e: 8, p: "B." }]);
  assert.deepEqual(parseGroups('{"g":[{"e":4,"p":"So we started in 2019."},{"e":8,"p":"And hon'), [{ e: 4, p: "So we started in 2019." }]);
  assert.deepEqual(parseGroups('{"g":[{"p":"Say \\"hi\\".","e":2}'), [{ e: 2, p: 'Say "hi".' }]);
  assert.deepEqual(parseGroups("sorry"), []);
});

test("validation accepts exact text with new punctuation and case", () => {
  const r = validateGroups(units, [{ e: 4, p: "So we started in 2019." }, { e: 8, p: "And honestly, nobody cared." }]);
  assert.equal(r.error, undefined);
  assert.deepEqual(r.spans.map((s) => [s.a, s.b]), [[0, 4], [5, 8]]);
});

test("validation keeps the longest valid prefix and names the exact error", () => {
  const extra = validateGroups(units, [{ e: 4, p: "So we started in 2019." }, { e: 8, p: "And honestly, nobody cared the." }]);
  assert.deepEqual(extra.spans.map((s) => s.b), [4]);
  assert.match(extra.error!, /group 2 \(ids 5-8\): p does not match the source, extra word 'the'/);
  const missing = validateGroups(units, [{ e: 4, p: "So started in 2019." }]);
  assert.match(missing.error!, /missing word 'we'/);
  assert.match(validateGroups(units, [{ e: 4, p: "So we started in 2019." }, { e: 3, p: "x" }]).error!, /does not come after/);
  assert.match(validateGroups(units, [{ e: 12, p: "x" }]).error!, /past the last id 8/);
  assert.match(validateGroups(units, [{ e: 4, p: "So we started in 2019." }]).error!, /stop at id 4; the last id is 8/);
});

test("glossary variants are the only allowed word changes", () => {
  const u = buildUnits([cue("we use cloud code daily", 0)]);
  const glossary = [{ src: "Claude Code", variants: ["cloud code"] }];
  assert.equal(validateGroups(u, [{ e: 4, p: "We use Claude Code daily." }], 0, glossary).error, undefined);
  assert.ok(validateGroups(u, [{ e: 4, p: "We use Claude Code daily." }]).error);
  assert.ok(validateGroups(u, [{ e: 4, p: "We use Claude Code weekly." }], 0, glossary).error);
  // 空格差异本来就被规范化掉："Mega Speed" 与 "Megaspeed" 相等。
  const m = buildUnits([cue("mega speed is fast", 0)]);
  assert.equal(validateGroups(m, [{ e: 3, p: "Megaspeed is fast." }]).error, undefined);
});

test("post-pass splits at silence, merges brief groups, splits long ones", () => {
  // 模型把整段放进一组：跨了 1.2s 静音。
  const fixed = enforceHardRules(units, [{ a: 0, b: 8, text: "So we started in 2019, and honestly, nobody cared." }]);
  assert.deepEqual(fixed.map((s) => [s.a, s.b, s.text]), [[0, 4, "So we started in 2019,"], [5, 8, "and honestly, nobody cared."]]);
  assert.equal(hardRuleViolations(units, [{ a: 0, b: 8 }]).silence, 1);

  // "yeah" 独立成组（<1s）：并入下一组。
  const u = buildUnits([cue("yeah so we went there and it was fine", 0)]);
  const merged = enforceHardRules(u, [{ a: 0, b: 0, text: "Yeah," }, { a: 1, b: 8, text: "so we went there and it was fine." }]);
  assert.deepEqual(merged.map((s) => [s.a, s.b, s.text]), [[0, 8, "Yeah, so we went there and it was fine."]]);

  // 22 词的一组：在逗号处切，不停在 "the" 之后，两半都 ≤15 词。
  const long = "i think the main reason we built the product this way, was that nobody else wanted to build it for the users";
  const lu = buildUnits([cue(long, 0)]);
  const split = enforceHardRules(lu, [{ a: 0, b: lu.length - 1, text: long.replace(/^i/, "I") + "." }]);
  assert.equal(split.length, 2, JSON.stringify(split));
  assert.equal(split[0].text, "I think the main reason we built the product this way,");
  assert.deepEqual(hardRuleViolations(lu, split), { silence: 0, short: 0, long: 0, dangling: 0 });
});

test("rule-based fallback cuts at silence and sentence ends without inventing punctuation", () => {
  const u = buildUnits([cue("so we started in 2019 and honestly nobody cared about it at all", 0, { 4: 1.5 })]);
  const spans = enforceHardRules(u, ruleSplit(u));
  assert.deepEqual(spans.map((s) => s.b), [4, u.length - 1]);
  const segs = spansToSegments(u, spans);
  assert.equal(segs[0].text, "so we started in 2019");
  assert.ok(segs[0].end <= segs[1].start);
  assert.equal(segs[1].words?.length, u.length - 5);
});

test("cue units are used when there are no word timings", () => {
  const segs: Segment[] = [
    { start: 0, end: 2, text: "so we started" },
    { start: 2, end: 4, text: "in 2019" },
    { start: 6, end: 8, text: "and nobody cared" },
  ];
  const u = buildUnits(segs);
  assert.equal(u.length, 3);
  assert.equal(u[1].gapAfter, 2);
  assert.match(buildUserMessage(u, 0), /"id":1,"w":"in 2019","pauseMs":2000/);
});

test("needsSentencing flags raw auto captions and leaves punctuated ones", () => {
  const raw = Array.from({ length: 30 }, (_, i) => ({ start: i, end: i + 1, text: "so we started building the thing and" + (i % 3 ? " it was fine" : "") }));
  assert.equal(needsSentencing(raw), true);
  const good = Array.from({ length: 30 }, (_, i) => ({ start: i, end: i + 1, text: `We started building it in ${2000 + i}. It worked.` }));
  assert.equal(needsSentencing(good), false);
  const zh = Array.from({ length: 30 }, (_, i) => ({ start: i, end: i + 1, text: "我们开始做这个东西然后" }));
  assert.equal(needsSentencing(zh), true);
});

test("tail retry sends only the rest with the error, then falls back to rules", async () => {
  const segs = [cue("so we started in 2019", 0, { 4: 1.2 }), cue("and honestly nobody cared", 2.8)];
  const seen: string[] = [];
  const ask: Ask = async (_sys, user) => {
    seen.push(user);
    return seen.length === 1
      ? '{"g":[{"e":4,"p":"So we started in 2019."},{"e":8,"p":"And frankly, nobody cared."}]}'
      : '{"g":[{"e":8,"p":"And honestly, nobody cared."}]}';
  };
  const { segments, stats } = await sentenceSegments(segs, ask);
  assert.equal(seen.length, 2);
  assert.match(seen[1], /'honestly' changed to 'frankly'/);
  assert.match(seen[1], /starting at id 5/);
  assert.doesNotMatch(seen[1], /"id":0,/);
  assert.match(seen[1], /Previous line \(context only, do not output it\): "So we started in 2019\."/);
  assert.deepEqual(segments.map((s) => s.text), ["So we started in 2019.", "And honestly, nobody cared."]);
  assert.equal(stats.polishedWindows, 1);
  assert.equal(stats.retries, 1);

  const broken: Ask = async () => '{"g":[{"e":4,"p":"So we started in 2019."}]}';
  const r = await sentenceSegments(segs, broken);
  assert.deepEqual(r.segments.map((s) => s.text), ["So we started in 2019.", "and honestly nobody cared"]);
  assert.equal(r.stats.polishedWindows, 0);
  assert.equal(r.stats.fallbackUnits, 4);
});

test("sentenceChunk holds the last group back until the next chunk", async () => {
  // 模型永远按 pauseMs>1000 和最后一个 id 分组：足以检验滞后一块的提交。
  const ask: Ask = async (_s, user) => {
    const rows = JSON.parse(user.slice(user.indexOf("["))) as { id: number; w: string; pauseMs?: number }[];
    const g: { e: number; p: string }[] = [];
    let cur: string[] = [];
    rows.forEach((r, i) => {
      cur.push(r.w);
      if ((r.pauseMs ?? 0) > 1000 || i === rows.length - 1) { g.push({ e: r.id, p: cur.join(" ") }); cur = []; }
    });
    return JSON.stringify({ g });
  };
  const a = await sentenceChunk(null, [cue("so we started in 2019", 0, { 4: 1.2 }), cue("and honestly nobody", 2.8)], ask);
  assert.deepEqual(a.segments.map((s) => s.text), ["so we started in 2019"]);
  assert.deepEqual(a.state.tail.map((u) => u.text), ["and", "honestly", "nobody"]);
  const b = await sentenceChunk(a.state, [cue("cared at all", 3.7)], ask, { final: true });
  assert.deepEqual(b.segments.map((s) => s.text), ["and honestly nobody cared at all"]);
  assert.equal(b.state.tail.length, 0);
});

test("a long cue without word timings is split into estimated words; short ones stay whole", () => {
  const u = buildUnits([
    { start: 0, end: 10, text: "credit card, like basically almost anything a human can do. I think" },
    { start: 10, end: 12, text: "we want that" },
  ]);
  assert.equal(u.length, 13);
  assert.equal(u[0].text, "credit");
  assert.equal(u[1].text, "card,");
  assert.ok(u.every((x, i) => i === 0 || x.start >= u[i - 1].start));
  assert.equal(u[11].end, 10);
  assert.equal(u[12].text, "we want that");
  assert.equal(u[0].word, undefined);
  const zh = buildUnits([{ start: 0, end: 9, text: "我们用GPT做了一个产品，然后大家都很喜欢它" }]);
  assert.deepEqual(zh.slice(0, 4).map((x) => x.text), ["我", "们", "用", "GPT"]);
  assert.equal(zh[9].text, "品，");
  const segs = spansToSegments(zh, [{ a: 0, b: zh.length - 1 }]);
  assert.equal(segs[0].text, "我们用GPT做了一个产品，然后大家都很喜欢它");
});
