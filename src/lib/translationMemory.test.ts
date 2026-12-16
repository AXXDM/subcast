// Run: node src/lib/translationMemory.test.ts (Node 22.6+ runs TypeScript directly).
import { test } from "node:test";
import assert from "node:assert/strict";
import { configureMemory, fillFromMemory, flush, importItems, lookup, normalizeSource, put, putMany, sourceKey } from "./translationMemory.ts";

/** A fresh memory over a Map, as jobs.ts gives it the blob store. */
function memory(lang = "zh-CN") {
  const disk = new Map<string, string>();
  let writes = 0;
  const state = { lang };
  configureMemory({
    load: async (ep, l) => disk.get(`${ep}|${l}`) ?? null,
    save: async (ep, l, data) => { writes++; disk.set(`${ep}|${l}`, data); },
    lang: () => state.lang,
    delay: 5,
  });
  return { disk, state, writes: () => writes };
}
const seg = (text: string, start = 0) => ({ start, end: start + 2, text });
const BIG = 0xffffffffffffffffn, PRIME = 0x100000001b3n;
function fnvBig(s: string) {
  let h = 0xcbf29ce484222325n;
  for (const b of new TextEncoder().encode(s)) h = ((h ^ BigInt(b)) * PRIME) & BIG;
  return h.toString(16).padStart(16, "0");
}

test("the hash is FNV-1a 64", () => {
  // Published vectors: "" has no key; "a" is af63dc4c8601ec8c.
  assert.equal(sourceKey("a"), "af63dc4c8601ec8c");
  assert.equal(sourceKey("foobar"), "85944171f73967e8");
  for (const s of ["hello world", "naïve café", "我们 have 2,000 agents", "x".repeat(500)]) assert.equal(sourceKey(s), fnvBig(normalizeSource(s)));
});

test("lines that differ only in case, spacing or edge punctuation share a key", () => {
  assert.equal(normalizeSource("  So,   what do you THINK?  "), "so, what do you think");
  assert.equal(sourceKey("It's a wild claim."), sourceKey("it’s a  wild claim"));
  assert.equal(sourceKey("— Okay!"), sourceKey("okay"));
  assert.notEqual(sourceKey("U.S."), sourceKey("US"));
  assert.notEqual(sourceKey("we can't"), sourceKey("we can"));
  assert.equal(sourceKey("  ...  "), null);
});

test("put then lookup, newest wins, empty is ignored", async () => {
  memory();
  await put("ep", "Hello there.", "你好", { e: "llm", q: "fast" });
  assert.deepEqual(await lookup("ep", "hello there"), { t: "你好", e: "llm", q: "fast" });
  await put("ep", "Hello there.", "您好", { e: "google" });
  assert.equal((await lookup("ep", "Hello there"))?.t, "您好");
  await put("ep", "Empty", "  ", { e: "llm" });
  assert.equal(await lookup("ep", "Empty"), null);
  assert.equal(await lookup("other", "Hello there."), null);
});

test("translations survive re-segmentation by text", async () => {
  memory();
  const before = [seg("We shipped it."), seg("Then we left", 2), seg("and came back.", 4)];
  await importItems("ep", before, ["我们发布了它。", null, "又回来了。"], { e: "llm" });
  const after = [seg("Intro", 0), seg("we shipped it", 1), seg("Then we left and came back.", 3), seg("And came back!", 5)];
  assert.deepEqual(await fillFromMemory("ep", after), [null, "我们发布了它。", null, "又回来了。"]);
});

test("import keeps what the memory already knows; accept filters by engine", async () => {
  memory();
  await put("ep", "One", "一（大模型）", { e: "llm" });
  await importItems("ep", [seg("One"), seg("Two")], ["一（旧）", "二"], { e: "google" });
  assert.equal((await lookup("ep", "One"))?.t, "一（大模型）");
  const segs = [seg("One"), seg("Two")];
  assert.deepEqual(await fillFromMemory("ep", segs, (x) => x.e === "llm"), ["一（大模型）", null]);
});

test("persists once per burst, per episode and language", async () => {
  const m = memory();
  await putMany("ep", [["A", "甲"], ["B", "乙"], ["C", null]], { e: "llm" });
  await put("ep", "D", "丁", { e: "llm" });
  await flush("ep");
  assert.equal(m.writes(), 1);
  assert.deepEqual(Object.keys(JSON.parse(m.disk.get("ep|zh-CN")!).items).length, 3);
  // A new session reads it back; another language is a separate memory.
  configureMemory({ load: async (ep, l) => m.disk.get(`${ep}|${l}`) ?? null, save: async () => {}, lang: () => "zh-CN" });
  assert.equal((await lookup("ep", "b"))?.t, "乙");
  configureMemory({ load: async (ep, l) => m.disk.get(`${ep}|${l}`) ?? null, save: async () => {}, lang: () => "zh-TW" });
  assert.equal(await lookup("ep", "b"), null);
});

test("a broken or failing backend gives an empty memory, not an error", async () => {
  configureMemory({ load: async () => "{not json", save: async () => {}, lang: () => "zh-CN" });
  assert.equal(await lookup("ep", "x"), null);
  configureMemory({ load: () => Promise.reject(new Error("db")), save: async () => {}, lang: () => "zh-CN" });
  assert.deepEqual(await fillFromMemory("ep", [seg("x")]), [null]);
});

test("debounced writes land without flush", async () => {
  const m = memory();
  await put("ep", "Later", "稍后", { e: "llm" });
  assert.equal(m.writes(), 0);
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(m.writes(), 1);
});
