/**
 * لایهٔ پاک‌سازی و طبقه‌بندی (raw → clean) — قلب «تمیز کردن داده».
 *
 * سه کار، هر کدام قابل آزمون و بدون I/O:
 *   ۱) scrub   : حذف داده حساس (توکن، کلید، ایمیل، شماره کارت) — §۱۲ گزارش
 *   ۲) dedupe  : هش دقیق محتوا + امضای MinHash برای شبه‌تکراری (۸ perm)
 *   ۳) classify: دسته/زیردسته/زبان/تاریخ/کیفیت — «حتماً قبل از ارسال طبقه‌بندی شود»
 */

import { collapseSpaces, normalizeText, normRe, oneLine, splitSentences, hash64, tokenize } from './util.js';
import { CONTACT_PATTERNS, isNonIndustry, productCategory, tradeEvidence } from './lex.js';

export const CATEGORIES = [
  'price_list',
  'market_report',
  'specs',
  'standards',
  'supplier_ad',
  'buy_request',
  'tender',
  'news',
  'forum_qa',
  'company_profile',
  'logistics',
  'other',
];

export const CATEGORY_LABELS = {
  price_list: 'جدول/لیست قیمت',
  market_report: 'گزارش روز بازار',
  specs: 'مشخصات فنی',
  standards: 'استاندارد و مهندسی',
  supplier_ad: 'آگهی عرضه/فروش',
  buy_request: 'آگهی طلب/خرید',
  tender: 'مناقصه و مزایده',
  news: 'خبر و تحلیل بازار',
  forum_qa: 'پرسش و پاسخ',
  company_profile: 'معرفی شرکت/کارخانه',
  logistics: 'حمل، بندر و گمرک',
  other: 'متفرقه',
};

/* ─────────────────────────── پاک‌سازی متن ─────────────────────────── */

const SECRET_RES = [
  ['jwt', /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{6,}\b/g],
  ['bearer', /\bBearer\s+[A-Za-z0-9._-]{16,}\b/gi],
  ['api_key', /\b(?:api[_-]?key|secret|token|passwd|password)\s*[:=]\s*\S{6,}/gi],
  ['hf_token', /\bhf_[A-Za-z0-9]{20,}\b/g],
  ['gh_token', /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g],
  ['cf_token', /\b(?:cfut|v)[_-]?[A-Za-z0-9]{30,}\b/g],
  ['private_key', /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]{0,400}?-----END [A-Z ]*PRIVATE KEY-----/g],
  ['aws', /\bAKIA[0-9A-Z]{16}\b/g],
  ['ip', /\b(?:\d{1,3}\.){3}\d{1,3}\b/g],
];

/**
 * حذف داده حساس. شماره تماس فقط در لایهٔ «ثبت منبع» می‌ماند و از متن
 * دیتاست بیرون می‌رود (مگر keepContact=true — که برای دیتاست عمومی نباید).
 */
export function scrub(text, { keepContact = false } = {}) {
  let out = String(text || '');
  const removed = { jwt: 0, bearer: 0, api_key: 0, hf_token: 0, gh_token: 0, cf_token: 0, private_key: 0, aws: 0, ip: 0, email: 0, phone: 0, card: 0 };

  for (const [name, re] of SECRET_RES) {
    out = out.replace(re, () => {
      removed[name]++;
      return '[REDACTED]';
    });
  }
  out = out.replace(CONTACT_PATTERNS.CARD_RE, () => {
    removed.card++;
    return '[REDACTED_CARD]';
  });
  if (!keepContact) {
    out = out.replace(CONTACT_PATTERNS.EMAIL_RE, () => {
      removed.email++;
      return '[REDACTED_EMAIL]';
    });
    out = out.replace(CONTACT_PATTERNS.PHONE_RE, (m) => {
      removed.phone++;
      return m.length >= 11 ? '[REDACTED_PHONE]' : m;
    });
  }
  return { text: out, removed, removedAny: Object.values(removed).some((n) => n > 0) };
}

const BOILERPLATE_LINES = [
  /^کلیه حقوق محفوظ است/i,
  /^تمامی حقوق/i,
  /^طراحی و پشتیبانی/i,
  /^بالای صفحه/i,
  /^ورود | ثبت نام/i,
  /^جستجو$/i,
  /^پیام خود را بنویسید/i,
  /^تماس با ما$/i,
  /^درباره ما$/i,
  /^قوانین و مقررات$/i,
  /^سبد خرید/i,
  /^افزودن به سبد/i,
  /^ثبت نظر/i,
  /^error \d{3}$/i,
  /^\s*$/g,
];

