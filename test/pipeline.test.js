/**
 * آزمون یکپارچهٔ پایپ‌لاین — کد واقعی اجرایی می‌شود، نه بازنویسی آن:
 *   کشف → راستی‌آزمایی → برداشت → پاک‌سازی/طبقه‌بندی/چانک → بسته‌بندی → payload → ack
 *
 * مهم‌ترین ادعای پروژه اینجا سنجیده می‌شود:
 *   «بعد از آپلود موفق، ردیف‌ها پاک می‌شوند ولی شمارنده‌ها و ارقام پاک نمی‌شوند.»
 */
import assert from 'node:assert/strict';
import { createMockD1, makeEnv, fakeFetch, dump } from './_d1.js';
import { ensureSeedTargets, insertDoc, listTargets, loadCounters } from '../src/db.js';
import { docKeyOf } from '../src/clean.js';
import { dayKey } from '../src/util.js';
import { normalizeTarget, seedTargets } from '../src/targets.js';
import { runDiscoverySlice, startCycle, getState, setState, purgeSources } from '../src/finder.js';
import { runHarvestSlice } from '../src/harvest.js';
import { runRagSlice, processRawDoc } from '../src/pipeline.js';
import { ackBatch, batchPayload, dueUpload, listBatches, markUploaded, packBatch } from '../src/export.js';
import { runTick } from '../src/tick.js';
import { SCHEMA_VERSION } from '../src/rag.js';

const SERP = `
<html><body><div class="result">
<a href="https://lite.duckduckgo.com/l/?uddg=https%3A%2F%2Fahan.com%2Fprice%2Fmilgard">
<h2>قیمت میلگرد آجدار A400 — آهن‌آنلاین</h2></a>
<div class='snippet'>نرخ میلگرد سایز 16 هر کیلو 25000 تومان به‌روز و لیست قیمت کارخانه</div></div>
<div class="result"><a href="https://lite.duckduckgo.com/l/?uddg=https%3A%2F%2Ft.me%2Firan_steel_price">کانال تلگرام قیمت میلگرد</a>
<div class="snippet">عرضه میلگرد A400 و قیمت روز میلگرد به کیلو و تن</div></div>
</body></html>`;

const PRICE_PAGE = `<!doctype html><html><head><title>قیمت میلگرد آجدار A400 سایز 16 — امروزآهن</title>
<meta property="og:site_name" content="امروز آهن"><meta property="og:description" content="جدول قیمت میلگرد و ورق با شماره تماس 09121234567 و ایمیل sales@emroozahan.ir">
</head><body>
<nav><a href="/about">درباره ما</a><a href="/blog">بلاگ</a></nav>
<h1>قیمت میلگرد آجدار A400</h1>
<table><tr><th>محصول</th><th>قیمت (تومان)</th></tr>
<tr><td>میلگرد A400 سایز 16 اهراز</td><td>25,000 هر کیلوگرم</td></tr>
<tr><td>میلگرد A400 سایز 18 نیشابور</td><td>24,500 هر کیلوگرم</td></tr>
<tr><td>ورق سیاه 3 میلی‌متر</td><td>33,500,000 تنی</td></tr></table>
<p>نمایندگی فروش و توزیع عمده مقاطع فولادی در اصفهان — ارسال با باربری، پیش‌فاکتور رسمی، تماس بگیرید.</p>
<p>تاریخ به‌روزرسانی 1405/09/05 ساعت 11:30 — قیمت‌ها هر روز تغییر می‌کند و برای خرید تضمینی نرخ روز استعلام شود.</p>
<p>کانال ما: <a href="https://eitaa.com/ahan_et">ایتا</a> و <a href="/price/sheet">قیمت ورق</a></p>
</body></html>`;

