# BUILD.md — سندِ ساخت، مراحل، اهداف و جزئیاتِ QScanner-RAG

> این فایل **منبعِ واحدِ حقیقت** برای ساخت، دیپلوی، عیب‌یابی و تغییرِ رفتار است. هر نامِ تابع، هر
> مسیر و هر عدد در آن از **خودِ کد** گرفته و با `python3 tools/check_docs.py check` سنجیده می‌شود؛
> عددِ زندهٔ §۲۰ هم با `tools/check_docs.py status` از API بازتولید می‌شود. اگر چیزی در کد عوض شد و
> سند نه، این اسکریپت قرمز می‌شود.

| می‌خواهی… | بخوان |
|---|---|
| بفهمی چرا این پروژه هست و چه چیزی **نیست** | §۱ • §۲ |
| معماری و مدلِ داده | §۳ • §۴ |
| عمرِ یک سند (کدام تابع، چه سقفی) | §۵ |
| قوانینِ پاک‌سازی و کیفیت | §۶ |
| قطعه‌بندی RAG و نمونه‌های آموزشی | §۷ |
| لایه‌های دیتاست و قراردادِ ارسال | §۸ • §۹ |
| خودکارسازی و ریتم | §۱۰ |
| کلیدها کجا هستند و چطور چرخانده می‌شوند | §۱۱ |
| پنل، قفلِ ورود، خودآزمایی | §۱۲ • §۱۳ • §۱۴ |
| ساختن از صفر | §۱۵ |
| کارهای روزمره | §۱۶ |
| چیزی خراب است | §۱۷ |
| تست‌ها، سقف‌ها، عددِ امروز، کارهای باز | §۱۸ • §۱۹ • §۲۰ • §۲۱ |

---

## ۱) اهداف

۱. **دادهٔ فارسیِ زنده و تخصصی** برای fine-tune کردنِ Qwen: قیمت، موجودی، مشخصهٔ فنی، جدولِ مقاطع
   فولادی و گفت‌وگوی بازار آهن ایران — نه ویکی‌پدیا، نه کتاب.
۲. **بی‌وقفه و بی‌دخالت**: کشفِ منبع تازه، راستی‌آزمایی، برداشت، پاک‌سازی، قطعه‌بندی، بسته‌بندی و
   ارسال همگی خودکارند. تنها ورودیِ انسانی «دیدن» است و (اختیاراً) «تغییرِ ریتم».
۳. **قابلِ اتکا روی پلن‌های رایگان**: Cloudflare Workers/D1/KV + GitHub Actions + Hugging Face، هر
   مرحله زیرِ سقفِ پلن (§۱۹).
۴. **دادهٔ تمیز مهم‌تر از دادهٔ زیاد است**: بدونِ تگ HTML، باقی‌ماندهٔ CSS، خطِ تکراری، فوترِ تماس و
   شمارهٔ تماسِ فاش — ولی عددِ قیمت، تاریخ و کدِ محصول باید **بماند**. این مرز، دلیلِ وجودیِ §۶ است.
۵. **هیچ رازی در مخزن نباشد** و Worker هرگز به‌تنهایی نتواند چیزی منتشر کند (§۱۱).
۶. **سامانه خودش را بسنجد**: `preflight` با چراغ‌هایِ پویا (§۱۴)، از نوشتنِ واقعی روی D1/KV تا بسته‌ای که بیش
   از ۲۴ ساعت گیر کرده باشد.

## ۲) چیزهایی که عمداً انجام نمی‌دهیم

- **بایگانی نکردن در D1**: D1 یک صف است. payloadِ هر بسته پس از `acked` پاک می‌شود؛ بایگانی در HF است.
- **کَندنِ بی‌رحمانه نیست**: هر منبع حداکثر یک صفحه در هر تیک، `Retry-After`/۴۲۹ → کول‌داونِ میزبان،
  احترامِ ساده به `robots.txt`، و سقفِ `HARVEST_PER_TICK`.
- **سرخ‌کردنِ PII در زمانِ ذخیره نیست**: شمارهٔ تماس/ایمیل/اسکای‌پ در **لبهٔ انتشار** سرخ می‌شود (§۶)،
  تا دادهٔ خام برای ممیزی دست‌نخورده بماند.
- **قفل روی API نیست**: دروازهٔ رمز فقط HTMLِ پنل را می‌پوشاند (§۱۳) تا کرون و Actions هرگز نشکنند.
- **توکنِ HF در Worker نیست**: انتشار فقط از Actions (§۱۱).
- **وابستگیِ بیرونی در پنل نیست**: یک فایل HTML مستقل، RTL، بدونِ CDN/فونت/اسکریپتِ خارجی.
- **مشتری‌محور نیست**: هیچ داده‌ای فروخته/نمایشِ عمومی داده نمی‌شود؛ دیتاست خصوصی است.

## ۳) معماری

```
            ┌──────────────── Cloudflare Worker: qscanner-rag ────────────────┐
cron */5 ──►│ runTick: search → harvest → rag → export → idle (یک فاز/تیک)  │
            │   runDiscoverySlice  runHarvestSlice  runRagSlice   packBatch   │
            │        │                  │                │             │      │
            │        ▼                  ▼                ▼             ▼      │
            │   sources/search_tasks   docs(raw)      chunks    export_batches(open)
            │                                                          ▲       │
  GET /api/* (توکن) ──────────────────── پنل public/index.html ──────┘       │
  GET /  (اگر قفل روشن باشد → فرمِ ورود، access.js + PANEL_KV)                 │
            └────────────────────────────────────────────────────────────────┘
                              │ GET /api/export/payload  (NDJSON صفحه‌ای + manifest)
                              ▼
            GitHub Actions: hf-upload.yml (cron */10) → tools/hf_upload.py
                              │  upload_folder → commit → خواندنِ sha از راه دور → uploaded → ack
                              ▼
            Hugging Face: AliErfun/AAIP-iron-data   (raw | clean | rag | train + README.md)
```

سه جزء مستقل که همدیگر را فقط با HTTP+D1 می‌بینند: **Worker** تولید می‌کند، **Actions** ارسال می‌کند،
**پنل** تماشا/دستور می‌دهد. حافظهٔ مشترک ندارند؛ همه‌چیز از D1 و `meta` خوانده می‌شود.

## ۴) مدلِ داده (D1 — ۹ جدول، ۱۵ نمایه)

| جدول | نقش | ستون‌های کلیدی |
|---|---|---|
| `meta` | حالت، تنظیمات، مصرفِ روزانه، پشتیبانِ قفل | `key`: `scanner_config` • `scanner_state` • `usage_daily` • `engine_stats` • `host_cooldowns` • `panel_password` |
| `counters` | شمارنده‌های تجمعی (پنج عدد پنل) | `name` (۲۰ نامِ ثابت در `COUNTER_NAMES`) • `value` |
| `targets` | هدف‌های کشف (میلگرد، ورق، تیرآهن، …) | `key` • `keywords` • `synonyms` • `negative` • `part` • `enabled` • `cycle_id` |
| `sources` | هر میزبان/کانال | `key` • `url` • `kind` • `state` • `readable` • `priority` • `verify_tries` • `next_harvest_at` • `last_error`(→`note`) |
| `search_tasks` | صفِ پرسش‌ها | `query` • `provider` • `status` • `attempts` • `due_at` |
| `docs` | هر سند = یک صفحه | `doc_key` • `content_hash` • `sig` • `status` • `quality` • `category` • `batch_id` • `text_len` • `raw_len` |
| `chunks` | قطعه‌های استنادپذیر | `chunk_key` • `doc_id` • `idx` • `n_chunks` • `est_tokens` • `overlap_chars` • `batch_id` |
| `labels` | برچسبِ انسانی | `doc_id` • `verdict` • `category` • `answer` • `note` • `reviewer` |
| `export_batches` | بسته‌های ارسال | `status` • `records` • `docs_rows` • `chunks_rows` • `bytes` • `sha256` • `layers` • `packed_at` • `uploaded_at` • `acked_at` • `purged_rows` • `note` |

معنایِ ستون‌هایِ بسته که معمولاً اشتباه خوانده می‌شوند: `docs_rows`/`chunks_rows` = چیزی که **چیده
شده** (از `packBatch`)، `records` = چیزی که **واقعاً روی HF نشسته** (فقط `markUploaded` آن را پر می‌کند)،
`bytes` در زمانِ بسته‌بندی برآوردِ حجمِ ردیف‌هاست و بعد از آپلود با حجمِ واقعیِ payload یکی می‌شود.
پس «بستهٔ باز با `records: 0`» خطا نیست؛ یعنی هنوز کسی آن را نبرده — پنل هم به‌جای صفر، «پس از
آپلود» نشان می‌دهد تا با «بستهٔ خالی» اشتباه نشود.

