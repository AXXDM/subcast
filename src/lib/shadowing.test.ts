// Run: node src/lib/shadowing.test.ts (Node 22.6+ runs TypeScript directly).
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  computeSessionDisplay,
  computeShadowWaitMs,
  normalizeShadowPauseSec,
  passesShadow,
  shadowWordStats,
} from "./shadowing.ts";

test("normalizeShadowPauseSec handles smart default and bounds", () => {
  assert.equal(normalizeShadowPauseSec(undefined), 0);
  assert.equal(normalizeShadowPauseSec(null), 0);
  assert.equal(normalizeShadowPauseSec(0), 0);
  assert.equal(normalizeShadowPauseSec(-3), 0);
  assert.equal(normalizeShadowPauseSec(Number.NaN), 0);
  assert.equal(normalizeShadowPauseSec(1), 2);
  assert.equal(normalizeShadowPauseSec(8.6), 9);
  assert.equal(normalizeShadowPauseSec(90), 60);
});

test("computeShadowWaitMs provides generous smart pause and respects custom seconds", () => {
  assert.equal(computeShadowWaitMs(1.5, 0), 6000);
  assert.equal(computeShadowWaitMs(3.5, undefined), 9000);
  assert.equal(computeShadowWaitMs(6, null), 14000);
  assert.equal(computeShadowWaitMs(20, 0), 30000);
  assert.equal(computeShadowWaitMs(0, 0), 7000);

  assert.equal(computeShadowWaitMs(3.5, 12), 12000);
  assert.equal(computeShadowWaitMs(3.5, 1), 2000);
  assert.equal(computeShadowWaitMs(3.5, 100), 60000);
});

test("passesShadow requires all words for <=3 words and 70% otherwise", () => {
  assert.equal(passesShadow([]), true);
  assert.equal(passesShadow([{ ok: true }, { ok: true }, { ok: false }]), false);
  assert.equal(passesShadow([{ ok: true }, { ok: true }, { ok: true }]), true);
  // 4 words -> ceil(2.8) = 3
  assert.equal(passesShadow([{ ok: true }, { ok: true }, { ok: false }, { ok: false }]), false);
  assert.equal(passesShadow([{ ok: true }, { ok: true }, { ok: true }, { ok: false }]), true);
});

test("shadowWordStats and computeSessionDisplay handle retries cleanly", () => {
  const stats = shadowWordStats([{ ok: true }, { ok: false }, { ok: true }, { ok: true }]);
  assert.deepEqual(stats, { got: 3, total: 4, ratio: 0.75, pct: 75 });
  assert.deepEqual(shadowWordStats([]), { got: 0, total: 0, ratio: 0, pct: 0 });

  assert.deepEqual(computeSessionDisplay(0, 0, null), { count: 0, avgPct: 0 });
  assert.deepEqual(computeSessionDisplay(0, 0, 0.5), { count: 1, avgPct: 50 });
  assert.deepEqual(computeSessionDisplay(0, 0, 0.9), { count: 1, avgPct: 90 });
  assert.deepEqual(computeSessionDisplay(2, 1.8, 0.6), { count: 3, avgPct: 80 });
});