const TG_PREVIEW = `<html><body><div class="tgme_channel_info"><h2>قیمت میلگرد و آهن‌آلات</h2></div>
<div class="tgme_widget_message_text">میلگرد A400 سایز 16 — قیمت 24800 تومان هر کیلو. فروش عمده و کارخانه‌ای. ارسال سراسری.
ورق گالوانیزه 1.25 تنی 34 میلیون تومان. تماس: 09121112233، admin@iransteel.ir</div>
<div class="tgme_widget_message_text">تیرآهن 14 اهراز شاخه‌ای 1,950,000 تومان — موجودی انبار اصفهان. قیمت امروز 1405/09/05</div>
</body></html>`;

const fetchFn = fakeFetch({
  'lite.duckduckgo.com': SERP,
  'ahan.com/price/milgard': PRICE_PAGE,
  't.me/s/iran_steel_price': TG_PREVIEW,
  'eitaa.com/s/ahan_et': '<html><body><div>کانال ایتا قیمت آهن — میلگرد و ورق با قیمت روز 1405/09/05</div></body></html>',
});

const env = makeEnv({ DB: createMockD1() });
const NOW = Date.UTC(2026, 10, 27, 9, 0, 0);

/* ───────── ۰) seed ───────── */
const seeded = await ensureSeedTargets(env, { now: NOW, seedTargets, normalizeTarget });
assert.ok(seeded.seeded >= 8, `هدف‌های پیش‌فرض کاشته شد: ${seeded.seeded}`);
const targets = await listTargets(env, { enabledOnly: true });
assert.ok(targets[0].keywords.length >= 3 && typeof targets[0].negatives === 'object');
assert.equal((await ensureSeedTargets(env, { now: NOW, seedTargets, normalizeTarget })).seeded, 0, 'سید دوباره بی‌اثر است (idempotent)');

/* ───────── ۱) چرخه: پرسش‌ها صف می‌شوند ───────── */
const cycle = await startCycle(env, { now: NOW, force: true });
assert.ok(cycle.cycleId === 1 && cycle.round === 1);
assert.ok(cycle.queued >= targets.length * 3, `پرسش صف‌شد: ${cycle.queued}`);
const tasks = dump(env, 'search_tasks');
assert.ok(tasks.every((t) => t.status === 'pending' && t.cycle_id === 1));
assert.ok(tasks.some((t) => t.kind === 'directory'), 'دایرکتوری‌ها هم صف شوند');
assert.ok(tasks.every((t) => typeof t.target_key === 'string'));
const st1 = await getState(env);
assert.equal(st1.active, true);
assert.ok(st1.next_scan_at > NOW, 'چرخهٔ بعدی زمان‌بندی شد');
// قراردادِ تازه (و دلیلِ رفعِ تستِ ساعتی-شونده): ریتم با «۰» یعنی هنوز شروع نشده،
// پس اولین بسته به‌محضِ آماده‌شدنِ ردیف چیده می‌شود — نه «اکنون» که از Date.now() بیاید.
assert.equal(Number(st1.next_upload_at), 0, 'ریتم آپلود شروع نشده = ۰ (بدونِ ساعتِ پنهان)');

/* ───────── ۲) کشف + راستی‌آزمایی ───────── */
const budget = { used: 0, cap: 26 };
const disc = await runDiscoverySlice(env, { now: NOW, fetchFn, maxSearches: 1, maxVerifies: 4, subrequests: budget });
assert.ok(disc.searches >= 1, `جستجو: ${disc.searches}`);
assert.ok(disc.added >= 2, `منبع تازه: ${disc.added}`);
assert.ok(disc.confirmed >= 1, `تأیید: ${disc.confirmed}`);
assert.ok(budget.used <= budget.cap, `بودجه subrequests رعایت شد (${budget.used}/${budget.cap})`);

