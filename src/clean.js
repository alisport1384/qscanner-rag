/**
 * لایهٔ پاک‌سازی و طبقه‌بندی (raw → clean) — قلب «تمیز کردن داده».
 *
 * سه کار، هر کدام قابل آزمون و بدون I/O:
 *   ۱) scrub   : حذف داده حساس (توکن، کلید، ایمیل، شماره کارت) — §۱۲ گزارش
 *   ۲) dedupe  : هش دقیق محتوا + امضای MinHash برای شبه‌تکراری (۸ perm)
 *   ۳) classify: دسته/زیردسته/زبان/تاریخ/کیفیت — «حتماً قبل از ارسال طبقه‌بندی شود»
 */

import { collapseSpaces, normalizeText, normRe, oneLine, splitSentences, hash64, tokenize } from './util.js';
import { CONTACT_PATTERNS, isNonIndustry, isPhoneLike, productCategory, tradeEvidence } from './lex.js';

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
    // «0912 003 1521» از PHONE_REِ سفت در می‌رود؛ اینجا با اعتبارسنجیِ رقم می‌آید.
    // فقط نامزدهایی که جداکننده دارند (باقیِ کارِ پاسِ بالا هست) و شرطِ isPhoneLike.
    const { PHONE_SPACED_RE } = CONTACT_PATTERNS;
    if (PHONE_SPACED_RE) {
      out = out.replace(new RegExp(PHONE_SPACED_RE.source, 'g'), (m) => {
        if (!/[\s\u00a0\u200c/\-\u2012-\u2015]/.test(m)) return m;
        if (!isPhoneLike(m)) return m;
        removed.phone++;
        return '[REDACTED_PHONE]';
      });
    }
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
/**
 * باقی‌ماندهٔ مارک‌آپ. parsePage تگ‌ها را برمی‌دارد، اما صفحه‌های واقعی (elementor،
 * بنر samandehi، اسنیپت‌های فرار‌شده) گاهی `<img … onclick=…>` را به‌صورت *متن*
 * بیرون می‌ریزند. سه پاس کافی است تا تودرتو هم باز شود.
 */
// بی‌کران ولی «شکلِ تگ» می‌خواهد: کلاس‌های elementor/jet-engineity >۹۰۰ کاراکتر
// دارند و داخل attribute خودشان `<` و `>` رد می‌شود؛ هر کرانی اینجا نشتی می‌دهد.
const MARKUP_RESIDUE_RE = /<\\?\/?[a-zA-Z!][^<>]*>/g; // `<div>` و `<\/div>` (اسلش فرار‌شده در JSON)

