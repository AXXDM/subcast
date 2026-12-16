import { DatabaseSync } from 'node:sqlite';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync, gunzipSync } from 'node:zlib';
import { HttpError } from './validate.js';
import { computeSketch, similarity, sketchFromBlob, sketchToBuffer } from './textsim.js';
import {
  DUPLICATE_THRESHOLD, MAX_VERSIONS, REPORT_WEIGHTS, compareRank, engineWeight, median, qualityWeight, scoreOf, tierWeight,
} from './score.js';
import { normalizeGuideLang, resolveChineseLang } from './lang.js';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS episodes (
  id INTEGER PRIMARY KEY,
  title TEXT NOT NULL DEFAULT '',
  show TEXT NOT NULL DEFAULT '',
  duration REAL NOT NULL DEFAULT 0,
  rev INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS episode_keys (
  key TEXT PRIMARY KEY,
  episode_id INTEGER NOT NULL REFERENCES episodes(id) ON DELETE CASCADE
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS episode_keys_episode ON episode_keys(episode_id);
CREATE TABLE IF NOT EXISTS versions (
  id TEXT PRIMARY KEY,
  episode_id INTEGER NOT NULL REFERENCES episodes(id) ON DELETE CASCADE,
  install_hash TEXT NOT NULL,
  source TEXT NOT NULL,
  model TEXT NOT NULL,
  language TEXT NOT NULL,
  duration REAL NOT NULL,
  max_end REAL NOT NULL,
  seg_count INTEGER NOT NULL,
  quality REAL NOT NULL,
  segments BLOB NOT NULL,
  sketch BLOB NOT NULL,
  tr_lang TEXT,
  tr_engine TEXT,
  tr_model TEXT,
  tr_ratio REAL NOT NULL DEFAULT 0,
  translation BLOB,
  votes INTEGER NOT NULL DEFAULT 0,
  reports INTEGER NOT NULL DEFAULT 0,
  report_weight REAL NOT NULL DEFAULT 0,
  score REAL NOT NULL DEFAULT 0,
  hidden INTEGER NOT NULL DEFAULT 0,
  client_version TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS versions_episode ON versions(episode_id);
CREATE TABLE IF NOT EXISTS reports (
  version_id TEXT NOT NULL REFERENCES versions(id) ON DELETE CASCADE,
  install_hash TEXT NOT NULL,
  reason TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (version_id, install_hash)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS confirmations (
  version_id TEXT NOT NULL REFERENCES versions(id) ON DELETE CASCADE,
  install_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (version_id, install_hash)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS confirmations_install ON confirmations(install_hash);
CREATE TABLE IF NOT EXISTS guides (
  episode_id INTEGER PRIMARY KEY REFERENCES episodes(id) ON DELETE CASCADE,
  install_hash TEXT NOT NULL,
  lang TEXT NOT NULL,
  model TEXT NOT NULL,
  text BLOB NOT NULL,
  chars INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS sync_spaces (
  space_id TEXT PRIMARY KEY,
  auth_hash TEXT NOT NULL,
  snapshot BLOB,
  snapshot_size INTEGER NOT NULL DEFAULT 0,
  total_bytes INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS sync_episodes (
  space_id TEXT NOT NULL REFERENCES sync_spaces(space_id) ON DELETE CASCADE,
  ep_id TEXT NOT NULL,
  payload BLOB NOT NULL,
  size INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (space_id, ep_id)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS articles (
  episode_id INTEGER NOT NULL REFERENCES episodes(id) ON DELETE CASCADE,
  install_hash TEXT NOT NULL,
  lang TEXT NOT NULL,
  model TEXT NOT NULL,
  text BLOB NOT NULL,
  chars INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (episode_id, lang)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS chapters (
  episode_id INTEGER NOT NULL REFERENCES episodes(id) ON DELETE CASCADE,
  install_hash TEXT NOT NULL,
  lang TEXT NOT NULL,
  model TEXT NOT NULL,
  items BLOB NOT NULL,
  count INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (episode_id, lang)
) WITHOUT ROWID;
`;

// Schema changes after the first release: MIGRATIONS[n] takes a database from user_version n to n + 1.
const MIGRATIONS = {
  1: `ALTER TABLE versions ADD COLUMN audio_bytes INTEGER;
      ALTER TABLE versions ADD COLUMN audio_etag TEXT;
      ALTER TABLE versions ADD COLUMN audio_secs REAL;
      ALTER TABLE versions ADD COLUMN fp_algo TEXT;
      ALTER TABLE versions ADD COLUMN fp BLOB;`,
  2: migrateV2ToV3,
  3: `CREATE TABLE IF NOT EXISTS sync_spaces (
        space_id TEXT PRIMARY KEY,
        auth_hash TEXT NOT NULL,
        snapshot BLOB,
        snapshot_size INTEGER NOT NULL DEFAULT 0,
        total_bytes INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS sync_episodes (
        space_id TEXT NOT NULL REFERENCES sync_spaces(space_id) ON DELETE CASCADE,
        ep_id TEXT NOT NULL,
        payload BLOB NOT NULL,
        size INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (space_id, ep_id)
      ) WITHOUT ROWID;`,
  4: migrateV4ToV5,
};
const SCHEMA_VERSION = 5;

const isZhLang = (l) => l === 'zh-CN' || l === 'zh-TW';

function migrateV2ToV3(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS version_translations (
      version_id TEXT NOT NULL REFERENCES versions(id) ON DELETE CASCADE,
      lang TEXT NOT NULL,
      engine TEXT NOT NULL,
      model TEXT NOT NULL DEFAULT '',
      ratio REAL NOT NULL DEFAULT 0,
      items BLOB NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (version_id, lang)
    ) WITHOUT ROWID;
  `);
  const vRows = db.prepare('SELECT id, language, segments, tr_lang, tr_engine, tr_model, tr_ratio, translation, updated_at FROM versions').all();
  const insTr = db.prepare('INSERT OR REPLACE INTO version_translations (version_id, lang, engine, model, ratio, items, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)');
  const updVLang = db.prepare('UPDATE versions SET language = ? WHERE id = ?');
  const updVTrLang = db.prepare('UPDATE versions SET tr_lang = ? WHERE id = ?');
  for (const r of vRows) {
    if (r.language === 'auto' || r.language.toLowerCase().startsWith('zh')) {
      try {
        const segs = JSON.parse(unz(r.segments));
        const sample = Array.isArray(segs) ? segs.slice(0, 200).map((s) => s?.text || '').join(' ') : '';
        const resolved = resolveChineseLang(r.language, sample);
        if (resolved && resolved !== r.language) updVLang.run(resolved, r.id);
      } catch {}
    }
    if (r.translation) {
      let trLang = r.tr_lang || 'zh-CN';
      try {
        const items = JSON.parse(unz(r.translation));
        const sample = Array.isArray(items) ? items.filter(Boolean).slice(0, 200).join(' ') : '';
        if (trLang.toLowerCase().startsWith('zh')) trLang = resolveChineseLang(trLang, sample);
      } catch {
        if (trLang.toLowerCase().startsWith('zh')) trLang = normalizeGuideLang(trLang) || 'zh-CN';
      }
      insTr.run(r.id, trLang, r.tr_engine || 'google', r.tr_model || '', r.tr_ratio || 0, r.translation, r.updated_at || Date.now());
      if (trLang !== r.tr_lang) updVTrLang.run(trLang, r.id);
    }
  }
  const guideRows = db.prepare('SELECT episode_id, install_hash, lang, model, text, chars, created_at, updated_at FROM guides').all();
  db.exec(`
    CREATE TABLE guides_v3 (
      episode_id INTEGER NOT NULL REFERENCES episodes(id) ON DELETE CASCADE,
      install_hash TEXT NOT NULL,
      lang TEXT NOT NULL,
      model TEXT NOT NULL,
      text BLOB NOT NULL,
      chars INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (episode_id, lang)
    ) WITHOUT ROWID;
  `);
  const insGuide = db.prepare('INSERT OR IGNORE INTO guides_v3 (episode_id, install_hash, lang, model, text, chars, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
  for (const g of guideRows) {
    let norm = normalizeGuideLang(g.lang) || 'zh-CN';
    if (norm === 'zh-CN' || norm === 'zh-TW') {
      try { norm = resolveChineseLang(g.lang, unz(g.text)); } catch {}
    }
    insGuide.run(g.episode_id, g.install_hash, norm, g.model, g.text, g.chars, g.created_at, g.updated_at);
  }
  db.exec('DROP TABLE guides; ALTER TABLE guides_v3 RENAME TO guides;');
}

function migrateV4ToV5(db) {
  db.exec(`
    ALTER TABLE versions ADD COLUMN tr_tier TEXT;
    UPDATE versions SET tr_tier = CASE
      WHEN tr_engine = 'google' THEN 'google'
      WHEN tr_engine IS NOT NULL THEN 'fast'
      ELSE NULL
    END;
    CREATE TABLE version_translations_v5 (
      version_id TEXT NOT NULL REFERENCES versions(id) ON DELETE CASCADE,
      lang TEXT NOT NULL,
      tier TEXT NOT NULL DEFAULT 'fast',
      engine TEXT NOT NULL,
      model TEXT NOT NULL DEFAULT '',
      prompt_version INTEGER NOT NULL DEFAULT 1,
      ratio REAL NOT NULL DEFAULT 0,
      items BLOB NOT NULL,
      reports INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (version_id, lang, tier)
    ) WITHOUT ROWID;
    INSERT INTO version_translations_v5 (version_id, lang, tier, engine, model, prompt_version, ratio, items, reports, updated_at)
    SELECT version_id, lang,
      CASE WHEN engine = 'google' THEN 'google' ELSE 'fast' END,
      engine, model, 1, ratio, items, 0, updated_at
    FROM version_translations;
    DROP TABLE version_translations;
    ALTER TABLE version_translations_v5 RENAME TO version_translations;
    CREATE TABLE IF NOT EXISTS articles (
      episode_id INTEGER NOT NULL REFERENCES episodes(id) ON DELETE CASCADE,
      install_hash TEXT NOT NULL,
      lang TEXT NOT NULL,
      model TEXT NOT NULL,
      text BLOB NOT NULL,
      chars INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (episode_id, lang)
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS chapters (
      episode_id INTEGER NOT NULL REFERENCES episodes(id) ON DELETE CASCADE,
      install_hash TEXT NOT NULL,
      lang TEXT NOT NULL,
      model TEXT NOT NULL,
      items BLOB NOT NULL,
      count INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (episode_id, lang)
    ) WITHOUT ROWID;
  `);
}


const META_COLUMNS = `id, episode_id, install_hash, source, model, language, duration, max_end, seg_count, quality, sketch,
  tr_engine, tr_tier, tr_ratio, votes, report_weight, score, created_at, fp IS NOT NULL AS has_fp`;

function loadSalt(dataDir) {
  const file = join(dataDir, 'salt');
  try {
    return readFileSync(file, 'utf8').trim();
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  const salt = randomBytes(32).toString('hex');
  try {
    writeFileSync(file, `${salt}\n`, { mode: 0o600, flag: 'wx' });
    return salt;
  } catch (err) {
    if (err.code === 'EEXIST') return readFileSync(file, 'utf8').trim();
    throw err;
  }
}

const newId = () => randomBytes(9).toString('base64url');
const gz = (str) => gzipSync(str, { level: 6 });
const unz = (blob) => gunzipSync(blob).toString('utf8');
const hashSyncToken = (token) => createHash('sha256').update(String(token)).digest('hex');

function sameHash(a, b) {
  const ba = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}

function toMeta(row) {
  return {
    id: row.id,
    episodeId: row.episode_id,
    installHash: row.install_hash,
    source: row.source,
    model: row.model,
    language: row.language,
    duration: row.duration,
    maxEnd: row.max_end,
    segCount: row.seg_count,
    quality: row.quality,
    sketch: row.sketch ? sketchFromBlob(row.sketch) : null,
    trEngine: row.tr_engine,
    trTier: row.tr_tier,
    trRatio: row.tr_ratio,
    votes: row.votes,
    reportWeight: row.report_weight,
    score: row.score,
    createdAt: row.created_at,
    hasFp: !!row.has_fp,
  };
}

export class Store {
  constructor(dataDir) {
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    this.dbPath = join(dataDir, 'subcast.db');
    this.salt = loadSalt(dataDir);
    const db = new DatabaseSync(this.dbPath);
    db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
    db.exec(SCHEMA);
    // SCHEMA is the first release's; a new database (user_version 0) starts there too.
    for (let v = Math.max(1, db.prepare('PRAGMA user_version').get().user_version); v < SCHEMA_VERSION; v++) {
      db.exec('BEGIN');
      try {
        const m = MIGRATIONS[v];
        if (typeof m === 'function') m(db);
        else db.exec(m);
        db.exec(`PRAGMA user_version = ${v + 1}; COMMIT;`);
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
    }
    this.db = db;
    const p = (sql) => db.prepare(sql);
    this.q = {
      episodesForKeys: p('SELECT DISTINCT episode_id AS id FROM episode_keys WHERE key IN (?, ?, ?, ?) ORDER BY episode_id'),
      insertEpisode: p('INSERT INTO episodes (title, show, duration, created_at, updated_at) VALUES (?, ?, ?, ?, ?)'),
      touchEpisode: p(`UPDATE episodes SET title = CASE WHEN ? <> '' THEN ? ELSE title END,
        show = CASE WHEN ? <> '' THEN ? ELSE show END, updated_at = ? WHERE id = ?`),
      finishEpisode: p('UPDATE episodes SET duration = ?, rev = rev + 1, updated_at = ? WHERE id = ?'),
      deleteEpisode: p('DELETE FROM episodes WHERE id = ?'),
      moveKeys: p('UPDATE episode_keys SET episode_id = ? WHERE episode_id = ?'),
      moveVersions: p('UPDATE versions SET episode_id = ? WHERE episode_id = ?'),
      moveGuide: p('UPDATE OR IGNORE guides SET episode_id = ? WHERE episode_id = ?'),
      moveArticle: p('UPDATE OR IGNORE articles SET episode_id = ? WHERE episode_id = ?'),
      moveChapters: p('UPDATE OR IGNORE chapters SET episode_id = ? WHERE episode_id = ?'),
      guideFor: p(`SELECT g.lang, g.model, g.text, g.created_at FROM guides g
        WHERE g.episode_id IN (SELECT episode_id FROM episode_keys WHERE key IN (?, ?, ?, ?)) AND g.lang = ?
        ORDER BY g.created_at LIMIT 1`),
      guideOf: p('SELECT install_hash FROM guides WHERE episode_id = ? AND lang = ?'),
      putGuide: p(`INSERT INTO guides (episode_id, install_hash, lang, model, text, chars, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(episode_id, lang) DO UPDATE SET install_hash = excluded.install_hash, lang = excluded.lang, model = excluded.model,
        text = excluded.text, chars = excluded.chars, updated_at = excluded.updated_at`),
      articleFor: p(`SELECT a.lang, a.model, a.text, a.created_at FROM articles a
        WHERE a.episode_id IN (SELECT episode_id FROM episode_keys WHERE key IN (?, ?, ?, ?)) AND a.lang = ?
        ORDER BY a.created_at LIMIT 1`),
      articleOf: p('SELECT install_hash FROM articles WHERE episode_id = ? AND lang = ?'),
      putArticle: p(`INSERT INTO articles (episode_id, install_hash, lang, model, text, chars, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(episode_id, lang) DO UPDATE SET install_hash = excluded.install_hash, lang = excluded.lang, model = excluded.model,
        text = excluded.text, chars = excluded.chars, updated_at = excluded.updated_at`),
      chaptersFor: p(`SELECT c.lang, c.model, c.items, c.created_at FROM chapters c
        WHERE c.episode_id IN (SELECT episode_id FROM episode_keys WHERE key IN (?, ?, ?, ?)) AND c.lang = ?
        ORDER BY c.created_at LIMIT 1`),
      chaptersOf: p('SELECT install_hash FROM chapters WHERE episode_id = ? AND lang = ?'),
      putChapters: p(`INSERT INTO chapters (episode_id, install_hash, lang, model, items, count, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(episode_id, lang) DO UPDATE SET install_hash = excluded.install_hash, lang = excluded.lang, model = excluded.model,
        items = excluded.items, count = excluded.count, updated_at = excluded.updated_at`),
      insertKey: p('INSERT OR IGNORE INTO episode_keys (key, episode_id) VALUES (?, ?)'),
      versionsMeta: p(`SELECT ${META_COLUMNS} FROM versions WHERE episode_id = ?`),
      versionMeta: p(`SELECT ${META_COLUMNS} FROM versions WHERE id = ?`),
      insertVersion: p(`INSERT INTO versions (id, episode_id, install_hash, source, model, language, duration, max_end,
        seg_count, quality, segments, sketch, tr_lang, tr_engine, tr_tier, tr_model, tr_ratio, translation, client_version,
        created_at, updated_at, audio_bytes, audio_etag, audio_secs, fp_algo, fp)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
      replaceContent: p(`UPDATE versions SET source = ?, model = ?, language = ?, duration = ?, max_end = ?, seg_count = ?,
        quality = ?, segments = ?, sketch = ?, tr_lang = ?, tr_engine = ?, tr_tier = ?, tr_model = ?, tr_ratio = ?, translation = ?,
        updated_at = ?, audio_bytes = ?, audio_etag = ?, audio_secs = ?, fp_algo = ?, fp = ? WHERE id = ?`),
      fingerprint: p('SELECT fp_algo, fp, audio_secs, updated_at FROM versions WHERE id = ? AND fp IS NOT NULL'),
      replaceTranslation: p(`UPDATE versions SET tr_lang = ?, tr_engine = ?, tr_tier = ?, tr_model = ?, tr_ratio = ?, translation = ?,
        updated_at = ? WHERE id = ?`),
      getBestTranslation: p(`SELECT lang, tier, engine, model, prompt_version, ratio, items, updated_at FROM version_translations
        WHERE version_id = ? AND lang = ?
        ORDER BY CASE tier WHEN 'refined' THEN 3 WHEN 'fast' THEN 2 ELSE 1 END DESC, prompt_version DESC, ratio DESC, updated_at DESC
        LIMIT 1`),
      getTranslationTier: p('SELECT lang, tier, engine, model, prompt_version, ratio, items, updated_at FROM version_translations WHERE version_id = ? AND lang = ? AND tier = ?'),
      listTranslations: p('SELECT lang, tier, engine, model, prompt_version, ratio, items, updated_at FROM version_translations WHERE version_id = ?'),
      upsertTranslation: p(`INSERT INTO version_translations (version_id, lang, tier, engine, model, prompt_version, ratio, items, reports, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?)
        ON CONFLICT(version_id, lang, tier) DO UPDATE SET engine = excluded.engine, model = excluded.model,
        prompt_version = excluded.prompt_version, ratio = excluded.ratio, items = excluded.items, updated_at = excluded.updated_at`),
      deleteTranslations: p('DELETE FROM version_translations WHERE version_id = ?'),
      deleteVersion: p('DELETE FROM versions WHERE id = ?'),
      setScore: p('UPDATE versions SET votes = ?, score = ?, hidden = ? WHERE id = ?'),
      countVotes: p('SELECT COUNT(*) AS n FROM confirmations WHERE version_id = ?'),
      dropInstallVotes: p(`DELETE FROM confirmations WHERE install_hash = ?
        AND version_id IN (SELECT id FROM versions WHERE episode_id = ?)`),
      addVote: p('INSERT OR IGNORE INTO confirmations (version_id, install_hash, created_at) VALUES (?, ?, ?)'),
      addReport: p('INSERT OR IGNORE INTO reports (version_id, install_hash, reason, created_at) VALUES (?, ?, ?, ?)'),
      bumpReports: p('UPDATE versions SET reports = reports + 1, report_weight = report_weight + ? WHERE id = ?'),
      bestList: p(`SELECT v.id, v.episode_id, v.source, v.model, v.language, v.segments, v.tr_lang, v.tr_engine, v.tr_model,
          v.translation, v.score, v.created_at, e.rev, v.audio_bytes, v.audio_etag, v.audio_secs, v.fp IS NOT NULL AS has_fp
        FROM versions v JOIN episodes e ON e.id = v.episode_id
        WHERE v.episode_id IN (SELECT episode_id FROM episode_keys WHERE key IN (?, ?, ?, ?)) AND v.hidden = 0
        ORDER BY v.score DESC, v.votes DESC, v.created_at DESC, v.id DESC`),
      keyHasVersion: p(`SELECT 1 AS ok FROM episode_keys k JOIN versions v ON v.episode_id = k.episode_id
        WHERE k.key = ? AND v.hidden = 0 LIMIT 1`),
      keyHasVersionForLang: p(`SELECT 1 AS ok FROM episode_keys k JOIN versions v ON v.episode_id = k.episode_id
        WHERE k.key = ? AND v.hidden = 0 AND (v.language NOT IN ('zh-CN', 'zh-TW') OR v.language = ?) LIMIT 1`),
      countEpisodeVersions: p('SELECT COUNT(*) AS n FROM versions WHERE episode_id = ? AND hidden = 0'),
      countVersions: p('SELECT COUNT(*) AS n FROM versions'),
      stats: p(`SELECT (SELECT COUNT(*) FROM episodes) AS episodes, (SELECT COUNT(*) FROM episode_keys) AS keys,
        (SELECT COUNT(*) FROM versions) AS versions, (SELECT COUNT(*) FROM versions WHERE hidden = 1) AS hidden,
        (SELECT COUNT(*) FROM versions WHERE translation IS NOT NULL) AS translated,
        (SELECT COUNT(*) FROM reports) AS reports, (SELECT COUNT(*) FROM confirmations) AS confirmations,
        (SELECT COUNT(*) FROM versions WHERE created_at > ?) AS versions24h`),
      bySource: p('SELECT source, COUNT(*) AS n FROM versions GROUP BY source ORDER BY n DESC'),
      getSyncSpace: p('SELECT space_id, auth_hash, snapshot, snapshot_size, total_bytes, updated_at FROM sync_spaces WHERE space_id = ?'),
      createSyncSpace: p('INSERT INTO sync_spaces (space_id, auth_hash, snapshot, snapshot_size, total_bytes, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)'),
      updateSyncSnapshot: p('UPDATE sync_spaces SET snapshot = ?, snapshot_size = ?, total_bytes = ?, updated_at = ? WHERE space_id = ?'),
      getSyncEpisode: p('SELECT payload, size, updated_at FROM sync_episodes WHERE space_id = ? AND ep_id = ?'),
      upsertSyncEpisode: p(`INSERT INTO sync_episodes (space_id, ep_id, payload, size, updated_at) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(space_id, ep_id) DO UPDATE SET payload = excluded.payload, size = excluded.size, updated_at = excluded.updated_at`),
      updateSyncTotal: p('UPDATE sync_spaces SET total_bytes = ?, updated_at = ? WHERE space_id = ?'),
      deleteSyncSpace: p('DELETE FROM sync_spaces WHERE space_id = ?'),
    };
  }

  hashInstall(install) {
    return createHash('sha256').update(this.salt).update(':').update(install).digest('hex');
  }

  tx(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const out = fn();
      this.db.exec('COMMIT');
      return out;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  countTranscripts() {
    return this.q.countVersions.get().n;
  }

  // The keys (of those given) that lead to at least one visible version compatible with `wantLang`.
  existing(keys, wantLang = 'zh-CN') {
    if (isZhLang(wantLang)) {
      return keys.filter((k) => this.q.keyHasVersionForLang.get(k, wantLang));
    }
    return keys.filter((k) => this.q.keyHasVersion.get(k));
  }

  // Returns { etag, build } or null. json is assembled from the stored JSON so the segment
  // arrays are never re-parsed.
  lookup(keys, wantLang = 'zh-CN') {
    const k = [0, 1, 2, 3].map((i) => keys[i] ?? keys[0]);
    const rows = this.q.bestList.all(...k);
    const row = rows.find((r) => !(isZhLang(wantLang) && isZhLang(r.language) && r.language !== wantLang));
    if (!row) return null;
    const trRow = this.q.getBestTranslation.get(row.id, wantLang);
    const versions = this.q.countEpisodeVersions.get(row.episode_id).n;
    const trTag = trRow ? `${trRow.tier}.${trRow.prompt_version}.${trRow.updated_at}` : 'none';
    return {
      etag: `"${row.id}.${row.rev}.${wantLang}.${trTag}"`,
      build: () => {
        const translation = trRow
          ? `{"lang":${JSON.stringify(trRow.lang)},"engine":${JSON.stringify(trRow.engine)},"tier":${JSON.stringify(trRow.tier)},"promptVersion":${trRow.prompt_version},"model":${JSON.stringify(trRow.model || '')},"items":${unz(trRow.items)}}`
          : 'null';
        const audio = row.audio_bytes
          ? JSON.stringify({ bytes: row.audio_bytes, etag: row.audio_etag || '', secs: row.audio_secs, fp: !!row.has_fp })
          : 'null';
        return `{"id":${JSON.stringify(row.id)},"source":${JSON.stringify(row.source)},"model":${JSON.stringify(row.model)},`
          + `"language":${JSON.stringify(row.language)},"segments":${unz(row.segments)},"translation":${translation},"audio":${audio},`
          + `"score":${Math.round(row.score * 1000) / 1000},"versions":${versions},"createdAt":${row.created_at}}`;
      },
    };
  }

  // Recomputes votes, scores and visibility for an episode, trims it to MAX_VERSIONS and
  // returns the kept versions best first.
  rescore(episodeId, now) {
    const list = this.q.versionsMeta.all(episodeId).map(toMeta);
    const ref = median(list.map((v) => v.duration));
    for (const v of list) {
      v.votes = this.q.countVotes.get(v.id).n;
      const s = scoreOf(v, ref);
      v.score = s.score;
      v.hidden = s.hidden;
      this.q.setScore.run(v.votes, v.score, v.hidden ? 1 : 0, v.id);
    }
    list.sort(compareRank);
    for (const extra of list.splice(MAX_VERSIONS)) this.q.deleteVersion.run(extra.id);
    if (list.length) this.q.finishEpisode.run(ref, now, episodeId);
    else this.q.deleteEpisode.run(episodeId);
    return list;
  }

  resolveEpisode(keys, meta, now) {
    const k = [0, 1, 2, 3].map((i) => keys[i] ?? keys[0]);
    const ids = this.q.episodesForKeys.all(...k).map((r) => r.id);
    let episodeId;
    if (!ids.length) {
      episodeId = Number(this.q.insertEpisode.run(meta.title, meta.show, meta.duration, now, now).lastInsertRowid);
    } else {
      episodeId = ids[0];
      for (const other of ids.slice(1)) {
        this.q.moveKeys.run(episodeId, other);
        this.q.moveVersions.run(episodeId, other);
        this.q.moveGuide.run(episodeId, other);
        this.q.moveArticle.run(episodeId, other);
        this.q.moveChapters.run(episodeId, other);
        this.q.deleteEpisode.run(other);
      }
    }
    for (const key of keys) this.q.insertKey.run(key, episodeId);
    this.q.touchEpisode.run(meta.title, meta.title, meta.show, meta.show, now, episodeId);
    return { episodeId, merged: ids.length > 1 };
  }

  // 导读: one per (episode, lang). The first one stays; the install that wrote it may replace it (regenerated).
  uploadGuide(p) {
    const now = Date.now();
    const installHash = this.hashInstall(p.client.install);
    return this.tx(() => {
      const { episodeId } = this.resolveEpisode(p.keys, { title: p.title, show: p.show, duration: 0 }, now);
      const have = this.q.guideOf.get(episodeId, p.lang);
      if (have && have.install_hash !== installHash) return { action: 'kept' };
      this.q.putGuide.run(episodeId, installHash, p.lang, p.model, gzipSync(Buffer.from(p.text, 'utf8')), p.text.length, now, now);
      return { action: have ? 'replaced' : 'stored' };
    });
  }

  // The acoustic fingerprint of the audio a version was made from (raw little-endian u32 items), or null.
  fingerprint(id) {
    const row = this.q.fingerprint.get(id);
    return row ? { algo: row.fp_algo, secs: row.audio_secs, fp: gunzipSync(row.fp), etag: `"fp.${id}.${row.updated_at}"` } : null;
  }

  guide(keys, lang = 'zh-CN') {
    const k = [0, 1, 2, 3].map((i) => keys[i] ?? keys[0]);
    const row = this.q.guideFor.get(...k, lang);
    return row ? { lang: row.lang, model: row.model, text: unz(row.text), createdAt: row.created_at } : null;
  }

  // 精读长文: one per (episode, lang). The first one stays; the install that wrote it may replace it.
  uploadArticle(p) {
    const now = Date.now();
    const installHash = this.hashInstall(p.client.install);
    return this.tx(() => {
      const { episodeId } = this.resolveEpisode(p.keys, { title: p.title, show: p.show, duration: 0 }, now);
      const have = this.q.articleOf.get(episodeId, p.lang);
      if (have && have.install_hash !== installHash) return { action: 'kept' };
      this.q.putArticle.run(episodeId, installHash, p.lang, p.model, gzipSync(Buffer.from(p.text, 'utf8')), p.text.length, now, now);
      return { action: have ? 'replaced' : 'stored' };
    });
  }

  article(keys, lang = 'zh-CN') {
    const k = [0, 1, 2, 3].map((i) => keys[i] ?? keys[0]);
    const row = this.q.articleFor.get(...k, lang);
    return row ? { lang: row.lang, model: row.model, text: unz(row.text), createdAt: row.created_at } : null;
  }

  // AI chapters: one per (episode, lang). First stored stays; author install may replace.
  uploadChapters(p) {
    const now = Date.now();
    const installHash = this.hashInstall(p.client.install);
    return this.tx(() => {
      const { episodeId } = this.resolveEpisode(p.keys, { title: p.title, show: p.show, duration: 0 }, now);
      const have = this.q.chaptersOf.get(episodeId, p.lang);
      if (have && have.install_hash !== installHash) return { action: 'kept' };
      this.q.putChapters.run(episodeId, installHash, p.lang, p.model, gz(Buffer.from(JSON.stringify(p.chapters), 'utf8')), p.chapters.length, now, now);
      return { action: have ? 'replaced' : 'stored' };
    });
  }

  chapters(keys, lang = 'zh-CN') {
    const k = [0, 1, 2, 3].map((i) => keys[i] ?? keys[0]);
    const row = this.q.chaptersFor.get(...k, lang);
    return row ? { lang: row.lang, model: row.model, chapters: JSON.parse(unz(row.items)), createdAt: row.created_at } : null;
  }

  upload(p) {
    const now = Date.now();
    const installHash = this.hashInstall(p.client.install);
    const tr = p.translation;
    const sketch = computeSketch(p.segments);
    const cand = {
      id: newId(),
      installHash,
      source: p.source,
      model: p.model,
      language: p.language,
      duration: p.duration,
      maxEnd: p.maxEnd,
      segCount: p.segments.length,
      quality: qualityWeight(p.source, p.model),
      sketch,
      trEngine: tr ? tr.engine : null,
      trTier: tr ? tr.tier : null,
      trRatio: tr ? tr.ratio : 0,
      votes: 0,
      reportWeight: 0,
      createdAt: now,
    };
    const segBlob = gz(JSON.stringify(p.segments));
    const trBlob = tr ? gz(JSON.stringify(tr.items)) : null;
    const sketchBlob = sketchToBuffer(sketch);
    const au = p.audio;
    const audioCols = [au?.bytes ?? null, au?.etag ?? null, au?.secs ?? null, au?.fpAlgo ?? null, au?.fp ? gzipSync(au.fp) : null];

    const insert = (episodeId) => {
      this.q.insertVersion.run(
        cand.id, episodeId, installHash, cand.source, cand.model, cand.language, cand.duration, cand.maxEnd,
        cand.segCount, cand.quality, segBlob, sketchBlob, tr?.lang ?? null, tr?.engine ?? null, tr?.tier ?? null, tr?.model ?? null,
        cand.trRatio, trBlob, p.client.version, now, now, ...audioCols,
      );
      if (tr) {
        this.q.upsertTranslation.run(cand.id, tr.lang, tr.tier, tr.engine, tr.model, tr.promptVersion, cand.trRatio, trBlob, now);
      }
    };

    return this.tx(() => {
      const { episodeId, merged } = this.resolveEpisode(p.keys, p, now);
      this.q.dropInstallVotes.run(installHash, episodeId);
      const existing = this.q.versionsMeta.all(episodeId).map(toMeta);
      const own = existing.filter((v) => v.installHash === installHash);
      const others = existing.filter((v) => v.installHash !== installHash);

      let dup = null;
      let bestSim = 0;
      for (const v of others) {
        if (isZhLang(cand.language) && isZhLang(v.language) && cand.language !== v.language) continue;
        const sim = similarity(sketch, v.sketch);
        if (sim >= DUPLICATE_THRESHOLD && sim > bestSim) { dup = v; bestSim = sim; }
      }

      const ref = median([...others.map((v) => v.duration), cand.duration]);
      let action;
      let resultId = cand.id;

      if (dup) {
        for (const v of own) this.q.deleteVersion.run(v.id);
        this.q.addVote.run(dup.id, installHash, now);
        resultId = dup.id;
        action = 'confirmed';
        // Keep the confirmed version's identity, votes and reports, but take whichever content
        // (its own, the new upload's, or its segments with the new translation) scores highest.
        const base = { ...dup, votes: this.q.countVotes.get(dup.id).n };
        const current = scoreOf(base, ref).score;
        const asNew = scoreOf({ ...base, quality: cand.quality, maxEnd: cand.maxEnd, trRatio: cand.trRatio, trEngine: cand.trEngine, trTier: cand.trTier }, ref).score;
        const withTr = tr && cand.segCount === dup.segCount
          ? scoreOf({ ...base, trRatio: cand.trRatio, trEngine: cand.trEngine, trTier: cand.trTier }, ref).score
          : -1;
        const EPS = 0.005;
        // Subtitles that carry their audio's fingerprint can be lined up with any cut of the episode, so they take
        // over a fingerprint-less version that scores the same.
        const gainsFp = !!au?.fp && !dup.hasFp;
        if ((asNew > current + EPS || (gainsFp && asNew >= current - EPS)) && asNew >= withTr) {
          this.q.replaceContent.run(cand.source, cand.model, cand.language, cand.duration, cand.maxEnd, cand.segCount,
            cand.quality, segBlob, sketchBlob, tr?.lang ?? null, tr?.engine ?? null, tr?.tier ?? null, tr?.model ?? null, cand.trRatio,
            trBlob, now, ...audioCols, dup.id);
          this.q.deleteTranslations.run(dup.id);
          if (tr) {
            this.q.upsertTranslation.run(dup.id, tr.lang, tr.tier, tr.engine, tr.model, tr.promptVersion, cand.trRatio, trBlob, now);
          }
          action = 'upgraded';
        } else if (tr && cand.segCount === dup.segCount) {
          const curTier = this.q.getTranslationTier.get(dup.id, tr.lang, tr.tier);
          const shouldUpsert = !curTier
            || tr.promptVersion > curTier.prompt_version
            || (tr.promptVersion === curTier.prompt_version && cand.trRatio > curTier.ratio + EPS);
          if (shouldUpsert) {
            this.q.upsertTranslation.run(dup.id, tr.lang, tr.tier, tr.engine, tr.model, tr.promptVersion, cand.trRatio, trBlob, now);
            const allTr = this.q.listTranslations.all(dup.id);
            allTr.sort((a, b) => (
              ((b.lang === 'zh-CN' ? 1 : 0) - (a.lang === 'zh-CN' ? 1 : 0))
              || (tierWeight(b.tier, b.engine) * b.ratio - tierWeight(a.tier, a.engine) * a.ratio)
              || (b.prompt_version - a.prompt_version)
              || (b.updated_at - a.updated_at)
            ));
            const primary = allTr[0];
            if (primary) {
              this.q.replaceTranslation.run(primary.lang, primary.engine, primary.tier, primary.model, primary.ratio, primary.items, now, dup.id);
            }
            action = 'upgraded';
          }
        }
      } else if (own.length) {
        for (const v of own) this.q.deleteVersion.run(v.id);
        insert(episodeId);
        action = 'replaced_own';
      } else if (others.length < MAX_VERSIONS) {
        insert(episodeId);
        action = 'created';
      } else {
        const ranked = others.map((v) => ({ ...v, ...scoreOf(v, ref) }));
        ranked.sort(compareRank);
        const lowest = ranked[ranked.length - 1];
        const candScore = scoreOf(cand, ref).score;
        if (candScore > lowest.score) {
          this.q.deleteVersion.run(lowest.id);
          insert(episodeId);
          action = 'replaced_lowest';
        } else {
          action = 'rejected';
          resultId = null;
        }
      }

      const kept = this.rescore(episodeId, now);
      const idx = resultId ? kept.findIndex((v) => v.id === resultId) : -1;
      const stored = idx >= 0;
      return {
        id: stored ? resultId : null,
        stored,
        rank: stored ? idx + 1 : kept.length + 1,
        versions: kept.length,
        action: stored ? action : 'rejected',
        merged,
      };
    });
  }

  report(id, install, reason) {
    const installHash = this.hashInstall(install);
    const now = Date.now();
    return this.tx(() => {
      const v = this.q.versionMeta.get(id);
      if (!v) throw new HttpError(404, 'not_found', 'unknown transcript id');
      const counted = Number(this.q.addReport.run(id, installHash, reason, now).changes) === 1;
      if (counted) {
        this.q.bumpReports.run(REPORT_WEIGHTS[reason], id);
        this.rescore(v.episode_id, now);
      }
      return { ok: true, counted };
    });
  }

  remove(id) {
    return this.tx(() => {
      const v = this.q.versionMeta.get(id);
      if (!v) throw new HttpError(404, 'not_found', 'unknown transcript id');
      this.q.deleteVersion.run(id);
      const kept = this.rescore(v.episode_id, Date.now());
      return { ok: true, deleted: id, versions: kept.length };
    });
  }

  stats() {
    const s = { ...this.q.stats.get(Date.now() - 24 * 60 * 60 * 1000) };
    s.bySource = Object.fromEntries(this.q.bySource.all().map((r) => [r.source, r.n]));
    let bytes = 0;
    for (const suffix of ['', '-wal']) {
      try { bytes += statSync(this.dbPath + suffix).size; } catch {}
    }
    s.dbBytes = bytes;
    return s;
  }

  getSyncSnapshot(spaceId, authToken) {
    const row = this.q.getSyncSpace.get(spaceId);
    if (!row) return null;
    if (!sameHash(row.auth_hash, hashSyncToken(authToken))) {
      throw new HttpError(401, 'unauthorized', 'invalid sync token');
    }
    if (!row.snapshot) return null;
    return { payload: Buffer.from(row.snapshot), updatedAt: row.updated_at };
  }

  putSyncSnapshot(spaceId, authToken, payload, maxSpaceBytes) {
    const authHash = hashSyncToken(authToken);
    const size = payload.length;
    const now = Date.now();
    return this.tx(() => {
      const row = this.q.getSyncSpace.get(spaceId);
      if (!row) {
        if (size > maxSpaceBytes) {
          throw new HttpError(413, 'quota_exceeded', 'sync space quota exceeded');
        }
        this.q.createSyncSpace.run(spaceId, authHash, payload, size, size, now, now);
        return { ok: true, bytes: size, updatedAt: now };
      }
      if (!sameHash(row.auth_hash, authHash)) {
        throw new HttpError(401, 'unauthorized', 'invalid sync token');
      }
      const nextTotal = Math.max(0, row.total_bytes - row.snapshot_size) + size;
      if (nextTotal > maxSpaceBytes) {
        throw new HttpError(413, 'quota_exceeded', 'sync space quota exceeded');
      }
      this.q.updateSyncSnapshot.run(payload, size, nextTotal, now, spaceId);
      return { ok: true, bytes: size, updatedAt: now };
    });
  }

  getSyncEpisode(spaceId, authToken, epId) {
    const row = this.q.getSyncSpace.get(spaceId);
    if (!row) return null;
    if (!sameHash(row.auth_hash, hashSyncToken(authToken))) {
      throw new HttpError(401, 'unauthorized', 'invalid sync token');
    }
    const ep = this.q.getSyncEpisode.get(spaceId, epId);
    if (!ep) return null;
    return { payload: Buffer.from(ep.payload), updatedAt: ep.updated_at };
  }

  putSyncEpisode(spaceId, authToken, epId, payload, maxSpaceBytes) {
    const authHash = hashSyncToken(authToken);
    const size = payload.length;
    const now = Date.now();
    return this.tx(() => {
      const row = this.q.getSyncSpace.get(spaceId);
      if (!row) {
        if (size > maxSpaceBytes) {
          throw new HttpError(413, 'quota_exceeded', 'sync space quota exceeded');
        }
        this.q.createSyncSpace.run(spaceId, authHash, null, 0, size, now, now);
        this.q.upsertSyncEpisode.run(spaceId, epId, payload, size, now);
        return { ok: true, bytes: size, updatedAt: now };
      }
      if (!sameHash(row.auth_hash, authHash)) {
        throw new HttpError(401, 'unauthorized', 'invalid sync token');
      }
      const prev = this.q.getSyncEpisode.get(spaceId, epId);
      const prevSize = prev ? prev.size : 0;
      const nextTotal = Math.max(0, row.total_bytes - prevSize) + size;
      if (nextTotal > maxSpaceBytes) {
        throw new HttpError(413, 'quota_exceeded', 'sync space quota exceeded');
      }
      this.q.upsertSyncEpisode.run(spaceId, epId, payload, size, now);
      this.q.updateSyncTotal.run(nextTotal, now, spaceId);
      return { ok: true, bytes: size, updatedAt: now };
    });
  }

  deleteSyncSpace(spaceId, authToken) {
    const authHash = hashSyncToken(authToken);
    return this.tx(() => {
      const row = this.q.getSyncSpace.get(spaceId);
      if (!row) return { ok: true, deleted: false };
      if (!sameHash(row.auth_hash, authHash)) {
        throw new HttpError(401, 'unauthorized', 'invalid sync token');
      }
      this.q.deleteSyncSpace.run(spaceId);
      return { ok: true, deleted: true };
    });
  }

  close() {
    try { this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } catch {}
    this.db.close();
  }
}

