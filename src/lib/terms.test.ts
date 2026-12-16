// Run: node src/lib/terms.test.ts (Node 22.6+ runs TypeScript directly).
import { test } from "node:test";
import assert from "node:assert/strict";
import { extractCandidateTerms, mentions, mergeSpeakers, mergeTerms } from "./terms.ts";

// An all-lowercase transcript, as Qwen3-ASR and DeepSeek ASR write it: the capitalised regexes find nothing here.
const LOWER = `so today i'm really excited to talk with dario about anthropic and claude code
you know reinforcement learning has been the big story this year and anthropic bet on it early
the scaling laws people talked about in twenty twenty still hold for pretraining i think
but reinforcement learning from human feedback changed how claude code behaves in practice
when we trained the reward model we saw the scaling laws bend a little
and nvidia sold every h100 they could make because pretraining runs got huge
claude code now writes most of our internal tools honestly
the reward model is the part people misunderstand about reinforcement learning
nvidia and tsmc are the bottleneck for everyone doing pretraining at this point
dario thinks the scaling laws will keep going through the next few years
anthropic also published the constitutional ai paper which shaped the reward model
constitutional ai means the model critiques itself against written principles
we use mixture of experts in some places but mixture of experts is not magic
tsmc builds the chips and nvidia designs them so the h100 supply depends on both
dario said constitutional ai was a bet that paid off
the context window grew from a few thousand tokens to a million tokens
a bigger context window lets claude code read the whole repo
interpretability research at anthropic looks at features inside the network
interpretability is how we find out what the network is actually doing
mixture of experts and the context window both cost tokens and interpretability helps explain them
we spent a lot of time thinking about agents and tool use in claude code
tool use is what turned the chatbot into an agent and agents need tool use
yeah i think people really want to know what's going on with the h100 and tsmc`.split("\n");

test("all-lowercase transcript yields ≥10 candidate terms", () => {
  const got = extractCandidateTerms(LOWER, 30);
  assert.ok(got.length >= 10, `only ${got.length}: ${got.join(", ")}`);
  for (const want of ["anthropic", "claude code", "reinforcement learning", "scaling laws", "reward model", "nvidia", "tsmc", "h100", "constitutional ai", "mixture of experts", "context window", "interpretability", "tool use"]) {
    assert.ok(got.includes(want), `missing ${want}: ${got.join(", ")}`);
  }
});

test("everyday words and fillers never become candidates", () => {
  const got = extractCandidateTerms(LOWER, 60);
  for (const bad of ["really", "think", "people", "know", "going", "yeah", "the", "you know", "a lot", "i think"]) {
    assert.ok(!got.includes(bad), `${bad} slipped in: ${got.join(", ")}`);
  }
  // "learning" only ever occurs inside "reinforcement learning".
  assert.ok(!got.includes("learning"));
});

test("capitalised forms still come first and count from two", () => {
  const got = extractCandidateTerms(["We met Sam Altman at OpenAI.", "Sam Altman left OpenAI later."], 10);
  assert.deepEqual(got.slice(0, 2).sort(), ["OpenAI", "Sam Altman"]);
});

test("mentions matches whole words only", () => {
  assert.equal(mentions("we used claude code daily", "Claude Code"), true);
  assert.equal(mentions("the aim was clear", "ai"), false);
  assert.equal(mentions("constitutional ai, again", "ai"), true);
});

test("show glossary merge: user wins, first rendering stays, count orders, cap holds", () => {
  let show = mergeTerms([], [{ src: "Nvidia", zh: "英伟达" }, { src: "TSMC", zh: "台积电" }]);
  show = mergeTerms(show, [{ src: "nvidia", zh: "辉达" }, { src: "Anthropic", zh: "Anthropic" }]);
  assert.equal(show.find((x) => x.src === "Nvidia")!.zh, "英伟达");
  assert.equal(show[0].src, "Nvidia");
  assert.equal(show[0].n, 2);
  show = mergeTerms(show, [{ src: "Anthropic", zh: "安索普", user: true }]);
  assert.equal(show[0].src, "Anthropic");
  assert.equal(show[0].zh, "安索普");
  assert.equal(show[0].user, true);
  // Two senses keep two entries; a term without a sense joins whichever entry has the source.
  show = mergeTerms(show, [{ src: "Claude", zh: "Claude", meaning: "AI model" }, { src: "Claude", zh: "克劳德", meaning: "French painter" }]);
  assert.equal(show.filter((x) => x.src === "Claude").length, 2);
  const many = Array.from({ length: 80 }, (_, i) => ({ src: `term${i}`, zh: `词${i}` }));
  assert.equal(mergeTerms(show, many).length, 60);
  assert.equal(mergeTerms(show, many, true, 60)[0].src, "Anthropic");
});

test("speaker merge fills gaps without overwriting", () => {
  let s = mergeSpeakers([], [{ name: "Dario Amodei", zh: "达里奥·阿莫代伊" }]);
  s = mergeSpeakers(s, [{ name: "dario amodei", zh: "达里奥", role: "Anthropic CEO" }]);
  assert.equal(s.length, 1);
  assert.equal(s[0].zh, "达里奥·阿莫代伊");
  assert.equal(s[0].role, "Anthropic CEO");
  assert.equal(s[0].n, 2);
});