// مثالِ نقض (دادهٔ واقعیِ hf-staging، ۳۰ سندِ clean): «خانه &raquo; قیمت ورق سیاه» و
// «10.000.000 تومان &ndash; 11.000.000 تومان» — پرچینِ تگ، نامِ موجودیتِ HTML را نمی‌دید.
// اولِ کار decode می‌شود تا &lt;div&gt; دوباره تگ شود و پاسِ بعد ببرَد؛ هرچه ماند حذف.
const NAMED_ENTITIES = {
  nbsp: ' ', amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", acute: '´',
  ndash: '\u2013', mdash: '\u2014', laquo: '\u00ab', raquo: '\u00bb',
  ldquo: '\u201c', rdquo: '\u201d', lsquo: '\u2018', rsquo: '\u2019',
  hellip: '\u2026', bull: '\u2022', middot: '\u00b7', copy: '\u00a9',
  reg: '\u00ae', trade: '\u2122', times: '\u00d7', divide: '\u00f7',
  deg: '\u00b0', plusmn: '\u00b1', frac12: '\u00bd', sup2: '\u00b2', sup3: '\u00b3',
  euro: '\u20ac', pound: '\u00a3', larr: '\u2190', rarr: '\u2192', harr: '\u2194',
  sect: '\u00a7', para: '\u00b6', dagger: '\u2020', permil: '\u2030', prime: '\u2032',
};
const ENTITY_RE = /&(#[0-9]{1,7}|#[xX][0-9a-fA-F]{1,6}|[a-zA-Z][a-zA-Z0-9]{1,9});/g;
function decodeEntity(_, body) {
  if (body[0] === '#') {
    const code = body[1] === 'x' || body[1] === 'X'
      ? parseInt(body.slice(2), 16)
      : parseInt(body.slice(1), 10);
    // کنترلی‌ها و فضای تهیِ نا‌معنا دور ریخته می‌شوند؛ بقیه یک نویسه می‌شوند
    if (!Number.isFinite(code) || code < 32) return ' ';
    try { return String.fromCodePoint(code); } catch { return ' '; }
  }
  const v = NAMED_ENTITIES[body.toLowerCase()];
  return v === undefined ? ' ' : v;
}

/**
 * خط‌های کد/CSS. ملاک تمیز: خط **فقط ASCII** باشد و شکل declaration داشته باشد.
 * متن فارسی (حتی «قیمت: ۲۵٬۰۰۰ تومان») هرگز این شرط را ندارد، پس حفظ می‌شود.
 */
export function isCodeLine(line) {
  const t = String(line || '').trim();
  if (t.length < 4 || t.length > 400) return false;
  if (/[\u0600-\u06FF]/.test(t)) return false; // هر خطِ دارای فارسی، خط کد نیست
  if (/[{}]/.test(t) && /[;:]|class=|id=/.test(t)) return true;
  // گریزهای جاوااسکریپتی/JSONِ داخل attribute که از پرچین تگ جا می‌مانند
  if ((t.match(/\\u[0-9a-f]{4}/g) || []).length >= 3) return true;
  if ((t.match(/\"/g) || []).length >= 6) return true;
  if (/^(?:@media|@import|@keyframes|!\[CDATA\[)/.test(t)) return true;
  if (/(?:function\s*\(|=>|\bvar\s+\w+\s*=|document\.|window\.|jQuery|\$\()/ .test(t)) return true;
  if (/^[#.]?[\w-]{1,40}\s*(?::\s*[^:\n]{1,90}\s*;?)+$/.test(t)) return true; // color: red;
  return false;
}

export function stripMarkup(text) {
  let out = String(text || '');
  for (let i = 0; i < 3; i++) {
    const next = out
      .replace(ENTITY_RE, decodeEntity)
      .replace(MARKUP_RESIDUE_RE, ' ');
    if (next === out) break;
    out = next;
  }
  return out;
}

/**
 * خطی که هیچ حرفی ندارد و فقط شماره/برچسبِ سانسور/نشانگانِ جداکننده است
 * (فوترهای تکراری: هر بلوک شماره یک خط). وجود هر حرف لاتین یا فارسی
 * خط را نگه می‌دارد، پس «LME copper 8,900» و «قیمت: ۴٬۸۵۰٬۰۰۰» در امان‌اند.
 */
const CONTACT_ONLY_RE =
  /^(?:\[(?:REDACTED_[A-Z_]+|email|phone|contact)\]|[(),.:;+/\-\u2013\u2014\u060C\u066B\u066C\u06F0-\u06F9\s]|\d|\u06F0-\u06F9)+$/;
function isContactOnlyLine(line) {
  const raw = String(line).trim();
  if (!raw) return false;
  const ascii = raw.replace(/[\u06F0-\u06F9]/g, (d) => String(d.charCodeAt(0) - 0x06f0));
  if (/\d{4}[-\/.]\d{1,2}[-\/.]\d{1,2}/.test(ascii)) return false; // تاریخ، نه شماره
  const digits = (ascii.match(/\d/g) || []).length;
  const hasMarker = /\[(?:REDACTED_[A-Z_]+|email|phone|contact)\]/i.test(raw);
  if (!hasMarker && digits < 9) return false; // شمارهٔ تماس، نه عددِ تکی یا کد کالا
  return CONTACT_ONLY_RE.test(raw);
}

export function dropBoilerplate(text) {
  const kept = [];
  let dropped = 0;
  const seenLines = new Set();
  for (const line of String(text || '').split('\n')) {
    const t = line.trim();
    // خطِ عیناً تکراری (هدر/پاورقی تکراریِ کانال‌ها و منوها) فقط یک بار می‌ماند:
    // در دادهٔ واقعی ۹ از ۹ ردیف تا ۱۶ بار یک خط را تکرار می‌کردند و این
    // هم چانک‌ها را پر می‌کرد هم مدل را به تکرار عادت می‌داد.
    if (t.length > 12) {
      const key = normalizeText(t).replace(/\s/g, ''); // همان نرمال‌سازیِ امضای MinHash
      if (seenLines.has(key)) {
        dropped++;
        continue;
      }
      seenLines.add(key);
    }
    if (t.length <= 2) {
      dropped++;
      continue;
    }
    if (BOILERPLATE_LINES.some((re) => re.test(t))) {
      dropped++;
      continue;
    }
    if (isCodeLine(t) || isContactOnlyLine(t)) {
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
  const collapsed = collapseSpaces(stripMarkup(String(raw || '')));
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
  ['forum_qa', 'پرسش و پاسخ|سوال|پاسخ\\s+سوال|نظر شما|تالار گفتگو|فروم|forum|q/a', 0.8],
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
