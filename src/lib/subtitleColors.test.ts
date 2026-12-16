// Run: node src/lib/subtitleColors.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  SUB_COLOR_SWATCHES,
  SUB_SCENE_PRESETS,
  isDarkHex,
  isSwatchColor,
  matchSubScenePreset,
  normalizeSubColor,
} from "./subtitleColors.ts";

test("normalizeSubColor validates and normalizes 3-digit and 6-digit hex strings", () => {
  assert.equal(normalizeSubColor("#FFD54F"), "#ffd54f");
  assert.equal(normalizeSubColor("  #fff "), "#ffffff");
  assert.equal(normalizeSubColor("#7dC"), "#77ddcc");
  assert.equal(normalizeSubColor(""), undefined);
  assert.equal(normalizeSubColor(undefined), undefined);
  assert.equal(normalizeSubColor("yellow"), undefined);
  assert.equal(normalizeSubColor("#12345"), undefined);
  assert.equal(normalizeSubColor("#gggggg"), undefined);
});

test("isSwatchColor distinguishes curated swatches from custom colors", () => {
  for (const sw of SUB_COLOR_SWATCHES) {
    assert.equal(isSwatchColor(sw.hex), true);
    assert.equal(isSwatchColor(sw.hex.toUpperCase()), true);
  }
  assert.equal(isSwatchColor("#123456"), false);
  assert.equal(isSwatchColor(undefined), false);
});

test("isDarkHex detects low-luminance custom colors for contrast checkmarks", () => {
  assert.equal(isDarkHex("#ffffff"), false);
  assert.equal(isDarkHex("#ffd54f"), false);
  assert.equal(isDarkHex("#1e293b"), true);
  assert.equal(isDarkHex("#000080"), true);
});

test("every scene preset uses valid normalized hex colors", () => {
  assert.equal(SUB_SCENE_PRESETS.length, 3);
  for (const sc of SUB_SCENE_PRESETS) {
    if (sc.zh) assert.equal(normalizeSubColor(sc.zh), sc.zh);
    if (sc.orig) assert.equal(normalizeSubColor(sc.orig), sc.orig);
    assert.equal(normalizeSubColor(sc.previewZh), sc.previewZh);
    assert.equal(normalizeSubColor(sc.previewOrig), sc.previewOrig);
  }
});

test("matchSubScenePreset identifies bundled viewing scenes and custom states", () => {
  assert.equal(matchSubScenePreset({}), "classic");
  assert.equal(matchSubScenePreset({ zh: "#ffffff", orig: "#ffd54f", order: "orig-first", look: "box" }), "learn");
  assert.equal(matchSubScenePreset({ zh: "#ffd54f", orig: "#ffffff", order: "zh-first", look: "outline" }), "cinema");
  assert.equal(matchSubScenePreset({ zh: "#ffffff", orig: "#ffd54f", order: "zh-first", look: "box" }), null);
});
