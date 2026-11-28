/**
 * چندموتوره — همهٔ موتورهای جستجوی کلید-free + دایرکتوری‌های کانال.
 *
 * استراتژی «همه موتور‌ها»: هر موتور یک tier دارد؛ tier 1 = امتحان‌شده و پایدار،
 * tier 2 = معمولاً بلاک‌کنندهٔ دیتاسنتر (فعال، ولی با cooldown خودکار)، tier 3 =
 * صرفاً با پرچم enabled در پنل روشن می‌شود. هیچ موتوری بی‌راستی‌آزمایی
 * «سالم» اعلام نمی‌شود: /api/engines/probe وضعیت زنده را از خودِ Worker
 * (با egress کلادفلر، نه IP ما) می‌سنجد و همان عدد در پنل نشان داده می‌شود.
 */

import { queryTokens, normalizeText } from './lex.js';

export const SEARCH_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

export const SEARCH_PROVIDERS = [
  { id: 'ddg-lite', title: 'DuckDuckGo Lite', tier: 1, siteOperator: true, timeoutMs: 9000,
    buildUrl: (q) => `https://lite.duckduckgo.com/lite/?q=${encodeURIComponent(q)}&kl=fa-ir` },
  { id: 'ddg', title: 'DuckDuckGo HTML', tier: 1, siteOperator: true, timeoutMs: 9000,
    buildUrl: (q) => `https://html.duckduckgo.com/html/?q=${encodeURIComponent(q)}` },
  { id: 'bing', title: 'Bing RSS', tier: 1, siteOperator: true, timeoutMs: 9000,
    buildUrl: (q) => `https://www.bing.com/search?q=${encodeURIComponent(q)}&format=rss` },
  { id: 'bing-html', title: 'Bing وب', tier: 1, siteOperator: true, timeoutMs: 10000,
    buildUrl: (q) => `https://www.bing.com/search?q=${encodeURIComponent(q)}&setlang=fa&mkt=fa-IR&count=30` },
  { id: 'yahoo', title: 'Yahoo UK', tier: 1, siteOperator: true, timeoutMs: 10000,
    buildUrl: (q) => `https://uk.search.yahoo.com/search?p=${encodeURIComponent(q)}` },
  { id: 'yahoo-ca', title: 'Yahoo CA', tier: 1, siteOperator: true, timeoutMs: 10000,
    buildUrl: (q) => `https://ca.search.yahoo.com/search?p=${encodeURIComponent(q)}` },
  { id: 'gerdoo', title: 'گردو', tier: 1, siteOperator: false, timeoutMs: 12000,
    buildUrl: (q) => `https://gerdoo.me/search/?query=${encodeURIComponent(q)}` },
  { id: 'zarebin', title: 'ذره‌بین', tier: 1, siteOperator: true, timeoutMs: 11000,
    buildUrl: (q) => `https://zarebin.ir/gse/api/search/?q=${encodeURIComponent(q)}&page=1&query_source=user`,
    fallbackUrl: (q) => `https://zarebin.ir/search?q=${encodeURIComponent(q)}` },
  { id: 'naver', title: 'Naver', tier: 2, siteOperator: false, timeoutMs: 10000,
    buildUrl: (q) => `https://search.naver.com/search.naver?where=web&query=${encodeURIComponent(q)}` },
  { id: 'mojeek', title: 'Mojeek', tier: 2, siteOperator: true, timeoutMs: 10000,
    buildUrl: (q) => `https://www.mojeek.com/search?q=${encodeURIComponent(q)}` },
  { id: 'ecosia', title: 'Ecosia', tier: 2, siteOperator: true, timeoutMs: 10000,
    buildUrl: (q) => `https://www.ecosia.org/search?q=${encodeURIComponent(q)}` },
  { id: 'marginalia', title: 'Marginalia', tier: 2, siteOperator: false, timeoutMs: 12000,
    buildUrl: (q) => `https://search.marginalia.nu/search?query=${encodeURIComponent(q)}&profile=feeling-lucky` },
  { id: 'searx-be', title: 'SearX.be (JSON)', tier: 2, siteOperator: true, timeoutMs: 11000, format: 'json',
    buildUrl: (q) => `https://searx.be/search?q=${encodeURIComponent(q)}&format=json`,
    fallbackUrl: (q) => `https://searx.be/search?q=${encodeURIComponent(q)}` },
  { id: 'privau', title: 'Priv.au (SearX)', tier: 2, siteOperator: true, timeoutMs: 11000,
    buildUrl: (q) => `https://priv.au/search?q=${encodeURIComponent(q)}` },
  // tier 2 چون سنجیده شد: پاسخِ ۲۰۰، ۵ میزبانِ بیرونیِ واقعی در ۱٫۷ ثانیه (پرسشِ فارسیِ آهن،
  // با پارسرِ خودِ پروژه). قاعدهٔ مخزن: هر موتورِ tier 3 پیش‌فرض خاموش است تا اندازه‌گیری نشود.
  { id: 'metager', title: 'MetaGer', tier: 2, siteOperator: false, timeoutMs: 12000,
    buildUrl: (q) => `https://metager.org/meta/meta.ger3?fqr=1&eingabe=${encodeURIComponent(q)}` },
  // مثالِ نقض: startpage پاسخِ ۲۰۰ با ۲۲KB می‌دهد ولی **صفرِ نتیجه** (صفحهٔ رضایت/ضدبات)؛
  // همچین موتوری فقط کول‌داون و شمارشِ «خالی» می‌سازد، پس خاموش می‌ماند.
  { id: 'startpage', title: 'Startpage', tier: 3, siteOperator: true, timeoutMs: 12000, enabled: false,
    buildUrl: (q) => `https://www.startpage.com/sp/search?query=${encodeURIComponent(q)}` },
];