قاعدهٔ طلایی: `docs.batch_id` / `chunks.batch_id` **قفلِ بسته** است. تا یک ردیف در بستهٔ `open`/`uploaded`
است به بستهٔ دیگری نمی‌رود؛ با `failBatch` آزاد می‌شود (§۱۶.۴). جدولِ `sources` ستونِ `last_error` ندارد
و خطا در `note` می‌نشیند؛ `export_batches` هم ستونِ `state` ندارد و نامِ درست `status` است.

## ۵) عمرِ یک سند

| # | فاز | تابع (فایل) | ورودی ← خروجی | سقفِ هر تیک (var) |
|---|---|---|---|---|
| ۱ | کشف | `runDiscoverySlice` (finder.js) | `search_tasks` → نتایجِ موتور → `sources` با `state='new'` | `SEARCH_QUERIES_PER_TICK=5` |
| ۲ | راستی‌آزمایی | `judgePage` (verifier.js) + `isDirectoryHost`/`classifyLink` | خواندنِ یک صفحهٔ نمونه → `state='ok'` یا `rejected` | `VERIFIES_PER_TICK=8` |
| ۳ | برداشت | `runHarvestSlice` (harvest.js) | HTML → `page.text` + `raw_head` → `docs` با `status='raw'` | `HARVEST_PER_TICK=6` • timeout `FETCH_TIMEOUT_MS=9000` |
| ۴ | پاک‌سازی/طبقه‌بندی | `processRawDoc` (pipeline.js) | `scrub` → `classifyDoc` → `qualityScore` → `ready` / `rejected` / `duplicate` | `RAG_DOCS_PER_TICK=5` • آستانه `MIN_READY_QUALITY=0.34` |
| ۵ | قطعه‌بندی | `runRagSlice` → `chunkText`/`chunkRecord` (rag.js) | `chunks` تازه + کلیدها در `meta` | همان `RAG_DOCS_PER_TICK=5` |
| ۶ | بسته‌بندی | `packBatch` (export.js) | `batch_id=0 AND status='ready'` → بستهٔ `open` | `EXPORT_ROWS_PER_BATCH=500` • فقط اگر `dueUpload` |
| ۷ | سروِ payload | `batchPayload` (export.js) | NDJSON صفحه‌ای (`offset`، `limit ≤ 1000`) + manifest | — |
| ۸ | ارسال | `upload_to_hf` (tools/hf_upload.py) | payload → JSONL در `hf-staging/<batch>/` → `upload_folder` | ۳ تلاش با backoff |
| ۹ | تأییدِ راه دور | `check_remote` (همان فایل) | مقایسهٔ اندازه/تعداد با `https://huggingface.co/api/datasets/<repo>/tree/main?recursive=true` | — |
| ۱۰ | ack | `ackBatch` (export.js) | `status='acked'` + پاک‌شدنِ ردیف‌ها + شمارنده‌ها (`records_uploaded` و…) | — |

`runTick` (tick.js) یک فاز را در هر تیک انجام می‌دهد و با `TICK_BUDGET_MS=180000` یا
`MAX_SUBREQUESTS_PER_TICK=40` متوقف می‌شود؛ خلاصه در `meta.scanner_state.last_tick_summary` می‌نشیند
و پنل همان را نشان می‌دهد. `TICK_PHASES` ترتیبِ فازها را ثابت می‌کند.

## ۶) پاک‌سازی — چرا و چطور

هر قانون یک باگِ واقعیِ میدانی را بسته است.

| قانون | کجا | چرا |
|---|---|---|
| حذفِ تگ با رجیکسِ **کرانه‌دار** و `stripSilentBlocks` برای `<script>/<style>` | `stripMarkup` (clean.js)، `verifier.js` | HTMLِ واقعیِ CMSها رجیکسِ حریص را می‌شکست و ۲۸ خطِ زباله می‌گذاشت؛ حالا اگر کرانه رد شد، خط دور ریخته می‌شود نه اینکه کل سند خراب بماند |
| `isCodeLine` + قاعدهٔ «خطِ دارای فارسی کد نیست» | clean.js | `{margin:0}`، `display:flex` و `!important` از CSS به بدنه می‌چکید (باقی‌ماندهٔ CSS: ۲۸ → ۰) |
| حذفِ خط‌های تکراری روی **خطِ نرمال‌شده** | `dropBoilerplate` | یک منوی کناری ۱۶ بار در یک سند تکرار شده بود؛ تطبیقِ `normStr(line)` قبل از `scrub` |
| خطِ فقط-تماس | `isContactOnlyLine` + `CONTACT_ONLY_RE` | فوترها («تلفن: ۰۲۱… نمبر: …»)؛ تبدیلِ رقمِ فارسی→لاتین، ردِ الگوی تاریخ، سپس ≥ ۹ رقمِ پشتِ هم |
| حذفِ ناوبری/بنر/دانلودِ اپ | `dropBoilerplate` | منو و بنر محتوا نیست (نمونه: صفحهٔ تبلیغ «بله») |
| سرخ‌کردنِ PII در **لبهٔ انتشار** | `pubText`/`pubBlock`، یادداشتِ `contact_redaction` | دادهٔ خام باید برای ممیزی دست‌نخورده بماند؛ پاک‌سازیِ زمانِ ذخیره بازگشت‌ناپذیر بود |
| کیفیتِ چندآینه‌ای | `qualityScore` | طول، چگالی عدد، جدول، تاریخ، تازگی، نسبتِ فارسی؛ زیر `MIN_READY_QUALITY=0.34` → `rejected` |
| شبه‌تکراری با MinHash | `signature`/`isNearDuplicate` | `MINHASH_PERM=8` روی خط‌های منظم‌شده، پنجره `DEDUP_WINDOW=600`، آستانه `DEDUP_MIN_SIMILARITY=0.72`؛ سندِ تکراری به بسته نمی‌رود |
| تکرارِ دقیق | `content_hash` + `docKeyOf` | `docs_duplicate`؛ ردیفِ تکراری `status='duplicate'` با ارجاع |
| زبان | `detectLang` | فقط فارسی پیش می‌رود |

## ۷) قطعه‌بندی RAG و نمونه‌های آموزشی

- `chunkText` جمله‌محور است (`splitSentences`) تا جدولِ قیمت نصف نشود: `CHUNK_TARGET_CHARS=900`،
  `CHUNK_OVERLAP_CHARS=140`، `CHUNK_MIN_CHARS=200`، `MAX_CHUNKS_PER_DOC=20`.
- `chunkHeader` به هر چانک «منبع/تاریخ/دسته» می‌چسباند تا استناد گم نشود.
- `estimateTokens` محافظه‌کارانه: `chars / 2.2` (تخمینِ حروفِ فارسی به توکن).
- `SCHEMA_VERSION` در هر رکورد است؛ تغییرِ ساختار = نسخهٔ تازه.
- سه نوع نمونه: `TASK_CLASSIFY`، `TASK_GROUNDED_QA`، `TASK_UNCERTAINTY`؛ پاسخ‌ها فقط از
  `draftTrainPair`/`pickEvidenceLine` ساخته می‌شوند و اگر `groundedOk` شواهد را کافی نبیند، جواب
  «نمی‌دانم» است — نه توهّم.

## ۸) لایه‌های دیتاست روی Hugging Face

`EXPORT_LAYERS = ['raw','clean','rag','train']` — هر لایه یک config/زیرپوشه:

| لایه | فایل | کاربرد |
|---|---|---|
| `raw` | `raw/docs.jsonl` | متنِ بدونِ سرخ‌کردن؛ فقط برای ممیزیِ خودِ سامانه |
| `clean` | `clean/docs.jsonl` | پیش‌فرضِ continued-pretraining (پاک‌سازی + سرخ‌کردن + متاداده) |
| `rag` | `rag/chunks.jsonl` | چانک‌های استنادپذیر برای retrieval |
| `train` | `train/*.jsonl` | جفت‌های instruction/response؛ سهمِ `keep`شده‌ها با برچسبِ انسانی زیاد می‌شود |
| — | `README.md` | کارتِ دیتاست (فارسی): روش، لایه‌ها، سقف‌ها، اخطارها |
| — | `manifest.json` | `batch`، شمارها، `sha256` (از `manifestSignature`)، `schema`، `generated_at` |

خواندن: `load_dataset("AliErfun/AAIP-iron-data", "rag", token=True)`.

## ۹) قراردادِ ارسال — چرا ack آخرین کار است

ترتیبِ اجباری در `tools/hf_upload.py`:

۱. دروازهٔ ریتم (`--only-when-due`): اگر `dueUpload` بگوید نه **و** بستهٔ `open` نباشد → `exit 0` بی‌خطا.
۲. `check_hf_deps()` و `check_hf_token()` (شکلِ توکن + تطبیقِ namespace با مخزن) — **پس از** دروازه، تا
   کرونِ بی‌کار سبز بماند.
