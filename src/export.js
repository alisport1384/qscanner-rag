/**
 * بسته‌بندی و تحویل به آپلودر (Phase D).
 *
 * تقسیم مسئولیت (طبق انتخاب «هجین»):
 *   Worker   : ردیف‌های آماده را به یک batch قفل می‌کند و NDJSON می‌دهد.
 *   Python   : امبدینگ می‌سازد، split می‌گیرد، به Hugging Face می‌فرستد، ack می‌کند.
 *   ack      : فقط payload (docs + chunks) پاک می‌شود. counters هرگز پاک نمی‌شوند.
 *
 * برای همین است که پنل می‌تواند بگوید «چقدر آپلود شده» حتی وقتی دیتابیس خالی است.
 */

import { sha256Hex } from './hash.js';
import { bumpMany, getMetaJson, loadCounters, setMetaJson } from './db.js';
import { getConfig, getState, setState } from './finder.js';
import { TASK_CLASSIFY, TASK_GROUNDED_QA, TASK_UNCERTAINTY, draftTrainPair } from './rag.js';
import { SCHEMA_VERSION } from './rag.js';
import { clampInt, oneLine } from './util.js';
import { scrub, stripMarkup } from './clean.js';

/** مرز انتشار: هرچه به HF می‌رود نباید تماس/کلید داشته باشد، حتی اگر منبع محلی keep_contact بزند. */
// سانسور در لبهٔ انتشار: هرچه از D1 بیرون می‌رود یک بار دیگر markup/entity پاس
// می‌شود، چون سطرهایِ قدیمیِ D1 پیش از اصلاحِ stripMarkup ذخیره شده‌اند و
// بازبرداشتِ دستی برخلافِ اصلِ «بدونِ دخالتِ انسانی» است.
function pubText(v, max = 300) {
  return String(scrub(oneLine(stripMarkup(v || ''))).text || '').slice(0, max);
}

/** برای متن بدنه: ساختار خطی حفظ می‌شود، فقط تماس‌ها/کلیدها حذف می‌شوند. */
function pubBlock(v, max = 40000) {
  return String(scrub(stripMarkup(v || '')).text || '').slice(0, max);
}

export const EXPORT_LAYERS = ['raw', 'clean', 'rag', 'train'];

/** آیا زمان بسته‌بندی بعدی رسیده؟ ( upload_hours ، پیش‌فرض ۲۴ ساعت ) */
export async function dueUpload(env, { now = Date.now() } = {}) {
  const cfg = await getConfig(env);
  if (cfg.export_enabled === false) return { due: false, reason: 'غیرفعال' };
  const state = await getState(env);
  const next = state.next_upload_at ?? 0;
  const ready = await env.DB.prepare(`SELECT COUNT(*) AS c FROM docs WHERE status = 'ready' AND batch_id = 0`).first();
  const c = Number(ready?.c || 0);
  if (!c) return { due: false, reason: 'ردیف آماده‌ای برای ارسال نیست', ready: 0 };
  if (!next) {
    // اولین بستهٔ تاریخچه: ریتم هنوز شروع نشده — معطلِ هیچ تایمری نباش
    return { due: true, reason: 'رسیده (اولین بسته — ریتم بعد از اولین تأیید شروع می‌شود)', ready: c, next_upload_at: 0 };
  }
  return { due: now >= next, reason: now >= next ? 'رسیده' : `${Math.ceil((next - now) / 60000)} دقیقه تا بسته‌بندی بعدی`, ready: c, next_upload_at: next };
}

/**
 * قفل کردن ردیف‌های آماده روی یک batch. اگر batch بازی وجود داشته باشد همان برگردانده
 * می‌شود (idempotent — آپلودر می‌تواند امن دوباره صدا بزند).
 */
