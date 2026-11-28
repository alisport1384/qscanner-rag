# QScanner-RAG ۳٫۰ — راهنمای ساخت، دیپلوی و اتصال به Hugging Face

اسکنری که **منابع را برای همیشه کشف می‌کند**، متن برمی‌دارد، پاک‌سازی و طبقه‌بندی می‌کند،
به چانک‌های آمادهٔ Qwen تبدیل می‌کند و بسته‌بسته به دیتاست Hugging Face می‌فرستد.
روی Cloudflare Workers + D1 (پلن رایگان) کار می‌کند و طوری نوشته شده که
**هیچ‌وقت از سقف‌های رایگان رد نشود** — اگر نزدیک سقف برسد، خودش مکث می‌کند.

> ⚠️ تفکیک مفهومی که در کل پروژه رعایت شده: **جمع‌کردن داده ≠ RAG ≠ فاین‌تیونینگ**.
> D1 یک صف است، نه بایگانی. دیتاست HF خروجیِ قابل‌انتشار است. نمایهٔ RAG و دادهٔ
> آموزشیِ تأییدشده، دو چیز جدا هستند.

---

## ۰) نقشهٔ فایل‌ها

| مسیر | کار |
|---|---|
| `src/index.js` | ورودی Worker: `fetch` (API + پنل) و `scheduled` (کرون هر ۵ دقیقه) |
| `src/tick.js` | ارکستراتور هر تیک: دروازهٔ بی‌کاری → نگهبان → کشف → برداشت → پاک‌سازی/چانک → بسته‌بندی |
| `src/engines.js` | ۱۶ موتور جست‌وجوی بدون‌کلید + ۷ فهرست کانال، پارس SERP، کول‌داون |
| `src/finder.js` | کشف منبع، تأیید صفحه، چرخهٔ پرسش‌ها، آمار موتورها، پاک‌سازی retention |
| `src/harvest.js` | برداشت متن از منابع تأییدشده (سایت + کانال‌های ارجاعی) |
| `src/clean.js` | حذف تگ/CSS/JSONِ باقی‌مانده از HTML، scrub دادهٔ حساس، حذف boilerplate و خط‌های تکراری/فقط‌تماس، MinHash برای نیمه‌تکراری، طبقه‌بندی، کیفیت |
| `src/rag.js` | چانک‌سازی جمله‌محور، هدر استناد، تخمین توکن، نمونهٔ آموزشی |
| `src/pipeline.js` | تبدیل ردیف خام → آماده (تابع خالص `processRawDoc` + فاز D1) |
| `src/export.js` | بسته‌بندی، payload چهارلایه، markUploaded، ack (پاک‌سازی payload)، fail (بازکردن) |
| `src/db.js` / `src/usage.js` / `src/limits.js` | شمارنده‌ها، مصرف و نگهبان سقف‌ها، نگهبان عددی env |
| `src/api.js` | همهٔ endpoint های `/api/*` |
| `public/index.html` | پنل (۵ عدد اصلی + ریتم + جریان داده + نگهبان‌ها + جدول‌ها) |
| `tools/hf_upload.py` | آپلودر: بسته را می‌گیرد، فایل‌های `data/<layer>/<category>/<date>.jsonl` را می‌سازد و به HF می‌فرستد |
| `tools/seed-targets.mjs` | کاشت/تازه‌سازی هدف‌ها در D1 (محلی یا راه دور) |
| `tools/dev-fixture.sql` | دادهٔ آزمایشیِ **فقط محلی** برای آزمودن مسیرِ برداشت→چانک→بسته |
| `schema.sql` / `wipe.sql` | ساختار D1 / پاک‌سازی کامل |
| `test/*` | ۸ فایل آزمون؛ `test/pipeline.test.js` کل مسیر واقعی را با D1 ساختگی اجرا می‌کند |

**تضمین‌های پاک‌سازی متن** (`src/clean.js`، همان لحظهٔ برداشت و پیش از چانک‌سازی):
تگ‌های HTML/PHP/JSON-escaped (حتی attribute‌های چند‌هزار‌کاراکتریِ المنتور با `<` تو‌در‌تو)،
بلوک‌های CSS/JS، خط‌های `\uXXXX`/`\"`-آلود و آدرسِ تصویر داخل متن حذف می‌شوند؛ خطی که
عیناً (با نرمال‌سازیِ نیم‌فاصله/فاصله‌های اضافه) تکرار شده فقط یک بار می‌ماند؛ خطی که هیچ
حرفی ندارد و فقط شمارهٔ تماس یا برچسبِ سانسور است دور ریخته می‌شود — و هیچ‌کدام خطی مثل
`LME copper 8,900` یا `قیمت: 25,000` یا `2026-11-27` را نمی‌خورد (آزمون ۹ در
`test/clean.test.js` همین مرزها را قفل می‌کند).