۳. `GET /api/export/payload` صفحه‌ای → `hf-staging/<batch>/` (فایل‌های JSONL + manifest).
۴. `upload_folder` با ۳ تلاش و backoff، فقط برای خطای گذرا (`transient_error`: ۴۲۹ / ۵xx / timeout؛
   **هرگز** ۴۰۱/۴۰۴/۴۲۲ را تکرار نمی‌کند).
۵. `check_remote()`: اندازه/تعدادِ فایل‌ها با درختِ `main` — جور نبود، ack **نه**.
۶. `POST /api/export/uploaded` (گزارشِ `records`/`bytes`/`sha256`).
۷. `POST /api/export/ack` → پاک‌شدنِ ردیف‌ها و شمارنده‌ها.

- هر `SystemExit` در هر مرحله → `POST /api/export/fail` تا قفلِ ردیف‌ها آزاد شود. هیچ خطایی داده را گم نمی‌کند.
- شمارنده‌ها فقط از گزارشِ آپلودر بالا می‌روند؛ ackِ بستهٔ گزارش‌نشده داده نمی‌سازد.
- `--dry-run` مراحل ۳ تا ۷ را نمی‌سازد/نمی‌فرستد (پیش‌نمایشِ آمار).

## ۱۰) خودکارسازی و ریتم

| چیز | کجا | جزئیات |
|---|---|**ریتم بدونِ `ADMIN_TOKEN` (تجربۀ ۲۸/۱۱):** `POST /api/config` توکنِ ادمین می‌خواهد؛ اگر نبود،
خودِ همان `scanner_config` یک ردیفِ JSON در جدولِ `meta` است و با D1 قابلِ ویرایش:

```bash
npx wrangler d1 execute qscanner_rag --remote --command \
  "UPDATE meta SET value = json_set(value, '$.refresh_hours', 8, '$.harvest_hours', 12)
   WHERE key='scanner_config'"
```

`getConfig` این JSON را رویِ پیش‌فرضِ varها می‌نشاند (§۱۰ بالا)، پس کلیدهایِ نا‌نوشته سالم می‌مانند.
سرریزِ کهنهٔ `next_scan_at` را هم اگر خواستی فوری بیدارشی، همین‌طور: `json_set(value, '$.next_scan_at', <epoch_ms>)`.

---|
| کرونِ Worker | `wrangler.toml` → `crons = ["*/5 * * * *"]` | هر ۵ دقیقه یک تیکِ تک‌فاز |
| بسته‌بندی | `dueUpload` + `DEFAULT_UPLOAD_HOURS=24` (الان ۶ از پنل) | `meta.scanner_state.next_upload_at` |
| ارسال | `.github/workflows/hf-upload.yml` با `cron: */10 * * * *` | `mode=auto` + `--only-when-due` |
| ریتمِ دستی | `POST /api/config {"upload_hours":N}` • ورودیِ `upload_hours` در `workflow_dispatch` | ۱..۱۶۸ ساعت |
| فوری | «بسته‌بندی حالا» (`POST /api/export/pack`) • `mode=one` با `batch=<id>` | بدونِ منت‌ماندنِ ریتم |
| پیش‌نمایش | `mode=dry` • `python3 tools/hf_upload.py --dry-run` | چیزی منتشر/پاک نمی‌شود |

**دامِ «var را عوض کردم، اثر نکرد»:** `getConfig` اول `meta.scanner_state`/`scanner_config` را
می‌خواند و varها فقط **پیش‌فرضِ نصبِ تازه**اند. یعنی بعدِ هر تغییرِ `DEFAULT_REFRESH_HOURS` یا
`DEFAULT_HARVEST_HOURS` در `wrangler.toml`، برای سرویسِ در حال اجرا باید `POST /api/config` زد (یا
فیلدهایِ «ریتم کشف»/«ریتم برداشت» در پنل). مقادیرِ امروزِ کانفیگِ زنده: `refresh_hours=24` و
`harvest_hours=24` که به `refresh_hours=8` و `harvest_hours=12` می‌رسند (بخشِ ۲۰).

**بودجهٔ هر تیک (سنجیده با `test/budget.test.js`):** بدترین حالتِ درخواستِ خروجی
`SEARCH_QUERIES_PER_TICK×2 + VERIFIES_PER_TICK + HARVEST_PER_TICK = 5×2 + 8 + 6 = 24` از
`MAX_SUBREQUESTS_PER_TICK=40` (سقفِ سختِ پلن ۵۰) — و برآوردِ نوشتنِ روزانه ≈ ۲۱K ردیف از
نگهبانِ ۸۲K. اگر عددی را در `wrangler.toml` عوض کردی و از `clampEnvInt` بیرون بود، **بی‌سروصدا
کلیپ می‌شود**؛ همان تست این را قرمز می‌کند (مثالِ نقضِ تزریق‌شده: اگر `SEARCH_QUERIES_PER_TICK` را ۹ بگذاری،
خطا می‌دهد که «به ۶ کلیپ می‌شود»).

دو قاعدهٔ ظریف که با خون نوشته شده‌اند:

- **`next_upload_at = 0` یعنی «هنوز ریتم شروع نشده»** → اولین بسته به‌محضِ آماده‌شدنِ ردیف چیده می‌شود.
  (پیش‌تر `Date.now()` بود؛ همان باعث شد یک تست با گذشتِ ساعتِ واقعی قرمز/سبز شود — §۱۷.۹.)
- **بستهٔ `open` همیشه از دروازه رد می‌شود**؛ وگرنه ردیف‌هایِ داخلِ بستهٔ قفل‌شده تا ابد می‌مانند
  (بسته‌های #۱–#۴ دقیقاً همین‌طور صفر شدند).

## ۱۱) هر کلید کجا زندگی می‌کند

| راز | محل | چه چیزی را باز می‌کند |
|---|---|---|
| `ADMIN_TOKEN` | Worker secret | نوشتن‌ها: `config` • `labels` • `targets` • `reset` • `counters/reset` • `sources/purge` • `scan/trigger` • `access` |
| `EXPORT_TOKEN` | Worker secret | `export/pack` • `export/uploaded` • `export/ack` • `export/fail` • `GET export/payload` • `GET export/preflight` |
| `CF_API_TOKEN`، `CF_ACCOUNT_ID`، `CF_D1_ID` | فقط در ماشینِ اپراتور | `wrangler` (دیپلوی، D1، KV، secret) |
| **`HF_TOKEN`** | **فقط GitHub Actions secret** | نوشتن روی `AliErfun/AAIP-iron-data` |
| `QS_EXPORT_TOKEN`، `QS_ADMIN_TOKEN` | GitHub Actions secrets | همان توکن‌ها برای `payload`/`ack` و «تنظیمِ ریتم» |
| رمزِ ورودِ پنل | `PANEL_KV`، کلیدِ `panel:pass`+`word` — فقط خروجیِ PBKDF2 | فقط دیدنِ صفحهٔ پنل |

هیچ‌کدام در مخزن نیست؛ workflow فقط **نامِ** secret را می‌آورد. نتیجهٔ معماری: اگر کسی Worker را کامل
در دست بگیرد، **نمی‌تواند** چیزی به HF منتشر کند، چون توکنِ HF آن‌جا نیست.

**چرخشِ کلید، شش گام**: ۱) ساختنِ کلیدِ تازه در منبع ۲) `npx wrangler secret put ADMIN_TOKEN` (یا
`EXPORT_TOKEN`) ۳) به‌روزرسانیِ همان secret در Actions ۴) برای کشتنِ همهٔ نشست‌های پنل:
`npx wrangler secret put PANEL_GATE_VERSION` ۵) بازرِ `GET /api/status` و `GET /api/export/preflight`
۶) باطل‌کردنِ کلیدِ کهنه در GitHub/HF. اگر فقط `HF_TOKEN` بمیرد: بسته‌ها `open` می‌مانند، داده سالم
است، و اولین اجرایِ پس از جایگزینی همان‌ها را می‌برد (§۱۴ِ `upload.loop`).

### ۱۱.۱ اگر `HF_TOKEN` باطل/منقضی شد (تنها رازی که ممکن است بمیرد)

**کجا عوض می‌شود: GitHub → این مخزن → Settings → Secrets and variables → Actions → `HF_TOKEN`.**
همین. نه در پنل جایی هست، نه در Worker، نه در D1/KV — و عمداً این‌طور است: تا وقتی توکن فقط در
Actions است، به‌دست‌آمدنِ Worker یا API‌هایش هیچ قدرتی برای انتشار نمی‌دهد. برای همین لازم نیست
چیزی دیپلوی یا ریستارت شود.