export async function packBatch(env, { now = Date.now(), maxRows = 500, layers = EXPORT_LAYERS.join(',') } = {}) {
  const open = await env.DB.prepare(`SELECT * FROM export_batches WHERE status = 'open' ORDER BY id DESC LIMIT 1`).first();
  if (open) {
    const stats = await batchStats(env, open.id);
    return { batch: { ...open, ...stats }, reused: true };
  }

  const rows =
    (
      await env.DB.prepare(
        `SELECT id, text_len FROM docs WHERE status = 'ready' AND batch_id = 0 ORDER BY id ASC LIMIT ?1`
      )
        .bind(maxRows)
        .all()
    ).results || [];

  if (!rows.length) return { batch: null, reason: 'چیزی برای بسته‌بندی نیست' };
  const ids = rows.map((r) => Number(r.id)).filter(Number.isFinite);
  const idList = ids.join(',');

  await env.DB.prepare(`INSERT INTO export_batches (status, records, docs_rows, chunks_rows, bytes, layers, created_at)
                        VALUES ('open', 0, 0, 0, 0, ?1, ?2)`).bind(layers, now).run();
  const inserted = await env.DB.prepare(`SELECT id FROM export_batches WHERE status = 'open' ORDER BY id DESC LIMIT 1`).first();
  const batchId = Number(inserted?.id || 0);

  await env.DB.prepare(`UPDATE docs SET batch_id = ?1 WHERE id IN (${idList})`).bind(batchId).run();
  await env.DB.prepare(`UPDATE chunks SET batch_id = ?1 WHERE doc_id IN (${idList})`).bind(batchId).run();

  const stats = await batchStats(env, batchId);
  await env.DB.prepare(
    `UPDATE export_batches SET records = ?2, docs_rows = ?3, chunks_rows = ?4, bytes = ?5, packed_at = ?6 WHERE id = ?1`
  )
    .bind(batchId, 0, stats.docs_rows, stats.chunks_rows, stats.bytes, now)
    .run();
  await bumpMany(env, { export_batches_open: 1 }, now);

  const state = await getState(env);
  state.phase = 'packing';
  state.last_tick_summary = `بسته #${batchId} بسته‌بندی شد: ${stats.docs_rows} ردیف، ${stats.chunks_rows} چانک`;
  await setState(env, state, now);

  return { batch: { id: batchId, status: 'open', created_at: now, ...stats }, reused: false };
}

export async function batchStats(env, batchId) {
  // دو پرسش مجزا به‌جای یک پرسش با زیرپرسش‌های جمع‌شونده: خواندن‌های D1 ساده‌تر،
  // قابل‌تحلیل‌تر، و در آزمون‌ها بدون نیاز به موتور SQL ساختگی.
  const [docsRow, chunkRow, docsBytes, chunkBytes] = await Promise.all([
    env.DB.prepare(`SELECT COUNT(*) AS c FROM docs WHERE batch_id = ?1`).bind(batchId).first(),
    env.DB.prepare(`SELECT COUNT(*) AS c FROM chunks WHERE batch_id = ?1`).bind(batchId).first(),
    env.DB.prepare(`SELECT COALESCE(SUM(LENGTH(text)), 0) AS b FROM docs WHERE batch_id = ?1`).bind(batchId).first(),
    env.DB.prepare(`SELECT COALESCE(SUM(LENGTH(text)), 0) AS b FROM chunks WHERE batch_id = ?1`).bind(batchId).first(),
  ]);
  const docsRows = Number(docsRow?.c || 0);
  const chunksRows = Number(chunkRow?.c || 0);
  const bytes = Number(docsBytes?.b || 0) + Number(chunkBytes?.b || 0);
  return { docs_rows: docsRows, chunks_rows: chunksRows, records: docsRows * 2 + chunksRows, bytes };
}