---

## ۱) پیش‌نیازها

```bash
node -v      # ≥ 20
python3 -V   # ≥ 3.10 (برای آپلودر)
npm install  # فقط wrangler (dev dependency)
```

برای آپلود واقعی به HF:

```bash
pip install huggingface_hub   # هر نسخه‌ای؛ آپلودر با قدیمی و جدید سازگار است
# اختیاری (برای پرکردن embedding لایهٔ rag):
pip install sentence-transformers
```

---

## ۲) دیتابیس D1 و-schema

```bash
# ساخت (یک‌بار) — اگر از داشبورد ساخته‌اید این را نزنید
npx wrangler d1 create qscanner_rag
# database_id را در wrangler.toml بگذارید

# ساختار جدول‌ها
npx wrangler d1 execute qscanner_rag --remote --file=./schema.sql   # یا: npm run db:apply
npx wrangler d1 execute qscanner_rag --local   --file=./schema.sql   # یا: npm run db:apply:local
```

۹ جدول: `meta، counters، targets، sources، search_tasks، docs، chunks، labels، export_batches`.

* `sources` و `counters` **همیشگی**اند؛ با آپلود پاک نمی‌شوند.
* `docs` و `chunks` صف‌اند: بعد از `ack` پاک می‌شوند تا D1 زیر ۵ مگابایت بماند.
* `labels` جایی است که شما (انسان) تصمیم نهایی را ثبت می‌کنید؛ فقط همان ردیف‌ها
  به `train/` راه پیدا می‌کنند.

بازنشانی کامل: `npm run db:wipe` (فایل `wipe.sql`) — فهرست منابع هم می‌رود، پس
اول فکر کنید؛ برای «فقط شمارنده‌ها» endpoint `/api/counters/reset` هست.

---

## ۳) رازها (secret) — هیچ‌کدام در git نمی‌آیند

```bash
npx wrangler secret put ADMIN_TOKEN      # برای نوشتن/کنترل از پنل
npx wrangler secret put EXPORT_TOKEN     # فقط برای مسیر /api/export/* (به آپلودر می‌دهید)
npx wrangler secret put CF_API_TOKEN     # اختیاری: خواندن مصرف واقعی از GraphQL
npx wrangler secret put CF_ACCOUNT_ID    # اختیاری: با token بالا
npx wrangler secret put CF_D1_ID         # اختیاری: شناسهٔ D1 برای اندازهٔ دقیق فایل
npx wrangler secret put UPLOAD_WEBHOOK_URL  # اختیاری: اعلام بستهٔ آماده به یک URL
```

اگر `ADMIN_TOKEN` تنظیم نشود، API باز است (مثل v2) — روی پروژه‌ای که cron دارد
**حتماً** بگذارید. `EXPORT_TOKEN` اگر تنظیم نشود، همان `ADMIN_TOKEN` پذیرفته می‌شود.

برای آپلودر (روی ماشین خودتان، نه در Worker):

```bash
export QS_API="https://qscanner-rag.<subdomain>.workers.dev"
export QS_EXPORT_TOKEN="<EXPORT_TOKEN>"
export HF_REPO="<username>/qscanner-rag-data"
export HF_TOKEN="<hf_... با مجوز Write>"
```

---

## ۴) هدف‌ها (چه چیزی پیدا کنیم)

هدف‌ها در جدول `targets`اند و از پنل یا API قابل‌تغییرند:

```bash
npm run db:seed                        # کاشت ۹ هدف پیش‌فرض (محلی: --local)
node tools/seed-targets.mjs --remote
node tools/seed-targets.mjs --print-sql        # فقط SQL را ببین
node tools/seed-targets.mjs --remote --extra my-targets.json
curl -X POST $QS_API/api/targets -H "authorization: Bearer $QS_EXPORT_TOKEN" \
  -d '{"key":"aluminium","label":"پروفیل آلومینیوم","keywords":["پروفیل آلومینیوم","ورق آلومینیوم"],"category":"nonferrous","priority":80}'
```

هر هدف: `keywords` (فارسی)، `synonyms` (لاتین)، `negatives` (حذف‌کنندهٔ ابهام مثل
«قرص آهن»، «MDF کابینت»)، `parts` (کدام نماها: ۰ سایت، ۱ شبکهٔ اجتماعی، ۲ داخلی)،
`per_cycle` (چند پرسش در هر چرخه)، `harvest_interval_hours`.

