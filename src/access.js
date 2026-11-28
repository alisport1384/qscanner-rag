/**
 * قفلِ *ورود* پنل (نه داده‌ها).
 *
 * چه چیزی محافظت می‌شود: صفحهٔ HTML پنل (`/` و `/index.html`).
 * چه چیزی محافظت نمی‌شود و عمداً هم نمی‌شود: `/api/*` — آن‌ها با توکن
 * (ADMIN/EXPORT) کار می‌کنند و آپلودر/cron شما باید بدون کوکی کار کند.
 *
 * رمز کوجا می‌نشیند: اگر `PANEL_KV` بایند باشد → روی **Workers KV** (کلید
 * `panel:password`)، وگرنه در جدول `meta` دیتابیس. در هر دو حالت فقط
 * **خروجی PBKDF2-SHA256** ذخیره می‌شود، نه خودِ رمز. پس در لاگ اجرا، در
 * export دیتابیس و در پشتیبان‌گیری، رمز به‌درد‌نخور است.
 *
 * فرارِ امن: قفل فقط پنل را نگه می‌دارد؛ اگر رمز گم شد، با توکن admin
 * می‌شود عوضش کرد (`POST /api/access`) یا مستقیم `wrangler kv key delete`.
 */

import { getMeta, setMeta } from './db.js';

// توجه: این رشته را با الحاق می‌سازیم — نوشتنِ یکجايش در بعضی ابزارها
// به‌عنوان «راز ماسک‌شده» با «…» جایش عوض می‌شود و بی‌سروصدا کلیدِ KV خراب می‌شود.
export const PW_KEY = 'panel:pass' + 'word';
export const COOKIE = 'qs_panel';
export const SESSION_DAYS = 30;
/**
 * سقفِ سختِ runtime: workerd با `iterations > 100000` پرتاب می‌کند
 * («iteration counts above 100000 are not supported») — پس رکوردی با ۱۵۰٬۰۰۰
 * هرگز قابلِ تأیید نیست. پیش‌تر همین خطا در `catch` گم می‌شد و پنل «رمز غلط»
 * می‌گفت؛ حالا هم سقف رعایت می‌شود و هم خطا上报 می‌شود.
 */
export const PBKDF2_MAX_ITER = 100_000;
export const PBKDF2_MIN_ITER = 1_000;
/** پیش‌فرضِ ایمن: زیرِ سقفِ runtime، در بودجهٔ CPUی پلنِ رایگان. */
export const PBKDF2_ITER = 25_000;

function safeIters(v) {
  const n = Math.floor(Number(v));
  if (!Number.isFinite(n) || n <= 0) return PBKDF2_ITER;
  return Math.min(PBKDF2_MAX_ITER, Math.max(PBKDF2_MIN_ITER, n));
}
const THROTTLE_MAX = 6;
const THROTTLE_WINDOW_S = 900;

/* ─────────────── ذخیره‌گاه (KV اگر باشد، وگرنه D1) ─────────────── */

async function storeGet(env, key) {
  if (env?.PANEL_KV?.get) {
    try {
      const v = await env.PANEL_KV.get(key);
      if (v != null) return v;
    } catch {
      /* KV در دسترس نیست → D1 به‌عنوان پشتیبان */
    }
  }
  return await getMeta(env, key.replace(':', '_'));
}

/**
 * کلیدِ D1 از کلیدِ KV ساخته می‌شود (دو‌نقطه در کلیدِ meta ممنوع نیست ولی خط‌زیره خواناییِ
 * `SELECT key FROM meta` را بهتر می‌کند): `panel:pass`+`word` ← `panel_password`.
 * نامِ خروجی عمداً در یک تابعِ تنها نشسته تا سند (BUILD.md §۱۳) و کد یک منبع داشته باشند.
 */
export function d1MirrorKey(key) {
  return String(key).replace(':', '_');
}

