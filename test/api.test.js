/**
 * آزمون قرارداد API — همان چیزی که پنل (/public/index.html) به آن تکیه می‌کند.
 *
 * درخواست‌ها از نقطهٔ ورود واقعی Worker (src/index.js) عبور می‌کنند، پس مسیر،
 * احراز هویت و شکل پاسخ‌ها همان چیزی است که مرورگر می‌بیند؛ نه آنچه ما فرض می‌کنیم.
 */

import assert from 'node:assert/strict';
import worker from '../src/index.js';
import { makeEnv, dump } from './_d1.js';
import { bumpMany, ensureSeedTargets, insertChunks, insertDoc, insertSources } from '../src/db.js';

// هیچ آزمون‌کننده‌ای نباید از جعبه‌خارجی رد شود؛ اگر مسیری fetch خواست، آزمون
// باید بلافاصله بگوید «اینجا شبکه لازم است» — نه اینکه هشت ثانیه صبر کند.
globalThis.fetch = async (input) => {
  throw new Error(`شبکه در آزمون ممنوع: ${typeof input === 'string' ? input : input?.url}`);
};

const NOW = Date.UTC(2026, 10, 27, 9);
const ctx = { waitUntil: () => {}, passThroughOnException: () => {} };

function call(env, path, { method = 'GET', token = '', body } = {}) {
  const headers = { 'content-type': 'application/json' };
  if (token) headers.authorization = `Bearer ${token}`;
  return worker.fetch(
    new Request(`https://qscanner.test${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined }),
    env,
    ctx
  );
}

async function json(env, path, opts) {
  const res = await call(env, path, opts);
  const text = await res.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    assert.fail(`${path} پاسخ JSON نداد (${res.status}): ${text.slice(0, 120)}`);
  }
  return { res, data };
}

const env = makeEnv({ ADMIN_TOKEN: 'secret-panel' });
await ensureSeedTargets(env, { now: NOW });

await insertSources(
  env,
  [
    { key: 'site:ahan.example', url: 'https://ahan.example/price', kind: 'site', part: 0, host: 'ahan.example', name: 'آهن نمونه', origin: 'search', matched_target: 'rebar', provider: 'ddg-lite', now: NOW },
    { key: 'telegram:iran_steel', url: 'https://t.me/iran_steel', kind: 'telegram', part: 1, host: 't.me', handle: 'iran_steel', name: 'کانال فولاد', origin: 'directory', matched_target: 'steel', provider: 'mojeek', now: NOW },
  ],
  { harvestIntervalMs: 86400000 }
);
await env.DB.prepare(`UPDATE sources SET state = 'ok', verified_at = ?1, docs_total = 1 WHERE key = ?2`).bind(NOW, 'site:ahan.example').run();

const TEXT = 'قیمت میلگرد A400 سایز 16 هر کیلو 25000 تومان. نمایندگی فروش مقاطع فولادی اصفهان.';
await insertDoc(
  env,
  {
    doc_key: 'site:ahan.example|ahan.example/price|2026-11-27',
    source_key: 'site:ahan.example',
    url: 'https://ahan.example/price',
    host: 'ahan.example',
    target: 'rebar',
    category: 'price_list',
    subcategory: 'rebar',
    title: 'قیمت میلگرد',
    lang: 'fa',
    text: TEXT,
    raw_head: TEXT,
    raw_len: TEXT.length,
    text_len: TEXT.length,
    content_hash: 'abcd0123abcd0123',
    sig: '1,2,3,4,5,6,7,8',
    dup_of: null,
    quality: 0.66,
    signals: { has_table: true },
    published_hint: '',
    status: 'ready',
    reject_reason: '',
    fetched_at: NOW,
  }
);
const docRow = dump(env, 'docs')[0];
await insertChunks(
  env,
  [
    {
      chunk_key: `${docRow.doc_key}#0`,
      doc_id: docRow.id,
      source_key: 'site:ahan.example',
      url: 'https://ahan.example/price',
      target: 'rebar',
      category: 'price_list',
      subcategory: 'rebar',
      title: 'قیمت میلگرد',
      idx: 0,
      n_chunks: 1,
      text: TEXT,
      chars: TEXT.length,
      est_tokens: Math.ceil(TEXT.length / 2.2),
      overlap_chars: 0,
      offset: 0,
      lang: 'fa',
      quality: 0.66,
      meta: {},
      created_at: NOW,
    },
  ]
);