> ⚠️ **فارسی و regex:** همهٔ الگوهای واژگانی باید از `normRe()` ساخته شوند و روی
> متنِ `normalizeText()` تست شوند (آ←ا، ي←ی، حذف ZWNJ). اگر مستقیم
> `/قیمت/` بنویسید و متن نرمال‌شده را بسنجید، **بی‌صدا هیچ‌وقت match نمی‌کند**.
> همین باگ چهار آزمون را قرمز کرد و در `src/{lex,targets,clean}.js` اصلاح شد.

---

## ۵) اجرای محلی

```bash
npx wrangler dev --local --ip 0.0.0.0 --port 8788
# پنل: http://127.0.0.1:8788/   API: /api/status
curl -X POST localhost:8788/api/cycle/start -d '{}'      # صف کشف بساز
curl -X POST localhost:8788/api/scan/trigger -d '{"force":true}'   # یک تیک اجباری
curl "localhost:8788/api/engines/probe"                  # وضعیت زندهٔ موتورها
```

کرون در حالت dev خودکار اجرا نمی‌شود؛ با همان `scan/trigger` یا
`curl "localhost:8788/cdn-cgi/handler/scheduled"` دستی بزنید.

اگر موتورهای جست‌وجو از بستر شما بلاک بودند، برای آزمودن بقیهٔ مسیر:

```bash
npx wrangler d1 execute qscanner_rag --local --file=tools/dev-fixture.sql
curl -X POST localhost:8788/api/scan/trigger -d '{"force":true,"phase":"rag"}'
curl -X POST localhost:8788/api/export/pack -d '{}'
python3 tools/hf_upload.py --api http://127.0.0.1:8788 --dry-run --staging /tmp/hf
```

---

## ۶) آزمون‌ها

```bash
npm test
```

۸ فایل، همه بدون شبکه (اگر جایی `fetch` صدا زده شود، آزمون صریحاً می‌شکند نه اینکه
منتظر بماند). پوشش اصلی:

* `pipeline.test.js` — کشف → برداشت → پاک‌سازی → چانک → بسته → payload → **ack**:
  ثابت می‌کند بعد از ack ردیف‌های payload رفته‌اند ولی **همهٔ شمارنده‌ها و
  `sources` سر جایشان‌اند**، بودجهٔ زیردرخواست رعایت می‌شود، و تیک بی‌کار
  هیچ درخواست خروجی نمی‌زند.
* `api.test.js` — قرارداد پنل: پنج عدد، فیلتر `state` منابع، ۴۰۱ بدون توکن،
  تغییر `upload_hours` (و کلیپ‌شدن مقدار نامعتبر)، NDJSON بودن payload،
  قفل‌شدن ردیف در بسته، و اینکه شمارندهٔ آپلود **فقط** از گزارش آپلودر پر می‌شود.
* `clean/rag/engines/classify/targets/util` — واحد.

---

## ۷) دیپلوی

```bash
npm run deploy            # = npx wrangler deploy
```

* کرون: `*/5 * * * *` (`[triggers]`) — هر ۵ دقیقه یک برش کوچک.
* پنل از `public/` سرو می‌شود و `/api/*` اول به Worker می‌رسد (`run_worker_first`).
* آدرس: `https://qscanner-rag.<subdomain>.workers.dev` — همان را در `QS_API` بگذارید.
* لاگ زنده: `npx wrangler tail` یا `curl $QS_API/api/tail`.

---

## ۸) دیتاست Hugging Face — قدم‌به‌قدم

### ۸.۱) توکن

1. به `https://huggingface.co/settings/tokens` بروید → **New token** → نوع **Write**.
2. اسمش را مثلاً `qscanner-write` بگذارید و کپی کنید (`hf_...` شروع می‌شود).
3. روی ماشین خودتان: `export HF_TOKEN=hf_...` یا `huggingface-cli login`.

> این توکن **هیچ‌وقت** در repo، `wrangler.toml` یا پنل ذخیره نشود. فقط در
> متغیر محیطیِ ماشینِ آپلودر. Worker اصلاً نباید آن را ببیند (آپلودر بیرون از Worker کار می‌کند).

### ۸.۲) ساخت دیتاست

> ⚠️ **Space نه، Dataset بله.** صفحهٔ `huggingface.co/new-space` (با انتخاب SDK مثل
> Static/Gradio) برای میزبانی اپ است و ربطی به دادهٔ ما ندارد. اگر اشتباهی آنجا هستید،
> نیازی به ساختن چیزی نیست: آپلودر خودش ریپو را با `repo_type="dataset"` می‌سازد
> (و با `--public` عمومی، وگرنه خصوصی). ساخت دستی فقط برای این است که License/توضیح‌ها
> را از اول خودتان تنظیم کنید. آدرس پروفایل‌تان را ببینید تا نام فضا دقیق باشد
> (مثلاً `AliErfun`) — `--repo AliErfun/<name>`.

