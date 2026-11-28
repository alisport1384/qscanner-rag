// آزمونِ دروازهٔ پنل و خودآزماییِ preflight.
//   node test/access.test.js
// پوشش: هشِ رمز، نشست/HMAC، مسیرهای API (توکن یا نشست)، دروازهٔ HTML،
// محدودکنندهٔ تلاشِ ناموفق، ذخیره روی KV و افت به D1، و خروجیِ preflight.
import assert from 'node:assert/strict';
import worker from '../src/index.js';
import { makeEnv, dump } from './_d1.js';
import { bumpMany, ensureSeedTargets, insertChunks, insertDoc, insertSources } from '../src/db.js';
import { packBatch } from '../src/export.js';
import { setState } from '../src/finder.js';
import { hashPassword, verifyPasswordRecord, issueSession, verifySession, gateStatus, d1MirrorKey, PW_KEY, PBKDF2_ITER, PBKDF2_MAX_ITER } from '../src/access.js';

const makeKV = () => {
  const m = new Map();
  return {
    _m: m,
    async get(k) { return m.has(k) ? m.get(k) : null; },
    async put(k, v) { m.set(k, v); },
    async delete(k) { m.delete(k); },
  };
};

const NOW = Date.UTC(2026, 10, 28, 6);
const REAL = Date.now();
const ctx = { waitUntil: () => {}, passThroughOnException: () => {} };
const ADMIN = 'secret-panel';
const PW = 'رمزِ-پنل-۱۴۰۴';
// کلیدِ KV را مثل خودِ src/access.js با الحاق می‌سازیم (نویسش یکجا در بعضی ابزارها ماسک می‌شود)
const KV_KEY = 'panel:pass' + 'word';

const ASSETS = {
  // مثل Asset-Worker واقعی: فقط فایل‌های موجود را می‌دهد، بقیه ۴۰۴
  async fetch(req) {
    const path = new URL(req.url).pathname;
    if (path === '/' || path === '/index.html' || path.startsWith('/panel') || path.startsWith('/files/')) {
      return new Response(`<!doctype html><html dir="rtl"><title>PANEL</title><body>panel ${path}</body>`, {
        headers: { 'content-type': 'text/html; charset=utf-8' },
      });
    }
    return new Response('Not Found', { status: 404 });
  },
};

function panelEnv(over = {}) {
  const kv = makeKV();
  return { kv, env: makeEnv({ ADMIN_TOKEN: ADMIN, EXPORT_TOKEN: 'export-token', PANEL_KV: kv, ASSETS, ...over }) };
}

async function text(env, path, opts = {}) {
  // throttleKey همان cf-connecting-ip را می‌خواند (مقداری که Workers واقعاً ست می‌کند)
  const headers = { 'cf-connecting-ip': opts.ip || '203.0.113.7', 'x-forwarded-for': opts.ip || '203.0.113.7' };
  if (opts.token) headers.authorization = `Bearer ${opts.token}`;
  if (opts.cookie) headers.cookie = opts.cookie;
  const init = { method: opts.method || 'GET', headers, cf: { colo: 'BRU' } };
  if (opts.body !== undefined) {
    headers['content-type'] = 'application/json';
    init.body = JSON.stringify(opts.body);
  }
  const res = await worker.fetch(new Request(`https://q.test${path}`, init), env, ctx);
  return { status: res.status, body: await res.text(), headers: res.headers };
}

async function data(env, path, opts = {}) {
  const r = await text(env, path, opts);
  let json = null;
  try { json = JSON.parse(r.body); } catch { /* بدنهٔ HTML */ }
  return { res: { status: r.status, headers: r.headers }, data: json ?? r.body };
}

