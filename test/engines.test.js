import assert from 'node:assert/strict';
import {
  ALL_PROVIDERS,
  DIRECTORY_PROVIDERS,
  SEARCH_PROVIDERS,
  activeProviders,
  answersQuestion,
  cooldownMsFor,
  decodeEntities,
  isChallengeOrBlocked,
  querySearchProvider,
  readSearchResults,
  saysNoResults,
  stripTags,
  unwrapResultLink,
} from '../src/engines.js';

/* ── ثبت موتورها: تنوع واقعی + بی‌نامنبود being ── */
assert.ok(SEARCH_PROVIDERS.length >= 14, `موتور: ${SEARCH_PROVIDERS.length}`);
const ids = SEARCH_PROVIDERS.map((p) => p.id);
for (const need of ['ddg-lite', 'ddg', 'bing', 'bing-html', 'yahoo', 'yahoo-ca', 'gerdoo', 'zarebin', 'mojeek', 'ecosia', 'marginalia', 'searx-be', 'privau', 'naver']) {
  assert.ok(ids.includes(need), `${need} باید در فهرست باشد`);
}
assert.equal(new Set(ids).size, ids.length, 'شناسه تکراری ممنوع');
assert.ok(DIRECTORY_PROVIDERS.length >= 6);
assert.ok(ALL_PROVIDERS.length === SEARCH_PROVIDERS.length + DIRECTORY_PROVIDERS.length);

/* tier 3 پشت پرچم است تا موتور آزمایش‌نشده بدهی تولید نسازد */
const off = SEARCH_PROVIDERS.filter((p) => p.tier === 3);
assert.ok(off.length >= 1 && off.every((p) => p.enabled === false), 'tier 3 باید پیش‌فرض خاموش باشد');
assert.ok(activeProviders(SEARCH_PROVIDERS).every((p) => p.enabled !== false));
assert.ok(activeProviders(SEARCH_PROVIDERS).length === SEARCH_PROVIDERS.length - off.length);
// موتورهای سنجیده‌شده باید فعال باشند (metager) و مثالِ نقضِ «۲۰۰ با صفر نتیجه» خاموش (startpage)
assert.equal(SEARCH_PROVIDERS.find((p) => p.id === 'metager')?.enabled, undefined, 'metager اندازه‌گیری شد → tier 2 و فعال');
assert.equal(SEARCH_PROVIDERS.find((p) => p.id === 'startpage')?.enabled, false, 'startpage = صفحهٔ رضایت با صفر نتیجه → خاموش');