1. `https://huggingface.co/new-dataset`
2. **Owner**: حساب خودتان — **Repo name**: `qscanner-rag-data`
3. **Private** را روشن بگذارید (پیش‌فرض آپلودر هم خصوصی است). تا وقتی داده
   انسانی‌سازی نشده، عمومی‌اش نکنید.
4. License: اگر قصد انتشار دارید `other` + توضیح منبع‌محور؛ فعلاً مهم نیست.
5. **Create dataset**. لازم نیست دستی پوشه بسازید؛ آپلودر ساختار را می‌ریزد.

### ۸.۳) ساختار لایه‌ها (چهار لایه، جدا از هم)

```
data/raw/<category>/<YYYY-MM-DD>.jsonl      برداشت خام (فقط حذف داده حساس)
data/clean/<category>/<YYYY-MM-DD>.jsonl    پاک‌سازی‌شده + طبقه‌بندی + کیفیت + منشأ
data/rag/<category>/<YYYY-MM-DD>.jsonl      چانک‌ها + هدر استناد + embedding (یا null)
data/train/<category>/<YYYY-MM-DD>.jsonl    نمونهٔ آموزشی — فقط تأییدشدهٔ انسانی
```

* دسته‌بندی از خودِ رکورد می‌آید (`price_list`, `supplier_ad`, `specs`, …).
* تاریخ از `scanned_at` ردیف است، نه زمان آپلود — تا دادهٔ یک روز در یک فایل بماند.
* هر رکورد پوششِ مشترک دارد: `id, scanned_at, updated_at, source, target, category,
  schema_version, validation_status`.
* `raw` عمداً «عینِ برداشت» نیست: تنها تبدیلِ مجاز حذف تماس/کلید است
  (`contact_redaction: "publication"`) و همین در خودِ رکورد اعلام شده.

### ۸.۴) اجرای آپلودر

```bash
# ۱) خشک: فقط ببینید چه ساخته می‌شود
python3 tools/hf_upload.py --api $QS_API --token $QS_EXPORT_TOKEN --dry-run

# ۲) واقعی
python3 tools/hf_upload.py --api $QS_API --token $QS_EXPORT_TOKEN --repo $HF_REPO

# ۳) با embedding (لایهٔ rag را از null درمی‌آورد)
python3 tools/hf_upload.py --repo $HF_REPO \
  --embed-model sentence-transformers/paraphrase-multilingual-MiniLM-L12-v2

# ۴) نمونه‌های پیش‌نویس هم بروند (فقط برای آزمایش؛ وگرنه train خالی می‌ماند)
python3 tools/hf_upload.py --repo $HF_REPO --include-draft-train
```

**اگر `HTTP 403` با `Error 1010 (browser_signature_banned)` دیدید:** فیلتر Cloudflare
روی دامنهٔ `*.workers.dev` یوزرAgent پیش‌فرض `urllib` را بلاک می‌کند (این خطا از سمت
Worker است، نه Hugging Face). آپلودر خودش UA مشخصی می‌فرستد؛ اگر منطقه‌ای سخت‌گیرتر بود:

```bash
python3 tools/hf_upload.py --api $QS_API --token $QS_EXPORT_TOKEN --dry-run \
  --user-agent "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/126 Safari/537.36"
```

دنبال‌کردنِ همان اسکریپت با cron ماشین خودتان (نه Worker) ساده‌ترین روش است:

```cron
15 4 * * *  cd ~/qscanner-rag && /usr/bin/python3 tools/hf_upload.py --repo <you>/qscanner-rag-data >> ~/qs-upload.log 2>&1
```

ریتم بسته‌بندی را از پنل (یا `POST /api/config {"upload_hours": 12}`) تنظیم کنید؛
Worker فقط بسته می‌سازد، **ارسال را شما انجام می‌دهید**.

### ۸.۵) ترتیبِ ایمنیِ آپلود (چرا ack آخر است)

```
GET  /api/export/pack        یک‌بار و idempotent؛ اگر بستهٔ بازی باشد همان را می‌دهد
GET  /api/export/payload     NDJSON؛ خط آخر manifest (شمارنده‌های هر صفحه + done/next_offset)
… بررسی محلی: verify() در آپلودر: تعداد رکورد، نبود تکرار، پرنبودن متن …
POST /api/export/uploaded    records/bytes/sha256 — همین اعداد در شمارنده می‌نشینند
POST /api/export/ack         فقط حالا payload از D1 پاک می‌شود
```

* اگر هر قدمی بخورد، آپلودر `POST /api/export/fail` می‌زند و ردیف‌ها دوباره
  «آمادهٔ ارسال» می‌شوند (داده از بین نمی‌رود).
