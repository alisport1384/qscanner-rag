/**
 * واژگان بازار صنعتی — تشخیص شواهد، شهر، تماس، و ابزارهای متنی سبک.
 * جایگزین `banks.js` نسخهٔ ۲ است، با دایرهٔ گسترده‌تر (کل فلزات و کالای صنعتی).
 */

import { normalizeText, normRe, tokenize } from './util.js';

export { normalizeText };

/** پرسش‌هایی که عملگر site: دارند فقط به موتورهای سازگار داده می‌شوند. */
export function usesSiteOperator(query) {
  return /\bsite:/i.test(String(query || ''));
}

export function queryTokens(query) {
  return tokenize(query).filter((t) => !['قیمت', 'امروز', 'the', 'and', 'for', 'with'].includes(t) || t === 'قیمت');
}

/* ─────────────── تشخیص کالا و شواهد معاملاتی ─────────────── */

/**
 * واژگان کالا و معامله. همه از طریق normRe می‌سازند تا با متن نرمال‌شده
 * (آ→ا، ی یکسان، ZWNJ حذف) بخوانند.
 */
/**
 * مرز واژه برای واژگان کالا. بدون آن، «مس» داخل «مسافران» و «سرب» داخل
 * «سربار» می‌خواند و سند.travel را «شمش مس» طبقه‌بندی می‌کرد (باگ واقعیِ
 * گرفته‌شده در آزمون یکپارچه). فارسی به‌دلیل کلافگیِ پسوند/نقش به lookbehind
 * نیاز دارد و V8 آن را پشتیبانی می‌کند.
 */
const LEFT = String.raw`(?<=^|[\s،.؛:!?()"“”\u200c/\-])`;
const RIGHT = String.raw`(?=$|[\s،.؛:!?()"'‌\-/ِـ])`;

