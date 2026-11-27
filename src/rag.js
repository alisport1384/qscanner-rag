/**
 * لایهٔ ۳ و ۴ — «قابل‌فهم برای کوئن»: چانک جمله‌محور + نمونهٔ آموزشی.
 *
 * اعداد دقیقاً از §۵ گزارش گرفته شده‌اند:
 *   ۹۰۰ کاراکتر ≈ ۴۵۰ توکن فارسی (۲٫۲ کاراکتر/توکن)، overlap ۱۴۰ ≈ ۶۳ توکن،
 *   حداقل ۲۰۰ کاراکتر، و «هرگز برش میانهٔ جمله».
 * ساختار چانک برداری‌آماده است: متن و متادیتا دست‌نخورده می‌مانند و فقط
 * فیلد embedding به انتهای رکورد اضافه می‌شود (ارتقای §۷.۳ گزارش).
 */

import { collapseSpaces, oneLine, normalizeText } from './util.js';

export const RAG_DEFAULTS = {
  targetChars: 900,
  overlapChars: 140,
  minChars: 200,
  maxChunks: 20,
};

/** تخمین توکن فارسیِ مخلوط با لاتین/عدد (Qwen tokenizer ≈ ۲٫۲ کاراکتر/توکن). */
export function estimateTokens(text) {
  const len = String(text || '').length;
  return Math.round(len / 2.2);
}

/**
 * جمله‌شکن کرانه‌مند: روی . ! ؟ ؟\n و ؛ می‌شکند ولی عدد اعشاری (۱.۲۵) را نمی‌شکند.
 */
export function scanSentences(text) {
  const src = String(text || '');
  const out = [];
  let start = 0;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    let boundary = false;
    if (ch === '\n') boundary = true;
    else if (ch === '.' || ch === '!' || ch === '?' || ch === '؛') {
      const prev = src[i - 1] || '';
      const next = src[i + 1] || '';
      if (ch === '.' && /\d/.test(prev) && /\d/.test(next)) boundary = false;
      else boundary = true;
    }
    if (!boundary) continue;
    let j = i + 1;
    while (j < src.length && /\s/.test(src[j])) j++;
    const seg = src.slice(start, i + 1).trim();
    if (seg.length > 1) out.push({ text: seg.replace(/\s+/g, ' '), start, end: i + 1 });
    start = j;
    i = j - 1;
  }
  const tail = src.slice(start).trim();
  if (tail.length > 1) out.push({ text: tail.replace(/\s+/g, ' '), start, end: src.length });
  return out;
}

function hardSplit(sentence, maxChars) {
  const words = String(sentence).split(' ');
  const out = [];
  let buf = '';
  for (const w of words) {
    if (buf && (buf.length + w.length + 1) > maxChars) {
      out.push(buf);
      buf = w;
    } else {
      buf = buf ? `${buf} ${w}` : w;
    }
  }
  if (buf) out.push(buf);
  return out;
}

/**
 * چانک‌سازی جمله‌محور با overlap روی مرز جمله.
 * @returns {Array<{idx:number,nChunks:number,text:string,chars:number,estTokens:number,offset:number,overlapChars:number}>}
 */
export function chunkText(text, options = {}) {
  const cfg = { ...RAG_DEFAULTS, ...options };
  const clean = collapseSpaces(String(text || ''));
  if (clean.length < cfg.minChars) return [];

  const sentences = [];
  for (const s of scanSentences(clean)) {
    if (s.text.length > cfg.targetChars * 1.8) {
      for (const piece of hardSplit(s.text, cfg.targetChars)) sentences.push({ text: piece, start: s.start });
    } else {
      sentences.push(s);
    }
  }
  if (!sentences.length) return [];

  const chunks = [];
  let buf = [];
  let bufLen = 0;
  let bufStart = sentences[0]?.start ?? 0;
  let carry = '';
  let carryStart = bufStart;

  const flush = () => {
    const body = [carry, ...buf.map((s) => s.text)].filter(Boolean).join(' ').trim();
    if (body.length < cfg.minChars) {
      carry = '';
      buf = [];
      bufLen = 0;
      return;
    }
    chunks.push({
      idx: chunks.length,
      text: body,
      chars: body.length,
      estTokens: estimateTokens(body),
      offset: carryStart,
      overlapChars: carry.length,
    });
    // overlap: دنبالهٔ چانک قبلی از مرز جمله
    const tailStart = Math.max(0, body.length - cfg.overlapChars);
    const cut = body.indexOf(' ', body.lastIndexOf(' ', tailStart) + 1);
    carry = cut > 0 ? body.slice(cut + 1) : body.slice(tailStart);
    carryStart = bufStart;
    buf = [];
    bufLen = 0;
  };

  for (const s of sentences) {
    if (!buf.length) bufStart = s.start;
    if (bufLen + s.text.length + 1 > cfg.targetChars && bufLen >= cfg.minChars * 0.55) {
      flush();
      if (chunks.length >= cfg.maxChunks) {
        carry = '';
        break;
      }
    }
    buf.push(s);
    bufLen += s.text.length + 1;
  }
  flush();

  const kept = chunks.slice(0, cfg.maxChunks).map((c) => ({ ...c, nChunks: Math.min(chunks.length, cfg.maxChunks) }));
  // چانک‌های بسیار کوتاه انتهای سند را به قبلی بچسبان (نویز نباشد)
  if (kept.length >= 2 && kept[kept.length - 1].chars < cfg.minChars) {
    const last = kept.pop();
    const prev = kept[kept.length - 1];
    prev.text = `${prev.text} ${last.text}`.trim();
    prev.chars = prev.text.length;
    prev.estTokens = estimateTokens(prev.text);
  }
  return kept.map((c, i) => ({ ...c, idx: i }));
}