/**
 * پوشش مشترک همهٔ رکوردها — همان چیزی که گزارش برای هر ردیف می‌خواهد:
 * شناسه، زمان اسکن/تغییر، منبع، هدف، دسته، نسخهٔ اسخما و وضعیت اعتبارسنجی.
 * «اعتبارسنجی» اینجا فقط همان بررسیِ *قالب* است؛ تأییدِ محتوا یک برچسب انسانی
 * جدا می‌خواهد (validation_status ≠ content_validated) و تا ساخته نشده auto_draft می‌ماند.
 */
function envelope(d, id) {
  const iso = (v) => (v ? new Date(Number(v)).toISOString() : null);
  return {
    id,
    scanned_at: iso(d.fetched_at),
    updated_at: iso(d.updated_at || d.fetched_at),
    source: d.source_key || '',
    target: d.target || '',
    category: d.category || 'other',
    schema_version: SCHEMA_VERSION,
    validation_status: 'format_validated',
    validated_by: 'pipeline:auto',
  };
}

function docRawRecord(d) {
  // لایهٔ raw «عینِ برداشت» است، اما نه عینِ دادهٔ حساس: تنها تبدیلِ مجاز
  // همان redaction الگویی است (بدون حذف boilerplate) تا منشأ دست‌نخورده بماند.
  const head = pubText(d.raw_head || '', 1200);
  return {
    ...envelope({ ...d, category: d.category }, d.doc_key),
    record_type: 'raw',
    doc_id: d.id,
    source_key: d.source_key,
    url: pubText(d.url, 400),
    host: d.host,
    target: d.target,
    title: pubText(d.title),
    raw_head: head,
    raw_len: Number(d.raw_len || 0),
    fetched_at: d.fetched_at ? new Date(Number(d.fetched_at)).toISOString() : null,
    pii_redacted: true,
    note: 'برداشت خام؛ تنها تماس‌ها/کلیدها حذف شده‌اند. متن کامل نگه داشته نمی‌شود (دیتابیس صف است، نه بایگانی)',
  };
}

function docCleanRecord(d, labels) {
  let signals = {};
  try {
    signals = JSON.parse(d.signals || '{}');
  } catch {
    signals = {};
  }
  const label = labels?.get(Number(d.id));
  return {
    ...envelope(d, d.doc_key),
    record_type: 'clean',
    validated_by: label ? `human:${label.reviewer || 'reviewer'}` : 'pipeline:auto',
    validation_status: label ? 'human_verified' : 'format_validated',
    doc_id: d.id,
    source_key: d.source_key,
    url: d.url,
    host: d.host,
    target: d.target,
    category: label?.category || d.category,
    subcategory: label?.subcategory || d.subcategory,
    category_auto: d.category,
    label_status: label ? 'verified' : 'auto_draft',
    reviewer: label?.reviewer || '',
    lang: d.lang,
    quality: Number(d.quality || 0),
    published_hint: d.published_hint || '',
    chars: Number(d.text_len || 0),
    text: pubBlock(d.text),
    title: pubText(d.title),
    dedupe: { content_hash: d.content_hash, minhash_sig: d.sig, dup_of: d.dup_of ?? null },
    signals: {
      has_table: signals.has_table ?? false,
      city: signals.city || '',
      evidence: signals.evidence || {},
      scrubbed:
        signals.scrub && Object.values(signals.scrub).some((n) => Number(n) > 0) ? true : Boolean(signals.scrubbed),
      dropped_boilerplate_lines: signals.dropped_boilerplate_lines || 0,
    },
    provenance: {
      origin: signals.origin || '',
      provider: signals.provider || '',
      discovered_via: signals.kind || '',
      harvested_at: d.fetched_at ? new Date(Number(d.fetched_at)).toISOString() : null,
    },
  };
}