export const DIRECTORY_PROVIDERS = [
  { id: 'dir:mychannels.ir', title: 'مای‌چنلز', tier: 1, group: 'directory', host: 'mychannels.ir', timeoutMs: 10000,
    buildUrl: (q) => `https://mychannels.ir/search?q=${encodeURIComponent(q)}` },
  { id: 'dir:canaljoo.ir', title: 'کانال‌جو', tier: 1, group: 'directory', host: 'canaljoo.ir', timeoutMs: 10000,
    buildUrl: (q) => `https://canaljoo.ir/search?q=${encodeURIComponent(q)}` },
  { id: 'dir:canalha.ir', title: 'کانال‌ها', tier: 1, group: 'directory', host: 'canalha.ir', timeoutMs: 10000,
    buildUrl: (q) => `https://canalha.ir/search?q=${encodeURIComponent(q)}` },
  { id: 'dir:joinchannel.ir', title: 'جوین‌چنل', tier: 2, group: 'directory', host: 'joinchannel.ir', timeoutMs: 10000,
    buildUrl: (q) => `https://joinchannel.ir/?s=${encodeURIComponent(q)}` },
  { id: 'dir:cafechannel.ir', title: 'کافه‌چنل', tier: 2, group: 'directory', host: 'cafechannel.ir', timeoutMs: 10000,
    buildUrl: (q) => `https://cafechannel.ir/?s=${encodeURIComponent(q)}` },
  { id: 'dir:linkdoniwebsit.ir', title: 'لینکدونی', tier: 2, group: 'directory', host: 'linkdoniwebsit.ir', timeoutMs: 10000,
    buildUrl: (q) => `https://linkdoniwebsit.ir/?s=${encodeURIComponent(q)}` },
  { id: 'dir:telegramchannels.me', title: 'TelegramChannels', tier: 2, group: 'directory', host: 'telegramchannels.me', timeoutMs: 12000,
    buildUrl: (q) => `https://telegramchannels.me/search?query=${encodeURIComponent(q)}` },
];

