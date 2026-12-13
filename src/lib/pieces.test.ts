// Run: node src/lib/pieces.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { pieceAt, pieces, segmentProgress, wrapCjkLines } from "./pieces.ts";

test("long punctuation-free Chinese text splits cleanly at word boundaries", () => {
  const longZh = "美国前沿公司的许多研究员相信未来三年模型推理成本还会再下降一个数量级";
  const ps = pieces(longZh, true);
  assert.ok(ps.length >= 2, `expected >=2 pieces, got ${ps.length}`);
  for (const p of ps) {
    assert.ok([...p].length <= 30, `piece too long: ${p}`);
    assert.ok(!/^[的了着过吗呢吧啊]/.test(p), `piece starts with particle: ${p}`);
  }
  assert.equal(ps.join(""), longZh);
});

test("wrapCjkLines keeps <=16 chars on one line and balances 17-32 chars into two lines", () => {
  const short = wrapCjkLines("这是一个短句。");
  assert.deepEqual(short, { lines: ["这是一个短句。"], compact: false });

  const medium = wrapCjkLines("美国前沿公司的许多研究员相信成本会下降");
  assert.equal(medium.lines.length, 2);
  assert.equal(medium.compact, false);
  for (const l of medium.lines) {
    assert.ok([...l].length <= 16, `line exceeds 16 chars: ${l}`);
    assert.ok(!/^[的了着过吗呢吧啊]/.test(l), `line starts with particle: ${l}`);
  }

  const over = wrapCjkLines("美国前沿公司的许多研究员相信未来三年模型推理成本还会再大幅下降很多");
  assert.equal(over.lines.length, 2);
  assert.equal(over.compact, true);
});

test("segmentProgress follows word timestamps through pauses and uneven cadence", () => {
  // First two words spoken fast in [0, 1], then a 4s pause, then final word in [5, 10].
  const seg = {
    start: 0,
    end: 10,
    words: [
      { s: 0, e: 0.5, w: "hello" },    // weight 5
      { s: 0.5, e: 1.0, w: "world" },  // weight 5
      { s: 5.0, e: 10.0, w: "again" }, // weight 5
    ],
  };
  // At t=3 (in the pause), linear would be 0.30, while word timing knows 2/3 of the text is already spoken.
  assert.ok(Math.abs(segmentProgress(seg, 3) - 2 / 3) < 1e-6);
  // Midway through the final word (t=7.5): 2/3 + (1/3)*0.5 = 5/6.
  assert.ok(Math.abs(segmentProgress(seg, 7.5) - 5 / 6) < 1e-6);
  // Before start and after end clamp to [0, 1].
  assert.equal(segmentProgress(seg, -1), 0);
  assert.equal(segmentProgress(seg, 12), 1);

  // Piece flipping tracks the real word timestamps instead of linear time.
  const text = "hello world, again.";
  assert.equal(pieceAt(text, false, segmentProgress(seg, 0.25)), text);
});

test("segmentProgress falls back to linear interpolation when words are missing", () => {
  const seg = { start: 10, end: 20 };
  assert.equal(segmentProgress(seg, 10), 0);
  assert.equal(segmentProgress(seg, 15), 0.5);
  assert.equal(segmentProgress(seg, 25), 1);
});