// شمارنده‌ها را همان‌طور که پایپ‌لاین بالا می‌برد افزایش می‌دهیم (fixture از runRagSlice رد نشده)
await bumpMany(env, { sources_discovered: 2, sources_confirmed: 1, docs_stored: 1, docs_ready: 1, chunks_written: 1 }, NOW);

/* ───────── ۱) سلامت و وضعیت ───────── */
const health = await json(env, '/api/health');
assert.equal(health.res.status, 200);
assert.equal(health.data.ok, true);
assert.equal(health.data.version, '3.0.0');
assert.ok(health.data.schema, 'نسخهٔ اسخما گزارش می‌شود');

const status = await json(env, '/api/status');
assert.equal(status.data.ok, true);
for (const k of ['now', 'schema', 'config', 'state', 'counters', 'queue', 'targets', 'engines', 'usage', 'guards', 'upload', 'cadence', 'categories']) {
  assert.ok(k in status.data, `/api/status باید «${k}» را بدهد (پنل به آن تکیه می‌کند)`);
}

// پنج عدد اصلی پنل باید از همین‌جا بیایید، نه از حدس
const five = ['sources_discovered', 'sources_confirmed', 'docs_ready', 'records_uploaded'];
for (const k of five) assert.equal(typeof status.data.counters[k], 'number', `شمارندهٔ ${k} عددی است`);
const q = status.data.queue;
for (const k of ['pending_tasks', 'sources_awaiting_verify', 'docs_raw', 'docs_ready_unexported', 'chunks_ready_unexported']) {
  assert.equal(typeof q[k], 'number', `صف ${k} عددی است`);
}
assert.ok(Array.isArray(status.data.guards.items) && status.data.guards.items.length >= 5, 'نگهبانها فهرست دارند');
assert.ok(['ok', 'warning', 'blocked'].includes(status.data.guards.overall));
assert.ok(status.data.guards.items.every((i) => 'title' in i && 'pct' in i && 'status' in i), 'هر نگهبان برای نوار پیشرفت آماده است');
assert.ok(status.data.upload && typeof status.data.upload.ready === 'number');
assert.equal(status.data.cadence.upload_hours, status.data.config.upload_hours, 'ریتم از یک منبع واحد خوانده می‌شود');
assert.equal(status.data.counters.docs_ready, 1, 'یک ردیف آماده در وضعیت گزارش می‌شود');
assert.equal(status.data.queue.docs_ready_unexported, 1, 'ردیف آماده هنوز ارسال‌نشده شمرده می‌شود');
assert.equal(status.data.queue.chunks_ready_unexported, 1);

/* ───────── ۲) منابع: فیلتر وضعیت و ستون‌های برداشت ───────── */
const okSources = await json(env, '/api/sources?state=ok');
assert.equal(okSources.data.format, 'qscanner-sources-v1');
assert.equal(okSources.data.sources.length, 1, 'پیش‌فرض فقط تأییدشده‌ها');
assert.equal(okSources.data.counts.total, 1);
const s0 = okSources.data.sources[0];
assert.deepEqual(s0.targets, ['rebar'], 'هدف‌ها به‌صورت فهرست می‌آیند');
assert.equal(s0.state, 'ok');
// منبع تازه‌ثبت‌شده باید «هم‌اکنون» بدهکار باشد (0 = در نوبت، نه هرگز)
assert.ok(s0.next_harvest_at <= NOW, 'برداشت تازه‌ثبت‌شده در نوبت است');
assert.equal(s0.harvest_interval_ms, 86400000);

const allSources = await json(env, '/api/sources?state=all');
assert.equal(allSources.data.sources.length, 2, 'state=all منبع در انتظار تأیید را هم نشان می‌دهد');
const newSources = await json(env, '/api/sources?state=new');
assert.equal(newSources.data.sources.length, 1);
assert.equal(newSources.data.sources[0].kind, 'telegram');

/* ───────── ۳) احراز هویت + تغییر ریتم آپلود ───────── */
const unauth = await call(env, '/api/config', { method: 'POST', body: { upload_hours: 6 } });
assert.equal(unauth.status, 401, 'بدون توکن، تغییر تنظیمات ممکن نیست');
const badTok = await call(env, '/api/config', { method: 'POST', token: 'wrong', body: { upload_hours: 6 } });
assert.equal(badTok.status, 401);