* ackِ بسته‌ای که `uploaded` نشده باشد، شمارندهٔ آپلود را **تورم نمی‌دهد**
  (`reported: false`)؛ یعنی عدد «آپلودشده» در پنل همیشه عددِ واقعیِ آپلودر است.
* `docs` با `status='duplicate'/'rejected'` پاک نمی‌شوند (پنجرهٔ تکراری‌زدایی
  و سابقهٔ ممیزی لازم است).
* **بازسازی نمایهٔ RAG فقط بعد از ack**: تا وقتی بسته تأیید نشده، دادهٔ تازه را
  به نمایهٔ بازیابی اضافه نکنید.

### ۸.۶) برچسب انسانی (راه‌بردن از auto_draft)

```bash
curl -X POST $QS_API/api/labels -H "authorization: Bearer $QS_EXPORT_TOKEN" \
  -d '{"doc_id":128,"category":"price_list","subcategory":"rebar","verdict":"keep","reviewer":"ali","note":"با تابلوی قیمت مطابقت دادم"}'
```

* `validation_status` آن ردیف به `human_verified` و `validated_by` به `human:ali` عوض می‌شود
  و ردیف‌های `train` آن **verified** می‌شوند → آپلودر خودکارشان می‌گیرد.
* دستهٔ ماشین پاک نمی‌شود: `category` (انسانی) در کنار `category_auto` (ماشین) می‌ماند،
  تا بعداً بتوان دید ماشین چقدر خطا داشته.
* اگر ردیفی قبلاً رد شده بود، `verdict:"keep"` او را به ابتدای صف ارسال برمی‌گرداند
  (نه به وسط بستهٔ بازِ در جریان).

### ۸.۷) خودکارسازی کامل (GitHub Actions) — و کنترل دستی

فایل `.github/workflows/hf-upload.yml` همان `tools/hf_upload.py` را اجرا می‌کند.
چرا اینجا و نه داخل Worker؟ چون توکن Hugging Face نباید به Worker برسد ( Worker
همان‌طور که در §۱۱ آمده فقط بسته می‌سازد) و چون نصب `sentence-transformers`/
`huggingface_hub` در Worker مقدور نیست.

**یک بار تنظیم (همین):**

```bash
# رازها (از آدرس مخزن → Settings → Secrets and variables → Actions → New repository secret)
HF_TOKEN         # hf_... با مجوز Write
QS_EXPORT_TOKEN  # همان توکن export پنل
QS_ADMIN_TOKEN   # توکن admin پنل (فقط برای «تنظیم ریتم» لازم است)
```

**رفتار خودکار:** هر ۱۰ دقیقه یک runner بیدار می‌شود و `--only-when-due` می‌زند.
یعنی:

- اگر `next_upload_at` نرسیده باشد و بستهٔ بازی هم نباشد → هیچ کاری نمی‌کند (خروج ۰).
- اگر Worker بسته‌ای باز ساخته باشد → **همان را می‌برد** (وگرنه ردیف‌های قفل‌شده
  تا ابد معلق می‌ماندند).
- اگر وقتش رسیده باشد → خودش pack می‌کند، می‌خواند، آپلود و ack می‌زند.

پس «ریتم» همان فیلد **بازهٔ آپلود (ساعت)** در پنل است؛ لازم نیست cron را دست بزنید.

**کنترل دستی (هر سه از همان‌جا):**

| خواسته | کار |
|---|---|
| همین حالا برو | Actions → *Run workflow* → `mode: auto` با یک `upload_hours=1` موقت، **یا** خط فرمان: `gh workflow run hf-upload.yml -f mode=dry` برای پیش‌نمایش |
| فقط یک بستهٔ خاص | `mode: one` + `batch: 7` |
| پیش‌نمایش بدون آپلود | `mode: dry` |
| تغییر زمان‌بندی | فیلد «بازهٔ آپلود» در پنل، یا همان *Run workflow* → `upload_hours: 6` |
| فرستادن پیش‌نویس‌های train | تیک `include_draft` |
| پرکردن embedding | تیک `embed` |

از خط فرمان هم همین است:

```bash
gh workflow run hf-upload.yml -R alisport1384/qscanner-rag -f mode=dry
gh run watch -R alisport1384/qscanner-rag
```

اگر آپلود در میانه خراب شود، بسته `failed` می‌شود و ردیف‌ها به صف برمی‌گردند
(§۸.۵) — یعنی اجرای بعدی از سرِ همان داده ادامه می‌دهد، بدون تکرار و بدون سوختن رکورد.

### ۸.۸) هر کلید کجا زندگی می‌کند (و چرا توکن HF داخل Worker نیست)

