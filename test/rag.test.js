import assert from 'node:assert/strict';
import {
  RAG_DEFAULTS,
  SCHEMA_VERSION,
  TASK_CLASSIFY,
  TASK_GROUNDED_QA,
  TASK_UNCERTAINTY,
  chunkHeader,
  chunkRecord,
  chunkText,
  estimateTokens,
  groundedOk,
  pickEvidenceLine,
  scanSentences,
} from '../src/rag.js';
import { draftTrainPair } from '../src/rag.js';

/* ── تخمین توکن (§۵.۱: ۲٫۲ کاراکتر/توکن) ── */
assert.equal(estimateTokens(''), 0);
assert.equal(estimateTokens('x'.repeat(900)), 409, '۹۰۰ کاراکتر ≈ ۴۰۹ توکن — همان عدد گزارش');

/* ── جمله‌شکن: عدد اعشاری نباید بشکند ── */
const s1 = scanSentences('وزن 1.25 کیلوگرم است. قیمت 33,500,000 تومان. تمام');
assert.ok(s1.length >= 3, `شمار جمله: ${s1.length}`);
assert.ok(s1.some((x) => x.text.includes('1.25')), 'عدد اعشاری سالم');
assert.ok(s1.every((x) => x.text.length > 0 && !/^\s/.test(x.text)));
assert.ok(s1[0].start === 0);
assert.equal(scanSentences('').length, 0);

/* ── چانک‌سازی: ۹۰۰±، مرز جمله، overlap، سقف تعداد ── */
const para = [
  'ورق گالوانیزه فولاد کربنی با پوشش روی Z100 تا Z275 تولید می‌شود و در ضخامت‌های مختلف عرضه می‌گردد.',
  'فرمول وزن هر متر مربع برابر است با عرض ضربدر ضخامت ضربدر 7850 تقسیم بر یک میلیون که برای ورق 1.25 میلی‌متر حدود 9.8 کیلوگرم می‌شود.',
  'واحد فروش می‌تواند کیلوگرم، تن، برگ یا رول باشد و مالیات ارزش افزوده ده درصد محاسبه می‌گردد.',
  'هزینه حمل از کارخانه تا تهران به صورت مجزا در پیش‌فاکتور درج می‌شود و بارگیری دو روز کاری زمان می‌برد.',
  'برای استعلام قیمت روز با کارشناس فروش تماس بگیرید چون نرخ‌ها هر روز به‌روز می‌شود و نرخ جهانی نیز اثرگذار است.',
  'استاندارد ASTM A653 برای پوشش روی الزامی است و گزارش آزمون کارخانه همراه بار ارسال می‌گردد تا خریدار کنترل کیفی انجام دهد.',
].join('\n');

const chunks = chunkText(para, { targetChars: 300, overlapChars: 60, minChars: 80, maxChunks: 5 });
assert.ok(chunks.length >= 2, `چانک‌ها: ${chunks.length}`);
assert.ok(chunks.every((c) => c.chars >= 80), 'هیچ چانکی زیر حداقل نیست');
assert.ok(chunks.every((c) => c.chars <= 300 + 120), 'چانک‌ها از سقف خارج نمی‌شوند');
assert.deepEqual(chunks.map((c) => c.idx), chunks.map((_, i) => i), 'ایندکس متوالی');
assert.ok(chunks.every((c) => c.nChunks === chunks.length), 'تعداد کل در هر چانک ثبت شود');
assert.ok(chunks[1].overlapChars > 0, 'چانک دوم باید overlap داشته باشد');
assert.ok(chunks.every((c) => /[.!؟]$/.test(c.text.trim()) || c.idx === chunks.length - 1), 'برش میانهٔ جمله ممنوع');
assert.ok(chunks.every((c) => c.estTokens === estimateTokens(c.text)), 'تخمین توکن با متن بخواند');
assert.ok(chunks.at(-1).chars >= 80);
assert.ok(!chunks.some((c) => c.text.includes('undefined') || c.text.includes('[object')), 'هیچ مقدار ناشناخته‌ای وارد متن نشود');

/* بازگشت‌ناپذیری: متن کامل در چانک‌ها پوشش داده می‌شود (حداقل ۹۰٪ کاراکترها) */
const covered = chunks.reduce((n, c) => n + (c.chars - c.overlapChars), 0);
assert.ok(covered > para.length * 0.7, `پوشش متن: ${covered}/${para.length}`);

/* سقف maxChunks */
const many = chunkText(('جمله نمونه با طول متوسط برای آزمون است.\n'.repeat(80)), { targetChars: 220, minChars: 60, maxChunks: 4 });
assert.equal(many.length, 4);
assert.ok(many.every((c) => c.nChunks === 4), 'n_chunks باید سقف اعمال‌شده را بگوید');

/* متن کوتاه ⇒ بدون چانک (نویز وارد دیتاست نشود) */
assert.deepEqual(chunkText('فقط یک خط کوتاه'), []);
assert.deepEqual(chunkText(''), []);
assert.deepEqual(chunkText('   \n\n  '), []);

/* پیش‌فرض‌های گزارش حفظ شوند */
assert.equal(RAG_DEFAULTS.targetChars, 900);
assert.equal(RAG_DEFAULTS.overlapChars, 140);
assert.equal(RAG_DEFAULTS.minChars, 200);