/** خطوط boilerplate و ناوبری که هیچ اطلاعات معناداری به مدل نمی‌دهند. */
export function dropBoilerplate(text) {
  const kept = [];
  let dropped = 0;
  for (const line of String(text || '').split('\n')) {
    const t = line.trim();
    if (t.length <= 2) {
      dropped++;
      continue;
    }
    if (BOILERPLATE_LINES.some((re) => re.test(t))) {
      dropped++;
      continue;
    }
    // خط‌های تک‌کلمه‌ای پرتکرار (منوی ناوبری) — نگه‌داشتنشان نویز است
    if (t.split(/\s+/).length === 1 && t.length < 7 && /[^۰-۹\d]/.test(t) === false) {
      dropped++;
      continue;
    }
    kept.push(t);
  }
  return { text: kept.join('\n'), dropped };
}

/** فشرده‌سازی نهایی ورودی مدل: یک خط فاصله‌ها، بدون نویز، کرانه‌مند. */
export function prepareText(raw, { maxChars = 16000 } = {}) {
  const collapsed = collapseSpaces(String(raw || ''));
  const { text, dropped } = dropBoilerplate(collapsed);
  const clean = collapseSpaces(text).slice(0, maxChars);
  return { text: clean, droppedLines: dropped, truncated: collapsed.length > maxChars };
}

/* ─────────────────────────── شبه‌تکراری (near-dup) ─────────────────────────── */

export const MINHASH_PERM = 8;

/**
 * امضای MinHash روی مجموعهٔ جملات: بردار ۸تایی از کمینهٔ هش‌های نمک‌دار.
 * Jaccard بردارها ≈ Jaccard جملات — ارزان (O(jملات×۸)) و بدون کتابخانه.
 * این همان چیزی است که «اطلاعات مشابه» را از «اطلاعات نزدیک» جدا می‌کند.
 */
export function signature(text, perms = MINHASH_PERM) {
  const sentences = splitSentences(collapseSpaces(text).replace(/\n/g, ' '));
  if (!sentences.length) return '';
  const normalized = sentences.map((s) => normalizeText(s).replace(/\s/g, '')).filter((s) => s.length >= 24);
  if (!normalized.length) return '';
  const mins = new Array(perms).fill(Infinity);
  for (const s of normalized) {
    for (let p = 0; p < perms; p++) {
      const h = hash64(`${p}:${s}`);
      if (h < mins[p]) mins[p] = h;
    }
  }
  return mins.map((m) => m.toString(36)).join('.');
}

export function sigSimilarity(a, b) {
  if (!a || !b || a === b) return a && b && a === b ? 1 : 0;
  const xa = String(a).split('.');
  const xb = String(b).split('.');
  if (xa.length !== xb.length || !xa.length) return 0;
  let same = 0;
  for (let i = 0; i < xa.length; i++) if (xa[i] === xb[i]) same++;
  return same / xa.length;
}

export function isNearDuplicate(a, b, threshold = 0.72) {
  return sigSimilarity(a, b) >= threshold;
}

/* ─────────────────────────── طبقه‌بندی ─────────────────────────── */

const CATEGORY_RULES = [
  ['price_list', 'قیمت (?:امروز|روز|به‌?روز|لحظه|حدود)|لیست قیمت|جدول قیمت|فهرست بها|قیمت‌نامه|rate.?card|price list', 1.0],
  ['market_report', 'گزارش (?:روز|هفتگی|بازار)|تحلیل بازار|بازار (?:آهن|فولاد)|weekly report|market (?:report|update)', 0.95],
  ['tender', 'مناقصه|مزایده|مناقصات|استعلام بها|tender|auction|rfq|boq', 0.95],
  ['buy_request', '(?:نیاز|طلب|درخواست|خوراک)\s+(?:به\s+)?(?:دارم|دارید|است|میشه)|خریدار|خرید\s+(?:می?کنیم|تضمینی|عمده)|wanted|buying', 0.85],
  ['supplier_ad', '(?:فروش|عرضه|فروشنده|آماده فروش|قیمت فروش)|for sale|supplier|manufacturer|export', 0.7],
  ['standards', 'استاندارد|astm|isiri|مقاومت تسلیم|حد جاری|آزمون کشش|کربن معادل|spec sheet', 0.9],
  ['specs', 'مشخصات فنی|ویژگی‌های فنی|ابعاد|وزن هر متر|کیلو‌بر.?متر|چگالی|ضخامت|عرض|آلیاژ|grading', 0.8],
  ['logistics', 'حمل\s+(?:و|به)|باربری|کرایه|بندر|گمرک|ترانزیت|اینکوترمز|fob|cfr|حمل بین‌المللی', 0.85],
  ['forum_qa', 'پرسش و پاسخ|سوال|پاسخ سؤ?ال|نظر شما|تالار گفتگو|فروم|forum|q/a', 0.8],
  ['company_profile', 'درباره (?:ما|شرکت)|معرفی شرکت|تاریخچه|افتتاحیه|ظرفیت تولید|کارخانه|about us', 0.8],
  ['news', 'خبر|اخبار|وزارت|هیئت دولت|مصوبه|ستاد|گزارش کرد|اعلام شد', 0.6],
].map(([category, src, weight]) => [category, normRe(src, 'gi'), weight]);

