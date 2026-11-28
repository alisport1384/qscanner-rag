/**
 * دسترسی به D1 + شمارنده‌های تجمعی.
 *
 * قاعدهٔ مهم: هیچ‌وقت counters پاک نمی‌شود مگر از /api/counters/reset.
 * آپلود موفق، فقط payload (docs + chunks) را پاک می‌کند تا ارقام پنل بمانند.
 */

import { parseJsonSafe } from './util.js';

/** شمارنده‌های عمر پروژه — ستون فقرات پنل. */
export const COUNTER_NAMES = [
  'sources_discovered',
  'sources_confirmed',
  'sources_rejected',
  'sources_unreachable',
  'searches_run',
  'pages_harvested',
  'harvest_failed',
  'docs_stored',
  'docs_duplicate',
  'docs_near_duplicate',
  'docs_rejected_low_quality',
  'docs_off_target',
  'docs_ready',
  'chunks_written',
  'export_batches_open',
  'export_batches_uploaded',
  'export_batches_failed',
  'records_uploaded',
  'rows_purged_after_upload',
  'uploads_bytes',
];

export async function getMeta(env, key) {
  try {
    const row = await env.DB.prepare('SELECT value FROM meta WHERE key = ?1').bind(key).first();
    return row?.value ?? null;
  } catch {
    return null;
  }
}