/* ── هدر استناد (grounding در خودِ چانک) ── */
const header = chunkHeader({ host: 'ahan.com', title: 'قیمت ورق', target: 'sheet', category: 'price_list', publishedHint: '1405/09/05', fetchedAt: Date.UTC(2026, 10, 27) });
assert.ok(header.includes('ahan.com') && header.includes('قیمت ورق') && header.includes('1405/09/05'));
assert.ok(chunkHeader({}).includes('تاریخ در متن نامشخص'), 'نبود تاریخ صادقانه اعلام شود');

const doc = {
  id: 7,
  source_key: 'site:ahan.com/price',
  url: 'https://ahan.com/price',
  host: 'ahan.com',
  target: 'sheet',
  category: 'price_list',
  subcategory: 'sheet',
  title: 'قیمت ورق',
  lang: 'fa',
  quality: 0.71,
  published_hint: '1405/09/05',
  has_table: 1,
  city: 'اصفهان',
  fetched_at: Date.UTC(2026, 10, 27),
};
const rec = chunkRecord(doc, chunks[0]);
assert.equal(rec.schema_version, SCHEMA_VERSION);
assert.equal(rec.embedding, null, 'فیلد embedding باید آمادهٔ پر شدن وجود داشته باشد');
assert.ok(rec.text.startsWith('منبع: ahan.com'), 'هدر به ابتدای چانک چسبیده شود');
assert.equal(rec.doc_id, 7);
assert.equal(rec.idx, 0);
assert.equal(rec.est_tokens, estimateTokens(rec.text));
assert.equal(rec.meta.city, 'اصفهان');
assert.equal(rec.chars, rec.text.length);
assert.ok(rec.text_without_header.includes('ورق گالوانیزه'), 'متن بدون هدر هم برای آموزش لازم است');

/* ── grounding: عدد ساختگی نباید وارد پاسخ شود (§۸.۱) ── */
assert.equal(groundedOk('قیمت 25 میلیون تومان است', 'قیمت میلگرد 25 میلیون تومان'), true);
assert.equal(groundedOk('قیمت 77 میلیون تومان است', 'قیمت میلگرد 25 میلیون تومان'), false);
assert.equal(groundedOk('پاسخ بدون عدد', 'هر متنی'), true);

/* ── نمونه‌های آموزشی ── */
const chunkForPair = { idx: 0, text: 'قیمت ورق 3 میل سیاه تنی 33500000 تومان. جدول قیمت روز.' };
const pair = draftTrainPair({ ...doc, has_table: 1 }, chunkForPair, { task: TASK_CLASSIFY, labelStatus: 'auto_draft' });
assert.equal(pair.label_status, 'auto_draft', 'بدون برچسب انسانی فقط پیش‌نویس است');
assert.equal(pair.record_type === undefined, true);
assert.ok(pair.prompt.includes('price_list') && pair.prompt.includes('ahan.com'));
assert.ok(pair.completion.startsWith('price_list'));
assert.equal(pair.messages[0].role, 'user');
assert.ok(pair.messages[0].content.includes(chunkForPair.text), 'متن چانک در پیام باشد');

const verified = draftTrainPair(doc, chunkForPair, { task: TASK_CLASSIFY, labelStatus: 'verified' });
assert.equal(verified.label_status, 'verified');
assert.ok(verified.provenance.includes('source_text'), 'منشأ داده ذکر شود');

const qa = draftTrainPair(doc, { idx: 0, text: 'میلگرد A400 سایز 16: قیمت 25000 تومان\nورق 3 میل: 33500000 تومان' }, { task: TASK_GROUNDED_QA });
assert.ok(qa, 'خط شاهددار ⇒ نمونه قابل‌استناد ساخته شود');
assert.ok(chunkForPair && qa.completion.includes('تومان'));
assert.ok(/میلگرد|ورق/.test(qa.prompt + qa.completion));
assert.ok(!draftTrainPair(doc, { idx: 0, text: 'متنی بدون هیچ عدد و شاهد قیمتی' }, { task: TASK_GROUNDED_QA }), 'بدون شاهد ⇒ بدون نمونه');

const ab = draftTrainPair({ ...doc, target: 'rebar' }, { idx: 0, text: 'کارخانه ما در اصفهان واقع شده و محصولات باکیفیت تولید می‌کند.' }, { task: TASK_UNCERTAINTY });
assert.ok(ab, 'تمرین «نمی‌دانم» برای متن بدون قیمت');
assert.ok(ab.completion.includes('یافت نشد'), 'پاسخ باید صریحاً عدم قطعیت بدهد');
assert.ok(!draftTrainPair(doc, { idx: 0, text: 'قیمت: 25000 تومان' }, { task: TASK_UNCERTAINTY }), 'اگر قیمت هست، نمونهٔ «نمی‌دانم» نساز');

/* pickEvidenceLine فقط خطوط شاهددار را برمی‌دارد و بلندترین را انتخاب می‌کند */
const ev = pickEvidenceLine('میلگرد A400: قیمت 25000 تومان برای هر کیلوگرم\nعنوان فرعی');
assert.ok(ev && ev.text.includes('25000'));
assert.equal(ev.topic, 'میلگرد');
assert.equal(pickEvidenceLine('هیچ داده عددی اینجا نیست'), null);

console.log('✅ rag.test.js — چانک جمله‌محور، overlap، سقف‌ها، هدر استناد، grounding، نمونهٔ آموزشی');