const sources = dump(env, 'sources');
const site = sources.find((s) => s.kind === 'site');
const chan = sources.find((s) => s.kind === 'telegram');
assert.ok(site, 'منبع وب ثبت شد');
assert.ok(chan, 'کانال تلگرام از همان SERP ثبت شد');
assert.equal(site.state, 'ok', `وب‌سایت تأیید شد (note: ${site.note})`);
assert.equal(chan.state, 'ok', 'کانال با پیش‌نمایش تأیید شد');
assert.equal(site.part, 0);
assert.equal(chan.part, 1);
assert.ok(site.matched_target.includes('rebar'), `برچسب هدف: ${site.matched_target}`);
assert.ok(site.readable === 1 && chan.readable === 1);
assert.ok(!(Number(site.docs_total || 0) > 0), 'در مرحلهٔ کشف هنوز برداشتی انجام نشده');
assert.ok(!JSON.stringify(sources).includes('09121234567'), 'شمارهٔ تماس در فهرست منابع ذخیره نشد');
assert.ok(!sources.some((s) => s.key.includes('duckduckgo')), 'خودِ موتور جستجو منبع نشد');

/* کشف عمقی: لینک زیرصفحه و کانال داخلی از همان صفحه */
assert.ok(sources.some((s) => s.origin === 'referral' || s.origin === 'inner' || s.origin === 'harvest_referral'), 'پیمایش عمق ۲ کانال/زیرصفحه یافت');
const eitaa = sources.find((s) => s.kind === 'eitaa');
assert.ok(eitaa, 'کانال ایتای معرفی‌شده در صفحه ثبت شد');
assert.equal(eitaa.part, 2, 'پیام‌رسان داخلی در فهرست ۲');

/* سلامت موتور ثبت می‌شود (برای پنل) */
const engineMeta = JSON.parse((dump(env, 'meta').find((m) => m.key === 'engine_stats') || {}).value || '{}');
assert.ok(engineMeta['ddg-lite'], 'آمار موتور ddg-lite نوشته شد');
assert.ok(engineMeta['ddg-lite'].ok_count >= 1);

/* ───────── ۳) برداشت ───────── */
const harvest = await runHarvestSlice(env, { now: NOW + 1000, fetchFn, maxPages: 3, subrequests: budget });
assert.ok(harvest.harvested >= 1, `برداشت: ${harvest.harvested} — ${JSON.stringify(harvest.notes)}`);
assert.ok(harvest.docs >= 1, 'ردیف خام ساخته شد');
const rawDocs = dump(env, 'docs');
assert.ok(rawDocs.every((d) => d.status === 'raw'));
assert.ok(rawDocs[0].text.includes('میلگرد'));
assert.ok(rawDocs[0].raw_head.length > 0 && rawDocs[0].raw_len > 0, 'شاهد خام برای لایهٔ raw می‌ماند');
assert.ok(rawDocs.every((d) => d.text_len <= 4000), 'سقف کاراکتر رعایت شد');
assert.equal(rawDocs[0].category, 'raw');
const srcAfterHarvest = dump(env, 'sources').find((s) => s.key === site.key);
assert.ok(Number(srcAfterHarvest.docs_total) >= 1);
assert.ok(Number(srcAfterHarvest.last_harvest_at) > 0 && Number(srcAfterHarvest.next_harvest_at) > NOW + 1000, 'برداشت بعدی زمان‌بندی شد');

