/**
 * هدف‌های اسکن (Targets) — «برای چه چیزی بگردم».
 *
 * برخلاف نسخهٔ ۲ که فقط بازار آهن را می‌شناخت، اینجا هر «هدف» یک شیء داده‌ای است:
 * کلیدواژه‌های محصول، مترادف‌های لاتین (برای یکی‌دانستن «میلگرد ۱۶» و «16mm rebar»)،
 * منفی‌ها (رد اقلام غیرمرتبط مثل «قرص آهن»)، و دستهٔ کلان دیتاست.
 *
 * هدف‌ها از پنل/API قابل افزودن و خاموش‌کردن‌اند؛ پیش‌فرض‌ها زیر پوشش
 * «بازار فلزات و کالاهای صنعتی» است (انتخاب کاربر).
 */

import { normalizeText, normRe } from './util.js';

export const PARTS = {
  sites: 0,
  social: 1,
  domestic: 2,
  all: [0, 1, 2],
  titles: [
    'وب‌سایت‌ها و پلتفرم‌های فروش',
    'شبکه‌های اجتماعی (تلگرام/اینستا/واتساپ)',
    'پیام‌رسان‌های داخلی (ایتا/بله/روبیکا/…)',
  ],
};

/** واژگان مشترک همهٔ هدف‌ها — نشانه‌های عرضه/طلب/قیمت (همه با normRe نرمال می‌شوند). */
export const TRADE_RE = normRe(
  'قیمت|فروش|فروشنده|خرید|خریدار|عرضه|تولید|واردات|صادرات|بهای|نرخ|قیمت‌نامه|لیست.?قیمت|پیش.?فاکتور|اینویس|مناقصه|مزایده|قیمت روز|فوری|تماس بگیرید|wholesale|price|for sale|supplier|manufacturer|export|quotation',
  'i'
);

export const NON_INDUSTRY_RE = normRe(
  'قرص آهن|کپسول|شربت|مکمل غذایی|آهن خون|فریتین|هموگلوبین|mdf|pvc|ام‌دی‌اف|کابینت|کتان|مبل|موکت|کاشی و سرامیک|مدل مجسمه|بازی فکری',
  'i'
);

const DEFAULT_NEGATIVES = [
  'قرص آهن',
  'کپسول',
  'شربت',
  'فریتین',
  'هموگلوبین',
  'MDF',
  'PVC',
  'کابینت',
  'آموزش زبان',
  'سئو',
  'تفریحی',
];

/**
 * هر هدف: key یکتا، لیبل فارسی، keywords (برای تطبیق و ساخت پرسش)،
 * synonyms (برای بازیابی لاتین و مترادف بازار)، category کلان دیتاست.
 */