const beforeState = status.data.state;
const t0 = Date.now();
const saved = await json(env, '/api/config', { method: 'POST', token: 'secret-panel', body: { upload_hours: 6 } });
assert.equal(saved.data.ok, true);
assert.equal(saved.data.config.upload_hours, 6, 'بازهٔ آپلود از پنل تغییر می‌کند');
// قراردادِ زمان‌بندی: روی نصبِ نو `next_upload_at` صفر است («ریتم هنوز شروع نشده، به‌محضِ
// آماده‌شدنِ ردیف بسته بچین») و بعد از تغییرِ بازه = اکنون + بازه. هیچ Date.now() پنهانی در
// حالتِ پیش‌فرض نیست — همین باعث می‌شد تستِ خط‌لوله با گذشت ساعتِ روز سبز/قرمز شود.
assert.equal(Number(beforeState.next_upload_at), 0, 'نصبِ نو: ریتم شروع نشده (۰، نه ساعتِ دیوار)');
const dueAfter = Number(saved.data.state.next_upload_at);
const want = t0 + 6 * 3600_000;
assert.ok(dueAfter >= want - 120_000 && dueAfter <= want + 120_000,
  `زمانِ بعدی ≈ اکنون+۶ ساعت (اختلاف ${Math.round((dueAfter - want) / 1000)}s)`);
// مقدار خارج از بازه «کلیپ» می‌شود (همان قرارداد بقیهٔ کلیدهای تنظیمات) — نه اینکه دادهٔ
// بی‌معنا در D1 بنشیند؛ پس پنل می‌تواند هر عددی بفرستد و نتیجه قانونی می‌ماند.
const clamped = await json(env, '/api/config', { method: 'POST', token: 'secret-panel', body: { upload_hours: 0, retention_months: 999, refresh_hours: 9999 } });
assert.equal(clamped.data.config.upload_hours, 1, 'کفِ یک ساعت');
assert.equal(clamped.data.config.refresh_hours, 168, 'سقف ۱۶۸ ساعت');
assert.equal(clamped.data.config.retention_months, 36, 'سقف ۳۶ ماه');
const nanCfg = await json(env, '/api/config', { method: 'POST', token: 'secret-panel', body: { upload_hours: 'hello' } });
assert.ok([1, 6].includes(nanCfg.data.config.upload_hours), 'ورودی غیرعددی مقدار را می‌سوزاند: ' + nanCfg.data.config.upload_hours);

/* ───────── ۴) بسته‌بندی و status آپلود از راه HTTP ───────── */
const exportStatus = await json(env, '/api/export/status');
assert.deepEqual(exportStatus.data.layers, ['raw', 'clean', 'rag', 'train']);
assert.equal(exportStatus.data.due.ready, 1);
assert.ok(Array.isArray(exportStatus.data.batches));

const packed = await json(env, '/api/export/pack', { method: 'POST', token: 'secret-panel', body: {} });
assert.equal(packed.data.ok, true);
assert.equal(packed.data.batch.docs_rows, 1);
assert.equal(packed.data.batch.chunks_rows, 1);
const afterPack = await json(env, '/api/status');
assert.equal(afterPack.data.queue.docs_ready_unexported, 0, 'ردیف قفل‌شده از صف «آمادهٔ ارسال» خارج می‌شود');
assert.equal(afterPack.data.queue.open_batch.id, packed.data.batch.id, 'بستهٔ باز در پنل دیده می‌شود');