/** هدر استناد: آنچه مدل باید بداند داده از کجاست (grounding + مقابله با عددسازی). */
export function chunkHeader({ host = '', title = '', target = '', category = '', publishedHint = '', fetchedAt = 0 }) {
  const parts = [];
  if (host) parts.push(`منبع: ${host}`);
  if (title) parts.push(`عنوان: ${oneLine(title, 90)}`);
  if (target) parts.push(`هدف: ${target}`);
  if (category) parts.push(`دسته: ${category}`);
  if (publishedHint) parts.push(`تاریخ در متن: ${publishedHint}`);
  else parts.push('تاریخ در متن نامشخص');
  if (fetchedAt) parts.push(`برداشت: ${new Date(fetchedAt).toISOString().slice(0, 10)}`);
  return parts.join(' | ');
}

/** رکورد چانک برای D1 و برای دیتاست (schema_version ثابت تا مصرف‌کننده بشکند نه حدس بزند). */
export const SCHEMA_VERSION = 'qscanner-rag-v1';

export function chunkRecord(doc, chunk, { withHeader = true } = {}) {
  const header = chunkHeader(doc);
  const body = withHeader ? `${header}\n${chunk.text}` : chunk.text;
  return {
    schema_version: SCHEMA_VERSION,
    doc_id: doc.id ?? 0,
    source_key: doc.source_key,
    url: doc.url,
    host: doc.host,
    target: doc.target,
    category: doc.category,
    subcategory: doc.subcategory,
    title: doc.title || '',
    site_name: doc.site_name || '',
    lang: doc.lang || 'fa',
    idx: chunk.idx,
    n_chunks: chunk.nChunks,
    chars: body.length,
    est_tokens: estimateTokens(body),
    overlap_chars: chunk.overlapChars,
    offset: chunk.offset,
    body_chars: body.length,
    text: body,
    text_without_header: chunk.text,
    quality: Number(doc.quality || 0),
    published_hint: doc.published_hint || '',
    fetched_at: doc.fetched_at ? new Date(Number(doc.fetched_at)).toISOString() : null,
    embedding: null, // پر می‌شود: tools/hf_upload.py یا Workers AI
    meta: {
      title: doc.title || '',
      site_name: doc.site_name || '',
      city: doc.city || '',
      has_table: Boolean(doc.has_table),
      chunker: {
        target_chars: chunk.chars + chunk.overlapChars,
        overlap_chars: chunk.overlapChars,
        token_ratio: 2.2,
      },
    },
  };
}

/* ─────────────────────────── لایهٔ ۴: نمونهٔ آموزشی ─────────────────────────── */

export const TASK_CLASSIFY = 'classify';
export const TASK_GROUNDED_QA = 'grounded_extract';
export const TASK_UNCERTAINTY = 'abstain';

/** هر عدد در پاسخ باید در متن منبع باشد، وگرنه نمونه تولید نمی‌شود (§۸.۱ گزارش). */
export function groundedOk(completion, evidenceText) {
  const numbers = String(completion || '').match(/\d[\d.,]{1,}/g) || [];
  if (!numbers.length) return true;
  const hay = normalizeText(evidenceText);
  return numbers.every((n) => {
    const core = normalizeText(n.replace(/[.,]/g, ''));
    return core.length > 0 && hay.includes(core.replace(/\d/g, (d) => d));
  });
}