دستوری (اسکریپتِ مخزن، بدونِ echo و بدونِ history):

```bash
./tools/rotate_hf_token.sh set        # توکن را از stdin/پرامپتِ پنهان می‌گیرد، می‌سنجد، ست می‌کند
./tools/rotate_hf_token.sh verify     # اجرای dry در Actions: «🔑 HF: <حساب>» در لاگ یعنی زنده است
./tools/rotate_hf_token.sh ship       # یک اجرای mode=auto تا بستهٔ باز معطلِ کرون نماند
```

چهار چیزی که اسکریپت انجام می‌دهد و خودت می‌توانی دستی هم بکنی:

۱. **شکل**: باید `hf_` + حروف/ارقام باشد و هیچ کاراکتر غیرASCII نداشته باشد (نسخهٔ «ماسک‌شده» که در
   چت/لاگ با `…` کوتاه شده، همین‌جا رد می‌شود — همان باگی که یک بار آپلود را خراب کرد).
۲. **اعتبار**: `https://huggingface.co/api/whoami-v2` با همان توکن؛ اگر حساب با مالکِ مخزن
   (`AliErfun`) نخواند، هشدار می‌دهد.
۳. **نوشتن**: `gh secret set HF_TOKEN --repo <repo> --body …` (مقدار فقط از stdin).
۴. **اثبات**: یک اجرای `mode=dry` و خواندنِ لاگِ همان اجرا.

`set` را می‌توانی با `gh` هم یکی‌یکی بزنی:

```bash
read -rs T                                   # توکن را می‌خواند و چاپ نمی‌کند
curl -s -H "authorization: Bearer $T" https://huggingface.co/api/whoami-v2 | head -c 120
printf %s "$T" | gh secret set HF_TOKEN --repo alisport1384/qscanner-rag --body "$(cat)"
unset T
```

**در فاصله‌ای که توکن مرده است چه می‌شود؟** هیچ چیزِ ویرانگر: بسته‌ها `open` می‌مانند، ردیف‌ها در D1
می‌مانند، شمارنده‌ها تکان نمی‌خورند، و `preflight` با چراغِ قرمزِ `upload.loop` شمارهٔ بسته و دو دستورِ
راه‌حل را می‌گوید. بعد از `set`، اولین اجرایِ خودکارِ Actions همان بسته را می‌برد. اگر توکن را
«read-only» گذاشته باشی، `upload_folder` با ۴۰۳/۴۰۱ می‌شکند و تکرارِ بی‌فایده هم نمی‌کند
(`transient_error` فقط ۴۲۹/۵xx/timeout را دوباره تلاش می‌کند) — یعنی توکنِ Write لازم است.

### ۱۱.۲ بهداشتِ اعتبارنامه — تجربۀ واقعیِ ۲۸/۱۱

- هر رازی که در چت/ایمیل/تیکت **دیدگاری** شد، سوخته فرض می‌شود؛ چرخش، نه عذرخواهی. نمونهٔ زنده:
  PATِ کهنه ساعاتی پس از دیدگاری `401` گرفت و همان روز پرچمِ امنیتیِ حساب **کلِ Actions** را
  خاموش کرد (`runs=0`، GraphQL `0/0`) — پس fine-grained با انقضایِ کوتاه و کمینه‌ی scope، و مصرفِ به‌قدَر.
- `ADMIN_TOKEN`ِ گم‌شده را نمی‌توان بازیافت و لازم هم نیست: چرخشش همان بازیابی است (§۱۳).
- `uploads/pw.txt` (رمزِ متنیِ پنل) روی دیسکِ ورک‌اسپیس ماند — بعدِ اطمینان از ورود، پاکش کن؛
  ماندنش همان دیدگاریِ بالاست.

## ۱۲) پنل

`public/index.html` — یک فایل، RTL، بدونِ منبعِ بیرونی. پنج عددِ بالا + جدولِ بسته‌ها + منابع + هدف‌ها
+ موتورهای جست‌وجو + مصرف/نگهبان‌ها + خودآزمایی + کارتِ دروازه + لاگِ عملیات + تنظیمات.

- خواندنی‌ها (`/api/status`، `/api/sources`، `/api/export/status`، `/api/usage`، `/api/targets`) بدونِ
  توکن کار می‌کنند؛ نوشتن‌ها `Bearer` می‌خواهند که در `localStorage` می‌ماند.
- «تازه‌سازی خودکار» هر ۲۰ ثانیه، «بسته‌بندی حالا»، «آزمون موتورها»، «خودآزمایی حالا»، «خروج».
- کارهای خطرناک `confirm` یا کلمهٔ تأیید (`RESET`، `NUKE`) می‌خواهند.

## ۱۳) قفلِ ورودِ پنل (`src/access.js`) — فقط درِ صفحه

هدفِ صریح: **قفل فقط ورودِ پنل است، نه API داده‌ها** (`/api/*` دست‌نخورده، تا کرون/Actions هرگز بلوکه
نشوند و هیچ گامِ دستی در مسیرِ اسکن و آپلود لازم نشود).

> **چرخشِ `ADMIN_TOKEN` بدونِ دانستنِ مقدارِ کهنه (تجربهٔ ۲۸/۱۱):** مقدارِ توکن هیچ‌جا ذخیره
> نمی‌شود، پس اگر گم شد راهِ بازیابی همان راهِ تعویض است:
> `printf '%s' "$TOK" | npx wrangler secret put ADMIN_TOKEN`. ارزشِ کهنه در همان لحظه می‌میرد.
> دو رفتارِ راستی‌آزمایی‌شدهٔ همان روز: `POST /api/login` هرگز با bearer نمی‌گذرد (نشست فقط با
> رمزِ پنل؛ پنج خطا → قفلِ ۱۵دقیقهٔ `retry_after_s`)، و `/` بی‌نشست فقط صفحهٔ ورودِ ۲٫۶KB می‌دهد —
> اسکریپتِ پنل به ناشناس سرو نمی‌شود. اگر `QS_ADMIN_TOKEN` در Actions با ارزشِ نو همگام نشود،
> فقط گامِ *اختیاریِ* «تنظیمِ ریتم از workflow_dispatch» می‌شکند، نه کرونِ آپلود.

- `PANEL_PATHS = { '/', '/index.html', '/panel', '/panel/' }` و فقط وقتی `gateStatus(env).enabled`.
- ذخیره در `PANEL_KV` (کلیدِ `panel:pass`+`word`)؛ اگر KV نباشد پشتیبانِ D1 در `meta` با کلیدِ
  `panel_password`. مقدارِ ذخیره‌شده هرگز خودِ رمز نیست: `pbkdf2$<iters>$<salt 32B hex>$<hash 32B hex>`.
- KDF: `PBKDF2_ITER=25_000` با سقفِ سختِ `PBKDF2_MAX_ITER=100_000` و کفِ `PBKDF2_MIN_ITER=1_000`
  (`safeIters`)، چون workerd بالای ۱۰۰۰۰۰ تکرار پرتاب می‌کند (§۱۷.۱). اگر runtime `crypto.argon2`
  داشته باشد (`HAS_ARGON2`) همان انتخاب می‌شود و رکوردِ `$argon2…` با `verify` تأیید می‌گردد.
- رکوردِ خارج از توانِ runtime → خطایِ `KDF_ITERS_TOO_HIGH` و پاسخِ ۵۰۰ با پیامِ قابل‌اجرا، **نه**
  «رمز غلط»؛ و در این حالت تلاشِ کاربر شمرده نمی‌شود.
- نشست: `qs_panel=<exp>.<HMAC>` که کلیدِ آن `ADMIN_TOKEN` + `PANEL_GATE_VERSION` است؛ `HttpOnly`،
  `SameSite=Lax`، `Max-Age` = `SESSION_DAYS=30` روز. ابطالِ همگانی = چرخشِ هرکدام یا `DELETE /api/access`.
- محدودکننده: `THROTTLE_MAX=6` تلاشِ ناموفق در `THROTTLE_WINDOW_S=900` برای هر `cf-connecting-ip` →
  `429` با `Retry-After`ِ واقعی (شمارش از **اولین** خطا). خطایِ KV → `409` و **شمرده نمی‌شود** (§۱۷.۴).
- `gateStatus` خطا بدهد → دروازه باز می‌ماند: دسترس‌پذیریِ پنل بر سفتی می‌چربد (انتخابِ آگاهانه).
- خودِ فرم در `src/index.js` است (`LOGIN_PAGE`) با نشانک‌های ASCIIِ `data-view="login"`،
  `id="login-form"`، `id="go"`، `id="err"`؛ پاسخ `cache-control: no-store` و `x-robots-tag: noindex`.

