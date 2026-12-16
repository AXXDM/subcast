// Run: node src/lib/proofread.test.ts (Node 22.6+ runs TypeScript directly).
import { test } from "node:test";
import assert from "node:assert/strict";
import type { Segment, WordTiming } from "./api.ts";
import { acceptCorrection, buildProofreadMessage, proofreadSegments, proofreadWindows, rebindWords, similarity } from "./proofread.ts";

/** 每词 0.5s 的词级时间。 */
const timed = (text: string, t0 = 0): WordTiming[] => text.split(" ").map((w, i) => ({ s: t0 + i * 0.5, e: t0 + i * 0.5 + 0.5, w }));

test("accepts a misheard name, rejects a rewrite, a punctuation-only change and a heavy edit", () => {
  assert.ok(acceptCorrection("Today we launch Chat GBT on the web.", "Today we launch ChatGPT on the web."));
  assert.ok(acceptCorrection("I use cloud code every day", "I use Claude Code every day"));
  assert.equal(acceptCorrection("so basically what we did was ship it", "We shipped it."), false);
  assert.equal(acceptCorrection("hello world", "Hello, world!"), false);
  assert.equal(acceptCorrection("one two three four", "five six seven four"), false);
});

test("similarity is case and punctuation blind", () => {
  assert.equal(similarity("Hello, World", "hello world"), 1);
  assert.ok(similarity("abcdef", "abcxef") > 0.8);
});

test("rebind keeps unchanged words' times and spreads a merged word over the replaced window", () => {
  const words = timed("Today we launch Chat GBT on web");
  const out = rebindWords(words, "Today we launch ChatGPT on web");
  assert.deepEqual(out.map((w) => w.w), ["Today", "we", "launch", "ChatGPT", "on", "web"]);
  assert.deepEqual(out[2], words[2]);
  assert.deepEqual(out[4], { ...words[5] });
  assert.equal(out[3].s, words[3].s);
  assert.equal(out[3].e, words[4].e);
});

test("rebind splits one word into two inside its own window", () => {
  const words = timed("I use cloudcode daily");
  const out = rebindWords(words, "I use Claude Code daily");
  assert.deepEqual(out.map((w) => w.w), ["I", "use", "Claude", "Code", "daily"]);
  assert.equal(out[2].s, words[2].s);
  assert.equal(out[3].e, words[2].e);
  assert.ok(out[2].e <= out[3].s + 1e-9);
  assert.deepEqual(out[4], words[3]);
});

test("windows hold whole lines and stay under the size limit", () => {
  const segs: Segment[] = Array.from({ length: 200 }, (_, i) => ({ start: i, end: i + 1, text: `line ${i}` }));
  const w = proofreadWindows(segs);
  assert.equal(w[0][0], 0);
  assert.equal(w[w.length - 1][1], 199);
  for (let k = 1; k < w.length; k++) assert.equal(w[k][0], w[k - 1][1] + 1);
  assert.ok(w.every(([a, b]) => b - a + 1 <= 80));
});

test("the message lists terms as heard -> correct and every line with its id", () => {
  const segs: Segment[] = [{ start: 0, end: 1, text: "a" }, { start: 1, end: 2, text: "b" }];
  const msg = buildProofreadMessage(segs, [1, 1], { header: "EPISODE: X", terms: [{ src: "ChatGPT", variants: ["Chat GBT"] }, { src: "Codex" }] });
  assert.match(msg, /Chat GBT -> ChatGPT/);
  assert.match(msg, /\nCodex\n/);
  assert.match(msg, /CONTEXT_BEFORE \(do not output\): a/);
  assert.match(msg, /LINES:\n1\|b$/);
});

test("applies only accepted lines; a failed window keeps its lines", async () => {
  const segs: Segment[] = [
    { start: 0, end: 3, text: "Today we launch Chat GBT on web", words: timed("Today we launch Chat GBT on web") },
    { start: 3, end: 5, text: "and it is very good" },
    { start: 5, end: 7, text: "made by open ai" },
  ];
  const ask = async () => "0|Today we launch ChatGPT on web\n1|It is excellent.\n2|made by OpenAI\n";
  const res = await proofreadSegments(segs, ask);
  assert.deepEqual(res.changed, [0, 2]);
  assert.equal(res.segments[0].text, "Today we launch ChatGPT on web");
  assert.equal(res.segments[0].words?.length, 6);
  assert.equal(res.segments[1], segs[1]);
  assert.equal(res.segments[2].text, "made by OpenAI");
  assert.equal(res.stats.proposed, 3);
  assert.equal(res.stats.accepted, 2);

  const failed = await proofreadSegments(segs, async () => { throw new Error("boom"); });
  assert.deepEqual(failed.changed, []);
  assert.equal(failed.stats.failedWindows, 1);
});

test("NONE changes nothing", async () => {
  const segs: Segment[] = [{ start: 0, end: 1, text: "fine line" }];
  const res = await proofreadSegments(segs, async () => "NONE");
  assert.deepEqual(res.changed, []);
});
