// Run: node src/lib/translateQueue.test.ts (Node 22.6+ runs TypeScript directly).
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  batchCost, dueForPlaceholder, effectiveLead, isSeek, LOOK_AHEAD_S, nearestBatch, pickLive, Playhead, splitAtPlayhead,
  type Timers,
} from "./translateQueue.ts";

/** n lines of 3 s each, back to back. */
const lines = (n: number) => Array.from({ length: n }, (_, i) => ({ start: i * 3, end: i * 3 + 3 }));
const range = (a: number, b: number) => Array.from({ length: b - a }, (_, i) => a + i);

test("look-ahead scales with playback rate, clamped to 1–4", () => {
  assert.equal(effectiveLead(1.5, 1), 1.5);
  assert.equal(effectiveLead(1.5, 2), 3);
  assert.equal(effectiveLead(30, 8), 120);
  assert.equal(effectiveLead(30, 0.5), 30);
  assert.equal(effectiveLead(30, undefined), 30);
});

test("batches ahead cost their distance, batches behind cost double", () => {
  assert.equal(batchCost({ start: 10, end: 20 }, 15), 0);
  assert.equal(batchCost({ start: 30, end: 40 }, 15), 15);
  assert.equal(batchCost({ start: 0, end: 5 }, 15), 20);
});

test("the batch nearest the playhead is picked, ahead before an equally distant one behind", () => {
  const segs = lines(30);
  const queue = [{ ids: range(0, 5) }, { ids: range(10, 15) }, { ids: range(20, 25) }];
  assert.equal(nearestBatch(queue, segs, 31), 1);
  assert.equal(nearestBatch(queue, segs, 0), 0);
  assert.equal(nearestBatch(queue, segs, 100), 2);
  assert.equal(nearestBatch([], segs, 0), -1);
  // At 22 s: 7 s past batch 0 (0–15 s) costs 14, 8 s before batch 1 (30–45 s) costs 8: ahead wins.
  assert.equal(nearestBatch([{ ids: range(0, 5) }, { ids: range(10, 15) }], segs, 22), 1);
});

test("a seek splits the batch under the new playhead into a 12-line micro-batch", () => {
  const segs = lines(100);
  const queue = [{ ids: range(0, 40) }, { ids: range(40, 80) }];
  const micro = splitAtPlayhead(queue, segs, 50 * 3 + 1);
  assert.deepEqual(micro?.ids, range(50, 62));
  // The rest goes back: the untouched batch, then the lines before and after the micro-batch.
  assert.deepEqual(queue.map((b) => [b.ids[0], b.ids[b.ids.length - 1]]), [[0, 39], [40, 49], [62, 79]]);
  // Small batches stay whole.
  const small = [{ ids: range(0, 10) }];
  assert.equal(splitAtPlayhead(small, segs, 0), null);
  assert.equal(small.length, 1);
});

test("live: a growing tail batch waits for minLines unless it is inside the look-ahead window", () => {
  const segs = lines(100);
  // Lines 90–99 are 270–300 s: far beyond a playhead at 0.
  const tail = [{ ids: range(90, 100) }];
  assert.equal(pickLive(tail, segs, 0, { open: true, minLines: 12 }), -1);
  assert.equal(pickLive(tail, segs, 0, { open: true, minLines: 8 }), 0);
  assert.equal(pickLive(tail, segs, 0, { open: false, minLines: 12 }), 0);
  // Inside the window (playhead 260 s, window to 290 s): goes at once.
  assert.equal(pickLive(tail, segs, 260, { open: true, minLines: 12 }), 0);
  // At 4× the window reaches 120 s ahead.
  assert.equal(pickLive(tail, segs, 270 - LOOK_AHEAD_S * 4 + 1, { open: true, minLines: 12, rate: 4 }), 0);
  assert.equal(pickLive(tail, segs, 270 - LOOK_AHEAD_S * 4 - 10, { open: true, minLines: 12, rate: 4 }), -1);
  // A closed batch (not ending at the last line) goes even when short.
  assert.equal(pickLive([{ ids: [3, 4] }, { ids: range(90, 100) }], segs, 0, { open: true, minLines: 12 }), 0);
});