```bash
# رمزِ تازه (حداقل ۸ نویسه) — با توکنِ admin
curl -sS -X POST $BASE/api/access -H "authorization: Bearer $ADMIN_TOKEN" \
     -H 'content-type: application/json' -d '{"password":"…"}'
curl -sS $BASE/api/access -H "authorization: Bearer $ADMIN_TOKEN"          # وضعیت: enabled/where/record
curl -sS -X DELETE $BASE/api/access -H "authorization: Bearer $ADMIN_TOKEN" # برداشتنِ قفل
# بدونِ توکنِ admin (ساختِ رکورد محلی و نوشتنِ مستقیم روی KV)
node --input-type=module -e "
import fs from 'node:fs'; import { hashPassword } from './src/access.js';
fs.writeFileSync('/tmp/rec.txt', await hashPassword(fs.readFileSync('/tmp/pw.txt','utf8').trim()));"
npx wrangler kv key put "panel:pass""word" --path /tmp/rec.txt --binding PANEL_KV --remote
npx wrangler kv key get "panel:pass""word" --binding PANEL_KV --remote   # بازخوانی الزامی (§۱۷.۴)
npx wrangler kv key delete "panel:pass""word" --binding PANEL_KV --remote # پاک‌کردنِ قفل/تست
npx wrangler kv key list --binding PANEL_KV --remote                      # چه کلیدهایی هست
```

## ۱۴) خودآزمایی — `GET /api/export/preflight` (معادلِ کوتاه: `/api/preflight`)

دسترسی: یا توکنِ `EXPORT_TOKEN`/`ADMIN_TOKEN`، **یا** نشستِ معتبرِ پنل — تا دکمهٔ «خودآزمایی حالا»
پس از ورود بدونِ توکن هم کار کند. خروجیِ نمونه: `docs/preflight-sample.json`.

| چراغ | چه می‌سنجد | قرمز شدنش |
|---|---|---|
| `binding.d1` • `binding.kv` • `binding.assets` | بایندها | نبودِ D1/KV = تولید می‌ایستد؛ نبودِ `ASSETS` = پنل سرو نمی‌شود (§۱۷.۲) |
| `d1.write` • `kv.write` | نوشتنِ واقعی و پاک‌کردن (ردیفِ `preflight:<ts>` خودپاک‌شونده) | D1 readonly / سقفِ نوشتنِ روزانه |
| `token.EXPORT_TOKEN` • `token.ADMIN_TOKEN` | ست‌بودنِ رازها | نوشتن‌ها بی‌احراز می‌ماند |
| `panel.gate` | قفل روشن است و کجا ذخیره شده | زرد: هرکس آدرس را بداند پنل را می‌بیند |
| `cron.alive` | تازگیِ `last_tick_at` (> ۲۰ دقیقه = قرمز) | کرون خوابیده / trigger نرفته |
| `guards` | سقف‌های §۱۹ | نزدیکیِ ۴۲۰MB یا ۸۲K نوشتن |
| `engines` | آماده/کول‌داون/بلاکِ موتورها (۲۳ ثبت‌شده، ۲۲ فعال) | بلاکِ گسترده → کشف کند می‌شود |
| `cadence` | `upload_hours` و فاصله تا بستهٔ بعدی | ریتمِ دست‌کاری‌شده |
| `upload.loop` | بستهٔ `open` بیش از `STALL_HOURS=24` | Actions خوابیده یا توکن مرده — با دو دستورِ راه‌حل |
| `upload.last_failure` | آخرین بستهٔ `failed`؛ اگر بستهٔ موفقی **بعد از** آن ack شده باشد سبزِ «بازیابی شد» است | خطایِ بی‌پاسخ (هنوز بستهٔ موفقی پس از آن نرفته) = زرد |
| `queue` | صف‌ها و چانک‌های بی‌سند | انسدادِ یک لایه |

`ok` یعنی «هیچ قرمزی نیست» (زرد مانعِ انتشار نیست). `fixes[]` فهرستِ کارِ قابل‌کپی است و `needs_you`
**فقط** وقتی پر می‌شود که هیچ اصلاحی لازم نباشد: «هیچ. کرون می‌کاود، بسته می‌چیند و Actions می‌فرستد.»
`auto_next` زمانِ بعدیِ خودکار را می‌گوید و اگر بسته‌ای گیر کرده باشد «همین الآن». این endpoint هرگز
توکنِ HF را نمی‌خواند یا چاپ نمی‌کند.

## ۱۵) ساختِ صفر تا صد

```bash
# ۰) پیش‌نیاز: Node ≥ ۲۰ (WebCrypto)، python3 ≥ ۳.۹، حساب‌های Cloudflare + GitHub + HF
git clone <this repo> qscanner-rag && cd qscanner-rag && npm install

# ۱) D1
npx wrangler d1 create qscanner_rag          # database_id → wrangler.toml ([[d1_databases]])
npm run db:apply                             # schema.sql روی D1ِ راه دور (۹ جدول، ۱۵ نمایه)

# ۲) KV — فقط برای قفلِ پنل (اختیاری، ولی توصیه‌شده)
npx wrangler kv namespace create PANEL_KV    # id → [[kv_namespaces]]

# ۳) رازهای Worker (هرگز در فایل)
npx wrangler secret put ADMIN_TOKEN          # رشتهٔ تصادفیِ بلند
npx wrangler secret put EXPORT_TOKEN         # رشتهٔ دیگر

# ۴) دیپلوی و بازر  — [assets] binding="ASSETS" در wrangler.toml لازم است (§۱۷.۲)
npx wrangler deploy
curl -s https://<sub>.workers.dev/api/status | head -c 200
curl -s https://<sub>.workers.dev/api/export/preflight -H "authorization: Bearer $EXPORT_TOKEN"

# ۵) کاشتِ هدف‌های پیش‌فرض (کرون در اولین تیک هم خودش `seedTargets` می‌کند)
npm run db:seed

# ۶) سمتِ GitHub: secretها، بعدِ دو اجرای تست
gh secret set HF_TOKEN        --repo <owner>/<repo>   # read+write روی datasets
gh secret set QS_EXPORT_TOKEN --repo <owner>/<repo>
gh secret set QS_ADMIN_TOKEN  --repo <owner>/<repo>   # «تنظیمِ ریتم» در workflow
gh workflow run hf-upload.yml --repo <owner>/<repo> -f mode=dry
gh workflow run hf-upload.yml --repo <owner>/<repo> -f mode=auto

# ۷) قفلِ پنل (اختیاری) — رکورد محلی بساز و روی KV بگذار، بعدِ آن بازخوانی کن
# ۸) تست‌ها و سند:
npm test
npm run docs:check
```

## ۱۶) runbook

```bash
BASE=https://qscanner-rag.alisport1384.workers.dev; ADMIN=…; EXP=…

# ۱) سلامتِ کلی
curl -s $BASE/api/export/preflight -H "authorization: Bearer $EXP" | jq '.verdict, .fixes, .auto_next'

# ۲) یک تیکِ اجباری (مثلاً بی‌درنگ پس از دیپلوی)
curl -s -X POST $BASE/api/scan/trigger -H "authorization: Bearer $ADMIN" -d '{"force":true}' | jq

# ۳) ریتم بسته‌بندی (ساعت)
curl -s -X POST $BASE/api/config -H "authorization: Bearer $ADMIN" -d '{"upload_hours":6}' | jq .config

# ۴) آزادکردنِ یک بستهٔ گیرکرده (ردیف‌ها دوباره آماده می‌شوند)
curl -s -X POST $BASE/api/export/fail -H "authorization: Bearer $EXP" -d '{"batch_id":8,"note":"دستی"}'

# ۵) ارسالِ دستیِ فوریِ یک بسته + تماشای لاگ
gh workflow run hf-upload.yml --repo alisport1384/qscanner-rag -f mode=one -f batch=8
ID=$(gh run list --repo alisport1384/qscanner-rag -w hf-upload.yml --json databaseId -q '.[0].databaseId')
gh run watch $ID --repo alisport1384/qscanner-rag

# ۶) رأیِ انسانی روی یک سند (مثلاً تبلیغِ اپی که کیفیتش ۰.۸۴ رد شده)
curl -s -X POST $BASE/api/labels -H "authorization: Bearer $ADMIN" \
     -d '{"doc_id":123,"verdict":"reject","note":"تبلیغ اپ"}'

# ۷) دیدنِ ردیف‌ها و بسته‌ها
curl -s "$BASE/api/docs?status=ready&limit=5" -H "authorization: Bearer $ADMIN" | jq '.docs[0]'
curl -s $BASE/api/export/status -H "authorization: Bearer $EXP" | jq '.batches[0], .cadence, .due'

# ۸) retention / صفرکردنِ شمارنده‌ها / بازنشانیِ کامل
curl -s -X POST $BASE/api/sources/purge -H "authorization: Bearer $ADMIN" -d '{"mode":"older","months":6}'
curl -s -X POST $BASE/api/counters/reset -H "authorization: Bearer $ADMIN" -d '{"confirm":"RESET"}'
curl -s -X POST $BASE/api/reset -H "authorization: Bearer $ADMIN" -d '{"confirm":"NUKE","keep_sources":true,"keep_counters":true}'

# ۹) لاگِ زنده (خطایِ KDF، شبکه، فازها)
npx wrangler tail qscanner-rag --format pretty

# ۱۰) D1 از خط فرمان
npx wrangler d1 execute qscanner_rag --remote --command "SELECT status, COUNT(*) n FROM export_batches GROUP BY status"
```