export async function setMeta(env, key, value, now = Date.now()) {
  await env.DB.prepare(
    `INSERT INTO meta (key, value, updated_at) VALUES (?1, ?2, ?3)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
  )
    .bind(key, typeof value === 'string' ? value : JSON.stringify(value), now)
    .run();
}

export async function getMetaJson(env, key, fallback = {}) {
  const raw = await getMeta(env, key);
  if (raw == null) return { ...fallback };
  return { ...fallback, ...parseJsonSafe(raw, fallback) };
}

export async function setMetaJson(env, key, obj, now = Date.now()) {
  await setMeta(env, key, JSON.stringify(obj), now);
}

/** افزایش امن شمارنده‌ها (write-coalesced: یک batch برای همهٔ تغییرات یک تیک). */
export function bumpStmt(env, name, delta, now = Date.now()) {
  return env.DB.prepare(
    `INSERT INTO counters (name, value, updated_at) VALUES (?1, ?2, ?3)
     ON CONFLICT(name) DO UPDATE SET value = counters.value + ?2, updated_at = ?3`
  ).bind(name, delta, now);
}

export async function bump(env, name, delta = 1, now = Date.now()) {
  if (!delta) return;
  await bumpStmt(env, name, delta, now).run();
}

export async function bumpMany(env, deltas = {}, now = Date.now()) {
  const stmts = Object.entries(deltas)
    .filter(([, v]) => Number(v))
    .map(([k, v]) => bumpStmt(env, k, Number(v), now));
  for (let i = 0; i < stmts.length; i += 20) {
    await env.DB.batch(stmts.slice(i, i + 20));
  }
}

export async function loadCounters(env) {
  const rows = (await env.DB.prepare('SELECT name, value FROM counters').all()).results || [];
  const out = {};
  for (const n of COUNTER_NAMES) out[n] = 0;
  for (const r of rows) out[r.name] = Number(r.value || 0);
  return out;
}

export async function resetCounters(env, now = Date.now()) {
  await env.DB.prepare('DELETE FROM counters').run();
  await setMeta(env, 'counters_reset_at', String(now), now);
}

/* ─────────────────────────── منابع (sources) ─────────────────────────── */

export const SOURCE_CAPS = { MAX_PER_PART: 600, MAX_PER_HOST: 10, MAX_DEPTH: 2 };

export async function loadCapacitySnapshot(env, caps = SOURCE_CAPS) {
  const perPart = [0, 0, 0];
  const perHost = new Map();
  const known = new Set();

  const [partRows, hostRows, keyRows] = await Promise.all([
    env.DB.prepare(`SELECT part, COUNT(*) AS c FROM sources WHERE state IN ('new', 'ok') GROUP BY part`).all(),
    env.DB.prepare(
      `SELECT host, COUNT(*) AS c FROM sources WHERE kind = 'site' AND state IN ('new', 'ok') GROUP BY host`
    ).all(),
    env.DB.prepare(`SELECT key FROM sources`).all(),
  ]);

  for (const r of partRows.results || []) {
    if (r.part >= 0 && r.part < 3) perPart[r.part] = Number(r.c || 0);
  }
  for (const r of hostRows.results || []) {
    if (r.host) perHost.set(r.host, Number(r.c || 0));
  }
  for (const r of keyRows.results || []) known.add(r.key);
  return { perPart, perHost, known, caps };
}

export const SOURCE_INSERT = (env) =>
  env.DB.prepare(
    `INSERT INTO sources (
       key, url, kind, part, host, handle, name, title, site_name, contact, city,
       has_table, readable, state, verify_tries, depth, is_inner, hinted,
       origin, matched_target, discovered_from, provider, note,
       next_retry_at, next_harvest_at, harvest_interval_ms,
       discovered_at, verified_at, updated_at
     ) VALUES (
       ?1, ?2, ?3, ?4, ?5, ?6, ?7, '', '', '', 'نامشخص',
       0, ?8, 'new', 0, ?9, ?10, ?11,
       ?12, ?13, ?14, ?15, '',
       0, 0, ?17, ?16, 0, ?16
     )
     ON CONFLICT(key) DO NOTHING`
  );

export async function insertSources(env, rows, { harvestIntervalMs = 86400000 } = {}) {
  if (!rows.length) return 0;
  const stmt = SOURCE_INSERT(env);
  let inserted = 0;
  for (let i = 0; i < rows.length; i += 30) {
    const slice = rows.slice(i, i + 30);
    const batch = slice.map((c) => {
      const readable = c.kind === 'site' || ['telegram', 'bale', 'eitaa', 'rubika'].includes(c.kind) ? 1 : 0;
      return stmt.bind(
        c.key, c.url, c.kind, c.part, c.host || '', c.handle || '', c.name || '',
        readable, c.depth || 0, c.is_inner ? 1 : 0, c.hinted ? 1 : 0,
        c.origin || 'search', c.matched_target || '', c.discovered_from || '', c.provider || '',
        c.now, harvestIntervalMs
      );
    });
    const res = await env.DB.batch(batch);
    // D1 برای هر statement مقدار meta.changes می‌دهد؛ اگر نبود همان تعداد تلاش counted می‌شود
    inserted += countInserted(res, slice.length);
  }
  return inserted;
}

function countInserted(batchRes, fallback) {
  if (!Array.isArray(batchRes)) return 0;
  let n = 0;
  let any = false;
  for (const r of batchRes) {
    const meta = r?.meta;
    if (meta && typeof meta.changes === 'number') {
      any = true;
      n += meta.changes > 0 ? 1 : 0;
    }
  }
  return any ? n : fallback;
}

/** برچسب هدف را روی منبعی که از قبل بوده هم اضافه می‌کند (یک منبع، چند هدف). */
export async function mergeSourceTarget(env, key, target, now = Date.now()) {
  await env.DB.prepare(
    `UPDATE sources SET
       matched_target = CASE
         WHEN matched_target = '' THEN ?2
         WHEN instr(matched_target, ?2) = 0 THEN matched_target || ',' || ?2
         ELSE matched_target
       END,
       updated_at = ?3
     WHERE key = ?1`
  )
    .bind(key, target, now)
    .run();
}

/* ─────────────────────────── هدف‌ها (targets) ─────────────────────────── */

export async function listTargets(env, { enabledOnly = false } = {}) {
  const sql = enabledOnly
    ? `SELECT * FROM targets WHERE enabled = 1 ORDER BY priority DESC, key ASC`
    : `SELECT * FROM targets ORDER BY priority DESC, key ASC`;
  const rows = (await env.DB.prepare(sql).all()).results || [];
  return rows.map((r) => ({
    ...r,
    keywords: parseTargetList(r.keywords),
    synonyms: parseTargetList(r.synonyms),
    negatives: parseTargetList(r.negatives),
    parts: parseTargetParts(r.parts),
    enabled: Number(r.enabled || 0),
  }));
}

/**
 * شکلِ ذخیرهٔ لیست‌هایِ هدف در D1: **JSON**. (کاماً با `,` جداسازی‌کردن یک بار کل کشف را فلج کرد:
 * `tools/seed-targets.mjs` رشته می‌نوشت و `listTargets` با JSON می‌خواند → `keywords: []`،
 * یعنی پرسش‌ها فقط از برچسب ساخته می‌شدند و `negatives` تهی → هیچ فیلتری کار نمی‌کرد.)
 * پس همِ CLI و همِ worker باید از همین دو تابع رد شوند، و خواننده هم رشتهٔ قدیمی را تحمل می‌کند.
 */
export function serializeTargetList(value) {
  // عدد باید عدد بماند (`parts`)؛ وگرنه `parts.includes(0)` روی ['0'] دروغ می‌گوید و
  // کل پرسش‌های یک هدف بی‌سروصدا صفر می‌شود.
  const one = (x) => (typeof x === 'number' && Number.isFinite(x) ? x : String(x ?? '').trim());
  const arr = Array.isArray(value)
    ? value.map(one).filter((x) => x !== '' && x != null)
    : String(value ?? '')
        .split(/[,،\n]+/)
        .map((x) => x.trim())
        .filter(Boolean);
  return JSON.stringify(arr.slice(0, 40));
}

/** parts همیشه عددِ 0/1/2 است (ترجیحِ partsِ کهنهٔ رشته‌ای هم همین‌جا انجام می‌شود). */
export function parseTargetParts(value) {
  const list = parseTargetList(value, []).map((x) => Number(x)).filter((x) => [0, 1, 2].includes(x));
  return list.length ? [...new Set(list)] : [0, 1, 2];
}

/** JSONِ تازه، یا رشتهٔ کهنهٔ کاماجدا (مهاجرتِ بی‌دخالتِ دادهٔ موجود). */
export function parseTargetList(value, fallback = []) {
  if (value == null || value === '') return [...fallback];
  if (Array.isArray(value)) return value;
  if (typeof value === 'object') return [...fallback];
  const txt = String(value).trim();
  if (txt.startsWith('[')) {
    try {
      const parsed = JSON.parse(txt);
      if (Array.isArray(parsed)) return parsed;
    } catch {
      /* به پایین می‌افتد */
    }
  }
  return txt.split(/[,،]+/).map((x) => x.trim()).filter(Boolean);
}

export async function upsertTarget(env, t, now = Date.now()) {
  await env.DB.prepare(
    `INSERT INTO targets (
       key, label, keywords, synonyms, negatives, parts, category, per_cycle,
       priority, harvest_interval_hours, enabled, created_at, updated_at
     ) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?12)
     ON CONFLICT(key) DO UPDATE SET
       label = excluded.label, keywords = excluded.keywords, synonyms = excluded.synonyms,
       negatives = excluded.negatives, parts = excluded.parts, category = excluded.category,
       per_cycle = excluded.per_cycle, priority = excluded.priority,
       harvest_interval_hours = excluded.harvest_interval_hours,
       enabled = excluded.enabled, updated_at = excluded.updated_at`
  )
    .bind(
      t.key, t.label, serializeTargetList(t.keywords), serializeTargetList(t.synonyms),
      serializeTargetList(t.negatives), serializeTargetList(t.parts.length ? t.parts : [0, 1, 2]), t.category || 'industrial',
      t.per_cycle || 2, t.priority ?? 50, t.harvest_interval_hours || 24,
      Number(t.enabled ?? 1) ? 1 : 0, now
    )
    .run();
}

export async function ensureSeedTargets(env, { now = Date.now(), force = false, seedTargets, normalizeTarget } = {}) {
  const list = (seedTargets ? seedTargets(now) : []).map((t) => (normalizeTarget ? normalizeTarget(t) : t));
  if (!list.length) return { seeded: 0, repaired: 0 };
  const rows = (await env.DB.prepare(`SELECT key, keywords FROM targets`).all().catch(() => null))?.results || [];
  if (!rows.length) {
    for (const t of list) await upsertTarget(env, { ...t, key: t.key }, now);
    return { seeded: list.length, repaired: 0 };
  }
  // ردیفی که `keywords`ش خالی/رشتهٔ کهنهٔ بی‌فایده است عملاً کور است؛ همان‌ها را درست می‌کنیم.
  const crippled = new Set(rows.filter((r) => parseTargetList(r.keywords).length === 0).map((r) => String(r.key)));
  // و کلیدِ تازه‌ای که در نسخهٔ کد اضافه شده ولی هنوز در جدول نیست باید **درج** شود؛
  // مثالِ نقضِ production ۲۸/۱۱: سه هدفِ تازه (wire_mesh/tools_steel/cutting_services) با وجودِ
  // چرخه‌هایِ مکرر هرگز ساخته نشدند چون جدولِ پر، «متولد» نمی‌شد.
  const present = new Set(rows.map((r) => String(r.key)));
  const missing = list.filter((t) => !present.has(String(t.key)));
  const wantedKeys = force ? null : new Set([...missing.map((t) => String(t.key)), ...crippled]);
  if (!force && !crippled.size && !missing.length) return { seeded: 0, repaired: 0 };
  const wanted = list.filter((t) => force || wantedKeys.has(String(t.key)));
  let seeded = 0;
  for (const t of wanted) {
    if (!present.has(String(t.key))) seeded++;
    await upsertTarget(env, { ...t, key: t.key }, now);
  }
  return { seeded, repaired: wanted.length - seeded, repaired_keys: wanted.filter((t) => present.has(String(t.key))).map((t) => t.key), added_keys: wanted.filter((t) => !present.has(String(t.key))).map((t) => t.key) };
}

/* ─────────────────────────── ردیف‌های داده ─────────────────────────── */

export async function insertDoc(env, d) {
  const res = await env.DB.prepare(
    `INSERT INTO docs (
       doc_key, source_key, url, host, target, category, subcategory, title, lang,
       text, raw_head, raw_len, text_len, content_hash, sig, dup_of, quality, signals,
       published_hint, status, reject_reason, batch_id, fetched_at, first_seen_at, updated_at
     ) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17,?18,?19,?20,?21,0,?22,?22,?22)
     ON CONFLICT(doc_key) DO NOTHING`
  )
    .bind(
      d.doc_key, d.source_key, d.url, d.host, d.target, d.category, d.subcategory, d.title, d.lang,
      d.text, d.raw_head || '', d.raw_len, d.text_len, d.content_hash, d.sig, d.dup_of ?? null, d.quality,
      JSON.stringify(d.signals || {}), d.published_hint, d.status, d.reject_reason || '', d.fetched_at
    )
    .run();
  const changes = res?.meta?.changes;
  return changes === 0 ? null : { ...d };
}

export async function insertChunks(env, rows) {
  if (!rows.length) return 0;
  const stmt = env.DB.prepare(
    `INSERT INTO chunks (
       chunk_key, doc_id, source_key, url, target, category, subcategory, title,
       idx, n_chunks, text, chars, est_tokens, overlap_chars, offset, lang,
       quality, meta, batch_id, created_at
     ) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17,?18,0,?19)
     ON CONFLICT(chunk_key) DO NOTHING`
  );
  let written = 0;
  for (let i = 0; i < rows.length; i += 12) {
    const batch = rows.slice(i, i + 12).map((c) =>
      stmt.bind(
        c.chunk_key, c.doc_id, c.source_key, c.url, c.target, c.category, c.subcategory, c.title,
        c.idx, c.n_chunks, c.text, c.chars, c.est_tokens, c.overlap_chars, c.offset, c.lang,
        c.quality, JSON.stringify(c.meta || {}), c.created_at
      )
    );
    const res = await env.DB.batch(batch);
    written += countInserted(res, batch.length) || batch.length;
  }
  return written;
}



/** پنجرهٔ مقایسه برای شبه‌تکراری: تازه‌ترین ردیف‌ها (نه کل دیتابیس) — کنترل مصرف خواندن. */
export async function recentSignatures(env, { window = 600, target = '', before = Infinity } = {}) {
  const rows =
    (
      await env.DB.prepare(
        target
          ? `SELECT id, sig, content_hash, source_key, target FROM docs WHERE sig != '' AND target = ?2 AND id < ?1 ORDER BY id DESC LIMIT ?3`
          : `SELECT id, sig, content_hash, source_key, target FROM docs WHERE sig != '' AND id < ?1 ORDER BY id DESC LIMIT ?2`
      )
        .bind(...(target ? [before, target, window] : [before, window]))
        .all()
    ).results || [];
  return rows;
}