function chunkLine(c) {
  let meta = {};
  try {
    meta = JSON.parse(c.meta || '{}');
  } catch {
    meta = {};
  }
  return {
    ...envelope({ ...c, fetched_at: c.created_at, updated_at: c.created_at }, c.chunk_key),
    record_type: 'rag',
    chunk_key: c.chunk_key,
    doc_id: c.doc_id,
    url: pubText(c.url, 400),
    host: c.host || '',
    target: c.target,
    category: c.category,
    subcategory: c.subcategory,
    title: pubText(c.title),
    lang: c.lang,
    idx: Number(c.idx),
    n_chunks: Number(c.n_chunks),
    chars: Number(c.chars),
    est_tokens: Number(c.est_tokens),
    overlap_chars: Number(c.overlap_chars),
    offset: Number(c.offset),
    quality: Number(c.quality || 0),
    text: pubBlock(c.text, 8000),
    embedding: null,
    meta,
  };
}

/**
 * بارِ NDJSON یک batch. صفحه‌بندی‌شده تا Worker برای یک آپلودر بزرگ
 * مجبور به ساخت رشتهٔ چند‌مگابایتی نشود.
 */
export async function batchPayload(env, batchId, { offset = 0, limit = 300, includeTrain = true, now = Date.now() } = {}) {
  const batch = await env.DB.prepare(`SELECT * FROM export_batches WHERE id = ?1`).bind(batchId).first();
  if (!batch) return { error: 'batch not found', status: 404 };

  const pageSize = clampInt(limit, 10, 1000, 300);
  const docs =
    (
      await env.DB.prepare(
        `SELECT * FROM docs WHERE batch_id = ?1 AND id > ?2 AND status = 'ready' ORDER BY id ASC LIMIT ?3`
      )
        .bind(batchId, offset, pageSize)
        .all()
    ).results || [];

  const lines = [];
  const ids = docs.map((d) => Number(d.id)).filter(Boolean);

  const labels = new Map();
  if (ids.length) {
    const labelRows =
      (
        await env.DB.prepare(`SELECT * FROM labels WHERE doc_id IN (${ids.join(',')})`).all()
      ).results || [];
    for (const l of labelRows) labels.set(Number(l.doc_id), l);
  }

  // چانک‌های همین صفحه یک‌بار خوانده می‌شوند و هم برای لایهٔ rag و هم برای train
  // مصرف می‌شوند: نمونهٔ آموزشی باید دقیقاً روی همان متنی ساخته شود که در نمایهٔ
  // RAG هست، وگرنه Qwen چیزی می‌خواند که هرگز بازیابی نخواهد شد.
  let chunks = [];
  if (ids.length) {
    chunks =
      (
        await env.DB.prepare(
          `SELECT * FROM chunks WHERE batch_id = ?1 AND doc_id IN (${ids.join(',')}) ORDER BY doc_id ASC, idx ASC LIMIT 4000`
        )
          .bind(batchId)
          .all()
      ).results || [];
  }
  const chunksByDoc = new Map();
  for (const c of chunks) {
    const k = Number(c.doc_id);
    if (!chunksByDoc.has(k)) chunksByDoc.set(k, []);
    chunksByDoc.get(k).push(c);
  }

  for (const d of docs) {
    lines.push(docRawRecord(d));
    lines.push(docCleanRecord(d, labels));
    if (includeTrain) {
      const label = labels.get(Number(d.id));
      const docChunks = chunksByDoc.get(Number(d.id)) || [];
      const seedChunk =
        docChunks[0] || { idx: 0, text: String(d.text || '').slice(0, 1400) };
      const docForPair = {
        ...d,
        url: pubText(d.url, 400),
        title: pubText(d.title),
        category: label?.category || d.category,
        has_table: 0,
      };
      for (const task of [TASK_CLASSIFY, TASK_GROUNDED_QA, TASK_UNCERTAINTY]) {
        const pair = draftTrainPair(docForPair, { ...seedChunk, text: pubBlock(seedChunk.text, 1600) }, {
          task,
          labelStatus: label ? 'verified' : 'auto_draft',
        });
        if (pair) {
          lines.push({
            ...envelope(d, `${d.doc_key}#train:${pair.task}`),
            ...pair,
            record_type: 'train',
            source_chunk_idx: seedChunk.idx ?? 0,
            validation_status: label ? 'human_verified' : 'auto_draft',
          });
        }
      }
    }
  }

  for (const c of chunks) lines.push(chunkLine(c));
  const chunkCursor = chunks.length;

  const lastId = docs.length ? Number(docs[docs.length - 1].id) : offset;
  const done = docs.length < pageSize;
  const stats = await batchStats(env, batchId);
  const manifest = {
    record_type: 'batch_meta',
    schema_version: SCHEMA_VERSION,
    batch_id: Number(batchId),
    status: batch.status,
    layers: String(batch.layers || '').split(','),
    docs_total: stats.docs_rows,
    chunks_total: stats.chunks_rows,
    bytes: stats.bytes,
    offset,
    returned_docs: docs.length,
    returned_chunks: chunkCursor,
    next_offset: done ? null : lastId,
    done,
    generated_at: new Date(now).toISOString(),
    contact_redaction: 'publication',
    counters: await loadCounters(env),
  };

  return { lines, manifest, stats, batch, next_offset: manifest.next_offset, done };
}