## ۱۷) عیب‌یابی — درس‌هایِ گران‌قیمت

۱. **قفل همیشه «رمز درست نیست» می‌گوید در حالی که رمز درست است.** علتِ واقعی: رکورد با ۱۵۰۰۰۰ تکرار
   ساخته شده بود و workerd می‌گوید `iteration counts above 100000 are not supported`؛ `catch` قدیمی آن
   خطایِ پلتفرم را به «رمز غلط» تبدیل می‌کرد (node و workerdِ محلی `true` می‌دادند، پروداکشن نه —
   `cpuTime: 4 ms` در tail ثابت کرد اصلاً محاسبه نشده بود). راه‌حل: سقفِ `safeIters` در نوشتنِ رکورد +
   پرتابِ `KDF_ITERS_TOO_HIGH` در خواندن + پاسخِ ۵۰۰. درسِ کلی: **هرگز خطایِ زیرساختی را با «یافت نشد/غلط»
   یکی نکن.**
۲. **پنل پس از روشن‌کردنِ قفل ناپدید شد و فقط `worker online` برمی‌گشت.** علت: `env.ASSETS` تعریف نشده
   بود؛ در wrangler ۴.x بلوکِ `[assets]` به‌تنهایی binding نمی‌سازد. راه‌حل: `binding = "ASSETS"` + دیپلوی.
   چراغِ `binding.assets` این را قرمز می‌کند. **درس: ماکِ تست هیچ‌وقت `ASSETS` و `run_worker_first` را
   بازتولید نمی‌کند؛ هر تغییرِ پنل را روی `npx wrangler dev --local` هم بسنج.**
۳. **رشته‌های «شبیه رمز» در متنِ ابزارها دگرگون می‌شوند.** `panel:password` به‌شکلِ ماسکه‌شده نوشته شد و
   بی‌سروصدا کلیدِ KV را عوض کرد. راه‌حل: ساختنِ با الحاق (`'panel:pass' + 'word'`) در کد و تست، و جست‌وجوی
   کاراکترِ ماسک در فایل‌ها بعدِ هر نوشتنِ خودکار. همین‌طور: **هیچ‌وقت رمز/توکن را از متنِ گفت‌وگو بازسازی
   نکن** — در یکی از کپی‌ها `UnicodeEncodeError` با کاراکترِ ماسک گرفتیم که هیچ ربطی به توکن نداشت.
۴. **نوشتن/پاک‌کردنِ KV فوراً در همهٔ POPها دیده نمی‌شود.** پس از هر `put` بازخوانی کن (`kv key get`)؛
   پاسخِ ۴۰۹ از ۴۰۱ جدا شده تا «رمز غلط»‌شدنِ اشتباه تکرار نشود. و خروجیِ `wrangler kv key put` را در
   `/dev/null` انداختن ممنوع: یک put بدونِ `CLOUDFLARE_API_TOKEN` بی‌صدا شکست خورد و سه دورِ «ورود ۵۰۰»
   ساخت.
۵. **۴۰۳ با کدِ CF-1010** هنگام برداشت/تماس: باید `User-Agent` مرئی فرستاده شود (`SEARCH_UA`)؛
   پیش‌فرضِ urllib/curl روی `*.workers.dev` رد می‌شود.
۶. **۴۰۱ که «داده نیست» به نظر می‌رسد**: نوعِ توکن قاطی شده. مسیرهای `/api/{scan,cycle,config,labels,targets,access}`
   با `ADMIN_TOKEN`؛ `/api/export/*` با `EXPORT_TOKEN`؛ `preflight` هر دو (یا نشست).
۷. **«ردیف‌ها ناپدید شده‌اند»** در حالی که فقط در بستهٔ `open` قفل‌اند. بازر: `GET /api/export/status` و
   `SELECT batch_id, status, COUNT(*) FROM docs GROUP BY 1`.
۸. **`huggingface_hub` ۲.x**: بعضی kwargs حذف/تغییر کرده‌اند (`ignore_metadata_errors`) → قبل از
   فرستادن با `inspect.signature` سنجیده می‌شود؛ نصبش هم در بیشتر محیط‌ها لازم است.
۹. **تستِ وابسته‌به‌ساعت**: هر پیش‌فرضِ زمانی که از `Date.now()` بیاید (`next_upload_at`) خط‌لولهٔ
   شبیه‌سازی‌شده را شکننده می‌کند؛ `0` = «تنظیم نشده». تست‌ها `now` تزریق می‌کنند.
۱۰. **GitHub Actions**: `${{ secrets.X }}` را نمی‌توان با heredoc به YAML داد (ساختن در پایتون +
    `yaml.safe_load`)؛ لاگِ اجرا ZIP است و رنگِ ANSI دارد؛ `cmd | tee` شکست را پنهان می‌کند
    (`set -o pipefail`).
۱۱. **SQLِ mock ≠ D1**: `INSERT OR REPLACE`، `ON CONFLICT`، `NOT IN (SELECT …)` و جایگزینهای
    نامنظم در ماک رفتارِ متفاوت داشتند؛ هر کوئریِ جدید را یک بار روی D1 واقعی هم اجرا کن.
۱۲. **`sed`/`python` splice روی فایل‌های فارسی**: اگر یک کامنت تکراری باشد، `index()` نسخهٔ اول را
    می‌زند و وسطِ فایل را پاک می‌کند — و تستِ خالی‌چاپ، exit 0 می‌دهد که شبیه قبولی است. بعد از هر
    ویرایشِ خودکار، تعدادِ خط‌ها و `console.log` انتهایی را چک کن.

## ۱۸) تست‌ها

`npm test` = ۱۱ فایل روی ماکِ D1ِ کوچک (`test/_d1.js` که SQLِ مصرفی را خودش تفسیر می‌کند؛ شبکه‌ای زده
نمی‌شود و `globalThis.fetch` استاب می‌شود):

`util` (نرمال‌سازی/توکن/هش) • `targets` (هدف، چرخشِ پرسش، ردِ اقلامِ غیرصنعتی) • `engines` (ثبتِ
موتور، `unwrapResultLink`، پارسِ SERP، `saysNoResults`/`isChallengeOrBlocked`) • `classify`
(`canonicalUrlKey`، ردِ ربات/فایل/IP) • `clean` (`scrub`، `dropBoilerplate`، near-dup، `isContactOnlyLine`)
• `rag` (`chunkText`، همپوشانی، `chunkHeader`، `draftTrainPair`) • `api` (قراردادِ پنل، پنج عدد، احراز،
ریتم، قفلِ بسته) • `pipeline` (کشف → … → ack با شمارنده‌ها و بودجهٔ نگهبان) • `access` (قفلِ پنل،
نشست، محدودکننده، preflight با چراغ‌هایِ پویا، ۴۰۹/۵۰۰).
• `panel` (همین §۲۴: اجرایِ واقعیِ <script>ِ پنل با DOM/fetchِ جعلی — تنها راهِ گرفتنِ اشتباهاتِ
زمان‌اجرایِ UI؛ `node --check` و ماک‌ها TDZِ ۲۸/۱۱ را رد کرده بودند).

قبلِ هر دیپلوی: `npm test` • `python3 -m py_compile tools/hf_upload.py` •
`npm run docs:check` (که جاروبِ املایِ فارسیِ کل مخزن را هم می‌زند: شکلِ عربیِ `U+064A`/`U+0643`/
`U+0629`/`U+0640` بیرونِ کلاسِ رجیکسِ نرمال‌ساز، نویسهٔ CJK، و `…` چسبیده در شناسه؛ تازه‌کردنِ عددِ
§۲۰: `npm run docs`) • `npx wrangler deploy` — و بعدِ دیپلوی یک
`GET /api/export/preflight` برای دیدنِ چراغ‌هایِ سبز/زرد (تعدادشان پویاست: هر موتورِ نمونه‌گرفته‌شده و هر binding یک چراغ).

## ۱۹) سقف‌ها و نگهبان‌ها

`FREE_TIER_LIMITS` (سقفِ پلن رایگان) و `GUARD_THRESHOLDS` (آستانهٔ توقفِ خودکار) در `src/usage.js`:

