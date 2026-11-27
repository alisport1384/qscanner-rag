-- ─────────────────────────────────────────────────────────────────────────────
-- دادهٔ آزمایشیِ محلی (فقط برای دیتابیس local).
--
-- هدف: وقتی موتورهای جست‌وجو از بستر توسعه در دسترس نیستند (چالش ۲۰۲/تایم‌اوت)،
-- باز هم بتوان مسیرِ واقعیِ Worker را از «برداشت‌شده» تا «بسته و payload» آزمود:
-- مخزن rows خام می‌سازد و بعد cron/trigger خودش پاک‌سازی، چانک و بسته‌بندی را اجرا می‌کند.
--
-- اجرا:  npx wrangler d1 execute qscanner_rag --local --file=tools/dev-fixture.sql
-- این فایل هیچ‌وقت به دیتابیس --remote نباید زده شود.
-- ─────────────────────────────────────────────────────────────────────────────

INSERT OR IGNORE INTO sources (
  key, url, kind, part, host, name, readable, state, depth, is_inner, hinted,
  origin, matched_target, provider, docs_total, harvest_tries, harvest_failures,
  harvest_interval_ms, next_harvest_at, verified_at, discovered_at, updated_at
) VALUES
 ('site:ahan-dev.example|price', 'https://ahan-dev.example/price/milgard', 'site', 0, 'ahan-dev.example', 'آهن نمونه (دِو)', 1, 'ok', 0, 0, 0, 'search', 'rebar', 'ddg-lite', 0, 0, 0, 86400000, 0, 1795800000000, 1795800000000, 1795800000000),
 ('telegram:dev_steel_channel', 'https://t.me/dev_steel_channel', 'telegram', 1, 't.me', 'کانال نمونهٔ فولاد', 1, 'ok', 0, 0, 0, 'directory', 'steel', 'mojeek', 0, 0, 0, 86400000, 0, 1795800000000, 1795800000000, 1795800000000);

-- سه ردیف خام: دو تا مستقل، یکی نیمه‌تکراریِ اولی (باید در حالت duplicate بماند)
INSERT OR IGNORE INTO docs (
  doc_key, source_key, url, host, target, title, text, raw_head, raw_len, text_len,
  content_hash, sig, dup_of, quality, signals, status, reject_reason, batch_id,
  chunk_count, fetched_at, first_seen_at, updated_at
) VALUES
 ('site:ahan-dev.example|price|2026-11-27', 'site:ahan-dev.example|price', 'https://ahan-dev.example/price/milgard', 'ahan-dev.example', 'rebar',
  'قیمت میلگرد آجدار A400 سایز 16',
  'جدول قیمت میلگرد آجدار A400 سایز 16 کارخانه اهراز به شرح زیر است. قیمت هر کیلوگرم میلگرد A400 سایز 16 امروز 25 هزار و 400 تومان اعلام شد. قیمت میلگرد سایز 18 نیشابور 24 هزار و 900 تومان است. قیمت تیرآهن 14 اهراز هر کیلوگرم 28 هزار تومان. نمایندگی فروش و توزیع عمده مقاطع فولادی در اصفهان، ارسال با باربری و صدور پیش فاکتور رسمی. برای استعلام نرخ روز با شماره 09121234567 تماس بگیرید یا به ایمیل sales@ahan-dev.example بنویسید. قیمت ها هر روز در ساعت 11 به روز می شود و مابه التفاوت در فاکتور لحاظ می گردد. جدول شامل میلگرد شش متری و دوازده متری است و موجودی انبار به تفکیک سایز ذکر شده است.',
  'جدول قیمت میلگرد آجدار A400 سایز 16 کارخانه اهراز به شرح زیر است.', 620, 620,
  '', '', NULL, 0, '{}', 'raw', '', 0, 0, 1795800000000, 1795800000000, 1795800000000),

 ('telegram:dev_steel_channel|msg101', 'telegram:dev_steel_channel', 'https://t.me/dev_steel_channel/101', 't.me', 'steel',
  'بازار ورق و تیرآهن امروز',
  'گزارش بازار ورق سیاد ST12 با ضخامت 1.25 میلی متر هر تن 33 میلیون تومان و ورق گالوانیزه رنگی هر برگ 420 هزار تومان است. تیرآهن 16 اهراز تنی 34 میلیون تومان. بلوم وارداتی با قیمت 31 میلیون تومان عرضه می شود. قراضه سنگین هر تن 15 میلیون تومان. قیمت ها بر اساس نرخ روز بورس کالا و بازار داخلی محاسبه شده و برای خرید عمده تخفیف حجمی دارد. اطلاعات تکمیلی در کانال و آدرس iron-dev.example در دسترس است. تماس با کارشناس فروش 02188776655.',
  'گزارش بازار ورق سیاد ST12 با ضخامت 1.25 میلی متر.', 460, 460,
  '', '', NULL, 0, '{}', 'raw', '', 0, 0, 1795800000000, 1795800000000, 1795800000000),

 ('site:ahan-dev.example|price-copy|2026-11-27', 'site:ahan-dev.example|price', 'https://ahan-dev.example/price/milgard?utm=copy', 'ahan-dev.example', 'rebar',
  'قیمت میلگرد آجدار A400 سایز 16 (بازنشر)',
  'جدول قیمت میلگرد آجدار A400 سایز 16 کارخانه اهراز به شرح زیر است. قیمت هر کیلوگرم میلگرد A400 سایز 16 امروز 25 هزار و 400 تومان اعلام شد. قیمت میلگرد سایز 18 نیشابور 24 هزار و 900 تومان است. قیمت تیرآهن 14 اهراز هر کیلوگرم 28 هزار تومان. نمایندگی فروش و توزیع عمده مقاطع فولادی در اصفهان، ارسال با باربری و صدور پیش فاکتور رسمی. برای استعلام نرخ روز تماس بگیرید. قیمت ها هر روز در ساعت 11 به روز می شود و مابه التفاوت در فاکتور لحاظ می گردد. جدول شامل میلگرد شش متری و دوازده متری است.',
  'جدول قیمت میلگرد آجدار A400 سایز 16 کارخانه اهراز.', 600, 600,
  '', '', NULL, 0, '{}', 'raw', '', 0, 0, 1795800000000, 1795800000000, 1795800000000);

SELECT 'sources' AS t, COUNT(*) AS n FROM sources
UNION ALL SELECT 'docs_raw', COUNT(*) FROM docs WHERE status = 'raw'
UNION ALL SELECT 'targets', COUNT(*) FROM targets;