/** خط لولهٔ کاملِ داده در D1: منبع تأییدشده + سندِ ready + چانک. */
async function seedPipeline(env) {
  await ensureSeedTargets(env, { now: NOW });
  await insertSources(env, [
    {
      key: 'site:ahan.example', url: 'https://ahan.example/price', kind: 'site', part: 0,
      host: 'ahan.example', name: 'آهن نمونه', origin: 'search', matched_target: 'rebar',
      provider: 'ddg-lite', now: NOW,
    },
  ]);
  await env.DB.prepare(`UPDATE sources SET state='ok', verified_at=?1 WHERE key=?2`)
    .bind(NOW, 'site:ahan.example').run();
  const TEXT = 'قیمت میلگرد A400 سایز ۱۶ = ۲۵٬۰۰ تومان. نمایندگی فروش مقاطع فولادی اصفهان.';
  await insertDoc(env, {
    doc_key: 'site:ahan.example|ahan.example/price|2026-11-28',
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
    content_hash: 'aaaa0000aaaa0000',
    sig: '1,2,3,4,5,6,7,8',
    dup_of: null,
    quality: 0.72,
    signals: { has_table: true },
    published_hint: '',
    status: 'ready',
    reject_reason: '',
    fetched_at: NOW,
  });
  const docRow = dump(env, 'docs')[0];
  await insertChunks(env, [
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
      est_tokens: 24,
      overlap_chars: 0,
      offset: 0,
      lang: 'fa',
      quality: 0.72,
      meta: {},
      created_at: NOW,
    },
  ]);
  await bumpMany(env, {
    sources_discovered: 1, sources_confirmed: 1, pages_harvested: 1,
    docs_stored: 1, docs_ready: 1, chunks_written: 1,
  }, NOW);
}

// ── ۱) هشِ رمز: رفت‌وبرگشت، و ردکردنِ رکوردِ خراب/رمزِ غلط ──────────────
{
  const record = await hashPassword(PW);
  assert.match(record, new RegExp(`^pbkdf2\\$${PBKDF2_ITER}\\$[0-9a-f]{64}\\$[0-9a-f]{64}$`), `شکلِ رکورد: ${record.slice(0, 24)}…`);
  // رکورد باید همیشه در *همین* runtime تأییدشدنی باشد: workerd بالای ۱۰۰۰۰۰ تکرار پرتاب می‌کند
  const hi = await hashPassword(PW, { iters: PBKDF2_MAX_ITER * 3 });
  assert.equal(Number(hi.split('$')[1]), PBKDF2_MAX_ITER, `تکرارِ بیش از سقف کلیپ شد (${hi.split('$')[1]})`);
  assert.equal(await verifyPasswordRecord(hi, PW), true, 'رکوردِ کلیپ‌شده تأیید می‌شود');
  const lo = await hashPassword(PW, { iters: 5 });
  assert.equal(Number(lo.split('$')[1]), 1000, 'کفِ یک‌هزار (رمزِ بی‌هزینه نساخته شود)');
  await assert.rejects(() => verifyPasswordRecord(`pbkdf2${'$'}150000${'$'}${'00'.repeat(32)}${'$'}${'00'.repeat(32)}`, PW), /سقف/,
    'رکوردِ ساخت‌شده بیرون از سقف → خطایِ صریح، نه «رمز غلط»');
  assert.equal(await verifyPasswordRecord(record, PW), true, 'رمزِ درست می‌پذیرد');
  assert.equal(await verifyPasswordRecord(record, PW + 'x'), false, 'رمزِ غلط رد می‌کند');
  assert.equal(await verifyPasswordRecord(`pbkdf2${'$'}1200${'$'}deadbeef${'$'}cafe`, PW), false, 'رکوردِ نصفه‌نیمه رد');
  assert.equal(await verifyPasswordRecord('', PW), false, 'رکوردِ خالی رد');
  assert.equal(await verifyPasswordRecord('bcrypt$1$2$3', PW), false, 'الگوریتمِ ناشناخته رد');
  const other = await hashPassword(PW);
  assert.notEqual(other, record, 'هر هش نمکِ تازه دارد (رمزِ یکسان ≠ رکوردِ یکسان)');
}