| کلید | کجا | چرا آنجا | اگر اشتباه‌جا برود |
|---|---|---|---|
| `ADMIN_TOKEN` | **Cloudflare → Worker secret** | احراز پنل/`/api/*`؛ هر لحظه از پنل لازم است | — |
| `EXPORT_TOKEN` | **Cloudflare → Worker secret** | توکنِ *خواندنیِ* بسته برای آپلودر؛ فقط pack/payload/uploaded/ack/fail را باز می‌کند | — |
| `CF_API_TOKEN`/`CF_ACCOUNT_ID`/`CF_D1_ID` | **Cloudflare → Worker secret** | فقط برای آمار مصرف D1 در `/api/usage` | — |
| `HF_TOKEN` | **فقط GitHub Actions secret** (`HF_TOKEN`) | نوشتن روی حساب شما؛ هیچ نیازی نیست Worker آن را ببیند | اگر داخل Worker برود: هر کسی که به پنل/یک endpoint آسیب‌پذیر دسترسی پیدا کند، حقِ نوشتن روی حساب HF شما را دارد. Worker یک endpoint عمومی روی `*.workers.dev` است. |
| `QS_EXPORT_TOKEN`, `QS_ADMIN_TOKEN` | **GitHub Actions secret** | همان توکن‌های Worker، برای step «تنظیم ریتم» | — |

یعنی **نه**، لازم نیست کلید HF را در اسکنر ذخیره کنید؛ و عمداً هم این‌طور نباشد.
اسکنر هیچ‌وقت مستقیم به HF وصل نمی‌شود — فقط بسته را می‌چیند و منتظر می‌ماند.

#### اگر توکن HF باطل/منقضی شد چه می‌شود (هیچ داده‌ای نمی‌سوزد)

ترتیب ایمن در `tools/hf_upload.py` این است — و هر پله قبل از پلهٔ بعدی شکست می‌خورد:

1. `check_hf_deps()` — نبودِ `huggingface_hub` را با پیامِ نصب می‌گوید (نه ModuleNotFoundError خام).
2. دروازهٔ ریتم: اگر چیزی برای ارسال نباشد، **خروج ۰**. پس cron با توکنِ خراب هم
   قرمز نمی‌شود؛ اجرای بی‌کار، خطا نیست. (این قبلاً برعکس بود و هر ۱۰ دقیقه یک
   اجرای قرمز می‌ساخت.)
3. `check_hf_token()` — `whoami-v2`: صراحتاً می‌گوید توکن خالی/غیرASCII/ردشده است یا
   فضای `--repo` با دارندهٔ توکن نمی‌خواند.
4. آپلود با سه تلاش و بازگشت برای خطاهای گذرا (`transient_error`: ۴۲۹/۵xx/تایم‌اوت/قطعی).
5. `check_remote()` — فهرست راه دور با اندازهٔ محلی مقایسه می‌شود؛ اگر حتی یک فایل
   نایاب یا ناهماندازه بود، **ack فرستاده نمی‌شود**.
6. تازه بعد `uploaded` و `ack`.

نتیجه: با توکنِ باطل، مرحلهٔ ۳ work را متوقف می‌کند → بسته `open` می‌ماند، ردیف‌ها در D1
دست‌نخورده‌اند، و پس از درست‌کردن توکن اجرای بعدی همان بسته را می‌برد. تنها هزینه،
تأخیر است. اگر خودِ آپلود نصفه بماند، بسته `failed` و ردیف‌ها به صف برمی‌گردند (§۸.۵).

#### عوض‌کردنِ توکن (چرخش) — دو دقیقه، بدون تغییر کد

```bash
# ۱) توکن تازه در https://huggingface.co/settings/tokens (نوع Write یا Fine-grained + repo.write)
# ۲) در GitHub: Settings → Secrets and variables → Actions → repository secrets → HF_TOKEN → Update
#    (یا با gh):
gh secret set HF_TOKEN -R alisport1384/qscanner-rag < newtoken.txt
# ۳) تأیید سریع از همین‌جا (بدون pack و بدون ack):
python3 tools/hf_upload.py --api https://qscanner-rag.alisport1384.workers.dev \
  --token <EXPORT_TOKEN> --repo AliErfun/AAIP-iron-data --dry-run --force
```

---

---

### ۸.۹) قفلِ ورود پنل (روی KV) و خودآزمایی

قفل **فقط دیدنِ صفحهٔ پنل** را می‌گیرد — «فقط ورود، نه ای‌پی‌آیِ داده‌ها»:

| مسیر | با قفلِ روشن |
|---|---|
| `/` ، `/index.html` ، `/panel` ، `/panel/` | بدون کوکیِ نشست → فرمِ ورود؛ با کوکی → پنل |
| `/api/*` (وضعیت، کانون، بسته‌بندی، ack…) | **بی‌تغییر** — با توکن کار می‌کند، بدون توکن همان ۴۰۱/بازِ قبل |
| کرونِ Worker و GitHub Actions | نمی‌بینندش؛ هیچ مرحلهٔ دستی به اسکن/آپلود اضافه نمی‌شود |

روشن/خاموش‌کردن (یک‌بار، با توکن admin):

```bash
# گذاشتنِ رمز (حداقل ۸ نویسه)
curl -sS -X POST "$BASE/api/access" -H "authorization: Bearer $ADMIN" \
     -H 'content-type: application/json' -d '{"password":"…"}'

# وضعیت / برداشتنِ قفل
curl -sS "$BASE/api/access" -H "authorization: Bearer $ADMIN"
curl -sS -X DELETE "$BASE/api/access" -H "authorization: Bearer $ADMIN"
```

- ذخیره روی **KV** `PANEL_KV` با کلید `panel:pass`+`word` (در wrangler.toml ساخته شده؛ اگر KV نباشد
  خودش به `meta.panel_password` در D1 می‌افتد). **خودِ رمز هیچ‌جا ذخیره نمی‌شود** — فقط
  `pbkdf2$150000$<salt32B>$<hash32B>`.
- نشست: کوکی `qs_panel=<exp>.<hmac>`، `HttpOnly; SameSite=Lax; Max-Age=2592000` (۳۰ روز).
  بی‌حالت است؛ یعنی «خروج» کوکی را پاک می‌کند اما امضای نشست تا ۳۰ روز معتبر می‌ماند.
  ابطالِ **همگانی** با چرخشِ `ADMIN_TOKEN` یا ست‌کردنِ `PANEL_GATE_VERSION` انجام می‌شود
  (کلیدِ HMAC همین‌هاست) — یا با `DELETE /api/access`.
- سفتی در برابر دسترس‌پذیری: اگر `gateStatus` خطا بدهد دروازه **باز** می‌ماند (پنل نباید
  با یک اختلال KV بی‌دسترس شود). این انتخابِ آگاهانه‌ای است، نه باگ.
- محدودکننده: ۶ تلاشِ ناموفق در ۱۵ دقیقه برای هر `cf-connecting-ip` → `429` با
  `Retry-After`ِ واقعی (شمارش از اولین تلاشِ ناموفق).

خودآزمایی (همان چیزی که «نمی‌خوام آپلود به خطا بخوره» لازم دارد):

```bash
curl -sS "$BASE/api/export/preflight" -H "authorization: Bearer $EXPORT"   # یا بعد از ورودِ پنل، بی‌توکن
```

۱۵ چراغ: بایندهای D1/KV/assets، نوشتنِ واقعی روی D1 و KV (ردیفِآزمایی خودش پاک می‌شود)،
ست‌بودنِ توکن‌ها، وضعیتِ قفل، تازگیِ تیکِ کرون، سقف‌های پلن، سلامتِ موتورهای جست‌وجو،
ریتم بسته‌بندی، **گیر‌کردنِ بسته** (`upload.loop` قرمز اگر بستهٔ `open` بیشتر از ۲۴ ساعت
بماند، با دستورِ بازگردانی)، آخرین خطای آپلود، و صف‌ها/چانک‌های بی‌سند.
`needs_you` وقتی «هیچ» است که همه‌چیز سبز باشد؛ در غیر این صورت `fixes` لیستِ کارِ مشخص است.
`/api/preflight` همان چیز را می‌دهد. توکنِ HF خوانده یا نمایش داده **نمی‌شود** (Worker
اصلاً آن را ندارد — بخش ۸.۸).

> ⚠️ یک تلهٔ واقعی: در wrangler ۴.x بخش `[assets]` به‌تنهایی `env.ASSETS` نمی‌سازد؛ باید
> `binding = "ASSETS"` نوشته شود. چون «/» را داخل `run_worker_first` گذاشته‌ایم، بدون آن خط
> پنل سرو نمی‌شد (فقط متنِ fallback برمی‌گشت). چراغِ `binding.assets` در preflight همین را
> قرمز می‌کند.

## ۹) پنل: پنج عدد و بقیهٔ چیزها

پنج عدد اصلی: **کشف‌شده**، **ثبت‌شده**، **پاک‌سازی‌شده و آماده**، **آپلودشده به HF**،
**در حال پردازش**. سه تای اول و چهارمی از جدول `counters` (انباشته و ماندگار) و
تای پنجم از شمارش زندهٔ صف D1 است.

نگهبان‌ها این آستانه‌ها را دارد (خروجی `/api/status → guards`):

