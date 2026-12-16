// Run: node src/lib/cueSplit.test.ts (Node 22.6+ runs TypeScript directly).
import { test } from "node:test";
import assert from "node:assert/strict";
import type { Segment } from "./api.ts";
import { charBudgets, fixGlue, sentenceGroups, splitPieces } from "./cueSplit.ts";

const seg = (text: string, start: number, end: number, speaker?: string): Segment => ({ text, start, end, ...(speaker ? { speaker } : {}) });

test("groups cues of one sentence, breaks at sentence ends, pauses and speakers", () => {
  const segs = [
    seg("Now, ChatGPT goes from just answering questions", 0, 3),
    seg("to doing work for you.", 3.1, 5),
    seg("And it connects", 5.2, 6),
    seg("to all of your tools", 7.5, 9), // 1.5s 静音：另起一组
    seg("which is great", 9.1, 10, "B"), // 换说话人
  ];
  assert.deepEqual(sentenceGroups(segs, [0, 1, 2, 3, 4]), [[0, 1], [2], [3], [4]]);
  // 不连续的 id 不合组
  assert.deepEqual(sentenceGroups(segs, [0, 2]), [[0], [2]]);
});

test("caps a group without punctuation at four cues", () => {
  const segs = Array.from({ length: 6 }, (_, i) => seg(`word ${i}`, i, i + 0.9));
  assert.deepEqual(sentenceGroups(segs, [0, 1, 2, 3, 4, 5]), [[0, 1, 2, 3], [4, 5]]);
});

test("uses the model's pieces when the count matches", () => {
  assert.deepEqual(
    splitPieces("现在，ChatGPT 不再只是回答问题， ‖ 还能替你完成工作。", ["Now, ChatGPT goes from just answering questions", "to doing work for you."]),
    ["现在，ChatGPT 不再只是回答问题，", "还能替你完成工作。"],
  );
});

test("moves a particle or punctuation at a piece head back to the previous piece", () => {
  assert.deepEqual(fixGlue(["这是我们做", "的第一个产品", "，非常重要"]), ["这是我们做的", "第一个产品，", "非常重要"]);
});

test("splits by source length when the piece count is wrong", () => {
  const out = splitPieces("我们在二〇一九年创办了这家公司，说实话当时根本没人在乎。", ["So we started this company in 2019", "and honestly nobody cared"]);
  assert.equal(out.length, 2);
  assert.ok(out.every(Boolean));
  assert.equal(out.join(""), "我们在二〇一九年创办了这家公司，说实话当时根本没人在乎。");
  assert.ok(out[0].endsWith("，"), `cut after the comma: ${JSON.stringify(out)}`);
});

test("never cuts a Latin word in half", () => {
  const out = splitPieces("OpenAI 发布了 ChatGPTAgent 这个新功能", ["OpenAI released", "the ChatGPT agent feature"]);
  assert.ok(!/[A-Za-z]$/.test(out[0]) || !/^[A-Za-z]/.test(out[1]), JSON.stringify(out));
});

test("an empty piece falls back to the proportional split", () => {
  const out = splitPieces("这是一整句被模型塞进第一段的译文 ‖ ", ["This is a whole sentence", "the model put in one piece"]);
  assert.equal(out.length, 2);
  assert.ok(out.every(Boolean));
});

test("budgets only fast speech", () => {
  const segs = [
    seg("This is a fairly long sentence spoken really quickly by the host", 0, 1.5), // 12 词 / 1.5s
    seg("Short and slow.", 3, 8),
  ];
  const b = charBudgets(segs, [[0], [1]]);
  assert.equal(b.get(0), 13);
  assert.equal(b.has(1), false);
});