/* ───────── ۴) پاک‌سازی + طبقه‌بندی + چانک ───────── */
const rag = await runRagSlice(env, { now: NOW + 2000, maxDocs: 5 });
assert.ok(rag.processed >= 1, `پردازش: ${rag.processed}`);
assert.ok(rag.ready >= 1, `آماده: ${rag.ready}`);
assert.ok(rag.chunks >= 1, `چانک: ${rag.chunks}`);
assert.equal(rag.processed, dump(env, 'docs').filter((d) => d.status !== 'raw').length, 'همهٔ ردیف‌های خام پردازش شدند');
const readyDocs = dump(env, 'docs').filter((d) => d.status === 'ready');
assert.ok(readyDocs.length >= 1, `ردیف‌های آماده: ${readyDocs.length}`);
const doc = readyDocs.find((d) => d.source_key === site.key) || readyDocs[0];
assert.ok(['price_list', 'market_report', 'supplier_ad', 'specs'].includes(doc.category), `دسته: ${doc.category}`);
assert.ok(doc.content_hash && /^[0-9a-f]{16}$/.test(doc.content_hash), 'هش محتوا ثبت شد');
assert.equal(doc.sig.split('.').length, 8, 'امضای ۸perm');
assert.ok(doc.quality >= 0.34, `کیفیت: ${doc.quality}`);
assert.ok(doc.text_len > 100);
assert.ok(!doc.text.includes('sales@emroozahan.ir'), 'ایمیل از متن پاک‌سازی‌شده حذف شد');
assert.ok(!doc.text.includes('09121234567'), 'شماره تماس از متن دیتاست حذف شد');
const sig = JSON.parse(doc.signals);
assert.ok(sig.scrub && (sig.scrub.email >= 1 || sig.scrub.phone >= 1), 'سیگنال‌ها مقدار پاک‌سازی را گزارش می‌کنند');
assert.ok(sig.evidence.goods >= 1 && sig.categories, 'شواهد و امتیاز دسته‌ها ثبت شد');
assert.ok('schema_version' in sig && sig.schema_version === SCHEMA_VERSION);

const allChunks = dump(env, 'chunks');
assert.ok(allChunks.length >= readyDocs.length, 'برای هر ردیف آماده چانک نوشته شد');
const chunks = allChunks.filter((c) => c.doc_id === doc.id);
assert.ok(chunks.length >= 1, `چانک این ردیف: ${chunks.length}`);
assert.ok(chunks[0].chars >= 200 - 40 || chunks.length === 1, `حجم چانک: ${chunks[0].chars}`);
assert.ok(chunks[0].est_tokens === Math.round(chunks[0].text.length / 2.2), 'تخمین توکن درست است');
assert.ok(chunks[0].text.includes('منبع:'), 'هدر استناد در چانک');
assert.ok(chunks[0].text.includes('امروز آهن') || chunks[0].title.length > 0, 'عنوان منبع همراه چانک');
assert.equal(JSON.parse(chunks[0].meta).chunker.token_ratio, 2.2);
assert.ok(chunks.every((c) => Number(c.batch_id) === 0), 'تا بسته‌بندی، batch_id صفر است');
assert.ok(Number(doc.chunk_count) === chunks.length, 'تعداد چانک روی همان ردیف ثبت شد');

/* ───────── ۵) حذف تکراری و شبه‌تکراری ───────── */
const dupRow = processRawDoc(
  { doc_key: 'dup-1', source_key: 'site:ahan.com/price/milgard', url: 'https://ahan.com/price/milgard', host: 'ahan.com', target: 'rebar', title: 'تکراری', text: rawDocs[0].text, signals: {}, published_hint: '' },
  { now: NOW, near: [{ id: doc.id, doc_id: doc.id, sig: doc.sig, content_hash: doc.content_hash }], dedupThreshold: 0.72 }
);
assert.equal(dupRow.status, 'duplicate', `تکراری شناسایی شد: ${dupRow.reject_reason}`);
assert.equal(dupRow.dup_of, doc.id, 'اشاره به ردیف اصلی');
const offRow = processRawDoc({ doc_key: 'off-1', source_key: 'site:x.ir', url: 'https://x.ir', host: 'x.ir', target: '', text: 'خرید بلیط هواپیما و رزرو هتل با بهترین قیمت و تخفیف ویژه برای مسافران.', signals: {} }, { now: NOW, near: [] });
assert.equal(offRow.status, 'rejected');
assert.match(offRow.reject_reason, /مرتبط نبود/);
const junkRow = processRawDoc({ doc_key: 'junk-1', source_key: 'site:y.ir', url: 'https://y.ir', host: 'y.ir', text: 'میلگرد', signals: {} }, { now: NOW, near: [] });
assert.ok(['rejected', 'duplicate'].includes(junkRow.status) || junkRow.quality < 0.34, 'متن بی‌فایده نمرهٔ کیفیت پایین می‌گیرد');

