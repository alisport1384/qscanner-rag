import assert from 'node:assert/strict';
import {
  CATEGORIES,
  classifyDoc,
  docKeyOf,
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

console.log('✅ clean.test.js — scrub، boilerplate، طبقه‌بندی، کیفیت، شبه‌تکراری، کلید ردیف');