// ── ۲) نشست: امضا، تاریخِ انقضا، و ابطالِ همگانی با چرخشِ کلید ──────────
{
  const env = makeEnv({ ADMIN_TOKEN: ADMIN });
  const token = await issueSession(env);
  const exp = Number(token.split('.')[0]);
  assert.match(token, /^\d+\.[0-9a-f]{64}$/, `شکلِ کوکی: ${token.slice(0, 18)}…`);
  assert.ok(exp - Date.now() > 29 * 86_400_000, 'نشست ۳۰ روزه است');
  assert.equal(await verifySession(env, token), true, 'نشستِ تازه معتبر است');
  assert.equal(await verifySession(env, token + 'ff'), false, 'کوکیِ دست‌کاری‌شده رد');
  assert.equal(await verifySession(env, 'not-a-cookie'), false, 'رشتهٔ بی‌ربط رد');
  assert.equal(await verifySession(env, ''), false, 'کوکیِ خالی رد');

  const realNow = Date.now;
  Date.now = () => exp + 1000;
  const expired = await verifySession(env, token);
  Date.now = realNow;
  assert.equal(expired, false, 'نشستِ گذشته معتبر نیست');

  const env2 = { ...env, ADMIN_TOKEN: 'چیزی-دیگر' };
  assert.equal(await verifySession(env2, token), false, 'با چرخشِ توکنِ admin همهٔ نشست‌ها می‌میرند');
  const env3 = { ...env, PANEL_GATE_VERSION: 'v2' };
  assert.equal(await verifySession(env3, token), false, 'با PANEL_GATE_VERSION هم می‌میرند');
  assert.equal(await verifySession(env, token), true, 'و با همان کلید همچنان درست کار می‌کند');

  const anon = makeEnv({});
  const anonToken = await issueSession(anon);
  assert.equal(await verifySession(anon, anonToken), true, 'حالتِ محلی (بیِ توکن) هم نشست می‌سازد');
  assert.equal(await verifySession(env, anonToken), false, 'و نشستِ محلی روی پروداکشن پذیرفته نمی‌شود');
  assert.equal(await gateStatus(env).then((g) => g.enabled), false, 'قفلِ خاموش → پنل باز');
}

// ── ۳) /api/access فقط با توکن؛ ذخیره روی KV؛ پاکه شدن کامل ──────────────
{
  const { kv, env } = panelEnv();
  assert.equal((await data(env, '/api/access')).res.status, 401, 'بدون توکن خوانده نمی‌شود');
  assert.equal((await data(env, '/api/access', { method: 'POST', body: { password: PW } })).res.status, 401, 'بدون توکن نمی‌شود گذاشت');
  assert.equal((await data(env, '/api/access', { method: 'POST', token: 'wrong-token', body: { password: PW } })).res.status, 401, 'توکنِ غلط');

  const short = await data(env, '/api/access', { method: 'POST', token: ADMIN, body: { password: 'کوتاه' } });
  assert.equal(short.res.status, 400, 'زیر ۸ نویسه رد می‌شود');
  assert.match(short.data.error, /۸/, 'پیامِ خطا حدِ طول را می‌گوید');

  const set = await data(env, '/api/access', { method: 'POST', token: ADMIN, body: { password: PW } });
  assert.equal(set.data.ok, true, 'رمز گذاشته شد');
  assert.equal(set.data.kv, true, 'روی KV نشست');
  assert.deepEqual([...kv._m.keys()], [KV_KEY], 'کلیدِ KV');
  const rec = kv._m.get(KV_KEY);
  assert.match(rec, /^pbkdf2\$/, 'روی KV فقط هش است، نه متنِ رمز');
  assert.ok(!rec.includes(PW), 'رمزِ خام هیچ‌جا ذخیره نمی‌شود');
  assert.ok(JSON.stringify(set.data).toLowerCase().includes('hashed'), 'پاسخِ API هم فقط هشِ کوتاه را نشان می‌دهد');

  const status = await data(env, '/api/access', { token: ADMIN });
  assert.equal(status.data.enabled, true, 'وضعیت: روشن');
  assert.equal(status.data.where, 'kv');

  assert.equal((await data(env, '/api/login', { method: 'POST', body: { password: PW } })).data.ok, true, 'ورود با همین رمز');

  const del = await data(env, '/api/access', { method: 'DELETE', token: ADMIN });
  assert.equal(del.data.enabled, false, 'خاموش شد');
  assert.equal([...kv._m.keys()].length, 0, 'هیچ کلیدی روی KV نمانده');
}