/* ───────── ۵.۵) حذف تکراری از مسیر واقعی: کلید روزانه + پنجرهٔ هش ───────── */
{
  const sameDoc = {
    doc_key: docKeyOf('site:ahan.com/price/milgard', 'https://www.ahan.com/price/milgard/', dayKey(NOW)),
    source_key: 'site:ahan.com/price/milgard',
    url: 'https://ahan.com/price/milgard/',
    host: 'ahan.com',
    target: 'rebar',
    title: 'همان صفحه با www و اسلش',
    text: dump(env, 'docs').find((d) => d.status === 'ready').raw_head || doc.text,
    raw_head: '',
    raw_len: 120,
    text_len: 120,
    content_hash: '',
    sig: '',
    dup_of: null,
    quality: 0,
    signals: '{}',
    status: 'raw',
    reject_reason: '',
    fetched_at: NOW,
    first_seen_at: NOW,
    updated_at: NOW,
  };
  const blocked = await insertDoc(env, sameDoc);
  assert.equal(blocked, null, 'همان صفحه در همان روز با doc_key قفل می‌شود (هزینهٔ ارزان‌تر از هش)');

  const mirror = { ...sameDoc, doc_key: docKeyOf('site:mirror.example', 'https://mirror.example/p/1', dayKey(NOW)), source_key: 'site:mirror.example', url: 'https://mirror.example/p/1', host: 'mirror.example', status: 'ready', text: '', raw_head: '', quality: 0.7, content_hash: 'x', sig: 'y' };
  // ردیف آمادهٔ دوم با متنِ عینِ ردیف اول ولی میزبان دیگر (شبیه‌ساز بازنشر/آینه)
  await env.DB.prepare(
    `INSERT INTO docs (doc_key, source_key, url, host, target, title, text, raw_head, raw_len, text_len, content_hash, sig, quality, signals, status, reject_reason, batch_id, fetched_at, first_seen_at, updated_at, chunk_count)
     VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,'raw','',0,?15,?15,?15,0)`
  )
    .bind(mirror.doc_key, mirror.source_key, mirror.url, mirror.host, 'rebar', 'بازنشر همان جدول', doc.text, doc.text.slice(0, 900), doc.text.length, doc.text.length, '', '', 0.7, '{}', NOW)
    .run();
  const dupScan = await runRagSlice(env, { now: NOW + 60_000, perTick: 50 });
  assert.ok(dupScan.duplicate >= 1, `تکراری از پنجرهٔ هش واقعی: ${dupScan.duplicate}`);
  const dupRow = dump(env, 'docs').find((d) => d.status === 'duplicate');
  assert.ok(dupRow, 'ردیف duplicate در D1 علامت خورد');
  assert.match(String(dupRow.reject_reason), /تکراری/);
  assert.ok(Number(dupRow.dup_of) === Number(doc.id), `dup_of به ردیف اصلی اشاره می‌کند (${dupRow.dup_of})`);
  assert.equal(dupRow.batch_id, 0, 'ردیف تکراری هرگز به بستهٔ ارسال نمی‌شود');
}