| مورد | آستانهٔ توقف | سقف پلن رایگان |
|---|---|---|
| حجم D1 | ۴۲۰ MB | ۵۰۰ MB |
| نوشتن ردیف/روز | ۸۲K | ۱۰۰K |
| خواندن ردیف/روز | ۴٫۲M | ۵M |
| درخواست Worker/روز | ۸۵K | ۱۰۰K |
| زیردرخواست هر تیک | ۲۶ (کد شده) | ۵۰ |
| پشت‌پای ردیفِ آماده | `MAX_PENDING_DOCS` (۴۰۰۰) | — |

وقتی نگهبان «blocked» بگوید، کرون کار را متوقف می‌کند؛ برای `d1_storage` اول یک
بار **خودکار** payloadِ انباشته را پاک‌سازی/بسته‌بندی می‌کند و دوباره چک می‌کند.

---

## ۱۰) عیب‌یابی

| نشانه | معنی / کار |
|---|---|
| `engines: no_parse` یا HTTP ۲۰۲ | DuckDuckGo چالش فرستاده؛ چند دور صبر کنید (کول‌داون خودش فعال می‌شود) و `/api/engines/probe` را بزنید |
| `timeout` روی gerdoo/zarebin | از egress بعضی مناطق جواب نمی‌دهد؛ در `SEARCH_PROVIDERS` غیرفعالش کنید (`enabled: false`) |
| `searches_run` بالا، `sources_confirmed` صفر | پرسش‌ها نتیجهٔ بی‌ربط می‌دهند → `negatives` هدف را پر کنید |
| `ready: 0` ولی `docs_raw > 0` | فاز rag نخورده؛ `POST /api/scan/trigger {"phase":"rag"}` |
| بستهٔ `open` مانده و آپلودر نکشیده | `GET /api/export/payload?batch=N` دستی؛ اگر خراب بود `POST /api/export/fail` |
| `sources_due_harvest` صفر برای همیشه | `next_harvest_at` آینده است؛ `harvest_hours` را کوتاه کنید |
| `403` + `error code 1010` از آپلودر | UA پیش‌فرض Python بلاک است؛ `--user-agent` (بخش ۸.۴) |
| در خروجی، تگ HTML یا `{ … ; }` CSS دیده‌اید | نسخهٔ Worker قدیمی است؛ `npx wrangler deploy` بعد بسته را `fail` کنید، `next_harvest_at=0` بگذارید و دوباره برداشت کنید (پاک‌سازی در زمانِ برداشت است، نه زمانِ دانلود) |
| D1 بزرگ شده | `ack` نزده‌اید (payload می‌ماند) یا `sources` بیش از حد؛ `/api/sources/purge {"mode":"older","months":6}` |

---

## ۱۱) آنچه عمداً انجام نمی‌دهد

* **متن برداشت‌شده هیچ‌وقت دستور نیست.** در چانک‌ها به‌صورت دادهٔ نقل‌قول‌شده
  (`"""…"""`) می‌آید و در prompt آموزشی هم «متن منبع» برچسب خورده است.
* **اعتبارسنجی قالب ≠ اعتبارسنجی محتوا.** `validation_status: format_validated`
  یعنی «ساختار درست است»، نه «درست است».
* **هیچ حداقل اندازه‌ای برای دیتاست تضمین نمی‌شود.** اگر داده کم است، لایهٔ
  `train/` خالی می‌ماند؛ این نتیجهٔ درست است، نه باگ.
* **LoRA/QLoRA باز هم بار کاملِ بیس را می‌خواهد** — برای Qwen-7B روی CPU
  فاین‌تیونینگِ واقعی مناسب نیست؛ اول throughput را روی یک زیرمجموعهٔ کوچک اندازه بگیرید.
* **`train` از چانک واقعی ساخته می‌شود** (نه برشی از کل متن) تا همان چیزی را
  ببیند که نمایهٔ RAG بازیابی می‌کند؛ با این حال تا برچسب انسانی نخورده
  `auto_draft` است و پیش‌فرض به HF نمی‌رود.

---

## ۱۲) چک‌لیست راه‌اندازی (خلاصه)

```bash
npm install
npx wrangler d1 execute qscanner_rag --remote --file=./schema.sql
node tools/seed-targets.mjs --remote
npx wrangler secret put ADMIN_TOKEN && npx wrangler secret put EXPORT_TOKEN
npm test && npm run deploy
curl -X POST $QS_API/api/cycle/start -d '{}' -H "authorization: Bearer $QS_EXPORT_TOKEN"
python3 tools/hf_upload.py --api $QS_API --token $QS_EXPORT_TOKEN --dry-run   # بعد از چند ساعت
python3 tools/hf_upload.py --api $QS_API --token $QS_EXPORT_TOKEN --repo $HF_REPO
```