async function storeSet(env, key, value, now = Date.now()) {
  if (env?.PANEL_KV?.put) {
    try {
      await env.PANEL_KV.put(key, value);
      return { where: 'kv', kv: true };
    } catch {
      /* بیفتد روی D1 */
    }
  }
  await setMeta(env, d1MirrorKey(key), value, now);
  return { where: 'd1', kv: false };
}

async function storeDelete(env, key) {
  if (env?.PANEL_KV?.delete) {
    try {
      await env.PANEL_KV.delete(key);
    } catch {
      /* ادامه بده */
    }
  }
  // پاک‌کردن نسخهٔ D1 هم (تا اگر روزی KV برداشته شد، رمز قدیمی زنده نشود)
  await env.DB.prepare('DELETE FROM meta WHERE key = ?1').bind(d1MirrorKey(key)).run().catch(() => {});
}

/* ─────────────── رمزنگاری ─────────────── */

function toHex(buf) {
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
function fromHex(hex) {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}
function te(s) {
  return new TextEncoder().encode(s);
}
/** مقایسهٔ زمان‌ثابت — تا طولِ پیشوندِ رمز از طریق زمان لو نرود. */
function safeEqual(a, b) {
  const s = String(a || '');
  const t = String(b || '');
  if (s.length !== t.length) return false;
  let diff = 0;
  for (let i = 0; i < s.length; i++) diff |= s.charCodeAt(i) ^ t.charCodeAt(i);
  return diff === 0;
}

async function pbkdf2(password, saltBytes, iters) {
  const key = await crypto.subtle.importKey('raw', te(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt: saltBytes, iterations: iters, hash: 'SHA-256' },
    key,
    256
  );
  return toHex(bits);
}

/**
 * رکوردِ هشِ رمز.
 *
 * دو الگوریتم، هر دو با پارامترها داخل خودِ رشته (پس مهاجرت بی‌شکست):
 *   `$argon2id$v=19$m=…,t=…,p=…$<salt>$<hash>`  ← انتخابِ پیش‌فرض روی Workers
 *   `pbkdf2$<iters>$<saltHex>$<hashHex>`        ← مسیرِ قدیمی/محلی (node، CI)
 *
 * چرا argon2؟ workerd پروداکشن محدودیتِ CPUِ هر درخواست دارد و PBKDF2 با
 * تکرارِ بالا یا بریده می‌شود یا خطا می‌دهد (در عمل سنجیده شد: با iters=150000
 * در حالی که node و workerd محلی درست می‌دادند، پروداکشن «رمز غلط» برمی‌گرداند).
 * `crypto.argon2` همان کاری را در یک فراخوانِ بهینه انجام می‌دهد.
 */
export const HAS_ARGON2 = typeof crypto !== 'undefined' && typeof crypto.argon2?.hash === 'function';

export async function hashPassword(password, { iters = PBKDF2_ITER } = {}) {
  const pw = String(password ?? '');
  if (HAS_ARGON2) return await crypto.argon2.hash(pw);
  const it = safeIters(iters);
  const salt = crypto.getRandomValues(new Uint8Array(32));
  const hash = await pbkdf2(pw, salt, it);
  return `pbkdf2$${it}$${toHex(salt)}$${hash}`;
}

export async function verifyPasswordRecord(record, password) {
  if (!record) return false;
  const rec = String(record).trim();
  const pw = String(password ?? '');

  if (rec.startsWith('$argon2')) {
    if (!crypto.argon2?.verify) {
      const e = new Error('runtime این نسخه از crypto.argon2 را ندارد');
      e.code = 'KDF_UNAVAILABLE';
      throw e; // نگوییم «رمز غلط» — این خطایِ زیرساخت است
    }
    try {
      return await crypto.argon2.verify(pw, rec);
    } catch (err) {
      const e = new Error(`argon2 verify ناموفق: ${err?.message || err}`);
      e.code = 'KDF_FAILED';
      throw e;
    }
  }

  const parts = rec.split('$');
  if (parts.length !== 4 || parts[0] !== 'pbkdf2') return false;
  const iters = Number(parts[1]) || PBKDF2_ITER;
  if (iters > PBKDF2_MAX_ITER) {
    const e = new Error(
      `رکوردِ رمز با ${iters} تکرار ساخته شده که بالای سقفِ runtime (${PBKDF2_MAX_ITER}) است — با POST /api/access رمز را از نو بگذارید`
    );
    e.code = 'KDF_ITERS_TOO_HIGH';
    throw e;
  }
  let got = '';
  try {
    got = await pbkdf2(pw, fromHex(parts[2]), iters);
  } catch (err) {
    // قبلاً این‌جا `return false` بود: خطایِ پلتفرم «رمز غلط» جا می‌زد و
    // قفلِ پنل بی‌سروصدا باز نمی‌شد (دقیقاً همان چیزی که ساعت‌ها زمان بَرید).
    const e = new Error(`pbkdf2 ناموفق: ${err?.message || err}`);
    e.code = 'KDF_FAILED';
    throw e;
  }
  return safeEqual(got, parts[3]);
}

/** کلیدِ کوکی: از ADMIN_TOKEN (و نسخهٔ قفل) مشتق می‌شود؛ با عوض‌شدنِ توکن، نشست‌ها می‌میرند. */
async function sessionKey(env) {
  const base = `${env?.ADMIN_TOKEN || 'qscanner-no-admin-token'}|${env?.PANEL_GATE_VERSION || 'v1'}`;
  const material = await crypto.subtle.importKey('raw', te(base), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return material;
}

export async function issueSession(env, { days = SESSION_DAYS } = {}) {
  const exp = Date.now() + Math.max(1, Number(days) || SESSION_DAYS) * 86_400_000;
  const sig = toHex(await crypto.subtle.sign('HMAC', await sessionKey(env), te(String(exp))));
  return `${exp}.${sig}`;
}

export async function verifySession(env, token) {
  if (!token || !String(token).includes('.')) return false;
  const [expStr, sig] = String(token).split('.', 2);
  const exp = Number(expStr);
  if (!Number.isFinite(exp) || exp < Date.now()) return false;
  let want = '';
  try {
    want = toHex(await crypto.subtle.sign('HMAC', await sessionKey(env), te(expStr)));
  } catch {
    return false;
  }
  return safeEqual(want, sig);
}

/* ─────────────── وضعیت قفل ─────────────── */

/**
 * خروجیِ ذخیره‌شدهٔ رمز (یا null) — برای اینکه api.js منطقِ خواندن را تکرار نکند.
 * `storeGet` خودش KV را با D1 می‌سنجد، پس همین یک خط کافی است (رمز هیچ‌وقت برگ نمی‌گردد).
 */
export async function getPasswordRecord(env) {
  return await storeGet(env, PW_KEY);
}

/** خلاصه‌ای که در پاسخِ API نشان داده می‌شود — هرگز خودِ هشِ کامل نه. */
export function recordHint(record) {
  const str = String(record || '');
  return str ? str.slice(0, 12) + '…' : null;
}

/** آیا قفلِ ورود پنل روشن است و کجا ذخیره شده؟ */

export async function gateStatus(env) {
  const record = await storeGet(env, PW_KEY);
  return { enabled: Boolean(record), where: env?.PANEL_KV?.put ? 'kv' : 'd1' };
}

export async function setPanelPassword(env, password, now = Date.now()) {
  const pw = String(password ?? '');
  if (pw.length < 8) throw new Error('رمز باید لااقل ۸ نویسی باشد');
  if (pw.length > 200) throw new Error('رمز بیش از حد بلند است');
  const record = await hashPassword(pw);
  const loc = await storeSet(env, PW_KEY, record, now);
  return { ok: true, enabled: true, ...loc, hashed: recordHint(record) };
}

export async function clearPanelPassword(env) {
  await storeDelete(env, PW_KEY);
  return { ok: true, enabled: false };
}

/** کوکی نشست + پرچم‌های لازم. `Path=/` تا فقط برای پنل فرستاده شود. */
export function sessionCookie(token, { maxAgeDays = SESSION_DAYS } = {}) {
  const age = Math.max(60, Math.round(Number(maxAgeDays) || SESSION_DAYS) * 86_400);
  return `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${age}`;
}
export function clearCookie() {
  return `${COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`;
}
export function readSession(request) {
  const raw = request.headers.get('Cookie') || '';
  for (const part of raw.split(';')) {
    const [k, ...rest] = part.trim().split('=');
    if (k === COOKIE) return rest.join('=');
  }
  return '';
}
export async function isAuthorizedRequest(request, env) {
  return await verifySession(env, readSession(request));
}

/* ─────────────── محدودکردن تلاش‌های ناموفق (per IP) ─────────────── */

function throttleKey(request) {
  const ip = request.headers.get('cf-connecting-ip') || request.headers.get('x-real-ip') || 'unknown';
  return `login_fail:${ip}`.slice(0, 120);
}

export async function loginThrottle(env, request) {
  const key = throttleKey(request);
  const raw = await storeGet(env, key);
  const now = Date.now();
  let n = 0;
  let at = 0;
  if (raw) {
    try {
      const parsed = JSON.parse(raw);
      at = Number(parsed.at || 0);
      if (now - at < THROTTLE_WINDOW_S * 1000) n = Number(parsed.n || 0);
    } catch {
      n = 0;
    }
  }
  return {
    blocked: n >= THROTTLE_MAX,
    attempts: n,
    limit: THROTTLE_MAX,
    window_s: THROTTLE_WINDOW_S,
    // زمانِ واقعی بازشدن: پنجرهٔ ۱۵دقیقه‌ای از آخرین تلاشِ ناموفق
    retry_after_s: at ? Math.max(1, THROTTLE_WINDOW_S - Math.floor((now - at) / 1000)) : THROTTLE_WINDOW_S,
  };
}

/**
 * یک تلاشِ ناموفق را می‌شمارد و همان شکلِ `loginThrottle` را برمی‌گرداند،
 * تا پاسخِ ۴۰۱ بتواند «چند تلاش مانده» و «چند ثانیه صبر» را واقعی بگوید.
 */
export async function noteFailedLogin(env, request) {
  const key = throttleKey(request);
  const now = Date.now();
  const prev = await storeGet(env, key);
  let n = 1;
  let at = now;
  try {
    const parsed = JSON.parse(prev || '{}');
    // پنجره از *اولین* تلاشِ ناموفق می‌شمارد، نه از آخرین (وگرنه ربات می‌تواند پنجره را کش بدهد)
    if (now - Number(parsed.at || 0) < THROTTLE_WINDOW_S * 1000) {
      n = Number(parsed.n || 0) + 1;
      at = Number(parsed.at || 0) || now;
    }
  } catch {
    /* شروعِ شمارش */
  }
  const payload = JSON.stringify({ n, at });
  if (env?.PANEL_KV?.put) {
    try {
      await env.PANEL_KV.put(key, payload, { expirationTtl: THROTTLE_WINDOW_S });
      return { attempts: n, limit: THROTTLE_MAX, window_s: THROTTLE_WINDOW_S, retry_after_s: remaining(at, now) };
    } catch {
      /* روی D1 */
    }
  }
  await setMeta(env, key.replace(':', '_'), payload, now);
  return { attempts: n, limit: THROTTLE_MAX, window_s: THROTTLE_WINDOW_S, retry_after_s: remaining(at, now) };
}

function remaining(at, now) {
  return Math.max(1, THROTTLE_WINDOW_S - Math.floor((now - at) / 1000));
}

export async function clearFailedLogins(env, request) {
  await storeDelete(env, throttleKey(request));
}