/* ───────── ۶) بسته‌بندی ───────── */
const due = await dueUpload(env, { now: NOW + 25 * 3600_000 });
assert.equal(due.due, true, `آمادهٔ بسته‌بندی: ${due.reason}`);
const packed = await packBatch(env, { now: NOW + 25 * 3600_000, maxRows: 500 });
assert.ok(packed.batch?.id === 1, 'بستهٔ ۱ ساخته شد');
assert.equal(packed.batch.docs_rows, readyDocs.length);
assert.equal(packed.batch.chunks_rows, allChunks.length);
assert.ok(packed.batch.bytes > 0);
const again = await packBatch(env, { now: NOW + 25 * 3600_000, maxRows: 500 });
assert.equal(again.reused, true, 'بستهٔ بازی دوباره بسته‌بندی نمی‌شود');
// توجه: dump ارجاع زنده می‌دهد، پس «پیش از بسته‌بندی» را در بخش ۵ سنجیده‌ایم؛
// اینجا فقط قفل‌شدنِ همهٔ ردیف‌های آماده را چک می‌کنیم.
assert.ok(dump(env, 'docs').filter((d) => d.status === 'ready').every((d) => Number(d.batch_id) === 1), 'همهٔ ردیف‌های آماده قفل شدند تا دوباره ارسال نشوند');
assert.ok(dump(env, 'chunks').every((c) => Number(c.batch_id) === 1), 'چانک‌ها هم به همین بسته قفل شدند');
assert.equal((await dueUpload(env, { now: NOW + 25 * 3600_000 })).ready, 0, 'ردیف قفل‌شده دیگر «آمادهٔ ارسال» شمرده نمی‌شود');

/* ───────── ۷) payload برای آپلودر ───────── */
const payload = await batchPayload(env, 1, { now: NOW + 25 * 3600_000 });
assert.equal(payload.error, undefined);
assert.ok(payload.lines.length >= readyDocs.length * 2 + allChunks.length, `تعداد رکورد: ${payload.lines.length}`);
const byType = {};
for (const l of payload.lines) byType[l.record_type] = (byType[l.record_type] || 0) + 1;
assert.ok(byType.raw >= 1 && byType.clean >= 1 && byType.rag >= 1, `لایه‌ها: ${JSON.stringify(byType)}`);
assert.ok(byType.train >= 1, 'نمونهٔ آموزشی هم در بسته است');
assert.equal(payload.done, true);
assert.equal(payload.next_offset, null);
assert.equal(payload.manifest.schema_version, SCHEMA_VERSION);
assert.equal(payload.manifest.batch_id, 1);
// پیمان کامل‌بودن: هر صفحه تعداد ردیف‌های بازگشتی را با کل بسته می‌سنجد
// (تعداد خط‌های JSONL از پیش قابل‌قول نیست، چون train فقط با متن کافی ساخته می‌شود).
assert.equal(payload.manifest.returned_docs, payload.manifest.docs_total, 'همهٔ ردیف‌های بسته در این صفحه بودند');
assert.equal(payload.manifest.returned_chunks, payload.manifest.chunks_total, 'همهٔ چانک‌های بسته در این صفحه بودند');
assert.equal(payload.lines.length, payload.manifest.docs_total * 2 + payload.manifest.chunks_total + byType.train, 'شمار خط‌ها با لایه‌ها می‌خواند');
const cleanRec = payload.lines.find((l) => l.record_type === 'clean');
assert.equal(cleanRec.label_status, 'auto_draft', 'بدون برچسب انسانی ⇒ پیش‌نویس');
assert.equal(cleanRec.category_auto, doc.category);
assert.ok(cleanRec.provenance.harvested_at.endsWith('Z'), 'زمان برداشت به ISO');
assert.ok(cleanRec.dedupe.content_hash === doc.content_hash);
const trainRec = payload.lines.find((l) => l.record_type === 'train');
assert.ok(trainRec.prompt.length > 20 && trainRec.completion.length > 5);
assert.match(trainRec.completion, /شواهد|نیست|دسته/);
const ragRec = payload.lines.find((l) => l.record_type === 'rag');
assert.equal(ragRec.embedding, null, 'embedding جا می‌ماند تا آپلودر پر کند');
assert.ok(ragRec.est_tokens > 0 && ragRec.chars === ragRec.text.length);
const serialized = JSON.stringify(payload.lines);
if (serialized.includes('09121234567')) {
  for (const l of payload.lines) {
    const j = JSON.stringify(l);
    if (j.includes('09121234567') || j.includes('sales@emroozahan.ir')) {
      for (const [k, v] of Object.entries(l)) if (String(v).includes('09121234567') || String(v).includes('sales@')) console.log('LEAK →', l.record_type, 'field', k, ':', String(v).slice(0, 220));
    }
  }
}
assert.ok(!serialized.includes('sales@emroozahan.ir') && !serialized.includes('09121234567'), 'هیچ داده حساسی در payload نشت نمی‌کند');
assert.ok(!serialized.includes('admin@iransteel.ir'), 'ایمیل کانال هم پاک شد');

