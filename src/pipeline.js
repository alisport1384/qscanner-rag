/**
 * لایهٔ پردازش (Phase C): raw → پاک‌سازی → حذف تکراری → طبقه‌بندی → چانک.
 *
 * هر مرحله عمداً کوچک است تا زیر ۱۰ms CPU بماند و بودجهٔ نوشتن D1 کنترل‌شده باشد.
 * ترتیب مهم است: اول scrub (تا داده حساس وارد هیچ لایه‌ای نشود)، بعد dedupe
 * (تا برای ردیف تکراری هزینهٔ چانک داده نشود)، بعد classify، بعد chunk.
 */

import { bumpMany, insertChunks } from './db.js';
import { getState, setState } from './finder.js';
import { CATEGORIES, classifyDoc, docKeyOf, prepareText, qualityScore, scrub, sigSimilarity, signature } from './clean.js';
import { SHA } from './hash.js';
import { SCHEMA_VERSION, chunkRecord, chunkText } from './rag.js';
import { recentSignatures } from './db.js';
import { clampInt, parseJsonSafe } from './util.js';

export const MIN_READY_QUALITY = 0.34;

/** تصمیم پاک‌سازی برای یک ردیف خام (خالص، بدون I/O — مستقیم آزمون‌پذیر). */
export function processRawDoc(
  raw,
  { maxDocChars = 16000, now = Date.now(), near = [], dedupThreshold = 0.72, keepContact = false } = {}
) {
  const signals = typeof raw.signals === 'string' ? JSON.parse(raw.signals || '{}') : raw.signals || {};
  const prepared = prepareText(raw.text, { maxChars: maxDocChars });
  const scrubbed = scrub(prepared.text, { keepContact });
  const hasTable = Boolean(signals.has_table);
  const cls = classifyDoc(scrubbed.text, { hasTable, host: raw.host });
  const quality = qualityScore({ text: scrubbed.text, classification: cls, hasTable, title: raw.title, url: raw.url });
  const sig = signature(scrubbed.text);
  const hash = SHA(SCRUB_PREFIX + scrubbed.text);

  let dup = null;
  let nearDup = null;
  for (const row of near) {
    if (row.content_hash && row.content_hash === hash) {
      dup = { kind: 'exact', doc_id: row.id || row.doc_id, via: 'content_hash' };
      break;
    }
    const sim = sigSimilarity(sig, row.sig);
    if (sim >= dedupThreshold) {
      nearDup = { kind: 'near', doc_id: row.id || row.doc_id, sim: +sim.toFixed(3), via: `minhash8>=${dedupThreshold}` };
      break;
    }
  }

  let status = 'ready';
  let rejectReason = '';
  if (!cls.industrial) {
    status = 'rejected';
    rejectReason = 'به هیچ هدف صنعتی مرتبط نبود (بدون واژگان کالا/معامله)';
  } else if (dup) {
    status = 'duplicate';
    rejectReason = `تکراری دقیق با ردیف #${dup.doc_id}`;
  } else if (nearDup) {
    status = 'duplicate';
    rejectReason = `شبه‌تکراری با ردیف #${nearDup.doc_id} (شباهت ${nearDup.sim})`;
  } else if (quality.score < MIN_READY_QUALITY) {
    status = 'rejected';
    rejectReason = `کیفیت ${quality.score} زیر آستانهٔ ${MIN_READY_QUALITY}`;
  }

  return {
    doc_key: raw.doc_key || docKeyOf(raw.source_key, raw.url, new Date(now).toISOString().slice(0, 10)),
    status,
    reject_reason: rejectReason,
    category: cls.category,
    subcategory: cls.subcategory,
    lang: cls.lang,
    quality: quality.score,
    sig,
    content_hash: hash,
    dup_of: dup?.doc_id ?? nearDup?.doc_id ?? null,
    published_hint: raw.published_hint || '',
    text: scrubbed.text,
    text_len: scrubbed.text.length,
    signals: {
      ...signals,
      dropped_boilerplate_lines: prepared.droppedLines,
      truncated: prepared.truncated,
      scrub: scrubbed.removed,
      scrubbed: scrubbed.removedAny,
      categories: cls.scores,
      evidence: { goods: cls.evidence.goods, trade_hits: cls.evidence.tradeHits, score: +cls.evidence.score.toFixed(2) },
      quality_parts: quality.parts,
      duplicate: dup || nearDup || null,
      schema_version: SCHEMA_VERSION,
    },
  };
}

const SCRUB_PREFIX = 'q1:';