/**
 * پیش‌نویس نمونهٔ آموزشی. `labelStatus` تعیین‌کنندهٔ سرنوشتش است:
 *   verified   → وارد splittrain می‌شود
 *   auto_draft → فقط در `drafts/` (مطابق §۱۲: تحلیل تأییدنشده وارد دیتاست آموزش نشود)
 */
export function draftTrainPair(doc, chunk, { task = TASK_CLASSIFY, labelStatus = 'auto_draft', categories = [] } = {}) {
  const base = {
    schema_version: SCHEMA_VERSION,
    doc_id: doc.id ?? 0,
    chunk_idx: chunk.idx,
    url: doc.url,
    host: doc.host,
    target: doc.target,
    task,
    label_status: labelStatus,
    provenance: 'derived_from_source_text',
  };

  if (task === TASK_CLASSIFY) {
    const opts = (categories.length ? categories : ['price_list', 'market_report', 'specs', 'supplier_ad', 'other']).join(' | ');
    const reasons = [];
    if (Number(doc.has_table)) reasons.push('جدول قیمت در صفحه');
    if (doc.published_hint) reasons.push(`تاریخ «${doc.published_hint}» در متن`);
    if (chunk && /\d/.test(chunk.text)) reasons.push('دارای داده عددی');
    const prompt =
      `متن زیر از ${doc.host || 'یک منبع'} دربارهٔ «${doc.target || 'کالای صنعتی'}» است. ` +
      `دستهٔ آن را از میان این‌ها انتخاب کن: ${opts}. ` +
      'در خط اول فقط نام دسته و در خط دوم دلیل کوتاه بر پایهٔ شواهد موجود در متن بنویس.';
    const completion = `${doc.category}\n${reasons.length ? `شواهد: ${reasons.join('؛ ')}.` : 'شواهد صریح قیمت‌نامه یافت نشد؛ دسته از واژگان متن گرفته شده است.'}`;
    return { ...base, messages: [{ role: 'user', content: `${prompt}\n\n"""\n${chunk.text}\n"""` }], prompt, completion };
  }

  if (task === TASK_GROUNDED_QA) {
    const line = pickEvidenceLine(chunk.text);
    if (!line) return null;
    const prompt = `بر اساس متن منبع، دربارهٔ «${line.topic}» چه عدد یا اطلاعاتی ذکر شده؟ فقط از متن جواب بده و اگر نبود بگو در دسترس نیست.`;
    const completion = line.text;
    if (!groundedOk(completion, chunk.text)) return null;
    return {
      ...base,
      messages: [{ role: 'user', content: `${prompt}\n\n"""\n${chunk.text}\n"""` }],
      prompt,
      completion,
      evidence: { url: doc.url, quoted: true },
    };
  }

  // TASK_UNCERTAINTY: تمرین «نمی‌دانم» — ضدِ عددسازی
  if (hasPriceLike(chunk.text)) return null;
  const prompt = `پرسش: دقیقاً قیمت روز ${doc.target || 'این کالا'} چقدر است؟\nمتن منبع:\n"""\n${chunk.text}\n"""`;
  const completion =
    'در این منبع عدد قیمتِ روز یافت نشد؛ بنابراین پاسخ قابل‌استنادی ندارم. برای قیمت روز باید منبع دارای جدول قیمت یا گزارش روزانه بررسی شود.';
  return { ...base, messages: [{ role: 'user', content: prompt }], prompt, completion };
}

function hasPriceLike(text) {
  return /قیمت\s*:?\s*[\d۰-۹]|[\d۰-۹][\d۰-۹.,]*\s*(?:تومان|ریال|توم)/i.test(String(text || ''));
}

/** برداشت یک خط شاهد که خودش در متن است (نه بازنویسی). */
export function pickEvidenceLine(text) {
  const lines = String(text || '')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.length > 12 && /\d/.test(l) && /قیمت|تومان|ریال|تن|کیلو|kg|price/i.test(l));
  if (!lines.length) return null;
  const line = lines.sort((a, b) => b.length - a.length)[0].slice(0, 320);
  const topicMatch = line.match(/(میلگرد|ورق|تیرآهن|پروفیل|لوله|شمش|ضایعات|مس|برنج|آلومینیوم|استیل)/i);
  return { topic: topicMatch ? topicMatch[0] : 'کالا', text: line };
}