test("placeholders: lines on screen or within 1.5 s × rate, without a translation", () => {
  const segs = lines(20);
  const none = () => false;
  // At 10 s: line 3 (9–12) is on screen; line 4 starts at 12, beyond 11.5.
  assert.deepEqual(dueForPlaceholder(segs, none, 10, 1), [3]);
  // At 2×: the lead is 3 s, so line 4 joins.
  assert.deepEqual(dueForPlaceholder(segs, none, 10, 2), [3, 4]);
  // Line 2 ended at 9 and would still be held at 10, but line 3 has started: only line 3 is on screen.
  assert.deepEqual(dueForPlaceholder(segs, none, 10.4, 1), [3]);
  // Translated lines are skipped.
  assert.deepEqual(dueForPlaceholder(segs, (i) => i === 3, 10, 2), [4]);
  // Before the first line.
  assert.deepEqual(dueForPlaceholder([{ start: 5, end: 8 }], none, 4, 1), [0]);
  assert.deepEqual(dueForPlaceholder([{ start: 5, end: 8 }], none, 2, 1), []);
  // After a gap: the last line ended long ago.
  assert.deepEqual(dueForPlaceholder([{ start: 0, end: 2 }], none, 10, 1), []);
  assert.deepEqual(dueForPlaceholder([], none, 0, 1), []);
  // Capped.
  assert.equal(dueForPlaceholder(segs.map((s) => ({ start: s.start / 10, end: s.end / 10 })), none, 1, 4, 3).length, 3);
});

test("a held line just off screen still gets its placeholder", () => {
  const segs = [{ start: 0, end: 4 }, { start: 10, end: 12 }];
  assert.deepEqual(dueForPlaceholder(segs, () => false, 5, 1), [0]);
  assert.deepEqual(dueForPlaceholder(segs, () => false, 6, 1), []);
});

test("seek detection allows playback and jitter, not jumps", () => {
  assert.equal(isSeek({ t: 10, wall: 0 }, { t: 10.25, wall: 250 }), false);
  assert.equal(isSeek({ t: 10, wall: 0 }, { t: 10.5, wall: 250 }, 2), false);
  assert.equal(isSeek({ t: 10, wall: 0 }, { t: 9.5, wall: 250 }), false);
  assert.equal(isSeek({ t: 10, wall: 0 }, { t: 5, wall: 250 }), true);
  assert.equal(isSeek({ t: 10, wall: 0 }, { t: 40, wall: 250 }), true);
  // Paused for a minute, then playing on: not a seek.
  assert.equal(isSeek({ t: 10, wall: 0 }, { t: 10.2, wall: 60_000 }), false);
});

/** Fake timers: run() fires everything due by `now`. */
function fakeTimers() {
  let now = 0, seq = 0;
  const pending = new Map<number, { at: number; fn: () => void }>();
  const timers: Timers = {
    set: (fn, ms) => { const id = ++seq; pending.set(id, { at: now + ms, fn }); return id; },
    clear: (h) => { pending.delete(h as number); },
  };
  const advance = (ms: number) => {
    now += ms;
    for (const [id, p] of [...pending]) if (p.at <= now) { pending.delete(id); p.fn(); }
  };
  return { timers, advance, wall: () => now };
}

test("the playhead follows playback, and settles 200 ms after the last of several seeks", () => {
  const clock = fakeTimers();
  const settled: number[] = [];
  const ph = new Playhead(0, (t) => settled.push(t), clock.timers);
  ph.observe(0, clock.wall());
  clock.advance(250); ph.observe(0.25, clock.wall());
  assert.equal(ph.settled, 0.25);
  // A held seek key: three jumps 60 ms apart. Scheduling stays put until 200 ms after the last.
  clock.advance(60); ph.observe(30, clock.wall());
  assert.equal(ph.settled, 0.25);
  clock.advance(60); ph.observe(60, clock.wall());
  clock.advance(60); ph.observe(90, clock.wall());
  clock.advance(150);
  assert.deepEqual(settled, []);
  assert.equal(ph.settled, 0.25);
  clock.advance(60);
  assert.deepEqual(settled, [90]);
  assert.equal(ph.settled, 90);
  // Playing on from there follows at once.
  clock.advance(250); ph.observe(90.25, clock.wall());
  assert.equal(ph.settled, 90.25);
  ph.dispose();
});

test("ticks of normal playback during the settle wait land on the latest time", () => {
  const clock = fakeTimers();
  const settled: number[] = [];
  const ph = new Playhead(0, (t) => settled.push(t), clock.timers);
  ph.observe(10, clock.wall());
  clock.advance(100); ph.observe(100, clock.wall());
  clock.advance(100); ph.observe(100.1, clock.wall());
  clock.advance(100);
  assert.deepEqual(settled, [100.1]);
});