/** یک برش از پردازش: ردیف‌های raw را به ready + چانک تبدیل می‌کند. */
export async function runRagSlice(env, { now = Date.now(), maxDocs = 3 } = {}) {
  const out = { processed: 0, ready: 0, duplicate: 0, rejected: 0, chunks: 0, notes: [] };

  const rows =
    (
      await env.DB.prepare(`SELECT * FROM docs WHERE status = 'raw' ORDER BY id ASC LIMIT ?1`).bind(maxDocs).all()
    ).results || [];
  if (!rows.length) return { ...out, idle: true };

  const maxDocChars = clampInt(env?.MAX_DOC_CHARS, 2000, 40000, 16000);
  const targetChars = clampInt(env?.CHUNK_TARGET_CHARS, 300, 3000, 900);
  const overlapChars = clampInt(env?.CHUNK_OVERLAP_CHARS, 0, 600, 140);
  const minChars = clampInt(env?.CHUNK_MIN_CHARS, 60, 800, 200);
  const maxChunks = clampInt(env?.MAX_CHUNKS_PER_DOC, 1, 60, 20);
  const dedupWindow = clampInt(env?.DEDUP_WINDOW, 60, 2000, 600);
  const dedupThreshold = Math.min(0.98, Math.max(0.4, Number(env?.DEDUP_MIN_SIMILARITY) || 0.72));

  for (const rawRow of rows) {
    // D1 مقدار TEXT می‌دهد؛ بدون this parse، سیگنال‌هایی مثل has_table بی‌صدا دور ریخته می‌شدند
    const raw = { ...rawRow, signals: parseJsonSafe(rawRow.signals, {}) };
    let near = [];
    try {
      near = await recentSignatures(env, { window: dedupWindow, target: raw.target || '', before: raw.id });
    } catch {
      near = [];
    }

    const processed = processRawDoc(raw, { maxDocChars, now, near, dedupThreshold });

    await env.DB.prepare(
      `UPDATE docs SET text = ?2, text_len = ?3, content_hash = ?4, sig = ?5, dup_of = ?6,
       quality = ?7, signals = ?8, category = ?9, subcategory = ?10, lang = ?11,
       status = ?12, reject_reason = ?13, updated_at = ?14
       WHERE id = ?1`
    )
      .bind(
        raw.id, processed.text, processed.text_len, processed.content_hash, processed.sig,
        processed.dup_of, processed.quality, JSON.stringify(processed.signals), processed.category,
        processed.subcategory, processed.lang, processed.status, processed.reject_reason, now
      )
      .run();

    out.processed++;
    if (processed.status === 'duplicate') {
      out.duplicate++;
      await bumpMany(env, { docs_duplicate: processed.dup_of ? 0 : 1, docs_near_duplicate: processed.dup_of ? 1 : 0 }, now);
      continue;
    }
    if (processed.status === 'rejected') {
      out.rejected++;
      await bumpMany(
        env,
        { docs_rejected_low_quality: /کیفیت/.test(processed.reject_reason) ? 1 : 0, docs_off_target: /مرتبط/.test(processed.reject_reason) ? 1 : 0 },
        now
      );
      continue;
    }

    /* ── چانک‌سازی و نوشتن لایهٔ ۳ ── */
    const pieces = chunkText(processed.text, { targetChars, overlapChars, minChars, maxChunks });
    const docForRecord = {
      id: raw.id,
      source_key: raw.source_key,
      url: raw.url,
      host: raw.host,
      target: raw.target,
      category: processed.category,
      subcategory: processed.subcategory,
      title: raw.title,
      lang: processed.lang,
      quality: processed.quality,
      published_hint: processed.published_hint,
      has_table: raw.signals?.has_table,
      city: raw.signals?.city,
      site_name: '',
      fetched_at: raw.fetched_at || now,
    };

    const records = pieces.map((c) => {
      const rec = chunkRecord(docForRecord, c);
      return {
        ...rec,
        chunk_key: `${raw.id}:${c.idx}`,
        created_at: now,
        meta: { ...rec.meta, doc_key: processed.doc_key, categories_allowed: CATEGORIES.length },
      };
    });

    if (records.length) {
      const written = await insertChunks(env, records);
      out.chunks += written || records.length;
    }
    await env.DB.prepare(`UPDATE docs SET chunk_count = ?2, updated_at = ?3 WHERE id = ?1`)
      .bind(raw.id, records.length, now)
      .run();
    await env.DB.prepare(`UPDATE sources SET docs_ready = docs_ready + 1 WHERE key = ?1`).bind(raw.source_key).run();
    out.ready++;
    await bumpMany(env, { docs_ready: 1, chunks_written: records.length }, now);
  }

  const state = await getState(env);
  state.last_tick_at = now;
  state.last_tick_summary = `پردازش ${out.processed} ردیف • ${out.ready} آماده • ${out.duplicate} تکراری • ${out.chunks} چانک`;
  await setState(env, state, now);
  return out;
}