/** آپلودر بعد از موفقیت HF: اول markUploaded، بعد ack (پاک‌سازی). */
export async function markUploaded(env, batchId, { records = 0, bytes = 0, sha256 = '', note = '', now = Date.now() } = {}) {
  await env.DB.prepare(
    `UPDATE export_batches SET status = 'uploaded', uploaded_at = ?2, records = ?3, bytes = ?4, sha256 = ?5, note = ?6 WHERE id = ?1`
  )
    .bind(batchId, now, records, bytes, sha256, note)
    .run();
  return { ok: true, batch_id: Number(batchId), status: 'uploaded' };
}

/**
 * تأیید نهایی: پاک‌کردن payload آپلودشده از D1، بدون دست‌زدن به شمارنده‌ها و فهرست منابع.
 */
export async function ackBatch(env, batchId, { now = Date.now(), purge = true } = {}) {
  const batch = await env.DB.prepare(`SELECT * FROM export_batches WHERE id = ?1`).bind(batchId).first();
  if (!batch) return { ok: false, error: 'batch not found' };
  if (batch.status === 'acked') return { ok: true, already: true, batch_id: Number(batchId) };

  const cfg = await getConfig(env);
  let purged = 0;

  if (purge) {
    const [cRows, dRows] = [
      await env.DB.prepare(`SELECT COUNT(*) AS c FROM chunks WHERE batch_id = ?1`).bind(batchId).first(),
      await env.DB.prepare(`SELECT COUNT(*) AS c FROM docs WHERE batch_id = ?1`).bind(batchId).first(),
    ];
    await env.DB.prepare(`DELETE FROM chunks WHERE batch_id = ?1`).bind(batchId).run();
    await env.DB.prepare(`DELETE FROM docs WHERE batch_id = ?1`).bind(batchId).run();
    purged = Number(cRows?.c || 0) + Number(dRows?.c || 0);
    // برچسب‌های ردیف‌های پاک‌شده یتیم می‌مانند → جمع‌وجورشان می‌کنیم
    await env.DB.prepare(`DELETE FROM labels WHERE doc_id NOT IN (SELECT id FROM docs)`).run().catch(() => {});
  }

  await env.DB.prepare(
    `UPDATE export_batches SET status = 'acked', acked_at = ?2, purged_rows = ?3 WHERE id = ?1`
  )
    .bind(batchId, now, purged)
    .run();

  const wasReported = String(batch.status || '') === 'uploaded';
  await bumpMany(
    env,
    {
      export_batches_uploaded: wasReported ? 1 : 0,
      // شمارنده فقط چیزی را می‌نویسد که آپلودر واقعاً دیده است (markUploaded)؛
      // تخمین تعداد رکورد از روی شمار ردیف‌های D1 «مشاهده» نیست و ساخته نمی‌شود.
      // قاعدهٔ یکی برای همهٔ شمارنده‌های آپلود: فقط آنچه آپلودر در markUploaded
      // گزارش کرده شمرده می‌شود؛ ack یک بستهٔ گزارش‌نشده داده نمی‌سازد.
      records_uploaded: wasReported ? Number(batch.records || 0) : 0,
      rows_purged_after_upload: purged,
      uploads_bytes: wasReported ? Number(batch.bytes || 0) : 0,
    },
    now
  );

  const state = await getState(env);
  state.last_upload_at = now;
  state.next_upload_at = now + (cfg.upload_hours || 24) * 3600_000;
  state.phase = 'search';
  state.last_tick_summary = `بسته #${batchId} تأیید و payload پاک شد (${purged} ردیف) • شمارنده‌ها محفوظ`;
  await setState(env, state, now);

  return {
    ok: true,
    batch_id: Number(batchId),
    purged_rows: purged,
    records: wasReported ? Number(batch.records || 0) : 0,
    reported: wasReported,
    note: wasReported ? '' : 'بسته بدون markUploaded تأیید شد؛ شمارنده‌های آپلود افزایش نیافتند',
    counters_intact: true,
  };
}

