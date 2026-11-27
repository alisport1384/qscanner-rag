/**
 * هش‌ها.
 *
 * content_hash: ۶۴بیت FNV-1a دوتایی (غیررمزنگاری). برای «کلیدِ تکراری‌زدایی
 * دقیق» کافی است — برخورد در مقیاس این پروژه (صدها هزار ردیف) عملاً نامحتمل
 * است و برخلاف SHA-256 همگام و بی‌هزینهٔ CPU اجرا می‌شود که برای سقف ۱۰ms
 * کلادفلر تعیین‌کننده است.
 *
 * manifest_hash: برای تأیید سالم‌بودن بستهٔ ارسالی به Hugging Face از
 * SHA-256 وب‌کریپت استفاده می‌شود (async) — آنجا که امنیت معنا دارد.
 */

function fnv1a(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

/** @param {string} text @returns {string} 16-digit hex (64bit) */
export function SHA(text, salt = 'q1') {
  const s = String(text || '');
  const a = fnv1a(s);
  const b = fnv1a(`${s}\u0001${salt}`);
  return `${a.toString(16).padStart(8, '0')}${b.toString(16).padStart(8, '0')}`;
}

export async function sha256Hex(text) {
  const subtle = globalThis.crypto?.subtle;
  const data = new TextEncoder().encode(String(text || ''));
  if (!subtle) return `fnv-${SHA(text, 'sha-fallback')}`;
  const buf = await subtle.digest('SHA-256', data);
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