export const ALL_PROVIDERS = [...SEARCH_PROVIDERS, ...DIRECTORY_PROVIDERS.map((d) => ({ ...d, group: d.group || 'directory' }))];

for (const p of SEARCH_PROVIDERS) if (!p.group) p.group = 'engine';
for (const p of ALL_PROVIDERS) if (p.tier === 3 && p.enabled === undefined) p.enabled = false;

/** موتورهای فعال به‌صورت پیش‌فرض (tier 3 پشت پرچم enabled است). */
export function activeProviders(list = ALL_PROVIDERS) {
  return list.filter((p) => p.enabled !== false);
}

// میزبان‌هایی که هیچ‌وقت «نتیجه» نیستند: خودِ موتورهای جست‌وجو و فهرست‌ها.
// مثالِ نقضِ واقعی: صفحهٔ خالیِ «Startpage» و shellِ «Qwant» لینک‌های about.qwant.com /
// account.brave.com / gitlab.metager.de را برمی‌گردانند؛ اگر این‌ها نتیجه حساب شوند،
// صفِ کشف با لینک‌هایِ بی‌فایرده پر می‌شود و sources بیهوده رشد می‌کند.
// پس فهرست **از خودِ فهرستِ موتورها ساخته می‌شود** (نه دستی) تا افزودنِ موتور،
// فراموش‌کردنِ حذفِ میزبانِ خودش را ناممکن کند.
const PROVIDER_HOSTS = new Set();
function rememberHost(u) {
  try {
    const h = new URL(u).hostname.toLowerCase().replace(/^www\./, '');
    if (h.includes('.')) PROVIDER_HOSTS.add(h);
  } catch {
    /* URLِ نسبی/متحرک → نادیده */
  }
}
for (const p of ALL_PROVIDERS) {
  if (p.host) rememberHost(`https://${p.host}`);
  const probe = `https://probe.example/q`;
  for (const fn of [p.buildUrl, p.fallbackUrl]) {
    if (typeof fn !== 'function') continue;
    try {
      rememberHost(fn(probe));
      const enc = fn(encodeURIComponent('قیمت میلگرد'));
      rememberHost(enc);
    } catch {
      /* builderِ نامعتبر */
    }
  }
}

const ENGINE_HOSTS = [
  // میزبان‌هایِ کمکیِ همان موتورها (آینه‌ها، CDN، زیردامه‌هایِ «دربارهٔ ما») که در buildUrl نیستند:
  'duckduckgo.com', 'duckduckgo.co', 'microsoft.com', 'msn.com', 'live.com', 'bing.com',
  'yahoo.com', 'yimg.com', 'yahooapis.com', 'naver.com', 'naver.net', 'pstatic.net',
  'google.com', 'gstatic.com', 'ecosia.org', 'searx.be', 'api31.cc', 'metager.de',
  'marginalia.nu', 'marginalia-search.com', 'brave.com', 'qwant.com', 'qwant-data.com',
  'startpage.com', 'priv.au', 'presearch.com', 'yep.com',
  ...PROVIDER_HOSTS,
].filter((h, i, a) => h && a.indexOf(h) === i);

const YAHOO_RU_RE = /\/RU=([\s\S]*?)\/R[KO]=/;

export function decodeEntities(s) {
  return String(s || '')
    .replace(/<!\[CDATA\[|\]\]>/g, '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => {
      const n = parseInt(h, 16);
      return Number.isFinite(n) && n <= 0x10ffff ? String.fromCodePoint(n) : '';
    })
    .replace(/&#(\d+);/g, (_, d) => {
      const n = parseInt(d, 10);
      return Number.isFinite(n) && n <= 0x10ffff ? String.fromCodePoint(n) : '';
    });
}