// /api/export/payload NDJSON است: هر خط یک رکورد، خط آخر manifest. این همان پیمانی است
// که tools/hf_upload.py باید پیاده کند، پس اینجا هم به همان شکل خوانده می‌شود.
const rawRes = await call(env, `/api/export/payload?batch=${packed.data.batch.id}`, { token: 'secret-panel' });
assert.equal(rawRes.status, 200);
assert.match(rawRes.headers.get('content-type') || '', /ndjson|text\/plain/);
const text = await rawRes.text();
assert.ok(text.endsWith('\n'), 'با خط نو تمام می‌شود (خواندن خط‌به‌خط)');
const parts = text.trimEnd().split('\n').map((l) => JSON.parse(l));
const manifest = parts[parts.length - 1];
const lines = parts.slice(0, -1);
assert.equal(manifest.record_type, 'batch_meta');
assert.equal(manifest.done, true);
assert.equal(manifest.next_offset, null);
assert.equal(manifest.returned_docs, 1);
assert.equal(manifest.returned_chunks, 1);
const byType = {};
for (const l of lines) byType[l.record_type] = (byType[l.record_type] || 0) + 1;
assert.equal(byType.raw, 1, 'لایهٔ raw');
assert.equal(byType.clean, 1, 'لایهٔ clean');
assert.equal(byType.rag, 1, 'لایهٔ rag = همان چانک');
assert.ok(byType.train >= 1, 'لایهٔ train پیش‌نویس');
assert.equal(lines.length, byType.raw + byType.clean + byType.rag + byType.train);
// ── پوشش رکورد طبق قرارداد گزارش: id/scanned_at/updated_at/source/target/category/schema_version/validation_status
for (const l of lines) {
  for (const f of ['id', 'scanned_at', 'updated_at', 'source', 'target', 'category', 'schema_version', 'validation_status']) {
    assert.ok(f in l, `رکورد ${l.record_type} بدون ${f}`);
  }
  assert.match(String(l.scanned_at), /Z$/, 'scanned_at به ISO');
}
assert.ok(lines.every((l) => l.validation_status === 'format_validated' || l.validation_status === 'auto_draft'),
  'بدون برچسب انسانی، هیچ رکوردی «تأییدشده» به نظر نمی‌رسد');
const blob = JSON.stringify(lines);
assert.ok(!/09\d{10}|[a-z0-9._%+-]+@[a-z0-9.-]+\.\w/i.test(blob), 'payload ردپای تماس/ایمیل ندارد');
assert.ok(lines.every((l) => l.schema_version === manifest.schema_version), 'هر رکورد نسخهٔ اسخما دارد');
const ragLine = lines.find((l) => l.record_type === 'rag');
assert.equal(ragLine.embedding, null, 'embedding را آپلودر پر می‌کند');
assert.ok(ragLine.text.includes('25000') || ragLine.text.includes('میلگرد'), 'متن چانک منتقل شد');

/* ───────── ۴.۵) برچسب انسانی: ردیفِ ردشده را به صف ارسال برمی‌گرداند ───────── */
// ردیف‌های rejected/duplicate برخلاف ردیف‌های آپلودشده در D1 می‌مانند؛ مسیرِ
// «انسانی بررسی شد ← بفرست» برای همان‌ها معنا دارد.
const TXT2 = 'ورق گالوانیزه 1.25 میلی‌متر هر برگ ۴۲۰٬۰۰۰ تومان — فروش عمده از انبار، پیش‌فاکتور رسمی.';
await insertDoc(env, {
  doc_key: 'site:ahan.example|ahan.example/sheet|2026-11-27',
  source_key: 'site:ahan.example',
  url: 'https://ahan.example/sheet',
  host: 'ahan.example',
  target: 'sheet',
  category: 'other',
  subcategory: '',
  title: 'ورق گالوانیزه',
  lang: 'fa',
  text: TXT2,
  raw_head: TXT2,
  raw_len: TXT2.length,
  text_len: TXT2.length,
  content_hash: 'ffff0000ffff0000',
  sig: '9,9,9,9,9,9,9,9',
  dup_of: null,
  quality: 0.2,
  signals: {},
  published_hint: '',
  status: 'rejected',
  reject_reason: 'کیفیت 0.2 زیر آستانه',
  fetched_at: NOW,
});
const row2 = dump(env, 'docs').find((d) => d.status === 'rejected');
assert.ok(row2, 'ردیف ردشده در D1 می‌ماند (payload آپلودشده نیست)');

const labeled = await json(env, '/api/labels', {
  method: 'POST',
  token: 'secret-panel',
  body: { doc_id: row2.id, category: 'price_list', subcategory: 'sheet', verdict: 'keep', reviewer: 'ali', note: 'دستی بررسی شد' },
});
assert.equal(labeled.data.ok, true);
assert.equal(labeled.data.queued_for_export, true, 'تأیید انسانی ردیف را به صف ارسال می‌فرستد');
const labelRow = dump(env, 'labels')[0];
assert.ok(Number(labelRow.updated_at) > 1_000_000, 'updated_at برچسب زمان واقعی دارد نه شناسهٔ ردیف');
assert.equal(labelRow.reviewer, 'ali');
const requeued = dump(env, 'docs').find((d) => Number(d.id) === Number(row2.id));
assert.equal(requeued.status, 'ready');
assert.equal(Number(requeued.batch_id), 0, 'ردیف تأییدشده قفل بستهٔ قبلی نمی‌ماند');