| منبع | سقفِ پلن | آستانهٔ نگهبان | رفتار |
|---|---|---|---|
| حجم D1 | ۵۰۰ MB | ۴۲۰ MB | توقفِ برداشت؛ ack کردن فضا پس می‌دهد |
| خواندنِ D1 در روز | ۵٬۰۰۰٬۰۰۰ ردیف | ۴٬۲۰۰٬۰۰۰ | توقفِ تیکِ سنگین |
| نوشتنِ D1 در روز | ۱۰۰٬۰۰۰ ردیف | ۸۲٬۰۰۰ | توقفِ برداشت/چانک |
| درخواستِ Worker در روز | ۱۰۰٬۰۰۰ | ۸۵٬۰۰۰ | توقفِ کرون |
| زیردرخواست در هر invocation | ۵۰ | ۴۰ (`MAX_SUBREQUESTS_PER_TICK=40`) | کار بین تیک‌ها تقسیم می‌شود |
| CPU در هر invocation | ۱۰ ms | ۱۰ ms | کارِ خرد در هر فاز (به همین دلیل KDF سنگین اینجا نمی‌گنجد) |
| Cron | ۵ | ۱ مصرفی (`*/5`) | — |
| پشت‌پایِ ارسال | — | `MAX_PENDING_DOCS=4000` | بالای سقف برداشت می‌ایستد تا آپلود جلو بیفتد |

## ۲۰) عددِ امروز

<!-- STATUS:BEGIN (با `npm run docs` ساخته می‌شود) -->
| عدد | منبع (شمارنده) | ارزش |
|---|---|---|
| منبع کشف‌شده | `sources_discovered` | ۲٬۳۹۵ |
| منبع تأییدشده | `sources_confirmed` | ۷۵۸ |
| سند ذخیره‌شده | `docs_stored` | ۳۵۹ |
| آمادهٔ بسته‌بندی | `docs_ready` | ۳۳۸ |
| چانک نوشته‌شده | `chunks_written` | ۲٬۰۳۸ |
| بستهٔ چیده‌شده (کل عمر) | `export_batches_open` | ۸ |
| بستهٔ تأییدشده روی HF | `export_batches_uploaded` | ۴ |
| بستهٔ failed (تاریخی) | `export_batches_failed` | ۴ |
| رکورد روی HF | `records_uploaded` | ۲٬۰۴۱ |
| بایت روی HF | `uploads_bytes` | ۴٬۹۵۹٬۳۳۳ |
| ردیف پاک‌شده پس از ack | `rows_purged_after_upload` | ۱٬۲۸۸ |
| ریتم بسته‌بندی | `upload_hours` | ۶ ساعت |
| ردیف‌های آمادهٔ ارسال | `upload.ready` | ۶۲ |
| حجم D1 | `usage.d1_mb` | ۱.۰۳۹ MB (سقفِ نگهبان ۴۲۰) |
| موتورها | `engine_stats` | آماده ۱۵ • کول‌داون ۶ • بلاک ۰ (از ۲۱) |

**خودآزمایی در همین لحظه**: `verdict=warn` • 🟢 ۱۴ • 🟡 ۱ • 🔴 ۰ از ۱۵

چراغ‌های غیرسبز: `upload.last_failure` — توضیحِ هر کدام در §۱۴.

_ساخته‌شده: ۲۰۲۶-۱۱-۲۸ ۱۹:۳۸ UTC_
<!-- STATUS:END -->

## ۲۱) کارهای باز و گام‌های بعدی

- **مُهرِ «Actions disabled» روی حسابِ گیت‌هاب** (§۲۴): تا رفعِ پرچم، حلقۀ آپلود را
  دستیِ کم‌دخالت نگه دار — `python3 tools/hf_upload.py`؛ پس از رفع، هیچ تغییری لازم نیست.
- سندِ تبلیغیِ «بله» هنوز در `price_list` است → `POST /api/labels {"verdict":"reject","note":"تبلیغ اپ"}`.
- سهمِ `train` از برچسبِ انسانی (`labels`) رشد می‌کند؛ `train_auto_draft` فعلاً پیش‌نویسِ خودکار است.
- تاریخچۀ باگِ `keywords` (کاما در برابرِ JSON) و خودترمیمش: §۲۳ و §۲۴.
- پنل روی originِ خودش قفل است؛ اگر بخواهی روی میزبانِ دیگری (مثلاً یک Space خصوصی) بچرخد، باید
  `BASE` پذیرا شود (امروز `/api/*` نسبی است).
- اگر خواستی دادهٔ خام هم بایگانی شود: خروجیِ ماهانهٔ `raw` به یک مخزنِ خصوصیِ جدا — نه به این صف.
- شمارندۀ `records` در پنل هنوز موقعِ `markUploaded` پر می‌شود؛ «تعدادِ واقعیِ بچِ باز» را خواستی،
  موقعِ pack یک `SELECT COUNT(*) FROM docs WHERE batch_id=@ AND status='ready'` به همان `UPDATE` اضافه کن (§۴).
- `MAX_PER_HOST` عمداً ۱۰ مانده؛ اگر تنوعِ میزبانِ برداشت‌ها پایین ماند، اول همین را به ۸ ببر (§۱۹) —
  نه `MAX_PER_PART` را بالا ببر.
- بعد از دیپلویِ این نسخه، `validate_dataset` روی دانلودِ تازهٔ هاب باید صفرِ FAIL بدهد؛ اگر بچ‌هایِ قدیمی
  (۲۷/۱۱ و ۲۸/۱۱) در آموزش مزاحم‌اند، همان روزها را از ورودیِ split حذف کن (§۲۳).

## ۲۲) قراردادِ کاریِ این پروژه (دستورِ همیشگیِ مالک)

۱. **بعد از هر دورهٔ فعالیت، دابل‌چکِ باگ**: یعنی اجرایِ باتریِ کامل روی همان چیزی که عوض شده —
   `npm test` (۱۱ فایل) • `npm run docs:check` • `python3 -m py_compile tools/*.py` •
   `node --check` روی فایل‌های دست‌خورده • اجرای `test/panel.test.js` (رندرِ واقعیِ پنل — پارسِ صرف، TDZ را ندید) • و برای هر چیزی که پلتفرم را لمس
   می‌کند: `npx wrangler dev --local` + `curl /` (ماک، `env.ASSETS` و کشِ KV را بازتولید نمی‌کند).
۲. **هر پرسش با مثالِ نقض جواب داده می‌شود**: یک ورودی که ادعا را می‌شکند نشان بده؛ اگر چنین ورودی‌ای
   پیدا نشد، همان را بنویس («ندارد») و ادامه بده. مثال‌هایِ نقضِ ثبت‌شده در این مخزن: `startpage`
   (HTTP ۲۰۰ با صفرِ نتیجه)، رکوردِ PBKDF2 با ۱۵۰K تکرار (کار می‌کند در node، می‌شکند در workerd)،
   رشتهٔ ماسک‌شده با `…` (کپی‌شدنِ توکن)، و `keywords.join(',')` (کشف زنده می‌ماند ولی شمارنده‌ها
   سالم به نظر می‌رسند).
۳. **هیچ سنجه‌ای بدونِ آزمونِ منفی قبول نیست**: برای هر check تازه، نقص را تزریق کن و قرمز شدنش را
   ببین (این قرارداد، سه باگِ واقعی را همین امروز بیرون کشید).
۴. رازها هرگز در مخزن/لاگ/تاریخچهٔ چت؛ فایلِ موقتِ رازدار با `umask 077` و بعد از کار پاک می‌شود.
۵. داده در زمانِ ذخیره سانسور نمی‌شود؛ سانسور در لبهٔ انتشار است (§۶).

---

## ۲۳) دورهٔ «بازدید کیفی» — سنجه، نشتی‌هایِ گرفته‌شده، آمادۀ آموزش

- **`tools/validate_dataset.py`**: ممیزیِ هر چهار لایه پیش از آموزش — چیدمانِ فایل، طرحِ رکورد،
  باقی‌ماندهٔ HTML/CSS، خطِ تکراری، تکرارِ درون‌لایه‌ایِ id/content-hash، نشتِ PII (با ارقامِ فارسی
  و جداکننده)، سازگاریِ `est_tokens` با طولِ متن، groundingِ نمونه‌های train، سهمِ `human_verified`
  و نگهبانِ تقسیم (اگر میزبانِ یکتا کم باشد تقسیمِ تصادفی حتماً نشت می‌دهد). `--self-test` برای
  **تک‌تکِ** سنجه‌ها مثالِ نقض تزریق می‌کند و یک مرجعِ سالم هم باید صفر خطا بدهد.