export function stripTags(s) {
  return decodeEntities(String(s || '').replace(/<[^>]{0,400}>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim();
}

function oneLine(s, max = 280) {
  const clean = String(s || '').replace(/\s+/g, ' ').trim();
  return clean.length <= max ? clean : clean.slice(0, max);
}

/** بازکردن لینک‌های ردیابی SERP (uddg، Yahoo RU=، Bing /ck/a). */
export function unwrapResultLink(href) {
  let h = decodeEntities(String(href || '').trim());
  if (!h) return null;
  if (h.startsWith('//')) h = `https:${h}`;
  let u;
  try {
    u = new URL(h);
  } catch {
    return null;
  }
  // tg://resolve?domain=x ← آدرس وب عمومی (باید پیش از گارد http بررسی شود)
  if ((u.protocol === 'tg:' || u.protocol === 'et:') && u.hostname === 'resolve') {
    const domain = (u.searchParams.get('domain') || '').trim();
    if (!domain) return null;
    return u.protocol === 'tg:' ? `https://t.me/${domain}` : `https://eitaa.com/${domain}`;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  const host = u.hostname.toLowerCase();

  if (host.endsWith('duckduckgo.com') && u.pathname.startsWith('/l/')) {
    return u.searchParams.get('uddg') || null;
  }
  if (host.endsWith('yahoo.com')) {
    const m = u.pathname.match(YAHOO_RU_RE);
    if (!m) return null;
    try {
      const decoded = decodeURIComponent(m[1]);
      return decoded.startsWith('http') ? decoded : null;
    } catch {
      return null;
    }
  }
  if (host.endsWith('bing.com') && u.pathname.startsWith('/ck/')) {
    const raw = u.searchParams.get('u');
    if (!raw || !raw.startsWith('a1')) return null;
    try {
      let b64 = raw.slice(2).replace(/-/g, '+').replace(/_/g, '/');
      while (b64.length % 4) b64 += '=';
      const bin = atob(b64);
      const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
      const decoded = new TextDecoder('utf-8').decode(bytes);
      return decoded.startsWith('http') ? decoded : null;
    } catch {
      return null;
    }
  }
  return h;
}

function collectJsonAnchors(node, add, depth = 0) {
  if (!node || depth > 8) return;
  if (Array.isArray(node)) {
    for (const item of node.slice(0, 60)) collectJsonAnchors(item, add, depth + 1);
    return;
  }
  if (typeof node === 'object') {
    const pick = (keys) => {
      for (const k of keys) if (typeof node[k] === 'string' && node[k].trim()) return node[k].trim();
      return '';
    };
    const link = pick(['url', 'link', 'href', 'web_link', 'uri']);
    const title = pick(['title', 'name', 'heading']);
    const desc = pick(['content', 'description', 'snippet', 'summary', 'text']);
    if (link.startsWith('http')) add(link, `${title} ${desc}`);
    for (const v of Object.values(node)) if (v && typeof v === 'object') collectJsonAnchors(v, add, depth + 1);
  }
}

/**
 * پارس سریع و کرانه‌مند SERP — HTML، RSS/XML و JSON (SearX/Zarebin).
 * سقف‌ها عمداً کوچک‌اند: ۲۲۰KB ورودی، ۳۰ نتیجه — برای ماندن زیر ۱۰ms CPU.
 */
export function readSearchResults(body, providerId = '') {
  const raw = String(body || '').slice(0, 220_000);
  const out = [];
  const index = new Map();

  function add(href, text) {
    const url = unwrapResultLink(href);
    if (!url) return;
    let host = '';
    try {
      host = new URL(url).hostname.toLowerCase();
    } catch {
      return;
    }
    if (!host || ENGINE_HOSTS.some((e) => host === e || host.endsWith(`.${e}`))) return;
    const clean = oneLine(text, 280);
    const idx = index.get(url);
    if (idx == null) {
      index.set(url, out.length);
      out.push({ url, text: clean });
    } else if (clean.length > out[idx].text.length) {
      out[idx].text = clean;
    }
  }

  const trimmed = raw.trimStart();

  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      collectJsonAnchors(JSON.parse(trimmed), add);
      if (out.length) return out;
    } catch {
      /* ادامه با پارس HTML */
    }
  }

  // SearX HTML: <article class="result ..."><h3><a href="...">…
  if (/class=["'][^"']*result/i.test(raw)) {
    const blocks = raw.split(/<article\b/i).slice(1, 40);
    for (const block of blocks) {
      const chunk = block.slice(0, 4000);
      const a = chunk.match(/<a\b[^>]{0,300}href=["']([^"']{1,500})["'][^>]{0,200}>([\s\S]{0,400}?)<\/a>/i);
      if (!a) continue;
      const p = chunk.match(/<p[^>]{0,200}>([\s\S]{0,700}?)<\/p>/i);
      add(a[1], `${stripTags(a[2])} ${p ? stripTags(p[1]) : ''}`);
    }
    if (out.length) return out;
  }

  // Bing RSS
  if (trimmed.startsWith('<?xml') || raw.includes('<rss') || raw.includes('<item>')) {
    const items = raw.match(/<item\b[^>]*>[\s\S]{0,3000}?<\/item>/gi) || [];
    for (const item of items.slice(0, 30)) {
      const link = item.match(/<link>([\s\S]{0,500}?)<\/link>/i);
      const title = item.match(/<title>([\s\S]{0,500}?)<\/title>/i);
      const desc = item.match(/<description>([\s\S]{0,1200}?)<\/description>/i);
      if (link) add(decodeEntities(link[1].trim()), `${title ? stripTags(title[1]) : ''} ${desc ? stripTags(desc[1]) : ''}`);
    }
    if (out.length) return out;
  }

  // Bing HTML
  if (providerId === 'bing-html' || providerId === 'bing') {
    const blocks = raw.split(/class=["'][^"']*b_algo[^"']*["']/).slice(1, 25);
    for (const block of blocks) {
      const chunk = block.slice(0, 3500);
      const a = chunk.match(/<h2[^>]{0,200}>\s*<a[^>]{0,300}href=["']([^"']{1,500})["'][^>]{0,200}>([\s\S]{0,400}?)<\/a>/i);
      if (!a) continue;
      const snippet = chunk.match(/<p[^>]{0,200}>([\s\S]{0,600}?)<\/p>/i);
      add(a[1], `${stripTags(a[2])} ${snippet ? stripTags(snippet[1]) : ''}`);
    }
    if (out.length) return out;
  }

  // برداشت عمومی <a href> با کرانهٔ سخت
  const anchorRe = /<a\b[^>]{0,350}href=["']([^"']{1,500})["'][^>]{0,250}>([\s\S]{0,450}?)<\/a>/gi;
  let m;
  let count = 0;
  while ((m = anchorRe.exec(raw)) !== null && count < 120 && out.length < 30) {
    count++;
    const href = m[1];
    if (!href || href.startsWith('#') || href.startsWith('javascript:')) continue;
    if (/search\.yahoo\.com\/search\/srpcache/i.test(href)) continue;
    const label = stripTags(m[2]);
    const tail = stripTags(raw.slice(m.index + m[0].length, m.index + m[0].length + 320));
    add(href, `${label} ${tail.slice(0, 140)}`);
  }

  return out;
}

const NO_RESULTS_RE =
  /no\s+results\s+found|did\s+not\s+match\s+any|there are no results|نتیجه‌ای\s+یافت\s+نشد|هیچ\s+نتیجه‌ای|یافت\s+نشد/i;

export function saysNoResults(body) {
  return NO_RESULTS_RE.test(String(body || '').slice(0, 80_000));
}

/** آیا نتیجه واقعاً به پرسش ربط دارد؟ (جلوی آلوده‌شدن صف توسط صفحهٔ کپچا/خطا) */
export function answersQuestion(query, results) {
  if (!results || !results.length) return false;
  const tokens = queryTokens(query);
  if (!tokens.length) return true;
  let matches = 0;
  for (const r of results) {
    const norm = normalizeText(`${r.url} ${r.text}`);
    if (tokens.some((t) => norm.includes(t))) matches++;
  }
  return matches > 0;
}

export function isChallengeOrBlocked(status, body) {
  if (status === 429 || status === 403 || status === 202 || status === 503) return true;
  const head = String(body || '').slice(0, 30_000);
  return /anomaly-modal|cc=captcha|captcha-delivery|cf-browser-verification|please verify you are a human|unusual traffic|bot detection|are you a robot|access denied/i.test(head);
}

/** سقف تنبیهی هر tier: موتورهای حساس‌تر، استراحت طولانی‌تر. */
export function cooldownMsFor(provider, reason) {
  const tier = provider.tier || 1;
  const base = reason === 'rate_limit_429' ? 30 : reason === 'blocked' ? 25 : reason === 'empty' ? 45 : 8;
  return (tier === 1 ? base : base * 1.6) * 60_000;
}

export async function timedFetch(url, { timeoutMs = 9000, headers = {}, method = 'GET', body = null } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    return await fetch(url, {
      method,
      body,
      signal: ctrl.signal,
      redirect: 'follow',
      cf: { cacheTtl: 0 },
      headers: {
        'User-Agent': SEARCH_UA,
        'Accept-Language': 'fa-IR,fa;q=0.9,en;q=0.7',
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,application/json;q=0.8,*/*;q=0.7',
        ...headers,
      },
    });
  } finally {
    clearTimeout(timer);
  }
}

/** پرس‌وجوی یک موتور، با fallback (ذره‌بین/SearX) و تشخیص بلاک. */
export async function querySearchProvider(provider, query, fetchFn = timedFetch) {
  if (provider.siteOperator === false && /\bsite:/i.test(query)) {
    return { status: 'skipped', results: [], reason: 'no_site_op' };
  }
  const target = provider.buildUrl(query);
  let res;
  try {
    res = await fetchFn(target, {
      timeoutMs: provider.timeoutMs,
      headers: provider.format === 'json' ? { Accept: 'application/json,text/html;q=0.8' } : {},
    });
  } catch (err) {
    return { status: 'network', results: [], reason: err?.name === 'AbortError' ? 'timeout' : 'network' };
  }

  let text = '';
  try {
    text = await res.text();
  } catch {
    return { status: 'network', results: [], reason: 'read_error' };
  }

  if (isChallengeOrBlocked(res.status, text)) {
    return {
      status: 'blocked',
      httpStatus: res.status,
      results: [],
      reason: res.status === 429 ? 'rate_limit_429' : 'blocked',
    };
  }

  if (res.status >= 400) {
    if (provider.fallbackUrl) {
      const fb = await tryFetch(fetchFn, provider, provider.fallbackUrl(query));
      if (fb) return fb;
    }
    return { status: 'http_error', httpStatus: res.status, results: [], reason: `http_${res.status}` };
  }

  let results = readSearchResults(text, provider.id);
  if (!results.length && provider.fallbackUrl) {
    const fb = await tryFetch(fetchFn, provider, provider.fallbackUrl(query));
    if (fb?.results?.length) return fb;
  }
  return { status: 'ok', httpStatus: res.status, results, body: text };
}

async function tryFetch(fetchFn, provider, url) {
  try {
    const fb = await fetchFn(url, { timeoutMs: provider.timeoutMs });
    if (!fb.ok) return null;
    const text = await fb.text();
    if (isChallengeOrBlocked(fb.status, text)) return null;
    return { status: 'ok', httpStatus: fb.status, results: readSearchResults(text, provider.id), body: text };
  } catch {
    return null;
  }
}
