/**
 * ابزارهای مشترک — نرمال‌سازی فارسی/انگلیسی، هش، و helpers کوچک.
 * همه توابع خالص‌اند (بدون I/O) تا روی Node هم قابل آزمون باشند.
 */

/** ارقام لاتین ← فارسی نه؛ برعکس: همه به لاتین، Y/K به شکل یکسان، ZWNJ حذف. */
export function normalizeText(value) {
  return String(value ?? '')
    .replace(/[\u200b-\u200f\u202a-\u202e\ufeff]/g, '')
    .replace(/[یيى]/g, 'ی')
    .replace(/[كک]/g, 'ک')
    .replace(/[أإآٱ]/g, 'ا')
    .replace(/[ة]/g, 'ه')
    .replace(/[ؤ]/g, 'و')
    .replace(/[ئ]/g, 'ی')
    .replace(/\u0640/g, '')
    .replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x06f0))
    .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660))
    .replace(/[\u064b-\u0652]/g, '')
    .toLowerCase();
}

/**
 * regex واژگانی فارسی باید با همان نرمال‌سازی متن مقایسه شود.
 * بدون این، الگویی مثل «آهن» هرگز با متن نرمال‌شده «اهن» نمی‌خواند و
 * قاعده بی‌صدا همیشه false می‌ماند (باگ واقعی که در آزمون گرفته شد).
 */
export function normRe(src, flags = 'i') {
  return new RegExp(normalizeText(src), flags);
}

export function normStr(src) {
  return normalizeText(src);
}

/** فشرده‌سازی فاصله/خط شکسته — برای مقایسه و هش محتوا. */
export function collapseSpaces(s) {
  return String(s ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t\u00a0\u2000-\u200a]+/g, ' ')
    .replace(/ ?\n[ \n]*/g, '\n')
    .replace(/\n{2,}/g, '\n')
    .trim();
}

export function oneLine(s, max = 200) {
  const clean = String(s ?? '').replace(/\s+/g, ' ').trim();
  return clean.length <= max ? clean : clean.slice(0, max);
}

export function clampInt(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

/** FNV-1a 32bit — هش بی‌کیفیت ولی سریع و پایدار برای امضای محلی. */
export function fnv1a(str) {
  let h = 0x811c9dc5;
  const s = String(str);
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

/** هش ۶۴‌بیتی به شکل رشتهٔ هگز (دو FNV مستقل) — برای MinHash کافی است. */
export function hash64(str) {
  const a = fnv1a(str);
  const b = fnv1a(`${String(str)}\u0001salt`);
  return a * 0x100000000 + b;
}

export function hex32(n) {
  return (n >>> 0).toString(16).padStart(8, '0');
}

/** SHA-256 (وب‌کریپتوی Worker) با بازگشت به FNV در محیط‌های بدون crypto.subtle. */
export async function sha256Hex(text) {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) return `fnv-${hex32(fnv1a(text))}`;
  const buf = await subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** جمله‌بندی ساده ولی فارسی‌دوست: نقطه/ویرگول بزرگ/؟/! و خط جدید. */
export function splitSentences(text) {
  const parts = String(text ?? '')
    .replace(/\s+/g, ' ')
    .split(/(?<=[.!؟?!])\s+|\n+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 1);
  return parts;
}

export function parseJsonSafe(value, fallback) {
  if (value == null) return fallback;
  if (typeof value === 'object') return value;
  try {
    const parsed = JSON.parse(value);
    return parsed ?? fallback;
  } catch {
    return fallback;
  }
}

export function dayKey(now = Date.now()) {
  return new Date(now).toISOString().slice(0, 10);
}

export function isoNow(now = Date.now()) {
  return new Date(now).toISOString();
}

/** واژگان قابل‌مقایسه: کلمات ≥۳ حرف، بدون نشانه‌ها. */
export function tokenize(text) {
  return normalizeText(text)
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 3);
}

/** شامل‌بودن مجموعهٔ توکن (برای سنجش ارتباط پرسش با نتیجه). */
export function tokenOverlap(needles, haystackTokens) {
  if (!needles.length || !haystackTokens.length) return 0;
  const set = new Set(haystackTokens);
  let hits = 0;
  for (const n of needles) if (set.has(n)) hits++;
  return hits / needles.length;
}
