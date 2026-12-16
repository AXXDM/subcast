#!/usr/bin/env node
/**
 * [INPUT]: depends on node:sqlite (Node 22.5+) to read the SubCast database read-only; tables transcripts,
 *          episodes, shows, blobs (kinds "zh", "zh-engine", "ctx").
 * [OUTPUT]: writes eval/fixtures/<id>/{transcript,translation,ctx}.json, a time slice of one episode.
 * [POS]: the fixture exporter of the evaluation harness; scripts/eval-translate.mjs reads what it writes.
 *        It copies public transcripts and the app's own translations, never settings, keys or listening data.
 * [PROTOCOL]: Update this header on change, then check CLAUDE.md
 *
 * Usage:
 *   node scripts/eval-fixture.mjs --list [--db <path>]
 *   node scripts/eval-fixture.mjs <episodeId> <fixtureId> [--from 0] [--to 600] [--kind youtube-auto|youtube|asr] [--db <path>]
 * The default database is the app's own (~/Library/Application Support/ai.qiaomu.subcast/subcast.db), opened read-only.
 */
import { DatabaseSync } from "node:sqlite";
import { mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const args = process.argv.slice(2);
const opt = (name, fallback) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : fallback; };
const dbPath = opt("db", join(homedir(), "Library/Application Support/ai.qiaomu.subcast/subcast.db"));
const db = new DatabaseSync(dbPath, { readOnly: true });
const blob = (id, kind) => db.prepare("SELECT data FROM blobs WHERE episode_id=? AND kind=?").get(id, kind)?.data ?? null;

/** youtube-auto / youtube (publisher's track) / asr (whisper, qwen3, cloud, shared:*) / other. */
const kindOf = (source) => (source === "youtube-auto" ? "youtube-auto" : source.startsWith("youtube") ? "youtube" : /whisper|qwen|cloud|sensevoice|parakeet/.test(source) ? "asr" : "other");

if (args.includes("--list")) {
  const rows = db.prepare(`
    SELECT t.episode_id id, t.source, t.language, e.title, s.title show,
      (SELECT data FROM blobs b WHERE b.episode_id=t.episode_id AND b.kind='zh-engine') engine,
      (SELECT 1 FROM blobs b WHERE b.episode_id=t.episode_id AND b.kind='ctx') ctx
    FROM transcripts t JOIN episodes e ON e.id=t.episode_id LEFT JOIN shows s ON s.id=e.show_id
    WHERE t.language NOT LIKE 'zh%' AND EXISTS (SELECT 1 FROM blobs b WHERE b.episode_id=t.episode_id AND b.kind='zh')`).all();
  for (const r of rows) console.log([r.id, kindOf(r.source).padEnd(12), (r.engine ?? "-").padEnd(7), r.ctx ? "ctx" : "   ", `${r.show ?? ""} — ${r.title}`.slice(0, 90)].join("  "));
  process.exit(0);
}

const [episodeId, fixtureId] = args.filter((a, i) => !a.startsWith("--") && !args[i - 1]?.startsWith("--"));
if (!episodeId || !fixtureId) { console.error("usage: eval-fixture.mjs <episodeId> <fixtureId> [--from s] [--to s]"); process.exit(2); }
const from = Number(opt("from", 0)), to = Number(opt("to", 600));
const tr = db.prepare("SELECT source, language, segments FROM transcripts WHERE episode_id=?").get(episodeId);
if (!tr) { console.error(`no transcript for ${episodeId}`); process.exit(1); }
const ep = db.prepare("SELECT e.title, s.title show FROM episodes e LEFT JOIN shows s ON s.id=e.show_id WHERE e.id=?").get(episodeId) ?? {};
const segments = JSON.parse(tr.segments);
let items = [];
try { items = JSON.parse(blob(episodeId, "zh") ?? "[]"); } catch { items = []; }
const keep = segments.map((s, i) => [s, i]).filter(([s]) => s.start >= from && s.start < to);

// Only what a cue needs: no speaker labels from ASR diarization (names of private people), no extra fields.
const outSegs = keep.map(([s]) => ({ start: s.start, end: s.end, text: s.text, ...(s.words?.length ? { words: s.words } : {}) }));
const dir = join(root, "eval/fixtures", fixtureId);
mkdirSync(dir, { recursive: true });
const write = (name, data) => writeFileSync(join(dir, name), JSON.stringify(data, null, 1) + "\n");
write("transcript.json", {
  title: ep.title ?? "", show: ep.show ?? "", kind: opt("kind", kindOf(tr.source)), source: tr.source, language: tr.language,
  slice: [from, to], segments: outSegs,
});
if (items.length === segments.length) write("translation.json", { engine: blob(episodeId, "zh-engine") ?? "unknown", items: keep.map(([, i]) => items[i] ?? null) });
else console.warn(`translation skipped: ${items.length} items for ${segments.length} segments`);
const ctxRaw = blob(episodeId, "ctx");
if (ctxRaw) {
  const ctx = JSON.parse(ctxRaw);
  write("ctx.json", { summary: ctx.summary ?? "", speakers: ctx.speakers ?? [], terms: (ctx.terms ?? []).map(({ src, zh }) => ({ src, zh })) });
}
console.log(`${fixtureId}: ${outSegs.length} cues from ${episodeId} (${tr.source}), ${from}-${to}s → ${dir}`);