for (const p of ALL_PROVIDERS) {
  const url = p.buildUrl('قیمت میلگرد امروز');
  assert.ok(/^https:\/\//.test(url), `${p.id} آدرس نامعتبر`);
  assert.ok(encodeURIComponent('قیمت میلگرد امروز').length > 0 && url !== p.buildUrl(''), `${p.id} باید پرسش را encode کند`);
  assert.ok(p.timeoutMs >= 5000 && p.timeoutMs <= 20000, `${p.id} مهلت غیرمنطقی`);
  if (p.group === 'directory') assert.equal(p.group, 'directory');
}

/* ── بازکردن لینک‌های ردیابی ── */
assert.equal(unwrapResultLink('https://duckduckgo.com/l/?uddg=https%3A%2F%2Fahan.com%2Fprice&rut=abc'), 'https://ahan.com/price');
const bingB64 = 'a1' + Buffer.from('https://emroozahan.com/price').toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
assert.equal(unwrapResultLink(`https://www.bing.com/ck/a?!&&p=x&u=${bingB64}&ntb=1`), 'https://emroozahan.com/price');
assert.equal(unwrapResultLink('https://uk.search.yahoo.com/search;_ylt=A1;_ylc=1/RU=https://t.me/iransteel/RK=2/rt=3'), 'https://t.me/iransteel');
assert.equal(unwrapResultLink('tg://resolve?domain=iransteel'), 'https://t.me/iransteel');
assert.equal(unwrapResultLink('et://resolve?domain=ahan_chan'), 'https://eitaa.com/ahan_chan');
assert.equal(unwrapResultLink('https://t.me/s/iransteel'), 'https://t.me/s/iransteel');
assert.equal(unwrapResultLink('not a url'), null);
assert.equal(unwrapResultLink('ftp://x.com/a'), null);
assert.equal(unwrapResultLink(''), null);
assert.equal(unwrapResultLink('//cdn.example.com/a.js'), 'https://cdn.example.com/a.js');

/* ── پارس SERP ── */
const ddgHtml = `
<html><body>
<div class="result"><a href="https://duckduckgo.com/l/?uddg=https%3A%2F%2Fahan.com%2Fprice%2Fmilgard&rut=1">
<h2>قیمت میلگرد امروز — آهن‌آنلاین</h2></a><div class="snippet">نرخ میلگرد A400 هر کیلو 25000 تومان به‌روز</div></div>
<div class="result"><a href="https://duckduckgo.com/l/?uddg=https%3A%2F%2Fwww.emroozahan.com%2Fprice%2Fbeam&rut=2">قیمت تیرآهن</a></div>
<div class="result"><a href="/l/?uddg=https%3A%2F%2Fgerdoo.me%2Fsearch">لینک داخلی موتور</a></div>
<a href="https://t.me/iran_steel_price">کانال تلگرام قیمت‌ها</a>
</body></html>`;
const r1 = readSearchResults(ddgHtml, 'ddg');
assert.ok(r1.length >= 3, `نتایج ddg: ${r1.length}`);
assert.ok(r1.some((r) => r.url === 'https://ahan.com/price/milgard'), 'udder unwrap');
assert.ok(r1[0].text.includes('25000'), 'اسنیپت هم بیاید');
assert.ok(!r1.some((r) => /duckduckgo|gerdoo/.test(r.url)), 'لینک موتورهای جستجو حذف شود');

const bingRss = `<?xml version="1.0"?><rss version="2.0"><channel><item>
<title>قیمت ورق گالوانیزه</title><link>https://ahanmelal.com/price/sheet</link>
<description>ورق 1.25 میلی‌متر تنی 33 میلیون تومان</description></item>
<item><title>نامرتبط</title><link>https://www.bing.com/something</link><description>x</description></item>
</channel></rss>`;
const r2 = readSearchResults(bingRss, 'bing');
assert.equal(r2.length, 1, 'آیتم داخلیِ بینگ رد می‌شود');
assert.equal(r2[0].url, 'https://ahanmelal.com/price/sheet');

const searxJson = JSON.stringify({
  query: 'q',
  results: [
    { title: 'قیمت لوله', url: 'https://pipeiran.com/prices', content: 'لوله مانیسمان اینچ 2 تنی 45 میلیون', engine: 'google' },
    { title: 'کانال', url: 'https://t.me/pipe_chan', content: 'عرضه روزانه' },
  ],
});
const r3 = readSearchResults(searxJson, 'searx-be');
assert.equal(r3.length, 2, `JSON پارس شد: ${r3.length}`);
assert.ok(r3[0].content === undefined && r3[0].text.includes('45 میلیون'));

const bingHtml = `<div class="b_algo"><h2><a href="https://foolad24.ir/news/12">شاخص فولاد</a></h2><p>کاهش یک درصدی قیمت در هفته اخیر</p></div>
<div class="b_algo"><h2><a href="https://example.com/blog">پست وبلاگ</a></h2></div>`;
assert.equal(readSearchResults(bingHtml, 'bing-html').length, 2);

const emptyHtml = '<html><body><div>نتیجه‌ای یافت نشد. لطفاً عبارت دیگری را بیازمایید</div></body></html>';
assert.equal(readSearchResults(emptyHtml, 'gerdoo').length, 0);
assert.equal(saysNoResults(emptyHtml), true);
assert.equal(saysNoResults('<html>no results found for "xyz"</html>'), true);
assert.equal(saysNoResults('<html>10 results</html>'), false);

/* ── تشخیص بلاک و ارتباط نتیجه ── */
assert.equal(isChallengeOrBlocked(429, ''), true);
assert.equal(isChallengeOrBlocked(403, ''), true);
assert.equal(isChallengeOrBlocked(202, ''), true);
assert.equal(isChallengeOrBlocked(200, '<div>please verify you are a human</div>'), true);
assert.equal(isChallengeOrBlocked(200, '<div>cf-chl-box</div><div class="cf-browser-verification"></div>'), true);
assert.equal(isChallengeOrBlocked(200, '<div>قیمت میلگرد</div>'), false);

assert.equal(answersQuestion('قیمت میلگرد آجدار', [{ url: 'https://x.ir/milgard-ahjdar', text: 'جدول قیمت میلگرد آجدار روزانه' }]), true);
assert.equal(answersQuestion('قیمت میلگرد آجدار', [{ url: 'https://x.ir/flights', text: 'بلیط هواپیما' }]), false);
// محدودیت آگاهانه (همان رفتار نسخهٔ ۲): اسلاگ لاتین به‌تنهایی شاهد نیست، متن فارشی لازم است
assert.equal(answersQuestion('قیمت میلگرد آجدار', [{ url: 'https://x.ir/milgard-ahjdar', text: 'نرخ امروز' }]), false);
assert.equal(answersQuestion('q', []), false);
assert.equal(answersQuestion('', [{ url: 'https://a.ir', text: 't' }]), true);

/* ── تنبیه پله‌ای: tier بالاتر ⇒ استراحت طولانی‌تر ── */
const t1 = cooldownMsFor({ tier: 1 }, 'rate_limit_429');
const t2 = cooldownMsFor({ tier: 2 }, 'rate_limit_429');
assert.ok(t2 > t1, `tier 2 باید بیشتر استراحت کند: ${t2} > ${t1}`);
assert.equal(t1, 30 * 60_000);
assert.ok(cooldownMsFor({ tier: 1 }, 'empty') > cooldownMsFor({ tier: 1 }, 'network'));

/* ── querySearchProvider: مسیرهای بلاک/خطا/fallback ── */
const provider = { id: 'zarebin', title: 'Z', timeoutMs: 1000, siteOperator: true, buildUrl: (q) => `https://zarebin.ir/api?q=${q}`, fallbackUrl: (q) => `https://zarebin.ir/html?q=${q}` };
{
  const fetchFn = async (url) => ({ ok: false, status: 403, url, text: async () => '<div>captcha</div>' });
  const out = await querySearchProvider(provider, 'q', fetchFn);
  assert.equal(out.status, 'blocked');
  assert.match(out.reason, /blocked/);
}
{
  let n = 0;
  const fetchFn = async (url) => {
    n++;
    if (url.includes('/api')) return { ok: false, status: 500, url, text: async () => 'err' };
    return { ok: true, status: 200, url, text: async () => '<a href="https://ahan.com/p">قیمت میلگرد</a>' };
  };
  const out = await querySearchProvider(provider, 'میلگرد', fetchFn);
  assert.equal(out.status, 'ok', 'fallback HTML باید نتیجه بدهد');
  assert.equal(out.results.length, 1);
  assert.equal(n, 2);
}
{
  const fetchFn = async () => { throw Object.assign(new Error('aborted'), { name: 'AbortError' }); };
  const out = await querySearchProvider(provider, 'q', fetchFn);
  assert.equal(out.status, 'network');
  assert.equal(out.reason, 'timeout');
}
{
  const out = await querySearchProvider({ id: 'gerdoo', siteOperator: false, buildUrl: (q) => `https://gerdoo.me/s?q=${q}`, timeoutMs: 900 }, 'ورق site:ahan.com', async () => ({ ok: true, status: 200, text: async () => '' }));
  assert.equal(out.status, 'skipped', 'موتور بدون پشتیبانی site: باید رد شود');
}

/* ── helpers ── */
assert.equal(decodeEntities('a &amp; b &#1575; &#x627;'), 'a & b ا ا');
assert.equal(stripTags('<b>قیمت</b> &nbsp;میلگرد'), 'قیمت میلگرد');

/* ── probeEngines: گزارش وضعیت موتورها (یادداشت باید از Set خوانده شود، نه .length) ── */
{
  const { makeEnv } = await import('./_d1.js');
  const { probeEngines } = await import('../src/finder.js');
  const env = makeEnv({ ADMIN_TOKEN: '' });
  const serp = '<html><body>' +
    '<div class="result"><h2><a href="https://ahan.example/price">قیمت میلگرد</a></h2><p>جدول قیمت</p></div>' +
    '<div class="result"><h2><a href="https://steel.example/a">ورق</a></h2><p>ورق</p></div>' +
    '<div class="result"><h2><a href="https://ahan.example/b">تیرآهن</a></h2><p>تیرآهن</p></div>' +
    '</body></html>';
  const fetchFn = async (url) => ({ ok: true, status: 200, url: String(url), text: async () => serp, headers: new Headers() });
  const res = await probeEngines(env, { now: 1_700_000_000_000, fetchFn, query: 'قیمت میلگرد', only: 'ddg' });
  const row = (res.engines || res.results || [])[0];
  assert.ok(row, 'یک موتور آزمایش شد');
  assert.equal(row.status, 'ok', `وضعیت: ${row.status} / ${row.note}`);
  assert.equal(row.results, 3, 'سه نتیجهٔ SERP شمرده شد');
  assert.equal(row.hosts, 2, 'دو میزبان یکتا (Set، نه شمار تکراری)');
  assert.ok(!/برداشت صفر/.test(row.note), `یادداشت نباید «صفر» بگوید وقتی نتیجه هست: ${row.note}`);
  assert.match(row.note, /ahan\.example/, 'نمونهٔ میزبان‌ها در یادداشت می‌آید');

  // بدنهٔ بی‌نتیجه ⇒ همان یادداشتِ «صفر» باید بیاید (نه خطا)
  const empty = await probeEngines(env, {
    now: 1_700_000_000_000,
    query: 'قیمت میلگرد',
    only: 'ddg',
    fetchFn: async () => ({ ok: true, status: 200, url: 'x', text: async () => '<html><body>no results</body></html>', headers: new Headers() }),
  });
  const e2 = (empty.engines || empty.results || [])[0];
  assert.equal(e2.results, 0);
  assert.match(e2.note, /برداشت صفر|هیچ نتیجه/);
}


/* ── میزبانِ خودِ موتور نباید «نتیجه» حساب شود (سنجهٔ ساختاری، نه فهرستِ دستی) ── */
{
  const html = [
    '<a href="https://about.qwant.com/privacy">دربارهٔ ما</a>',
    '<a href="https://account.brave.com/signin">ورود</a>',
    '<a href="https://gitlab.metager.de/issues">باگ</a>',
    '<a href="https://mychannels.ir/c/ahan">فهرست</a>',
    '<a href="https://www.tgju.org/price/iron">قیمت میلگرد</a>',
    '<a href="https://ahanonline.com/news/1">لیست قیمت ورق</a>',
  ].join('\n');
  for (const id of ['qwant', 'brave', 'metager', 'dir:mychannels.ir']) {
    const got = readSearchResults(html, id).map((r) => new URL(r.url).hostname);
    assert.ok(!got.some((h) => /qwant|brave|metager|mychannels/.test(h)), `${id}: لینکِ داخلیِ خودش را نتیجه گرفت → ${got}`);
    assert.equal(got.length, 2, `${id}: فقط دو نتیجهٔ بیرونی`);
    assert.deepEqual(got, ['www.tgju.org', 'ahanonline.com'], `${id}: ترتیبِ نتیجه‌ها`);
  }
  // و سنجهٔ ساختاری: میزبانِ هر موتورِ ثبت‌شده در فهرستِ حذف است (افزودنِ موتور ≠ فراموشیِ فیلتر)
  for (const p of ALL_PROVIDERS) {
    const probe = `https://probe.example/q`;
    let host = p.host;
    try {
      host = host || new URL(p.buildUrl(probe)).hostname.replace(/^www\./, '');
    } catch {
      /* builderِ متحرک */
    }
    if (!host) continue;
    const page = `<a href="https://${host}/x">nav</a><a href="https://real-site.ir/p">r</a>`;
    const got = readSearchResults(page, p.id).map((r) => new URL(r.url).hostname);
    assert.deepEqual(got, ['real-site.ir'], `${p.id}: میزبانِ خودش (${host}) از نتایج حذف نشد`);
  }
  console.log('  حذفِ میزبانِ خودکار از روی فهرستِ موتورها ✓');
}

console.log('✅ engines.test.js — ثبت موتورها، unwrap، پارس SERP (HTML/RSS/JSON)، تشخیص بلاک، fallback، گزارش پروبه');