export function buildTermRe(src, flags = 'i') {
  const alts = String(src)
    .split('|')
    .map((a) => a.trim())
    .filter(Boolean)
    .map((a) => a.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  return new RegExp(alts.map((a) => `${LEFT}(?:${a})${RIGHT}`).join('|'), flags);
}

/** واژگان چندکلمه‌ای/طویل: مرز سمت چپ کافی است (مثلاً «آهن آلات»). */
export function buildPhraseRe(src, flags = 'i') {
  const alts = String(src)
    .split('|')
    .map((a) => a.trim())
    .filter(Boolean)
    .map((a) => a.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  return new RegExp(alts.join('|'), flags);
}

export const PRODUCT_RE = buildTermRe(
  normalizeText(
    'میلگرد|آجدار|شمش|بلت|بیلت|اسلب|ورق|گالوانیزه|آنیل|روغنی|سیاه|تیرآهن|اهراز|نبشی|بالانس|پروفیل|قوطی|لوله|مانیسمان|اتصال|فلنج|زایپ|سیمان|آهن ?آلات|آهن ?فروش|فولاد|استنلس|استیل|ضد ?زنگ|مس|برنج|الومینیوم|آلومینیوم|برونز|روی|سرب|نیکل|تیتنیم|تیتانیوم|تنگستن|مولیبدن|کبالت|اسفنج|قراضه|ضایعات|ناودانی|ابری|machine|cnc|تجهیزات'
  )
);

const WHOLESALE_RE = normRe('آهن‌?آلات|آهن‌?فروش|بنگاه|پخش عمده|توزیع|نمایندگی|کارخانه|مجموعه|بازار|بورس|انبار|بنادر|شرکت', 'i');

const TRADE_RE = normRe(
  'قیمت|نرخ|بهای|فروش|فروشنده|خرید|خریدار|عرضه|عمده|تن|کیلو|کارتن|پالت|متر|فبریک|بندل|شیت|مناقصه|مزایده|پیش.?فاکتور|اینویس|فاکتور|حقوقی|تماس|ویرمانت|ارسال|بارگیری|تحویل',
  'i'
);

/** ⚠️ \b اطراف واژهٔ فارسی هیچ‌وقت کار نمی‌کند (\w در JS فقط ASCII است) — پس مرزها دستی‌اند. */
const UNIT_RE = buildTermRe(
  normalizeText('توم|تومان|ریال|دلار|یوان|یؤوان|yuan|usd|euro|kg|کیلوگرم|کیلو|تن|برگ|بسته|بندل|رول|متر|سانتی|میلی|اینچ|عرض|ضخامت|شاخه|فبریک|باندل')
);

/** نسخهٔ گلوبال برای matchAll؛ .test() روی PRODUCT_RE اصلی بی‌حالت می‌ماند. */
const PRODUCT_RE_ALL = new RegExp(PRODUCT_RE.source, 'gi');

export function productCategory(text) {
  const norm = normalizeText(text);
  const test = (re) => normRe(re).test(norm);
  if (test('میلگرد|آرماتور')) return 'rebar';
  if (test('ورق|شیت|گالوانیزه|روغنی')) return 'sheet';
  if (test('تیرآهن|اهراز|نبشی|بالانس|ناودانی|ابری')) return 'structural';
  if (test('پروفیل|قوطی|لوله|اتصال|فلنج')) return 'pipe_profile';
  if (test('ضایعات|قراضه|بازیافت|اسکراپ')) return 'scrap';
  if (test('استیل|ضد ?زنگ|استنلس')) return 'stainless';
  if (test('مس|برنج|الومینیوم|آلومینیوم|روی|سرب|نیکل')) return 'nonferrous';
  if (test('ماشین‌?آلات|دستگاه|cnc|پرس|تراش|هیدرولیک')) return 'machinery';
  if (test('سیمان|خاک|شن|ماسه')) return 'construction';
  return 'other';
}

/**
 * شواهد فروش/عرضه: هرچه تعداد محصولات فلزی + نشانهٔ معامله بیشتر، قوی‌تر.
 * مثل نسخهٔ ۲، اقلام غیرفلزی (قرص آهن، MDF، …) صریحاً رد می‌شوند.
 */
export function tradeEvidence(text) {
  const norm = normalizeText(text);
  const products = new Set();
  for (const m of norm.matchAll(PRODUCT_RE_ALL)) products.add(m[0]);
  const tradeHits = (norm.match(new RegExp(TRADE_RE.source, 'gi')) || []).length;
  const wholesale = WHOLESALE_RE.test(norm);
  const hasUnits = UNIT_RE.test(norm);
  const nonMetal = isNonIndustry(norm);
  const goods = products.size;
  const score = Math.max(0, Math.min(1, (goods * 0.18 + Math.min(tradeHits, 6) * 0.1 + (wholesale ? 0.18 : 0) + (hasUnits ? 0.16 : 0) - (nonMetal ? 0.5 : 0))));
  return { goods, tradeHits, wholesale, hasUnits, nonMetal, score };
}

export function sellsGoods(text) {
  const ev = tradeEvidence(text);
  return ev.goods >= 1 && (ev.score >= 0.3 || ev.tradeHits >= 2);
}

/** اقلامی که کلمه‌شان با فلز اشتباه می‌شود («قرص آهن»، MDF و …). */
export function isNonIndustry(normText) {
  return normRe(
    'قرص آهن|کپسول|شربت|مکمل|فریتین|هموگلوبین|آنمی|mdf|pvc|کابینت|موکت|کتان|تزیینی|بازی فکری|مدل مجسمه|ماکت|پرینتر سه.?بعدی|کامپیوتر|لپ‌تاپ|موبایل|گوشی موبایل|طلا و سکه|سکه امامی|آرایشی|بهداشتی|بلیط|رزرو|هتل|تور مسافرتی|بیمه|وام|قرض‌الحسنه'
  ).test(normText);
}

/* ─────────────── مکان و تماس ─────────────── */

const KNOWN_CITIES = [
  'تهران', 'اصفهان', 'تبریز', 'مشهد', 'اهواز', 'شیراز', 'کرج', 'اراک', 'یزد', 'کرمان',
  'بندرعباس', 'رشت', 'قم', 'سنندج', 'کرمانشاه', 'همدان', 'زاهدان', 'اردبیل', 'بجنورد',
  'نجف‌آباد', 'شهرکرد', 'گرگان', 'بیرجند', 'ساری', 'گنبدکاوس', 'ابهر', 'زرین‌شهر',
  'الیگودرز', 'خرم‌آباد', 'بندر انزلی', 'لنگرود', 'رودسر', 'تنکابن', 'چادگان', 'ملایر',
];

const PLACES = [
  'بازار', 'بورس', 'انبار', 'کارخانه', 'بنگاه', 'شهرک صنعتی', 'بندر', 'گمرک', 'پایانه', 'دفتر', 'نمایندگی',
];

export function knownCity(text) {
  const norm = normalizeText(text);
  for (const c of KNOWN_CITIES) {
    if (!c) continue;
    const nc = normalizeText(c);
    if (nc && norm.includes(nc)) return c.trim();
  }
  return '';
}

export function placeMentions(text) {
  const norm = normalizeText(text);
  return PLACES.filter((p) => norm.includes(normalizeText(p))).length;
}

const PHONE_RE = /(?:\+98|0098|0)?9\d{9}|(?:0[1-8]\d{9})/g;
const CARD_RE = /\b(?:6037|6104|6219|6221|5022|5057|6273|5058)\d{12}\b/g;
const EMAIL_RE = /[\w.+-]+@[\w-]+\.[\w.-]{2,}/g;
const ADDRESS_RE = /(?:آدرس|نشانی|خـیابان|خیابان|بلوار|بزرگراه|کوچه|پلاک|طبقه|واحد|انبار|کارخانه)[^\n]{0,120}/g;

/** خطوط تماس قابل‌استناد (برای ثبت منبع، نه برای دیتاست عمومی). */
export function contactLines(text, { max = 3 } = {}) {
  const s = String(text || '');
  const out = [];
  const phones = s.match(PHONE_RE);
  if (phones) out.push(...[...new Set(phones)].slice(0, max));
  const addr = s.match(ADDRESS_RE);
  if (addr) out.push(...addr.slice(0, max).map((a) => a.replace(/\s+/g, ' ').trim().slice(0, 140)));
  return out.slice(0, max * 2).join(' | ');
}

export function hasContact(text) {
  const s = String(text || '');
  return /(?:\+98|0098|0)?9\d{9}/.test(s) || /[\w.+-]+@[\w-]+\.[\w.-]{2,}/.test(s);
}

export const CONTACT_PATTERNS = { PHONE_RE, EMAIL_RE, CARD_RE, ADDRESS_RE };