export const DEFAULT_TARGETS = [
  {
    key: 'rebar',
    label: 'میلگرد و آرماتور',
    category: 'steel_long',
    priority: 100,
    keywords: ['میلگرد', 'میلگرده', 'آرماتور', 'میلگرد آجدار', 'میلگرد سایز'],
    synonyms: ['rebar', 'deformed bar', 'reinforcing bar', 'A400', 'A500'],
    negatives: DEFAULT_NEGATIVES,
    per_cycle: 3,
  },
  {
    key: 'sheet',
    label: 'ورق فولادی و گالوانیزه',
    category: 'steel_flat',
    priority: 95,
    keywords: ['ورق', 'ورق گالوانیزه', 'ورق سیاه', 'ورق روغنی', 'ورق استیل'],
    synonyms: ['sheet', 'steel sheet', 'galvanized sheet', 'cold rolled', 'hot rolled', 'CRC', 'HRC'],
    negatives: [...DEFAULT_NEGATIVES, 'ورق دیوارکوب', 'کاغذ دیواری'],
    per_cycle: 3,
  },
  {
    key: 'beam',
    label: 'تیرآهن و پروفیل',
    category: 'steel_structural',
    priority: 90,
    keywords: ['تیرآهن', 'اهراز', 'نبشی', 'بالانس', 'پروفیل', 'قوطی'],
    synonyms: ['beam', 'IPE', 'UNP', 'INP', 'angle', 'square tube', 'profile'],
    negatives: DEFAULT_NEGATIVES,
    per_cycle: 3,
  },
  {
    key: 'pipe',
    label: 'لوله و اتصالات',
    category: 'steel_pipe',
    priority: 80,
    keywords: ['لوله', 'لوله فولادی', 'اتصالات', 'لوله مانیسمان', 'لوله گالوانیزه'],
    synonyms: ['pipe', 'tube', 'seamless pipe', 'ERW', 'fitting', 'flange'],
    negatives: [...DEFAULT_NEGATIVES, 'لوله گاز کشوری', 'لوله آب و فاضلاب خبر'],
    per_cycle: 3,
  },
  {
    key: 'scrap',
    label: 'ضایعات فلزات',
    category: 'scrap',
    priority: 75,
    keywords: ['ضایعات', 'SCRAP', 'ضایعات آهن', 'قراضه', 'بازیافت فلز'],
    synonyms: ['scrap', 'metal scrap', 'steel scrap', 'recycling', 'copper scrap'],
    negatives: [...DEFAULT_NEGATIVES, 'ضایعات دیجیتال', 'بازیافت گوشی'],
  },
  {
    key: 'copper',
    label: 'مس، برنج و آلومینیوم',
    category: 'nonferrous',
    priority: 70,
    keywords: ['مس', 'شمش مس', 'برنج', 'الومینیوم', 'شمش آلومینیوم', 'ورق مس'],
    synonyms: ['copper', 'brass', 'aluminum', 'aluminium', 'ingot', 'cathode', 'LME'],
    negatives: [...DEFAULT_NEGATIVES, 'مسکن', 'مسئول'],
  },
  {
    key: 'stainless',
    label: 'فولاد ضد زنگ (استیل)',
    category: 'stainless',
    priority: 65,
    keywords: ['استیل', 'فولاد ضد زنگ', 'لوله استیل', 'ورق استیل 304', 'استیل 316'],
    synonyms: ['stainless', 'stainless steel', '304', '316L', 'duplex'],
    negatives: [...DEFAULT_NEGATIVES, 'استیل اینستاگرام'],
  },
  {
    key: 'machinery',
    label: 'ماشین‌آلات و ابزار صنعتی',
    category: 'machinery',
    priority: 55,
    keywords: ['ماشین‌آلات', 'دستگاه برش', 'تراش', 'هیدرولیک', 'پرس', 'ابزار صنعتی', 'بیل مکانیکی', 'لودر', 'کمپرسور'],
    synonyms: ['machine', 'CNC', 'lathe', 'press brake', 'hydraulic', 'industrial equipment'],
    negatives: [...DEFAULT_NEGATIVES, 'ماشین لباسشویی', 'ماشین ظرفشویی', 'خودرو سواری'],
  },
  {
    key: 'wire_mesh',
    label: 'سیم مفتول، توری و مش',
    category: 'steel_wire',
    priority: 85,
    keywords: ['سیم مفتول', 'سیم آنیل', 'توری فلزی', 'مش', 'توری پرسی', 'سیم خاردار', 'تار‌بند'],
    synonyms: ['wire', 'wire mesh', 'galvanized wire', 'annealed wire', 'chain link', 'mesh'],
    negatives: [...DEFAULT_NEGATIVES, 'سیم شارژر', 'سیم ظرفشویی', 'توری فوتبال'],
    per_cycle: 3,
  },
  {
    key: 'tools_steel',
    label: 'فولاد ابزار و مقاطع ویژه',
    category: 'steel_tools',
    priority: 60,
    keywords: ['فولاد ابزار', 'CK45', 'DC53', 'SPCC', 'ورق SPHC', 'میلگرد ساده', 'فولاد ماشین‌ابزار', 'XA'],
    synonyms: ['tool steel', 'die steel', 'CK45', 'C45', 'DC53', 'O1', 'D2'],
    negatives: [...DEFAULT_NEGATIVES, 'ابزار باغبانی دست دوم'],
  },
  {
    key: 'cutting_services',
    label: 'برش، خم و خدمات فولادی',
    category: 'services',
    priority: 50,
    keywords: ['برش لیزر ورق', 'برش گاز', 'خم‌کاری', 'گازبری', 'سوراخ‌کاری CNC', 'برش پلاسما', 'پرسخم', 'ابریشی', 'سنبه‌زنی'],
    synonyms: ['laser cutting', 'plasma cutting', 'bending', 'CNC cutting', 'shearing'],
    negatives: [...DEFAULT_NEGATIVES, 'برش مو', 'لیزر پوست'],
  },
  {
    key: 'energy_metals_macro',
    label: 'بازار جهانی فلزات (LME/شاخص)',
    category: 'market_macro',
    priority: 40,
    keywords: ['شاخص آهن', 'بهای فولاد', 'LME', 'بازار جهانی فولاد', 'قیمت سنگ آهن'],
    synonyms: ['LME', 'iron ore', 'HRC price', 'scrap price', 'steel index', 'TRSRI', 'CSCPI'],
    negatives: [...DEFAULT_NEGATIVES, 'بازی سهام', 'پیش‌بینی ارز دیجیتال'],
  },
];

// copper از پیش‌فرض‌های عمومی + دو منفی اختصاصی استفاده می‌کند
DEFAULT_TARGETS[5].negatives = [...DEFAULT_NEGATIVES, 'مسکن', 'مسئول', 'پیامک'];

