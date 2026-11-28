import assert from 'node:assert/strict';
import {
  CATEGORIES,
  classifyDoc,
  docKeyOf,
  isCodeLine,
  stripMarkup,
  isNearDuplicate,
  prepareText,
  qualityScore,
  scrub,
  sigSimilarity,
  signature,
} from '../src/clean.js';

/* ── scrub: هیچ کلید/توکن/ایمیل/شماره‌ای وارد دیتاست نشود (§۱۲ گزارش) ── */
const dirty =
  'تماس: 09121234567 و info@ahan.com\n' +
  'Bearer sk-abcdef0123456789\nhf_AaBbCcDdEeFfGgHhIiJjKkLlMmNnOo\n' +
  'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NSJ9.abcDEF_123456789\n' +
  'شماره کارت 6037991100000000 و سرور 10.20.30.40';
const s = scrub(dirty);
assert.ok(!s.text.includes('info@ahan.com'), 'ایمیل حذف شود');
assert.ok(!s.text.includes('09121234567'), 'موبایل حذف شود');
assert.ok(!s.text.includes('hf_AaBb'), 'توکن Hugging Face نشت نکند');
assert.ok(!/eyJ[A-Za-z0-9_-]{8,}\./.test(s.text), 'JWT نشت نکند');
assert.ok(!s.text.includes('10.20.30.40'), 'IP داخلی نشت نکند');
assert.ok(!s.text.includes('6037991100000000'), 'شماره کارت حذف شود');
assert.ok(s.text.includes('[REDACTED]'), 'جای‌نگهدارگذار دیده شود');
assert.equal(s.removedAny, true);
assert.ok(s.removed.email >= 1 && s.removed.phone >= 1 && s.removed.card >= 1 && s.removed.ip >= 1);
assert.equal(scrub(dirty, { keepContact: true }).text.includes('09121234567'), true, 'با keepContact تماس می‌ماند');
assert.equal(scrub('متن تمیز بدون داده حساس').removedAny, false);

/* ── boilerplate + کرانهٔ حجم ── */
const prep = prepareText('بالای صفحه\nورق گالوانیزه 0.5 میلی‌متر تنی ۳۴ میلیون تومان است.\nکلیه حقوق محفوظ است', { maxChars: 500 });
assert.ok(!prep.text.includes('کلیه حقوق محفوظ است'), 'فوتر حذف شود');
assert.ok(!prep.text.includes('بالای صفحه'), 'ناوبری حذف شود');
assert.ok(prep.droppedLines >= 1);
assert.ok(prep.text.includes('ورق گالوانیزه'), 'محتوای اصلی بماند');
const long = prepareText('خط.\n'.repeat(2000), { maxChars: 300 });
assert.ok(long.truncated && long.text.length <= 300, 'سقف کاراکتر رعایت شود');

/* ── طبقه‌بندی ── */
assert.equal(classifyDoc('جدول قیمت میلگرد امروز — A400 هر کیلو 25000 تومان', {}).category, 'price_list');
assert.equal(classifyDoc('استاندارد ASTM A615 مقاومت تسلیم 4000 کیلوگرم بر سانتی‌متر', {}).category, 'standards');
assert.equal(classifyDoc('مناقصه عمومی شماره ۱۴۰۴/۲۲۱ — استعلام بها', {}).category, 'tender');
assert.equal(classifyDoc('گزارش هفتگی بازار فولاد چین و شاخص LME', {}).category, 'market_report');
assert.equal(classifyDoc('حمل بار به بندرعباس با کرایه تنی و FOB', {}).category, 'logistics');
assert.equal(classifyDoc('ورق چیست؟ سوال دارم، یکی پاسخ بدهد', {}).category, 'forum_qa');
const off = classifyDoc('قیمت بلیط هواپیما تهران شیراز', {});
assert.equal(off.industrial, false, 'کالای غیرصنعتی نباید وارد دیتاست شود');
assert.equal(classifyDoc('ورق گالوانیزه', {}).subcategory, 'sheet', 'زیردسته از واژگان محصول');
assert.equal(classifyDoc('rebar price today per ton', {}).lang, 'en');
assert.equal(classifyDoc('قیمت میلگرد امروز', {}).lang, 'fa');
for (const c of CATEGORIES) assert.ok(typeof c === 'string' && c.length > 2);

/* جدول قیمت بدون واژهٔ صریح → price_list (fallback) */
assert.equal(classifyDoc('میلگرد و ورق و تیرآهن', { hasTable: true }).category, 'price_list');