// همان برچسب را دوباره بده ⇒ شمارندهٔ docs_ready دو بار بالا نمی‌رود
const beforeCounter = (await json(env, '/api/status')).data.counters.docs_ready;
const partial = await json(env, '/api/labels', { method: 'POST', token: 'secret-panel', body: { doc_id: row2.id, category: 'price_list', verdict: 'keep' } });
assert.equal(partial.data.ok, true);
assert.equal(dump(env, 'labels')[0].reviewer, 'ali', 'ویرایش جزاریِ برچسب، ثبت‌کنندهٔ قبلی را پاک نمی‌کند');
assert.equal(dump(env, 'labels')[0].note, 'دستی بررسی شد', 'یادداشت قبلی می‌ماند');
assert.equal((await json(env, '/api/status')).data.counters.docs_ready, beforeCounter, 'ویرایش تکراری برچسب شمارنده را تورم نمی‌دهد');

/* ───────── ۴.۶) ack باید ردیفِ دوباره صف‌گذاری‌شده را پاک نکند ───────── */
// روال واقعی آپلودر: اول «uploaded» با شمارِ خودش، بعد ack
const reported = await json(env, '/api/export/uploaded', {
  method: 'POST', token: 'secret-panel',
  body: { batch_id: packed.data.batch.id, records: lines.length, bytes: 4096, sha256: 'aa'.repeat(32), note: 'hf dry' },
});
assert.equal(reported.data.ok, true);
assert.equal(dump(env, 'export_batches')[0].status, 'uploaded');

const acked1 = await json(env, '/api/export/ack', { method: 'POST', token: 'secret-panel', body: { batch_id: packed.data.batch.id } });
assert.equal(acked1.data.ok, true);
assert.equal(acked1.data.counters_intact, true);
assert.ok(Number(acked1.data.purged_rows) >= 2, `پاک‌شدن ردیف و چانک بستهٔ ۱: ${acked1.data.purged_rows}`);
const survivors = dump(env, 'docs');
assert.equal(survivors.length, 1, 'فقط payload بستهٔ ۱ رفت؛ ردیف تازه‌تأییدشده ماند');
assert.equal(survivors[0].status, 'ready');
assert.equal(dump(env, 'labels').length, 1, 'برچسب ردیفِ زنده نمی‌رود');
assert.equal(dump(env, 'chunks').length, 0, 'چانک‌های بستهٔ ۱ پاک شدند');

const p2 = await json(env, '/api/export/pack', { method: 'POST', token: 'secret-panel', body: {} });
assert.ok(p2.data.batch, 'بستهٔ دوم ساخته می‌شود');
assert.equal(p2.data.batch.docs_rows, 1);
assert.equal(p2.data.batch.chunks_rows, 0, 'این ردیف هنوز چانک ندارد (فقط لایه‌های متنی)');
const raw2 = await call(env, `/api/export/payload?batch=${p2.data.batch.id}`, { token: 'secret-panel' });
const parts2 = (await raw2.text()).trimEnd().split('\n').map((x) => JSON.parse(x));
const lines2 = parts2.slice(0, -1);
const clean2 = lines2.find((l) => l.record_type === 'clean');
assert.equal(clean2.validation_status, 'human_verified', 'برچسب انسانی وضعیت اعتبارسنجی را عوض می‌کند');
assert.equal(clean2.validated_by, 'human:ali');
assert.equal(clean2.category, 'price_list', 'دستهٔ انسانی جای دستهٔ خودکار را می‌گیرد');
assert.equal(clean2.category_auto, 'other', 'دستهٔ خودکار هم برای ممیزی نگه داشته می‌شود');
const train2 = lines2.filter((l) => l.record_type === 'train');
assert.ok(train2.length >= 1, 'نمونهٔ آموزشی ساخته شد');
assert.ok(train2.every((t) => t.label_status === 'verified'), 'train فقط با تأیید انسانی «verified» است');