export function normalizeTarget(input) {
  const t = input || {};
  const asList = (v) =>
    Array.isArray(v)
      ? v.map((x) => String(x).trim()).filter(Boolean).slice(0, 40)
      : String(v || '')
          .split(/[,،\n]+/)
          .map((x) => x.trim())
          .filter(Boolean)
          .slice(0, 40);
  const key = String(t.key || t.label || '')
    .trim()
    .toLowerCase()
    .replace(/[\s_]+/g, '-')
    .replace(/[^a-z0-9-\u0600-\u06ff]/g, '')
    .slice(0, 40);
  return {
    key,
    label: String(t.label || key).trim().slice(0, 60),
    keywords: asList(t.keywords),
    synonyms: asList(t.synonyms),
    negatives: asList(t.negatives),
    category: String(t.category || 'industrial').trim().toLowerCase().replace(/[^a-z0-9_]/g, '_').slice(0, 30) || 'industrial',
    parts: Array.isArray(t.parts) && t.parts.length ? t.parts.filter((p) => [0, 1, 2].includes(Number(p))).map(Number) : [0, 1, 2],
    per_cycle: Math.min(4, Math.max(1, Number(t.per_cycle) || 2)),
    priority: Number.isFinite(Number(t.priority)) ? Number(t.priority) : 50,
    harvest_interval_hours: Math.min(24 * 30, Math.max(1, Number(t.harvest_interval_hours) || 24)),
    enabled: t.enabled === false ? 0 : Number(t.enabled ?? 1),
  };
}

export function seedTargets(now = Date.now()) {
  return DEFAULT_TARGETS.map((t) => ({
    ...normalizeTarget(t),
    created_at: now,
    updated_at: now,
  }));
}

/* ─────────────────────────── پرسش‌سازی ─────────────────────────── */

const INTENT_PATTERNS = {
  0: [
    '{k} قیمت امروز',
    'لیست قیمت {k}',
    '{k} کارخانه قیمت',
    '{k} عمده فروش',
    'خرید {k} با قیمت',
    '{k} نمایندگی فروش',
    'قیمت {k} هر کیلو',
    '{k} به روز قیمت سایت',
  ],
  1: [
    't.me {k} قیمت',
    'کانال تلگرام قیمت {k}',
    't.me {s} price',
    '{k} تلگرام کانال فروش',
  ],
  2: [
    'eitaa {k} قیمت',
    'ble.ir {k} فروش',
    'rubika کانال {k}',
    '{k} ایتا بله کانال قیمت',
  ],
};

function rotate(list, round, count) {
  const out = [];
  for (let i = 0; i < count; i++) out.push(list[(round + i) % list.length]);
  return out;
}

/**
 * پرسش‌های یک هدف برای یک راند چرخشی.
 * round جابه‌جایی می‌دهد تا در چرخه‌های بعدی ترکیب‌های تازه‌ای پرسیده شود
 * (اسکن «دائمی» بدون تکرار بی‌مصرفِ همان ۵ پرسش ثابت).
 */
export function targetQueries(target, round = 0, part = PARTS.sites) {
  const kws = target.keywords?.length ? target.keywords : [target.label];
  const syn = target.synonyms?.length ? target.synonyms : [];
  const patterns = INTENT_PATTERNS[part] || INTENT_PATTERNS[0];
  const per = target.per_cycle || 2;
  const kw = rotate(kws, round * per, 1)[0];
  const out = [];
  const useSyn = Boolean(syn.length) && round % 3 === 2;
  const token = useSyn ? rotate(syn, round, 1)[0] : kw;
  for (const p of rotate(patterns, Math.floor(round / patterns.length), Math.min(2, patterns.length))) {
    out.push(p.replace('{k}', token).replace('{s}', token).replace(/\s+/g, ' ').trim());
  }
  return out;
}

/** پرسش‌های دایرکتوری کانال برای هدف (بخش ۱ و ۲). */
export function directoryQueries(target, round = 0) {
  const kw = rotate(target.keywords?.length ? target.keywords : [target.label], round, 1)[0];
  return [kw, `${kw} قیمت`];
}

/* ─────────────────────────── تطبیق محتوا ─────────────────────────── */

export function targetTerms(target) {
  return [...(target.keywords || []), ...(target.synonyms || [])].map((w) => String(w).trim()).filter(Boolean);
}

export function hitsNegative(text, target) {
  const norm = normalizeText(text);
  return (target.negatives || []).some((n) => normalizeText(n) && norm.includes(normalizeText(n)));
}

/** آیا متن یکی از هدف‌ها را دارد؟ (برچسب اولویت‌دار: بالاترین priority برنده است) */
export function matchTarget(text, targets) {
  const norm = normalizeText(text);
  let best = null;
  let bestScore = 0;
  for (const t of targets) {
    if (t.enabled === 0) continue;
    if (hitsNegative(text, t)) continue;
    let score = 0;
    for (const term of targetTerms(t)) {
      const nt = normalizeText(term);
      if (nt && norm.includes(nt)) score += t.keywords?.includes(term) ? 2 : 1;
    }
    if (score > bestScore) {
      bestScore = score;
      best = { key: t.key, label: t.label, category: t.category, score };
    }
  }
  return best;
}

export function isIndustryRelevant(text) {
  const norm = normalizeText(text);
  if (NON_INDUSTRY_RE.test(norm)) return false;
  return TRADE_RE.test(norm);
}