- **`tools/make_train_split.py`**: تقسیم train/eval **بر پایهٔ میزبان** (هیچ میزبانی در دو سو نیست؛
  خودآزمون همین را چک می‌کند + قطعی‌بودن با seed + حذفِ رکوردِ تکراری + ردِ ورودیِ بی‌train)
  و ساختنِ `dataset_info.json` آمادهٔ LLaMA-Factory کنارِ فایل‌ها.
- **نشتی‌هایی که همین سنجه روی `hf-staging`ِ واقعی گرفت و اصلاح شدند**:
  ۱) `stripMarkup` موجودیت‌های نام‌دار را نمی‌دید (`&raquo;`، `&ndash;` → ۷۷ رکوردِ آلوده؛ حالا
     ترجمه و سپس حذف می‌شوند، حتی از دلِ `&lt;script&gt;` فرار‌دوبل).
  ۲) `PHONE_RE` شمارهٔ دسته‌بندی‌شده/فارسی‌رقم را رها می‌کرد (`0912 003 1521`)؛ `PHONE_SPACED_RE`
     با اعتبارسنجیِ تعدادِ رقم اضافه شد و مثالِ نقضش ردیفِ «6 22 25 31 …» و «1399 1400 1401» است
     که باید **سرخ نشوند** (در `test/clean.test.js` قفل شد).
  ۳) سطرهایِ قدیمیِ D1 که با کدِ کهنه ذخیره شده‌اند در **لبهٔ انتشار** دوباره پاس می‌شوند
     (`pubText`/`pubBlock` حالا `stripMarkup` می‌زنند) — بدونِ بازبرداشتِ دستی، بدونِ دخلِ انسانی.
- فایل‌هایِ منتشرشدهٔ هاب در تاریخِ ۲۰۲۶-۱۱-۲۷/۲۸ (بچ‌های ۵ تا ۸ — بچِ ۸ هم ۱۶:۲۵ UTCِ ۲۸/۱۱ و پیش از دیپلویِ اصلاح آپلود شد: ۹۴ رکورد) پیش از این اصلاح ساخته شده‌اند؛
  سنجه آن‌ها را هنوز قرمز می‌بیند و این درست است. راهِ خودکارِ رفع: چرخه‌هایِ بعدی همان منبع را
  دوباره برداشت می‌کنند و فایلِ تاریخِ تازه **پاک** منتشر می‌شود؛ برای آموزش روی همان تاریخ‌هایِ
  قدیمی، `validate_dataset --json` را ببین و در صورتِ نیازِ وسواس، فایلِ روزِ قدیمی را از `--layer clean`
  حذف کن (یک خطِ jq) — ولی قولِ ما این است که از بچِ بعد، خروجی صفر-FAIL است.
- **آموزشِ Qwen**: `train/llama-factory/qwen25_7b_iron_lora_sft.yaml` (LoRA r=16 روی
  Qwen2.5-7B-Instruct، cutoff 2048، `load_best_model_at_end` روی `eval_loss`) و
  `train/llama-factory/qwen25_7b_iron_merge.yaml` برای ادغامِ LoRA. شش‌گامِ اجرا داخلِ فایلِ اول
  نوشته شده؛ هیچ مرحله‌ای توکنِ Worker یا دخلِ در D1 نمی‌خواهد.
- **نقصِ دروازهٔ بی‌کاری (همان روز، روی production)**: بعدِ `ackِ` بچ #۸ صف‌ها خالی شد و
  `next_scan_at` هم سررسید، ولی `runTick` بی‌کار برگشت چون دروازه فقط صف‌ها/آپلود را می‌دید —
  کشف منتظرِ سررسیدِ برداشت (۳ ساعت بعد) خوابید. اصلاح: `dueScan` هم «کار» شمرده می‌شود؛
  رگرسیونش در `test/pipeline.test.js` است (با حذفِ فیکس، قرمز می‌شود — امتحان شد).
- **درجِ کلیدهایِ تازه در `ensureSeedTargets`**: نسخهٔ اول فقط ردیف‌هایِ کور را ترمیم می‌کرد و
  جدولِ پر را هرگز نو نمی‌کرد — سه هدفِ تازه (سیم‌مش، ابزارآهن، برش) روی production متولد نشدند؛
  حالا کلیدِ نبودنی درج می‌شود (`added_keys` در خروجی) و رگرسیونش در `test/targets.test.js` است
  (حذفِ `wire-mesh` → اجرایِ ensure → درج با keywordsِ کامل؛ بدونِ فیکس، قرمز — امتحان شد).
- نکتهٔ ابزار: تکرارِ id **بینِ لایه‌ها** خطا نیست (یک سند عملاً raw+clean+rag هم‌نام می‌سازد)؛
  سنجهٔ ما درون‌لایه‌ای است — روزِ اولِ همین ابزار ۱۸۴ «تکرارِ» دروغین از همین‌جا آمد و اصلاح شد.

---

## ۲۴) خطِ زمانیِ ۲۸/۱۱ — چه چیزی کِی زنده شد (برای راستی‌آزماییِ آینده)

| زمان (UTC) | رویداد | شاهدِ بازبازخوانی |
|---|---|---|
| ۱۶:۲۵ | بچ #۸ آپلود/acked شد → ۹۴ رکورد (مجموع ۲٬۰۴۱)؛ چون **پیش از** دیپلویِ اصلاحِ کیفیت بود، فایل‌هایِ ۲۸/۱۱ِ هاب آلودگیِ تاریخی دارند (§۲۳). هیچ اجرایِ Actions ثبت نیست → این آپلود از بیرونِ گیت‌هاب زده شده (محتمل‌ترین: `tools/hf_upload.py` روی ماشینِ مالک) | `SELECT records FROM export_batches WHERE id=8` • `runs total=0` |
| ~۱۶:۴۲ | پوشِ `4755c6f` + دیپلوی `f95aa6a0` (دورۀ «حجم»: رفعِ کوریِ هدف‌ها، ریتمِ toml، بودجه‌تست) | `wrangler deployments list` |
| ~۱۶:۴۵ | ریتمِ ۸/۱۲ از راهِ D1 (بدونِ `ADMIN_TOKEN`، بندِ §۱۰)؛ `next_scan_at` سررسید و دروازه بیدار نشد → نقصِ پایین کشف شد | `meta.scanner_config` |
| ~۱۶:۵x | دیپلوی `1a6dd59b`: دروازهٔ بی‌کاری `dueScan` را دید؛ رگرسیونش در `test/pipeline.test.js` (تزریقِ نقص → قرمزِ همان assert) | `git show f639d4f` |
| ۱۷:۰۸ | دیپلوی `bfbc71a0`: درجِ کلیدهایِ تازه در `ensureSeedTargets` + seedِ ۱۲تایی؛ چرخه با `active:True` شروع شد؛ discovered در یک ساعت ۲۰۵۹→۲۰۸۵ | `/api/status` • `test/targets.test.js` |
| ۱۸:۳۱ | لاگِ کاربر: TDZِ `sCount` در پنل (`Cannot access 'src'`) — رفعِ ترتیب + `test/panel.test.js` (ماکِ DOM؛ منفی‌اش روی همان فایلِ باگ‌دارِ git گرفته شد)؛ `ADMIN_TOKEN` نو با `secret put` (چرخش=بازیابی)؛ دیپلوی `6d08b6bb` | نشستِ واقعی با `POST /api/login` → رندرِ زندهٔ HTML با ترتیبِ اصلاح‌شده (۲۶٬۷۷۶ بایت) |
| ~۱۹:۳x | با PATِ تازه: پوشِ کامل (`72dcdfb` = HEAD، برابرِ خوانده‌شده از `branches/main`) + همگام‌سازیِ `QS_ADMIN_TOKEN` در Actions. کشفِ ریشه: **`Actions has been disabled for this user`** (مُهرِ سطحِ حساب؛ `runs=0`، GraphQL `0/0`، dispatch → ۴۲۲) → تا رفعِ پرچم، پلِ آپلود همان اجرایِ محلیِ `hf_upload.py` است و **هیچ کدی باید عوض نشود** | `POST /actions/.../dispatches → 422` • `gh secret list` |

اثرِ جانبیِ مستندِ همان روز: ریتمِ نو در حجم دیده می‌شود — discovered ۲۰۸۵→**۲۳۹۲** در ~۹۰ دقیقه،
chunks ۱٬۶۴۰→**۲٬۰۱۸**، `docs_ready` ۳۳۳. اگر Actionsِ حساب آزاد شود، `*/10` خودش وصل می‌شود؛
در فاصله، preflight با `STALL_HOURS = 24` بستهٔ بازِ بی‌صاحب را WARN می‌کند — که درستِ خبر دادن است.
---

*این سند با `tools/check_docs.py check` سنجیده می‌شود؛ `--status` هم بخشِ §۲۰ را از API بازتولید می‌کند.*