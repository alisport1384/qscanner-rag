import assert from 'node:assert/strict';
import {
  FINDER_DIRECTORIES,
  NOT_SITES,
  canonicalUrlKey,
  classifyLink,
  isDirectoryHost,
  previewUrl,
  webAddressOf,
} from '../src/classify.js';

/* ── وب‌سایت: canonical کردن ── */
const site = classifyLink('https://WWW.Ahan.com/Price//MILGARD/');
assert.equal(site.key, 'site:ahan.com/price/milgard');
assert.equal(site.url, 'https://ahan.com/Price/MILGARD');
assert.equal(site.kind, 'site');
assert.equal(site.part, 0);
assert.equal(site.readable, true);
assert.equal(site.host, 'ahan.com');

/* پارامترهای ردیابی حذف، پارامترهای معنادار مرتب می‌مانند */
const q = classifyLink('https://a.ir/p?utm_source=x&b=2&a=1&fbclid=99');
assert.equal(q.url, 'https://a.ir/p?a=1&b=2');
assert.equal(classifyLink('https://a.ir/p?a=1&b=2').key, q.key, 'ترتیب پارامتر نباید کلید را عوض کند');
assert.ok(q.key.length < 240);

/* ── تلگرام ── */
assert.equal(classifyLink('https://t.me/iran_steel').key, 'telegram:iran_steel');
assert.equal(classifyLink('https://t.me/s/iran_steel').key, 'telegram:iran_steel', 'پیش‌نمایش /s/ همان کانال است');
assert.equal(classifyLink('https://t.me/@Iran_Steel').handle, 'Iran_Steel');
assert.equal(classifyLink('https://telegram.me/iran_steel').url, 'https://t.me/iran_steel');
assert.equal(classifyLink('https://t.me/joinchat/AAAAAE'), null, 'لینک دعوت منبع نیست');
assert.equal(classifyLink('https://t.me/share?url=x'), null, 'دکمهٔ اشتراک منبع نیست');
assert.equal(classifyLink('https://t.me/ab'), null, 'handle کوتاه‌تر از ۳ رد');
assert.equal(classifyLink('https://t.me/pricing_bot'), null, 'ربات منبع نیست');
assert.equal(classifyLink('https://t.me/12345'), null, 'عدد به‌تنهایی handle نیست');
assert.equal(classifyLink('https://t.me/chan/301').key, 'telegram:chan', 'شمارهٔ پیام به هویت کانال می‌رسد');
assert.equal(classifyLink('https://t.me/chan/abc')?.key ?? null, null);

/* ── بقیهٔ پلتفرم‌ها ── */
assert.equal(classifyLink('https://www.instagram.com/steel.price/').key, 'instagram:steel.price');
assert.equal(classifyLink('https://instagram.com/a/b/c'), null);
assert.equal(classifyLink('https://whatsapp.com/channel/0029VaAbCdEfGhIjKlMnOp12').readable, false);
assert.equal(classifyLink('https://whatsapp.com/channel/short'), null, 'شناسه کوتاه واتساپ رد');
assert.equal(classifyLink('https://eitaa.com/ahan_news').part, 2);
assert.equal(classifyLink('https://ble.ir/iron_channel').readable, true);
assert.equal(classifyLink('https://rubika.ir/steel').readable, true);
assert.equal(classifyLink('https://splus.ir/x_channel').readable, false, 'سورش پیش‌نمایش عمومی ندارد');
assert.equal(classifyLink('https://igap.net/chan').part, 2);
assert.equal(classifyLink('https://igap.net/ch'), null, 'handle دو‌حرفی رد می‌شود');
assert.equal(classifyLink('https://web.telegram.org/k/#@iran_steel'), null, 'کلاینت وب منبع ثبت نمی‌شود');

/* ── دامنه‌های ممنوع ── */
for (const bad of ['https://google.com/search?q=1', 'https://wikipedia.org/wiki/Steel', 'https://github.com/x/y',
  'https://huggingface.co/datasets/x', 'https://aparat.com/v/abc', 'https://mychannels.ir/c/iron',
  'https://zarebin.ir/search?q=x', 'https://enamad.ir/verify']) {
  assert.equal(classifyLink(bad), null, `${bad} نباید منبع حساب شود`);
}
for (const d of FINDER_DIRECTORIES) assert.ok(NOT_SITES.includes(d), `${d} باید در لیست ممنوع باشد`);
assert.equal(isDirectoryHost('www.canalha.ir'), true);
assert.equal(isDirectoryHost('canalha.ir.evil.com'), false);

/* ── فایل، IP، پورت، اعتبارنامه ── */
assert.equal(classifyLink('https://a.ir/catalog.pdf'), null, 'فایل منبع نیست');
assert.equal(classifyLink('https://a.ir/img/photo.JPG'), null);
assert.equal(classifyLink('http://192.168.1.5/x'), null, 'IP خام منبع نیست');
assert.equal(classifyLink('https://a.ir:8443/price'), null, 'پورت غیراستاندارد رد');
assert.equal(classifyLink('https://user:pass@a.ir/p'), null, 'اعتبارنامه در URL رد');
assert.equal(classifyLink('ftp://a.ir/p'), null);
assert.equal(classifyLink('not a url'), null);
assert.equal(classifyLink('https://a.ir/' + 'x'.repeat(400)), null, 'URL بیش از حد بلند');

/* ── deep-link پیام‌رسان‌ها ── */
assert.equal(webAddressOf('tg://resolve?domain=iran_steel'), 'https://t.me/iran_steel');
assert.equal(webAddressOf('et://resolve?domain=ahan_et'), 'https://eitaa.com/ahan_et');
assert.equal(webAddressOf('https://t.me/x'), null, 'فقط پروتکل deep-link');
assert.equal(webAddressOf('tg://resolve'), null);
assert.equal(classifyLink(webAddressOf('tg://resolve?domain=iran_steel')).key, 'telegram:iran_steel');

/* ── canonicalUrlKey برای ورودی‌های خراب هم چیزی می‌دهد ── */
assert.equal(canonicalUrlKey('https://WWW.a.ir/P/'), canonicalUrlKey('https://a.ir/P'));
assert.equal(canonicalUrlKey('تکست معمولی'), 'تکست معمولی'.toLowerCase());
assert.equal(canonicalUrlKey(''), '');

/* ── previewUrl: مسیر خواندن پیام‌رسان‌ها ── */
assert.equal(previewUrl('telegram', 'https://t.me/iran_steel'), 'https://t.me/s/iran_steel');
assert.equal(previewUrl('bale', 'https://ble.ir/chan'), 'https://ble.ir/s/chan');
assert.equal(previewUrl('site', 'https://ahan.com/p'), 'https://ahan.com/p', 'سایت دست‌نخورده می‌ماند');
assert.equal(previewUrl('instagram', 'https://www.instagram.com/x/'), 'https://www.instagram.com/x/');

console.log('✅ classify.test.js — canonicalize، ۳ فهرست، رد دعوت‌نامه/ربات/فایل/IP، deep-link، پیش‌نمایش');