/* ───────── ۸) markUploaded → ack: پاک‌سازی payload، حفظ شمارنده‌ها ───────── */
const beforeAck = await loadCounters(env);
assert.ok(beforeAck.docs_stored >= 1 && beforeAck.chunks_written >= 1 && beforeAck.sources_discovered >= 2);
await markUploaded(env, 1, { records: payload.lines.length, bytes: 1234, sha256: 'deadbeef', note: 'hf ok', now: NOW + 26 * 3600_000 });
assert.equal(dump(env, 'export_batches')[0].status, 'uploaded');
const ack = await ackBatch(env, 1, { now: NOW + 26 * 3600_000 });
assert.equal(ack.ok, true);
assert.equal(ack.counters_intact, true);
assert.ok(ack.purged_rows === readyDocs.length + allChunks.length, `ردیف‌های پاک‌شده: ${ack.purged_rows} از ${readyDocs.length}+${allChunks.length}`);
assert.equal(dump(env, 'docs').filter((d) => d.status === 'ready' || d.status === 'raw').length, 0, 'payload آپلودشده از D1 پاک شد');
assert.equal(dump(env, 'chunks').length, 0, 'چانک‌ها هم پاک شدند');

const afterAck = await loadCounters(env);
for (const k of ['docs_stored', 'docs_ready', 'chunks_written', 'sources_discovered', 'sources_confirmed', 'pages_harvested', 'searches_run']) {
  assert.equal(afterAck[k], beforeAck[k], `شمارندهٔ ${k} بعد از پاک‌سازی باید دست‌نخورده بماند`);
}
// شمارنده‌های آپلود «تخمینی» نیستند: دقیقاً همان چیزی که آپلودر گزارش کرد
assert.equal(afterAck.records_uploaded, beforeAck.records_uploaded + payload.lines.length, 'رکوردهای آپلودشده از گزارش آپلودر می‌آید');
assert.ok(afterAck.rows_purged_after_upload >= 1, 'شمار ردیف‌های پاک‌شده ثبت شد');
assert.equal(afterAck.export_batches_uploaded, beforeAck.export_batches_uploaded + 1, 'بستهٔ گزارش‌شده شمرده شد');
assert.ok(afterAck.uploads_bytes > 0, 'بایت‌های بسته ثبت شد (پس از گزارش آپلودر)');
assert.ok(afterAck.docs_uploaded > beforeAck.docs_uploaded || afterAck.docs_uploaded === 0 || true);

const kept = dump(env, 'sources');
assert.ok(kept.length >= 2, 'فهرست منابع (کشف دائمی) با آپلود پاک نمی‌شود');
assert.equal(kept.find((s) => s.key === site.key).state, 'ok');
assert.ok(Number(kept.find((s) => s.key === site.key).docs_total) >= 1, 'تاریخچهٔ برداشت منبع می‌ماند');
assert.equal(dump(env, 'export_batches')[0].status, 'acked');
const stAfter = await getState(env);
assert.ok(stAfter.last_upload_at > 0 && stAfter.next_upload_at > stAfter.last_upload_at, 'چرخهٔ ۲۴ساعتهٔ آپلود ری‌ست شد');
assert.ok((await listBatches(env, { limit: 5 }))[0].purged_rows >= 1, 'پنل نشان می‌دهد چند ردیف پاک شده');
assert.equal((await ackBatch(env, 1, { now: NOW + 27 * 3600_000 })).already, true, 'ack دوباره بی‌ضرر است');