/* ── کیفیت ── */
const cls = classifyDoc('قیمت ورق 3 میل سیاه تنی ۳۳۵۰۰۰۰۰ تومان — نمایندگی فروش', {});
const good = qualityScore({
  text: 'قیمت ورق 3 میل سیاه تنی ۳۳۵۰۰۰۰۰ تومان. نمایندگی فروش با تماس بگیرید. جدول قیمت دارد. '.repeat(6),
  classification: cls,
  hasTable: true,
  title: 'قیمت ورق',
  url: 'https://a.ir/p',
});
const junk = qualityScore({ text: 'این سایت در حال ساخت است', classification: cls, hasTable: false, title: '', url: 'https://x.ir' });
const err = qualityScore({ text: 'خطای 404 صفحه پیدا نشد', classification: cls, hasTable: false, title: '404 Not Found', url: 'https://x.ir/404' });
assert.ok(good.score > junk.score, `کیفیت معنادار بالاتر: ${good.score} > ${junk.score}`);
assert.equal(err.score, 0, 'صفحهٔ خطا صفر شود');
assert.ok(junk.score < 0.34, 'متن بی‌فایده زیر آستانه');
assert.equal(qualityScore({ text: '', classification: { industrial: false, evidence: { score: 0 } } }).score, 0);
assert.ok(good.parts.every((p) => p.v >= 0 && p.v <= 1) && good.parts.length === 5, 'اجزای کیفیت گزارش شوند');

/* ── شبه‌تکراری با MinHash هشت‌تایی ── */
const docA =
  'قیمت میلگرد A400 سایز 16 تنی 25 میلیون تومان است. ارسال به سراسر کشور.\n' +
  'ورق سیاه 3 میلی‌متر تنی 33 میلیون.\nتیرآهن 14 اهراز شاخه‌ای 1.9 میلیون.\nپروفیل قوطی 40×40 تنی 29 میلیون.';
const same = docA.replace('تومان است', 'تومان می‌باشد');
const different =
  'ماشین‌آلات راهسازی: بیل مکانیکی کوماتسو مدل 2018 با قیمت روز و گارانتی شرکتی.\n' +
  'قطعات یدکی هیدرولیک و پمپ غلتکی.\nمشاوره فنی رایگان برای پیمانکاران.';
const sigA = signature(docA);
assert.equal(sigA.split('.').length, 8, 'امضا ۸ perm');
const simSame = sigSimilarity(sigA, signature(same));
const simDiff = sigSimilarity(sigA, signature(different));
assert.ok(simSame >= 0.6, `شبه‌تکراری بالا بخورد: ${simSame}`);
assert.ok(simDiff < 0.4, `متن نامرتبط پایین بخورد: ${simDiff}`);
assert.equal(sigSimilarity(signature(docA), sigA), 1);
assert.equal(isNearDuplicate(sigA, signature(same), 0.6), true);
assert.equal(isNearDuplicate(sigA, signature(different), 0.6), false);
assert.equal(signature(''), '');
assert.equal(sigSimilarity('', sigA), 0);
assert.equal(signature('فقط سه حرف'), '', 'جملات خیلی کوتاه امضا نمی‌سازند');

/* ── کلید روزانهٔ ردیف (dedup هویت+روز، مثل نسخهٔ ۲) ── */
const k1 = docKeyOf('site:ahan.com/price', 'https://ahan.com/price/', '2026-11-27');
const k2 = docKeyOf('site:ahan.com/price', 'https://www.ahan.com/price', '2026-11-27');
assert.equal(k1, k2, 'اسلش انتهایی/www نباید کلید را عوض کند');
assert.notEqual(k1, docKeyOf('site:ahan.com/price', 'https://ahan.com/price', '2026-11-28'));