/** زبان: فارسی یا لاتین (برای فیلترهای دیتاست و انتخاب مدل امبدینگ). */
export function detectLang(text) {
  const s = String(text || '').slice(0, 4000);
  const fa = (s.match(/[\u0600-\u06ff]/g) || []).length;
  const en = (s.match(/[a-z]/gi) || []).length;
  if (fa === 0 && en === 0) return 'other';
  return fa >= en * 0.6 ? 'fa' : 'en';
}

export function classifyDoc(text, { hasTable = false, host = '' } = {}) {
  const sample = String(text || '').slice(0, 12000);
  const norm = normalizeText(sample);
  const scores = {};
  for (const [category, re, weight] of CATEGORY_RULES) {
    const hits = (norm.match(re) || []).length;
    if (!hits) continue;
    scores[category] = +(weight * Math.min(3, hits)).toFixed(2);
  }

  /**
   * چگالی واژگان قیمت. بدون این، صفحه‌ای که جدول قیمت دارد ولی یک بار
   * «باربری» نوشته، در دستهٔ اشتباه می‌نشست (باگ واقعی که آزمون گرفت).
   */
  const priceMentions = (norm.match(/قیمت|نرخ|بهای|تومان|ریال|توم|yuan|usd/g) || []).length;
  if (priceMentions) scores.price_list = +((scores.price_list || 0) + Math.min(6, priceMentions) * 0.12).toFixed(2);
  if (hasTable && priceMentions) scores.price_list = +((scores.price_list || 0) + 0.55).toFixed(2);
  else if (hasTable) scores.price_list = +((scores.price_list || 0) + 0.2).toFixed(2);

  let best = { category: 'other', score: 0 };
  for (const [category, score] of Object.entries(scores)) {
    if (score > best.score) best = { category, score };
  }
  const product = productCategory(sample);
  const evidence = tradeEvidence(sample);
  return {
    category: best.category,
    subcategory: product,
    scores,
    evidence,
    price_mentions: priceMentions,
    lang: detectLang(sample),
    industrial:
      !isNonIndustry(norm) &&
      (evidence.goods >= 1 || /lme|بورس کالا|بازار جهانی/.test(norm) || (hasTable && priceMentions > 2)),
  };
}

/* ─────────────────────────── کیفیت ─────────────────────────── */

/**
 * نمرهٔ کیفیت ۰..۱ — تصمیم «آیا این ردیف ارزش ارسال به مدل را دارد».
 * بی‌رحمانه ساده است تا در ۱۰ms جا شود و قابل توضیح باشد.
 */
export function qualityScore({ text, classification, hasTable = false, title = '', url = '' }) {
  const len = String(text || '').length;
  const tokens = tokenize(text).length;
  const numbers = (String(text || '').match(/\d/g) || []).length;
  const lines = String(text || '').split('\n').filter((l) => l.trim().length > 40).length;
  const uniqueWords = new Set(tokenize(text)).size;

  const parts = [
    { name: 'length', w: 0.28, v: clamp01((len - 240) / 1600) },
    { name: 'density', w: 0.18, v: clamp01(len ? uniqueWords / Math.max(40, tokens) * 3 : 0) },
    { name: 'numbers', w: 0.16, v: clamp01(numbers / 40) },
    { name: 'structure', w: 0.16, v: clamp01(lines / 6 + (hasTable ? 0.5 : 0)) },
    { name: 'relevance', w: 0.22, v: clamp01(classification?.industrial ? 0.55 + classification.evidence?.score * 0.6 : 0.05) },
  ];
  let score = 0;
  for (const p of parts) score += p.w * p.v;
  if (len < 220) score -= 0.25;
  if (!title && len < 600) score -= 0.1;
  if (/404|not found|access denied|just a moment|enable javascript/i.test(`${title} ${url}`)) score = 0;
  return { score: +Math.max(0, Math.min(1, score)).toFixed(3), parts: parts.map((p) => ({ k: p.name, v: +p.v.toFixed(3) })) };
}

export function clamp01(n) {
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(1, n));
}

/** کلید یکتای ردیف: منبع + مسیر canonical + روز برداشت (dedup روزانه، مثل نسخهٔ ۲). */
export function docKeyOf(sourceKey, url, dayKey) {
  const norm = normalizeText(String(url || ''))
    .replace(/^https?:\/\//, '')
    .replace(/^www\./, '')
    .replace(/\/$/, '');
  return `${sourceKey}|${norm}|${dayKey}`;
}

export function shortLabel(text, max = 90) {
  return oneLine(text, max);
}