// ── ۴) دروازهٔ HTML: ورود، خروج، قفلِ ۴۲۹، و بی‌ربطیِ API با قفل ─────────
{
  const { env } = panelEnv();

  // هنوز قفل نگذاشته‌ایم → پنل باز است
  const open = await text(env, '/');
  assert.match(open.body, /panel \//, 'قفلِ خاموش → پنل بی‌وقفه');
  assert.equal((await text(env, '/api/status')).status, 200, '/api/status از بیرون باز است');

  const set = await data(env, '/api/access', { method: 'POST', token: ADMIN, body: { password: PW } });
  assert.equal(set.data.ok, true, 'قفل روشن شد');

  // سه مسیرِ پنل قفل می‌شوند، API‌ها نه
  for (const path of ['/', '/index.html', '/panel', '/panel/']) {
    const r = await text(env, path);
    assert.equal(r.status, 200, `${path} → فرمِ ورود`);
    assert.match(r.body, /data-view="login"/, `${path} صفحهٔ ورود است (علامتِ data-view)`);
    assert.match(r.body, /id="login-form"/, `${path} فرم دارد`);
    assert.match(r.body, /type="password"/, `${path} فیلدِ رمز دارد`);
    assert.match(r.body, /name="password"/, `${path} ورودیِ نام‌دار (پرکردنِ خودکار مرورگر)`);
    assert.match(r.body, /fetch\('\/api\/login'/, `${path} به /api/login می‌زند`);
    assert.equal(r.headers.get('x-robots-tag'), 'noindex', 'فرمِ ورود ایندکس نمی‌شود');
    assert.equal(r.headers.get('cache-control'), 'no-store', 'فرم کش نمی‌شود');
    assert.ok(!/panel \//.test(r.body), `${path} خودِ پنل نیست`);
  }
  for (const path of ['/api/status', '/api/export/status', '/api/usage', '/api/config', '/api/targets', '/api/tail']) {
    assert.equal((await text(env, path)).status, 200, `${path} بدون رمز باز است (کرون/اکشنز)`);
  }
  assert.equal((await text(env, '/api/export/pack', { method: 'POST' })).status, 401, 'نوشتن بدون توکن همچنان ۴۰۱');

  // رمزِ غلط: ۴۰۱ و نه پنل
  const bad = await text(env, '/api/login', { method: 'POST', body: { password: 'wrong-12345' } });
  assert.equal(bad.status, 401, 'رمزِ غلط ۴۰۱');
  assert.equal(JSON.parse(bad.body).attempts, 1, 'اولین تلاشِ ناموفق شمرده شد');
  assert.match(JSON.parse(bad.body).error, /رمز/, 'پیامِ فارک و مشخص');

  // رمزِ درست: کوکیِ HttpOnly → پنل باز
  const ok = await text(env, '/api/login', { method: 'POST', body: { password: PW } });
  assert.equal(ok.status, 200, 'ورود موفق');
  const cookieHeader = ok.headers.get('set-cookie');
  assert.match(cookieHeader, /^qs_panel=\d+\.[0-9a-f]{64};/, 'کوکی با نام و امضای درست');
  assert.match(cookieHeader, /HttpOnly/, 'HttpOnly');
  assert.match(cookieHeader, /SameSite=Lax/, 'SameSite=Lax');
  assert.match(cookieHeader, /Path=\//, 'برای همهٔ مسیرها');
  assert.match(cookieHeader, /Max-Age=2592000/, '۳۰ روزه');
  const cookie = cookieHeader.split(';')[0];
  const inPanel = await text(env, '/', { cookie });
  assert.match(inPanel.body, /panel \//, 'با کوکی، خودِ پنل سرو می‌شود');
  assert.ok(!/data-view="login"/.test(inPanel.body), 'دیگر فرم نیست');
  assert.match((await text(env, '/panel', { cookie })).body, /panel \/panel/, 'همهٔ مسیرها با یک نشست باز');

  // خروج → ۳۰۲ به خانه با کوکیِ بازنشسته
  const out = await text(env, '/?logout=1', { cookie });
  assert.equal(out.status, 302, 'خروج → ۳۰۲');
  assert.equal(out.headers.get('location'), '/', 'به ریشه');
  assert.match(out.headers.get('set-cookie'), /qs_panel=;.*Max-Age=0/, 'کوکی پاک می‌شود');
  const outPost = await text(env, '/api/logout', { method: 'POST' });
  assert.match(outPost.headers.get('set-cookie'), /qs_panel=;.*Max-Age=0/, '/api/logout هم همین');
  assert.match((await text(env, '/')).body, /data-view="login"/, 'بیِ کوکی دوباره فرم است');

  // محدودکننده: ۶ تلاشِ ناموفق در ۱۵ دقیقه (برای هر IP)
  for (let i = 0; i < 6; i++) {
    const r = await text(env, '/api/login', { method: 'POST', ip: '198.51.100.9', body: { password: 'wrong-12345' } });
    assert.equal(r.status, 401, `تلاشِ ${i + 1}م: ۴۰۱`);
    assert.match(r.headers.get('retry-after') || '', /^\d+$/, 'Retry-After هست');
    assert.equal(JSON.parse(r.body).attempts_left, 5 - i, 'شمارشِ معکوسِ تلاش‌های باقی‌مانده');
  }
  const limited = await text(env, '/api/login', { method: 'POST', ip: '198.51.100.9', body: { password: PW } });
  assert.equal(limited.status, 429, 'تلاشِ هفتم ۴۲۹ — حتی با رمزِ درست');
  const throttle = JSON.parse(limited.body);
  assert.equal(throttle.blocked, true, 'پاسخ هم blocked را می‌گوید');
  assert.equal(throttle.attempts, 6, 'تا لحظهٔ قفل ۶ تلاش ثبت شده بود');
  assert.equal(throttle.limit, 6, 'سقف');
  assert.ok(throttle.retry_after_s > 0 && throttle.retry_after_s <= 900, `countdown: ${throttle.retry_after_s}s`);
  assert.ok(Number(limited.headers.get('retry-after')) > 0, 'Retry-Afterِ ۴۲۹ هم عدد است');
  assert.match(throttle.error, /صبر/, 'پیامِ ۴۲۹ فارسی است');
  assert.match((await text(env, '/api/login', { method: 'POST', ip: '198.51.100.9', body: { password: 'wrong-12345' } })).headers.get('retry-after'), /^\d+$/, 'IPِ قفل‌شده همچنان شمارش می‌کند');
  assert.equal((await text(env, '/api/login', { method: 'POST', ip: '203.0.113.99', body: { password: PW } })).status, 200, 'IPِ دیگر آزاد است');
}

// ── ۴.۴) رکوردِ غیرقابل‌تأیید → ۵۰ با پیامِ قابل‌اجرا (نه «رمز غلط») ──────
{
  const kv = makeKV();
  const bogus = `pbkdf2${'$'}150000${'$'}${'ab'.repeat(32)}${'$'}${'cd'.repeat(32)}`;
  await kv.put(KV_KEY, bogus);
  const env = makeEnv({ ADMIN_TOKEN: ADMIN, ASSETS, PANEL_KV: kv });
  const r = await text(env, '/api/login', { method: 'POST', body: { password: PW } });
  assert.equal(r.status, 500, `خطایِ KDF باید ۵۰۰ باشد، نه ۴۰۱ (گرفتیم: ${r.status})`);
  assert.match(JSON.parse(r.body).error, /سقف/, 'پیام راه‌حل را می‌گوید');
  const failRow = await env.DB.prepare(`SELECT value FROM meta WHERE key='login_fail_203.0.113.7'`).first();
  assert.equal(failRow, null, 'خطایِ زیرساختی تلاشِ ناموفق شمرده نمی‌شود');
}

// ── ۴.۵) رقابتِ نوشتنِ رمز روی KV: ۴۰۹ و بدونِ شمردنِ تلاش ──────────────
{
  const kv = makeKV();
  await kv.put(KV_KEY, await hashPassword(PW));
  let blind = false; // شبیه‌سازیِ POPی که کلیدِ تازه را هنوز در کشِ «نیست» دارد
  let seen = 0;
  const env = makeEnv({
    ADMIN_TOKEN: ADMIN,
    ASSETS,
    PANEL_KV: {
      async get(k) {
        if (!blind) return await kv.get(k);
        seen++;
        return seen === 1 ? await kv.get(k) : null; // اولین خواندنِ هر درخواست ببیند، دومی نه
      },
      put: (k, v) => kv.put(k, v),
      delete: (k) => kv.delete(k),
    },
  });
  assert.equal((await data(env, '/api/access', { token: ADMIN })).data.enabled, true, 'قفل روشن است');
  blind = true;
  const r = await text(env, '/api/login', { method: 'POST', body: { password: PW } });
  assert.equal(r.status, 409, `رمزِ درست ولی رکوردِ ناپدید → ۴۰۹ (نه ۴۰۱): ${r.status}`);
  const body = JSON.parse(r.body);
  assert.match(body.error, /دیده نشد/, 'پیام می‌گوید چند لحظه دیگر');
  assert.equal(body.retry_after_s, 10);
  assert.equal(r.headers.get('retry-after'), '10', 'Retry-After هم هست');
  assert.equal(await env.DB.prepare(`SELECT value FROM meta WHERE key='login_fail_203.0.113.7'`).first(), null, 'تلاشِ ناموفق شمرده نمی‌شود');
  // و بعد از انتشارِ کامل، همان درخواست عادی کار می‌کند
  blind = false;
  assert.equal((await text(env, '/api/login', { method: 'POST', body: { password: PW } })).status, 200, 'پس از دیدنِ رکورد، ورود درست کار می‌کند');
}

// ── ۵) بدون KV هم کار می‌کند (ذخیره در D1) ──────────────────────────────
{
  const env = makeEnv({ ADMIN_TOKEN: ADMIN, ASSETS });
  const set = await data(env, '/api/access', { method: 'POST', token: ADMIN, body: { password: PW } });
  assert.equal(set.data.ok, true, 'رمز گذاشته شد');
  assert.equal(set.data.kv, false, 'روی KV نیست');
  assert.equal(set.data.where, 'd1', 'به meta دیتابیس افتاد');
  assert.equal(d1MirrorKey(PW_KEY), 'panel' + '_password', 'نامِ کلیدِ meta همان است که BUILD.md §۱۳ ادعا می‌کند');
  const meta = await env.DB.prepare(`SELECT value FROM meta WHERE key='panel_password'`).first();
  assert.ok(meta && String(meta.value).startsWith('pbkdf2$'), `ردیفِ meta: ${String(meta?.value).slice(0, 12)}…`);
  assert.match((await text(env, '/')).body, /data-view="login"/, 'دروازه با D1 هم کار می‌کند');
  const ok = await text(env, '/api/login', { method: 'POST', body: { password: PW } });
  assert.equal(ok.status, 200, 'ورود با ذخیرهٔ D1');
  assert.equal((await data(env, '/api/access', { token: ADMIN })).data.where, 'd1');
  assert.equal((await data(env, '/api/access', { method: 'DELETE', token: ADMIN })).data.enabled, false, 'پاکه شد');
  assert.match((await text(env, '/')).body, /panel \//, 'پنل دوباره باز شد');
}

// ── ۶) preflight: خودآزمایی، و تشخیصِ گیر‌کردنِ بسته ────────────────────
{
  const { env } = panelEnv();
  await seedPipeline(env);
  await setState(env, { last_tick_at: REAL - 90 * 60_000, phase: 'search', next_upload_at: 0 }, REAL);

  // بازهٔ بسته‌بندی از config بیاید
  const cadence = await data(env, '/api/export/preflight', { token: 'export-token' });
  assert.equal(cadence.res.status, 200, 'با توکنِ export می‌شود صدا زد');
  assert.equal(cadence.data.ok, false, 'کرونِ ۹۰ دقیقه‌ایِ خواب = fail → ok=false');
  assert.equal(cadence.data.verdict, 'fail', 'verdict از روی بدترین چراغ');
  assert.match(cadence.data.auto_next, /همین حالا/, 'next_upload_at=۰ → «همین حالا»');
  const cronCheck = cadence.data.checks.find((c) => c.id === 'cron.alive');
  assert.equal(cronCheck.status, 'fail', 'کرون ۹۰ دقیقه است → fail');
  assert.match(cronCheck.detail, /۱ ساعت/, `جزئیات: ${cronCheck.detail}`);
  assert.match(cadence.data.checks.find((c) => c.id === 'panel.gate').fix, /\/api\/access/, 'راه‌حلِ قفل خاموش گفته می‌شود');
  assert.equal(cadence.data.open_batch, null, 'بستهٔ باز نیست → null');
  assert.ok(cadence.data.fixes.some((f) => f.includes('/api/access')), 'بین اصلاح‌ها روشن‌کردنِ قفل هم هست');
  assert.ok(cadence.data.fixes.some((f) => f.includes('/api/scan/trigger')), 'و تیکِ دستیِ کرون');

  // بسته می‌چینیم و ۴۸ ساعت جلو می‌بریم → باید fail شود و «تو کاری نداری» بگوید
  const packed = await packBatch(env, { now: REAL, maxRows: 500 });
  assert.ok(packed.batch, 'بسته چیده شد');
  await env.DB.prepare(`UPDATE export_batches SET packed_at=?1 WHERE id=?2`).bind(REAL - 48 * 3600_000, packed.batch.id).run();
  await setState(env, { last_tick_at: REAL - 60_000, phase: 'harvest', next_upload_at: REAL + 3600_000 }, REAL);

  const stuck = await data(env, '/api/preflight', { token: 'export-token' });
  assert.equal(stuck.data.counts.fail, 1, 'فقط یک fail (گیر‌کردنِ بسته)');
  assert.equal(stuck.data.verdict, 'fail', 'verdict از روی fail');
  assert.equal(stuck.data.ok, false);
  const loop = stuck.data.checks.find((c) => c.id === 'upload.loop');
  assert.match(loop.detail, /۲ روز/, `سنِ بسته در detail: ${loop.detail}`);
  assert.match(loop.fix, new RegExp(`POST /api/export/fail.*batch_id.*${packed.batch.id}`, 's'), 'دستورِ بازگردانی در fix');
  assert.equal(stuck.data.needs_you, '', 'وقتی اصلاح لازم است، «کاری نداری» گفته نمی‌شود');
  assert.match(stuck.data.auto_next, /همین حالا/, 'اقدامِ خودکار معطوف به همین حالا می‌شود');

  const failFix = stuck.data.checks.find((c) => c.status === 'fail').fix;
  assert.ok(failFix.length > 10, 'برای هر fail یک اصلاحِ قابل‌اجرا هست');
  assert.ok(stuck.data.fixes.includes(failFix), 'fix در فهرستِ بالای پاسخ هم تکرار شده');
  assert.ok(stuck.data.fixes.length >= 1);

  // مسیرِ preflight نشانیِ کامل می‌گیرد
  const res = await text(env, '/api/export/preflight');
  assert.equal(res.status, 401, 'بدون توکن و بدون نشست → ۴۰۱');
  assert.match(res.body, /export|پنل/, 'پیام می‌گوید کدام کلید لازم است');

  // ورودِ پنل → همان دسترسی، بدون توکن (دکمهٔ «تست خودکار» بعد از قفل کار کند)
  const setPw = await data(env, '/api/access', { method: 'POST', token: ADMIN, body: { password: PW } });
  assert.equal(setPw.data.ok, true, 'قفل روشن شد');
  const logged = await data(env, '/api/login', { method: 'POST', body: { password: PW } });
  assert.equal(logged.data.ok, true, 'قفل روشن شد و وارد شدیم');
  const session = logged.res.headers.get('set-cookie').split(';')[0];
  assert.equal((await data(env, '/api/export/preflight', { cookie: session })).res.status, 200, 'با نشست، بدون توکن');
  assert.equal((await text(env, '/api/export/pack', { method: 'POST', cookie: session })).status, 401, 'نشست برای دستکارهای نوشتنی توکن می‌خواهد');
  assert.equal((await text(env, '/api/export/payload?batch=1', { cookie: session })).status, 401, 'و بارِ داده هم نه');
  // همه‌چیز سبز → کاربر هیچ کاری ندارد
  await env.DB.prepare(`UPDATE export_batches SET status='acked', uploaded_at=?1, acked_at=?1 WHERE id=?2`)
    .bind(REAL, packed.batch.id).run();
  const green = (await data(env, '/api/export/preflight', { token: 'export-token' })).data;
  assert.equal(green.verdict, 'ok', `verdict=${green.verdict} • ${JSON.stringify(green.checks.filter((c) => c.status !== 'ok').map((c) => [c.id, c.status, c.detail]))}`);
  assert.equal(green.ok, true);
  assert.equal(green.counts.fail, 0);
  assert.equal(green.counts.warn, 0, 'بدون هشدار هم باشد');
  assert.deepEqual(green.fixes, [], 'هیچ اصلاحی لازم نیست');
  assert.equal(green.needs_you, 'هیچ. کرون می‌کاود، بسته می‌چیند و Actions می‌فرستد.');
  assert.match(green.auto_next, /دقیقه|ساعت|همین حالا/, 'اقدامِ بعدیِ خودکار اعلام می‌شود');
  assert.equal(green.open_batch, null, 'بستهٔ acked دیگر «باز» شمرده نمی‌شود');
  assert.match(green.checks.find((c) => c.id === 'upload.loop').detail, /۱۲|رکورد|بایت/, 'آخرین بستهٔ تأییدشده گزارش می‌شود');

  // خاموش‌کردنِ قفل = دروازه برداشته می‌شود (برای روزِ که رمز را گم کرده‌ای)
  const clear = await data(env, '/api/access', { method: 'DELETE', token: ADMIN });
  assert.equal(clear.data.enabled, false, 'قفل خاموش شد');
  assert.match((await text(env, '/')).body, /panel \//, 'و پنل بدون فرم سرو شد');

  // preflight هیچ ردیفی جا نمی‌گذارد
  const metaRows = await env.DB.prepare(`SELECT key FROM meta`).all();
  assert.ok(!(metaRows.results || []).some((r) => String(r.key).startsWith('preflight:')), 'ردیفِآزمایی پاک می‌شود');
  assert.equal(dump(env, 'export_batches').length, 1, 'بسته‌ها دست‌نخورده‌اند');
}

// ── ۶.۵) چراغِ «آخرین خطا» وقتی بازیابی شد سبز می‌شود ──────────────────
{
  const { env } = panelEnv();
  await seedPipeline(env);
  const packed = await packBatch(env, { now: REAL, maxRows: 500 });
  const ACKED_AT = REAL - 2 * 3600_000; // ack دو ساعت پیش؛ سنِ بسته‌ها را حول همین می‌چرخانیم
  await env.DB.prepare(`UPDATE export_batches SET status='acked', uploaded_at=?1, acked_at=?1 WHERE id=?2`)
    .bind(ACKED_AT, packed.batch.id).run();
  const pf = async () => (await data(env, '/api/export/preflight', { token: 'export-token' })).data;

  assert.ok(!(await pf()).checks.some((c) => c.id === 'upload.last_failure'), 'خطایی نبود → چراغی هم نیست');

  const fail = (at) => env.DB.prepare(
    `INSERT INTO export_batches (id, status, records, docs_rows, chunks_rows, bytes, created_at, packed_at, note)
     VALUES (97, 'failed', 3, 3, 6, 1200, ?1, ?1, 'خطایِ گذرایِ شبکه')`
  ).bind(at).run();

  await fail(REAL - 72 * 3600_000); // قدیمی‌تر از بستهٔ موفق → باید «بازیابی شد» باشد
  const rec = (await pf()).checks.find((c) => c.id === 'upload.last_failure');
  assert.equal(rec.status, 'ok', `بستهٔ موفقِ بعدی خطا را پاک می‌کند (گرفتیم: ${rec.status} • ${rec.detail})`);
  assert.match(rec.detail, /بازیابی شد/, `توضیحِ بازیابی: ${rec.detail}`);
  assert.match(rec.detail, /#97/, 'شمارهٔ بستهٔ شکست‌خورده هم نوشته می‌شود');

  await env.DB.prepare(`UPDATE export_batches SET packed_at=?1, created_at=?1 WHERE id=97`).bind(REAL - 60_000).run(); // خطا یک‌ساعتِ پیش = تازه‌تر از ack
  const un = (await pf()).checks.find((c) => c.id === 'upload.last_failure');
  assert.equal(un.status, 'warn', `خطایِ تازه بی‌پاسخ می‌ماند → زرد (گرفتیم: ${un.status})`);
  assert.match(un.detail, /بستهٔ موفقی پس از آن نرفته/, `پیامِ زرد: ${un.detail}`);
  const g = await pf();
  assert.equal(g.counts.fail, 0, 'زرد هیچ‌وقت fail نمی‌سازد');
  assert.equal(g.verdict, 'warn', `verdict=${g.verdict}`);
  assert.equal(g.ok, true, 'ok یعنی «قرمزی نیست»');
}

// ── ۷) مسیرهای دادهٔ استاتیک نباید درگیر قفل شوند ───────────────────────
{
  const { env } = panelEnv();
  await data(env, '/api/access', { method: 'POST', token: ADMIN, body: { password: PW } });
  assert.match((await text(env, '/files/batch-1.json')).body, /panel \/files\/batch-1.json/, 'فایلِ خروجی پشتِ قفلِ پنل نیست');
  assert.equal((await text(env, '/favicon.ico')).status, 404, 'چیزی که نیست، همان ۴۰۴ می‌ماند');
}

console.log('access.test.js ✓ — قفلِ پنل، نشست، محدودکننده و preflight');