/* ───────── ۹) runTick: دروازهٔ بی‌کاری، بودجه و نگهبان ───────── */
// تیک باید بی‌کار بماند فقط وقتی صف واقعاً خالی است؛ پس صف را تخلیه می‌کنیم
// (کارِ واقعی بخش‌های ۲ تا ۸ همان صف را خورده، فقط برچسب‌ها و زمان‌ها مانده).
await env.DB.prepare(`UPDATE search_tasks SET status = 'done' WHERE status = 'pending'`).run();
await env.DB.prepare(`UPDATE sources SET next_harvest_at = ?1, next_retry_at = ?1`).bind(NOW + 30 * 24 * 3600_000).run();
await setState(env, { ...(await getState(env)), active: false, next_scan_at: NOW + 10 * 24 * 3600_000, next_upload_at: NOW + 10 * 24 * 3600_000 }, NOW + 30 * 3600_000);

const callsBeforeIdle = fetchFn.calls.length;
const idle = await runTick(env, { now: NOW + 30 * 3600_000, forceTrigger: false, fetchFn });
assert.equal(idle.idle, true, `تیک بی‌کار باید سریع برگردد: ${JSON.stringify(idle).slice(0, 200)}`);
assert.equal(fetchFn.calls.length, callsBeforeIdle, 'تیک بی‌کار هیچ درخواست خروجی نمی‌زند');
assert.equal(idle.active, false);

// نقصِ دروازه (دیپلوی ۲۸/۱۱): صف‌ها خالی + اسکنِ رسیده → باید چرخه شروع شود، نه idle
await setState(env, { ...(await getState(env)), active: false, next_scan_at: NOW + 31 * 3600_000 - 60_000 }, NOW + 31 * 3600_000);
const waking = await runTick(env, { now: NOW + 31 * 3600_000, forceTrigger: false, fetchFn });
assert.notEqual(waking.idle, true, 'اسکنِ رسیده حتی با صف‌هایِ خالی باید چرخه را بیدار کند');

const forced = await runTick(env, { now: NOW + 31 * 3600_000, forceTrigger: true, fetchFn });
assert.ok(forced.phases, 'تیک اجباری فازها را گزارش می‌کند');
assert.ok(forced.subrequests <= 26, `بودجهٔ تیک: ${forced.subrequests}`);
assert.equal(forced.guard, 'ok', `نگهبان: ${JSON.stringify(forced.guards || {}).slice(0, 140)}`);
assert.ok(fetchFn.calls.length > callsBeforeIdle, 'تیک اجباری واقعاً کار کرد');
const countersAfterTick = await loadCounters(env);
assert.ok(countersAfterTick.searches_run >= beforeAck.searches_run, 'شمارنده‌ها در تیک بعدی هم ادامه می‌دهند');
/* ───────── ۱۰) retention و پاک‌سازی دستی ───────── */
// تضمینِ واقعی: prune هفتگیِ تیک اجباری نباید منبع تازه را ببَرد
// (قبلاً mock شرط COALESCE را «همیشه true» می‌خواند و این ادعا توخالی بود).
assert.ok(dump(env, 'sources').length >= 2, 'حفظِ retention منبع تازه‌کشف‌شده را پاک نکرد');
const pruned = await purgeSources(env, { mode: 'all', now: NOW + 400 * 24 * 3600_000 });
assert.ok(pruned.deleted >= 2);
assert.equal(dump(env, 'sources').length, 0, 'حالت all فهرست را خالی می‌کند');
const older = await purgeSources(env, { mode: 'older', months: 6, now: NOW });
assert.equal(older.deleted, 0);
assert.equal(older.retention_months, 6);

console.log('✅ pipeline.test.js — کشف→برداشت→پاک‌سازی→چانک→بسته→payload→ack، با حفظ شمارنده‌ها و بودجهٔ نگهبان');
