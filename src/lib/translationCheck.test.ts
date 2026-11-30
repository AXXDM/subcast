// Run: node src/lib/translationCheck.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { isUntranslated, untranslatedIndices } from "./translationCheck.ts";

test("missing or empty translation on spoken English is untranslated", () => {
  assert.equal(isUntranslated("Hello everyone, welcome back.", null), true);
  assert.equal(isUntranslated("Hello everyone, welcome back.", undefined), true);
  assert.equal(isUntranslated("Hello everyone, welcome back.", ""), true);
  assert.equal(isUntranslated("Hello everyone, welcome back.", "   "), true);
});

test("non-speech cues and numbers with empty translation are valid", () => {
  assert.equal(isUntranslated("[Music]", ""), false);
  assert.equal(isUntranslated("(applause)", ""), false);
  assert.equal(isUntranslated("♪", ""), false);
  assert.equal(isUntranslated("123", ""), false);
  assert.equal(isUntranslated("[Music]", "[Music]"), false);
});

test("short proper nouns and interjections echoed verbatim are allowed", () => {
  assert.equal(isUntranslated("OpenAI", "OpenAI"), false);
  assert.equal(isUntranslated("Yeah.", "Yeah."), false);
  assert.equal(isUntranslated("OK", "OK"), false);
  assert.equal(isUntranslated("Lex Fridman", "Lex Fridman"), false);
});

test("long verbatim echoed English (like the reported screenshot) is untranslated", () => {
  const line1 = "you do something for your client or your customer, and a product business is you make something which does something, right? Ultimately, the only reason people buy";
  const line2 = "stuff is because they want a problem to be solved, they want a job to be done. This doner kebab that I'm currently eating that's getting a little bit cold right now, this is currently doing the";
  assert.equal(isUntranslated(line1, line1), true);
  assert.equal(isUntranslated(line2, line2), true);
});

test("slightly edited untranslated English sentence is still detected", () => {
  assert.equal(
    isUntranslated(">> Ultimately, the only reason people buy stuff is because they want a problem solved.", "Ultimately the only reason people buy stuff is because they want a problem solved"),
    true,
  );
});

test("valid Chinese translations (including mixed English terms) are accepted", () => {
  assert.equal(isUntranslated("It uses GPT-4 and Claude.", "它使用 GPT-4 和 Claude。"), false);
  assert.equal(isUntranslated("OpenAI announced a new model today.", "OpenAI 今天发布了一个新模型。"), false);
});

test("already-Chinese original text is never flagged", () => {
  assert.equal(isUntranslated("今天我们来聊一聊人工智能的未来。", "今天我们来聊一聊人工智能的未来。"), false);
});

test("echoed Japanese sentence with Kana is untranslated, translated Chinese is accepted", () => {
  const ja = "今日は新しいテクノロジーについてお話しします。";
  assert.equal(isUntranslated(ja, ja), true);
  assert.equal(isUntranslated(ja, "今天我们来聊聊新技术。"), false);
});

test("untranslatedIndices collects only missing or echoed indices", () => {
  const segs = [
    { text: "OpenAI" },
    { text: "This is a full English sentence that failed to translate." },
    { text: "Another normal sentence in the podcast." },
    { text: "[Music]" },
    { text: "Wait for the next sentence." },
  ];
  const items = [
    "OpenAI",
    "This is a full English sentence that failed to translate.",
    "播客里的另一句正常台词。",
    "",
    null,
  ];
  assert.deepEqual(untranslatedIndices(segs, items), [1, 4]);
});
