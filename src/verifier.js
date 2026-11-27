/**
 * پارس سبک صفحه — بدون ساخت درخت DOM (سقف CPU پلن رایگان: ۱۰ms).
 * دو مصرف: (۱) راستی‌آزمایی منبع، (۲) برداشت متن برای لایهٔ داده.
 */

import { decodeEntities } from './engines.js';
import { webAddressOf } from './classify.js';
import { contactLines, knownCity, placeMentions, tradeEvidence } from './lex.js';

const BLOCK_TAG_RE =
  /<\/?(?:p|div|br|li|tr|h[1-6]|section|article|footer|header|address|table|ul|ol|td|th|dd|dt)\b[^>]{0,200}>/gi;

const NAV_HINT_RE = /<(nav|menu|sidebar)\b|class=["'][^"']*(?:menu|nav|footer|breadcrumb|social|share|related|comment)[^"']*["']/i;

/** حذف بلوک‌های خاموش در O(N). */
export function stripSilentBlocks(html) {
  const tags = ['script', 'style', 'noscript', 'svg', 'template', 'head', 'iframe', 'form', 'button'];
  let cur = html;
  for (const tag of tags) {
    const open = `<${tag}`;
    const close = `</${tag}>`;
    let curLow = cur.toLowerCase();
    if (!curLow.includes(open)) continue;
    let out = '';
    let pos = 0;
    while (pos < cur.length) {
      const start = curLow.indexOf(open, pos);
      if (start === -1) {
        out += cur.slice(pos);
        break;
      }
      const after = curLow[start + open.length];
      if (after && !/[\s>/]/.test(after)) {
        out += cur.slice(pos, start + open.length);
        pos = start + open.length;
        continue;
      }
      out += cur.slice(pos, start);
      const end = curLow.indexOf(close, start + open.length);
      if (end === -1) pos = cur.length;
      else pos = end + close.length;
    }
    cur = out;
  }
  return cur;
}

function oneLine(s, max = 120) {
  const clean = String(s || '').replace(/\s+/g, ' ').trim();
  return clean.length <= max ? clean : clean.slice(0, max);
}

export function stripAllTags(s) {
  return decodeEntities(String(s || '').replace(/<[^>]{0,400}>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim();
}

function extractMeta(headChunk, attrName, attrValue) {
  const re = new RegExp(
    `<meta\\b[^>]{0,250}${attrName}=["']${attrValue}["'][^>]{0,250}content=["']([^"']{1,400})["'][^>]{0,120}>|` +
      `<meta\\b[^>]{0,250}content=["']([^"']{1,400})["'][^>]{0,250}${attrName}=["']${attrValue}["'][^>]{0,120}>`,
    'i'
  );
  const m = headChunk.match(re);
  return m ? decodeEntities((m[1] || m[2] || '').trim()) : '';
}

const WRITTEN_CHANNELS_RE =
  /(?:https?:\/\/)?((?:t\.me|telegram\.me|eitaa\.com|ble\.ir|rubika\.ir|splus\.ir)\/[A-Za-z0-9_@/]{3,80})/g;

/** تاریخ‌های ظاهری صفحه (میلادی و جلالی) — حدس صادقانه، نه قطعیت. */
export function detectDateHint(text) {
  const s = String(text || '');
  const iso = s.match(/\b(20\d{2})-(\d{2})-(\d{2})\b/);
  if (iso) return { type: 'iso', value: `${iso[1]}-${iso[2]}-${iso[3]}`, raw: iso[0] };
  const fa = s.match(/\b(1[34]\d{2})[\/-](\d{1,2})[\/-](\d{1,2})\b/);
  if (fa) return { type: 'jalali', value: `${fa[1]}/${fa[2]}/${fa[3]}`, raw: fa[0] };
  const ym = s.match(/\b(1[34]\d{2}|20\d{2})\b/);
  if (ym) return { type: 'year', value: ym[1], raw: ym[0] };
  return { type: 'none', value: '', raw: '' };
}

/**
 * خروجی: { title, site, desc, table, text, textLength, links, dateHint, navHeavy }
 */
export function parsePage(pageUrl, rawHtml, { maxText = 40_000 } = {}) {
  const html = String(rawHtml || '').slice(0, 220_000);
  const headChunk = html.slice(0, 35_000);

  const ogTitle = extractMeta(headChunk, 'property', 'og:title');
  const titleTag = headChunk.match(/<title\b[^>]{0,100}>([\s\S]{0,300}?)<\/title>/i);
  const title = oneLine(ogTitle || (titleTag ? stripAllTags(titleTag[1]) : ''), 160);
  const site = oneLine(extractMeta(headChunk, 'property', 'og:site_name'), 60);
  const desc = [
    extractMeta(headChunk, 'property', 'og:description'),
    extractMeta(headChunk, 'name', 'description'),
    extractMeta(headChunk, 'name', 'twitter:description'),
  ]
    .filter(Boolean)
    .join('\n');

  let hasPriceTable = false;
  const tableRe = /<table\b[^>]{0,200}>([\s\S]{0,25000}?)<\/table>/gi;
  let tm;
  let checked = 0;
  while ((tm = tableRe.exec(html)) !== null && checked < 25) {
    checked++;
    if (tm[1].includes('قیمت') || /price|تومان|toman/i.test(tm[1])) {
      hasPriceTable = true;
      break;
    }
  }

  let base;
  try {
    base = new URL(pageUrl);
  } catch {
    base = null;
  }

  const links = [];
  const seen = new Set();
  const anchorRe = /<a\b[^>]{0,300}href=["']([^"']{1,400})["'][^>]{0,200}>([\s\S]{0,400}?)<\/a>/gi;
  let am;
  while ((am = anchorRe.exec(html)) !== null && links.length < 400) {
    const href = decodeEntities(am[1].trim());
    if (
      !href ||
      href.startsWith('#') ||
      href.startsWith('javascript:') ||
      href.startsWith('mailto:') ||
      href.startsWith('tel:') ||
      href.startsWith('data:')
    )
      continue;
    let resolved = webAddressOf(href);
    if (!resolved && base) {
      try {
        resolved = new URL(href, base).toString();
      } catch {
        continue;
      }
    }
    if (!resolved) continue;
    if (!seen.has(resolved)) {
      seen.add(resolved);
      links.push({ url: resolved, text: oneLine(stripAllTags(am[2]), 120) });
    }
  }

  const visibleHtml = stripSilentBlocks(html);
  const withBreaks = visibleHtml.replace(BLOCK_TAG_RE, '\n');
  const plain = decodeEntities(withBreaks.replace(/<[^>]{0,400}>/g, ' '))
    .replace(/[ \t\u00a0]+/g, ' ')
    .replace(/ ?\n[ \n]*/g, '\n')
    .trim()
    .slice(0, maxText);

  WRITTEN_CHANNELS_RE.lastIndex = 0;
  let wm;
  let written = 0;
  while ((wm = WRITTEN_CHANNELS_RE.exec(plain)) !== null && written < 60) {
    written++;
    const resolved = `https://${wm[1]}`;
    if (!seen.has(resolved)) {
      seen.add(resolved);
      links.push({ url: resolved, text: '' });
    }
  }

  return {
    title,
    site,
    desc,
    table: hasPriceTable,
    text: [desc, plain].filter(Boolean).join('\n'),
    plain,
    textLength: plain.length,
    links,
    dateHint: detectDateHint(`${title}\n${plain.slice(0, 4000)}`),
    navHeavy: NAV_HINT_RE.test(html.slice(0, 20_000)) && plain.length < 900,
  };
}

/**
 * راستی‌آزمایی منبع برای «هر» هدف (نه فقط آهن): شواهد عرضه/طلب + کالای صنعتی.
 */
export function judgePage(pageUrl, rawHtml, { targetKeywords = [] } = {}) {
  const page = parsePage(pageUrl, rawHtml);
  const haystack = `${page.title}\n${page.text}`;
  const evidence = tradeEvidence(haystack);
  const targetHit = targetKeywords.length
    ? targetKeywords.some((k) => evidence.goods >= 0 && haystack.toLowerCase().includes(String(k).toLowerCase()))
    : true;
  const contact = contactLines(page.text);
  const city = knownCity(`${page.title}\n${page.site}\n${contact}`);
  const places = placeMentions(haystack);
  return {
    ...page,
    evidence,
    sells: (evidence.goods >= 1 && evidence.score >= 0.3) || (page.table && evidence.goods >= 1),
    targetHit,
    contact,
    city,
    places,
    links: page.links,
  };
}
