// Run: node src/lib/liveLines.test.ts (Node 22.6+ runs TypeScript directly).
import { test } from "node:test";
import assert from "node:assert/strict";
import { carryOver, cleanLive, flatText, groupLines, isLiveGap, isPunctuated, joinGroup, openRuns } from "./liveLines.ts";
import type { Segment } from "./api";

const seg = (start: number, end: number, text: string, extra: Partial<Segment> = {}): Segment => ({ start, end, text, ...extra });
const texts = (groups: Segment[][]) => groups.map((g) => joinGroup(g).text);

test("clean drops music marks, empty and repeated lines", () => {
  const out = cleanLive([seg(0, 1, "[Music]"), seg(1, 2, "Hello ♪"), seg(2, 3, "Hello"), seg(3, 4, "  "), seg(4, 5, "World.")]);
  assert.deepEqual(out.map((s) => s.text), ["Hello", "World."]);
});

test("punctuated fragments join into sentences, as Rust resegment does", () => {
  const raw = [
    seg(0, 1, "So the question is"),
    seg(1, 2.5, "whether it works."),
    seg(2.6, 3, "Yes."),
    seg(3.1, 5, "It does."),
  ];
  assert.equal(isPunctuated(raw), true);
  // "Yes." ends a sentence but lasts 0.4 s (≤1.2 s): it stays with the next line.
  assert.deepEqual(texts(groupLines(raw, true)), ["So the question is whether it works.", "Yes. It does."]);
});

test("a gap over 2 s, a new speaker or the size limit breaks a line", () => {
  assert.deepEqual(texts(groupLines([seg(0, 1, "one"), seg(3.5, 4, "two")], true)), ["one", "two"]);
  assert.deepEqual(texts(groupLines([seg(0, 1, "one", { speaker: "A" }), seg(1, 2, "two", { speaker: "B" })], true)), ["one", "two"]);
  assert.deepEqual(texts(groupLines([seg(0, 9, "one"), seg(9, 11, "two")], false)), ["one", "two"]);
});

test("unpunctuated: a pause over 0.65 s after 4 s of speech breaks", () => {
  const raw = [seg(0, 4.2, "we went down to the river"), seg(5, 6, "and then it rained")];
  assert.equal(isPunctuated(raw), false);
  assert.deepEqual(texts(groupLines(raw, false)), ["we went down to the river", "and then it rained"]);
  assert.deepEqual(texts(groupLines([seg(0, 2, "we went"), seg(2.9, 4, "down")], false)), ["we went down"]);
});

test("CJK fragments join without a space", () => {
  assert.equal(joinGroup([seg(0, 1, "我们"), seg(1, 2, "今天")]).text, "我们今天");
  assert.equal(joinGroup([seg(0, 1, "We"), seg(1, 2, "today")]).text, "We today");
});

test("grouping is incremental: a prefix gives the same closed groups", () => {
  const raw = [seg(0, 1, "A first."), seg(1.5, 3, "Then a second"), seg(3, 4.5, "that goes on."), seg(5, 7, "Third one.")];
  const all = texts(groupLines(raw, true));
  const prefix = texts(groupLines(raw.slice(0, 3), true));
  // Every group of the prefix but its last (still open) is final.
  assert.deepEqual(prefix.slice(0, -1), all.slice(0, prefix.length - 1));
});

test("open runs: runs between committed lines are closed, the last is open", () => {
  const raw = [seg(0, 1, "a"), seg(1, 2, "b"), seg(2, 3, "c"), seg(3, 4, "d"), seg(4, 5, "e")];
  const used = new Set([raw[2]]);
  const runs = openRuns(raw, (s) => used.has(s));
  assert.deepEqual(runs.map((r) => [r.run.map((s) => s.text).join(""), r.closed]), [["ab", true], ["de", false]]);
  assert.deepEqual(openRuns(raw, () => true), []);
});

test("carry over: exact lines, merged lines and mismatches", () => {
  const live = [seg(0, 2, "Hello there."), seg(2, 4, "How are you?"), seg(5, 6, "Fine."), seg(7, 8, "Bye now.")];
  const zh = new Map([["Hello there.", "你好。"], ["How are you?", "你好吗？"], ["Fine.", "很好。"]]);
  const finals = [
    seg(0, 4, "Hello there. How are you?"), // two live lines → joined
    seg(5, 6, "Fine."), // same line
    seg(7, 8, "Bye now."), // no translation yet
    seg(9, 10, "Unheard."), // no live line
  ];
  assert.deepEqual(carryOver(finals, live, (s) => zh.get(s.text)), ["你好。你好吗？", "很好。", null, null]);
  // A final line that is only part of a live line can't take its translation.
  assert.deepEqual(carryOver([seg(0, 1, "Hello")], live, (s) => zh.get(s.text)), [null]);
  // A changed word (Rust trimmed a rolling overlap) doesn't match.
  assert.deepEqual(carryOver([seg(0, 2, "Hello their.")], live, (s) => zh.get(s.text)), [null]);
});

test("flat text ignores case, spaces and punctuation", () => {
  assert.equal(flatText("Hello, World!"), flatText("hello world"));
  assert.equal(flatText("我们 今天。"), "我们今天");
});

test("isLiveGap detects unreturned early/middle cloud chunks while ignoring short pauses", () => {
  // Chunk 2 (60-120s) arrived before chunk 1 (0-60s).
  const lateFirst = [seg(61, 66, "second chunk")];
  assert.equal(isLiveGap(lateFirst, 120, 20), true);
  assert.equal(isLiveGap(lateFirst, 120, 63), false);

  // Normal short intro music (<15s) before speech starts is not a missing chunk.
  const normalIntro = [seg(8, 12, "welcome")];
  assert.equal(isLiveGap(normalIntro, 30, 3), false);

  // Chunk 1 and chunk 3 arrived, chunk 2 (60-120s) still in flight.
  const middleHole = [seg(0, 58, "chunk one"), seg(121, 130, "chunk three")];
  assert.equal(isLiveGap(middleHole, 180, 40), false);
  assert.equal(isLiveGap(middleHole, 180, 75), true);
  assert.equal(isLiveGap(middleHole, 180, 125), false);
  assert.equal(isLiveGap(middleHole, 180, 185), true);

  // A 10-second music/silence gap inside returned chunks is not flagged as recognizing.
  const shortSilence = [seg(0, 10, "a"), seg(20, 30, "b")];
  assert.equal(isLiveGap(shortSilence, 30, 15), false);
});