export async function failBatch(env, batchId, { note = 'آپلود ناموفق', now = Date.now() } = {}) {
  await env.DB.prepare(`UPDATE export_batches SET status = 'failed', note = ?2 WHERE id = ?1`).bind(batchId, note).run();
  // ردیف‌ها آزاد می‌شوند تا دور بعد دوباره بسته‌بندی شوند (داده هرگز با شکست آپلود از دست نمی‌رود)
  await env.DB.prepare(`UPDATE docs SET batch_id = 0 WHERE batch_id = ?1 AND status = 'ready'`).bind(batchId).run();
  await env.DB.prepare(`UPDATE chunks SET batch_id = 0 WHERE batch_id = ?1`).bind(batchId).run();
  await bumpMany(env, { export_batches_failed: 1 }, now);
  return { ok: true, batch_id: Number(batchId), reopened: true };
}

export async function listBatches(env, { limit = 20 } = {}) {
  const rows =
    (
      await env.DB.prepare(`SELECT * FROM export_batches ORDER BY id DESC LIMIT ?1`).bind(clampInt(limit, 1, 100, 20)).all()
    ).results || [];
  return rows.map((r) => ({
    ...r,
    created_at_iso: r.created_at ? new Date(Number(r.created_at)).toISOString() : null,
    acked_at_iso: r.acked_at ? new Date(Number(r.acked_at)).toISOString() : null,
  }));
}

/** امضای بسته — آپلودر بعد از دانلود، همین را با sha256 فایل خود تطبیق می‌دهد. */
export async function manifestSignature(lines) {
  const joined = lines.join('\n');
  return sha256Hex(joined);
}

/** اعلانbest-effort به یک webhook (مثلاً systemd timer / n8n) تا آپلودر بیدار شود. */
export async function notifyUploader(env, { batchId, now = Date.now() } = {}) {
  const url = env.UPLOAD_WEBHOOK_URL;
  if (!url) return { sent: false, reason: 'UPLOAD_WEBHOOK_URL تنظیم نشده' };
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ batch_id: batchId, at: new Date(now).toISOString() }),
    });
    return { sent: res.ok, status: res.status };
  } catch (err) {
    return { sent: false, error: String(err?.message || err).slice(0, 120) };
  }
}

export async function uploadCadence(env) {
  const cfg = await getConfig(env);
  const state = await getState(env);
  return {
    upload_hours: cfg.upload_hours,
    auto_enabled: cfg.export_enabled !== false,
    next_upload_at: state.next_upload_at ?? null,
    last_upload_at: state.last_upload_at ?? null,
  };
}

export { getMetaJson, setMetaJson };