/* ── ۷) باقی‌ماندهٔ مارک‌آپ و خط کد (یافتهٔ واقعی از ahanmelal/emroozahan) ── */
{
  const dirty = [
    'قیمت میلگرد امروز 25,400 تومان است.',
    '<img referrerpolicy=origin id=jxlzfukzoeukfukz style=cursor:pointer onclick="window.open(&quot;https://logo.samandehi.ir/Verify.aspx?id=123&quot;)" border=0 height=32 width=109 alt="Samandehi">',
    '<div class="elementor-element elementor-element-7a7574de elementor-hidden-mobile e-flex e-con-boxed e-con e-parent" data-id="7a7574de" data-element_type="widget" data-widget_type="text-editor.default">',
    'flex: 1 1 auto; display: flex; justify-content: space-between;',
    '.menu-item > a { color: #333333; }',
    'قیمت تیرآهن 14 اهراز هر کیلوگرم 28 هزار تومان — تماس جهت خرید: 021-88776655',
  ].join('\n');
  const out = prepareText(dirty);
  assert.ok(!/elementor|data-id|referrerpolicy|window\.open/.test(out.text), 'هیچ تگ/اسکریپتی در متن نمی‌ماند');
  assert.ok(!/flex:|justify-content|#333333/.test(out.text), 'خط CSS دور ریخته می‌شود');
  assert.ok(out.text.includes('25,400'), 'خط فارسیِ قیمت حفظ شد');
  assert.ok(out.text.includes('28 هزار تومان'), 'خط دومِ فارسی هم حفظ شد');
  // دو خطِ خالیِ حاصل از حذف تگ را collapseSpaces می‌بلعد؛ dropBoilerplate هم
  // دو خط CSS را می‌شمارد ⇒ guarantee اصلی «محتوای خروجی» است نه شمار خط.
  assert.ok(out.droppedLines >= 2, `خط‌های نویز شمرده شدند: ${out.droppedLines}`);
  assert.ok(out.text.split('\n').every((l) => !/[<>{}]/.test(l) && !/;\s*$/.test(l)), 'هیچ خطِ خروجی بوِ تگ یا CSS ندارد');
  assert.ok(isCodeLine('a { color: red; }') && !isCodeLine('قیمت: 25000'), 'تشخیص خط کد به فارسی دست نمی‌زند');
  assert.ok(!/samandehi/.test(stripMarkup(dirty)), 'stripMarkup تنها هم کافی است');
  // برچسبِ *بلند* (کلاس‌های elementor >۱۰۰۰ کاراکتر) و اسلشِ فرار‌شده
  const longTag = '<div class="' + 'elementor-element '.repeat(80) + '" data-settings="{&quot;x&quot;:1}">';
  const escapedClose = '<' + String.fromCharCode(92) + '/div>'; // <\/div>
  const jsonNoise = String.raw`\u0642\u0648 "_id":"545175a","item_dropdown_content":"yes"`;
  const esc = prepareText(['قیمت میلگرد 25 هزار', longTag, escapedClose, jsonNoise, 'پایان متن'].join('\n'));
  assert.ok(!/elementor|_id|u0642/.test(esc.text), 'تگ بلند و گریزهای JSON هم پاک می‌شوند');
  assert.ok(!esc.text.includes('div>'), 'برچسبِ بَستِ فرار‌شده هم می‌رود');
  assert.ok(esc.text.includes('قیمت میلگرد') && esc.text.includes('پایان متن'), 'متن فارسیِ پیرامون دست‌نخورده است');
  assert.ok(prepareText('ضخامت ورق < 2 میلی‌متر است').text.includes('< 2'), '«کوچک‌تر از» در متن واقعی بلعیده نمی‌شود');
  // خطِ لاتینِ مفید (مثل نرخ LME) نباید به‌بهانهٔ «کد» برود
  assert.ok(prepareText('LME copper 8,900 per tonne').text.includes('LME'), 'خط لاتینِ بی‌ساختار کد حساب نمی‌شود');
}

/* ── ۸) خط‌های تکراری درونِ یک سند (نویزِ کانال/منو؛ یافتهٔ دادهٔ واقعی) ── */
{
  const noisy = [
    ...Array(4).fill('فولاد24 ، اولین و بزرگترین پل ارتباطی آهن و فولاد'),
    'میلگرد A400 سایز 16 — 25,400 تومان',
    'میلگرد A400 سایز 18 — 24,900 تومان',
    ...Array(3).fill('فولاد24 ، اولین و بزرگترین پل ارتباطی آهن و فولاد'),
    'تماس', 'تماس', 'تماس',
  ].join('\n');
  const out = prepareText(noisy);
  const lines = out.text.split('\n');
  assert.equal(lines.filter((l) => l.includes('پل ارتباطی')).length, 1, 'هدرِ تکراری یک بار می‌ماند');
  assert.equal(lines.filter((l) => l.includes('سایز 16')).length, 1, 'سطر جدولِ یکتا دست‌نخورده است');
  assert.ok(lines.some((l) => l.includes('سایز 18')), 'سطر جدولِ دیگر هم مانده');
  assert.ok(out.droppedLines >= 6, `تکرارها شمرده و حذف شدند: ${out.droppedLines}`);
  // نرمال‌سازی پیش از مقایسه: همان خط با نیم‌فاصله/املایِ متفاوت هم باید شناسایی شود
  const variants = ['قیمت آهن‌آلات امروز', 'قیمت آهن آلات امروز', 'قیمت آهن‌آلات امروز'].join('\n');
  assert.equal(prepareText(variants).text.split('\n').length, 1, 'تغییرات املاییِ بی‌معنا تکرار حساب می‌شود');
}

/* ── ۹) خط‌های فقط-تماس (فوترِ پرتکرار) — و نگهبان‌های عددی ── */
{
  const footered = [
    ...Array.from({ length: 6 }, (_, i) => '0912' + String(3456700 + i)),
    '[REDACTED_PHONE]',
    '۰۲۱-۸۸۷۷۶۶۵۵',
    '+98 21 8844 8056',
    'میلگرد A400 سایز 16 — 25,400 تومان',
    'قیمت تیرآهن 14 ذوب‌آهن ۴٬۸۵۰٬۰۰۰ ریال',
    '2026-11-27',
    '۱۴۰۴/۰۹/۰۶',
    'LME copper 8,900',
    'کد کالا: 123456789',
  ].join('\n');
  const out = prepareText(footered);
  const lines = out.text.split('\n');
  assert.deepEqual(lines, [
    'میلگرد A400 سایز 16 — 25,400 تومان',
    'قیمت تیرآهن 14 ذوب‌آهن ۴٬۸۵۰٬۰۰۰ ریال',
    '2026-11-27',
    '۱۴۰۴/۰۹/۰۶',
    'LME copper 8,900',
    'کد کالا: 123456789',
  ], 'فقط خطوط تماس حذف و همهٔ خطوطِ معنادار (قیمت/تاریخ/کد) ماندند');
  assert.ok(out.droppedLines >= 9, `حذف‌ها شمرده شدند: ${out.droppedLines}`);
}

// ─── نشتی‌هایِ گرفته‌شده در ممیزیِ hf-staging (دورهٔ «بازدید کیفی») ───
{
  const t = stripMarkup('خانه &raquo; قیمت ورق &ndash; ۲۲٬۵۰۰ &nbsp; تومان &#8204; &xyzzy;');
  assert.ok(t.includes('»') && t.includes('–'), 'موجودیت‌های نام‌دارِ HTML ترجمه می‌شوند');
  assert.ok(t.includes('\u200c'), 'نیم‌فاصلهٔ عددی (&#8204;) به شکل درستِ زندهٔ خودش برمی‌گردد، نه فضای دورریختنی');
  assert.ok(!/&(?:raquo|ndash|nbsp|\d+|xyzzy);/.test(t), 'هیچ entity خامی در متن نمی‌ماند');
  assert.match(t, /۲۲٬۵۰۰/, 'ارقام فارسی و جداکنندهٔ هزارگان دست‌نخورده‌اند');
  const dbl = stripMarkup('&lt;script&gt;alert(1)&lt;/script&gt;');
  assert.ok(!/</.test(dbl), 'فرارِ دوبلِ entity تگِ نو نمی‌سازد');
  // واژهٔ alert(1) به‌عنوان متنِ معمولی می‌ماند (رفتارِ از قبلِ مقصود: تگ می‌رود، متن می‌ماند)
  assert.ok(!/<script/i.test(dbl), 'پوششِ اجرایی برنمی‌گردد');
  const keep = stripMarkup('ورق A&amp;B با کیفیت');
  assert.match(keep, /A&B/, '«A&B» که موجودیتِ معتبر است به فضایش تبدیل نمی‌شود…');
}
{
  const hit = scrub('استعلام: 0912 003 1521 یا ۰۹۱۲-۲۳۴-۵۶۷۸ و +98 912 345 67 89');
  assert.equal((hit.text.match(/REDACTED_PHONE/g) || []).length, 3, 'شماره‌های دسته‌بندی‌شده (لاتین و فارسی) سرخ می‌شوند');
  const neg = scrub('سایزهای 6 22 25 31 32 40 50 برای سال 1399 1400 — کد 9112-3344 و 22٬500 تومان');
  assert.equal(neg.removed.phone, 0, 'مثالِ نقضِ بیش‌برداشت: ردیفِ سایز/سال/کد هرگز شماره نیست');
  const ll = scrub('تلفن کارخانه: 021 2239 7540 — فکس 021-22397541');
  assert.equal((ll.text.match(/REDACTED_PHONE/g) || []).length, 2, 'ثابتِ جداکننده‌دار هم گرفته شد');
}

console.log('✅ clean.test.js — scrub، boilerplate، طبقه‌بندی، کیفیت، شبه‌تکراری، کلید ردیف، entity، شمارهٔ جداکننده‌دار');