/* ───────── ۵) تیک، مصرف، ۴۰۴ ───────── */
// فاز rag انتخاب می‌شود تا آزمون شبکه نکند (کشف/برداشت درخواست خروجی می‌زنند)
const tick = await json(env, '/api/scan/trigger', { method: 'POST', token: 'secret-panel', body: { force: true, phase: 'rag' } });
assert.equal(tick.data.ok, true);
assert.ok(tick.data.tick && typeof tick.data.tick === 'object', 'نتیجهٔ تیک گزارش می‌شود');
assert.ok(tick.data.tick.guard_blocked !== true, 'نگهبان این فیکسچر را متوقف نمی‌کند');
assert.equal(tick.data.tick.subrequests, 0, 'فاز rag درخواست خروجی نمی‌زند');
const usage = await json(env, '/api/usage');
assert.equal(usage.data.ok, true);
assert.ok(typeof usage.data.usage.pending_docs === 'number');
assert.equal(usage.data.usage.rows_written, null, 'بدون CF API، مصرف «نامعلوم» است نه صفرِ ساختگی');

const docs = await json(env, '/api/docs?limit=5');
assert.ok(docs.data.docs.length >= 1, 'ردیف‌ها با status/limit فیلتر می‌شوند');
assert.equal((await json(env, '/api/docs?status=ready&limit=5')).data.docs.length, 1, 'فیلتر status کار می‌کند');
assert.equal((await json(env, '/api/docs?status=duplicate&limit=5')).data.docs.length, 0);
assert.match(docs.data.docs[0].fetched_at, /Z$/, 'زمان به ISO تبدیل شده تا پنل Date() نکند');

const missing = await call(env, '/api/nope');
assert.equal(missing.status, 404);

/* ───────── ۶) شمارنده‌ها با پاک‌سازی payload نمی‌روند (از راه API) ───────── */
const after = await json(env, '/api/status');
assert.equal(after.data.counters.docs_stored, status.data.counters.docs_stored, 'شمارندهٔ انباشته با پاک‌سازی کم نمی‌شود');
assert.equal(after.data.counters.sources_discovered, 2);
assert.equal(after.data.counters.docs_ready, beforeCounter, 'آماده‌ها از دورِ قبلی کمتر نشده‌اند');
assert.ok(after.data.counters.export_batches_uploaded >= 1);
assert.equal(after.data.upload.ready, 0, 'ردیفِ قفل‌شدهٔ بستهٔ ۲ «آمادهٔ ارسال» شمرده نمی‌شود');
const second = await json(env, '/api/export/ack', { method: 'POST', token: 'secret-panel', body: { batch_id: p2.data.batch.id } });
assert.equal(second.data.purged_rows, 1, 'بستهٔ ۲ فقط همان یک ردیف را داشت');
assert.equal(dump(env, 'docs').length, 0);
const finalStatus = await json(env, '/api/status');
assert.equal(finalStatus.data.counters.docs_stored, status.data.counters.docs_stored, 'شمارنده‌ها پس از هر دو پاک‌سازی پابرجا');
// شمارِ رکورد فقط از گزارش آپلودر می‌آید: بستهٔ ۲ بدون markUploaded چیزی اضافه نمی‌کند
assert.equal(finalStatus.data.counters.records_uploaded, lines.length, 'records_uploaded دقیقاً همان گزارش آپلودر است');
assert.equal(finalStatus.data.counters.uploads_bytes, 4096);
assert.ok(dump(env, 'export_batches').every((b) => b.status === 'acked'), 'هر دو بسته بسته شدند');
// بستهٔ ۲ هرگز markUploaded نشد ⇒ هیچ شمارنده‌ای برایش ساخته نمی‌شود
assert.equal(second.data.reported, false, 'ackِ بستهٔ گزارش‌نشده علامت می‌خورد');
assert.equal(finalStatus.data.counters.export_batches_uploaded, 1, 'فقط بستهٔ واقعاً آپلودشده شمرده می‌شود');
assert.equal(finalStatus.data.counters.rows_purged_after_upload, 3, 'سه ردیف (doc+chunk بستهٔ ۱، doc بستهٔ ۲) پاک شد');

console.log('✅ api.test.js — قرارداد پنل: پنج عدد، فیلتر منابع، احراز هویت، ریتم آپلود، قفل بسته، ack');
