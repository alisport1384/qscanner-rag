# QScanner-RAG — اسکنر جهانی بازار آهن ایران → دیتاست فارسیِ Qwen

یک خط لولهٔ **خودکار و بی‌وقفه**: منابعِ تازهٔ فارسی‌زبان را کشف می‌کند، برمی‌دارد، پاک می‌کند،
قطعه‌بندی می‌کند، و در چهار لایه روی Hugging Face می‌گذارد — تا مدلِ زبانیِ فارسی (Qwen) روی
دادهٔ زندهٔ بازار آموزش ببیند. هیچ مرحله‌ای دستی نیست؛ پنل فقط برای *دیدن* و *در صورتِ تمایل،
تغییرِ ریتم* است.

> سندِ اصلیِ ساخت، معماری، مراحل، عیب‌یابی و جزئیات: **[BUILD.md](BUILD.md)** — این فایل فقط
> درِ ورودی است. نمونهٔ خروجیِ خودآزمایی: [`docs/preflight-sample.json`](docs/preflight-sample.json)

## پنج عددی که همه‌چیز را خلاصه می‌کند

| عددِ پنل | شمارنده (D1) | چه چیزی را می‌شمرد |
|---|---|---|
| منبع کشف‌شده | `sources_discovered` | هر میزبان/کانالی که در D1 ثبت شده |
| ثبت‌شده (تأییدشده) | `sources_confirmed` | منبعی که خواندنی و مرتبط بودنش تأیید شده |
| پاک‌سازی و آماده | `docs_ready` | سندِ بدونِ HTML/CSS/تکرار، آمادهٔ بسته‌بندی |
| آپلودشده به HF | `records_uploaded` | رکوردی که **روی دیتاست نشسته و تأیید شده** |
| در حال پردازش | صفِ زندهٔ D1 | پرسش‌ها + منابع در انتظار تأیید + خام‌ها + آماده‌های ارسال‌نشده |

## چطور کار می‌کند (در یک نگاه)

```
جست‌وجو/دایرکتوری → sources → harvest → docs(raw) → clean → docs(ready) → chunks
        ↑ cron */5 دقیقه در Worker (Cloudflare)                                   │
                                                                   pack → export_batches(open)
                                                                                        │
                        AliErfun/AAIP-iron-data  ←  hf_upload.py  ←  GitHub Actions (cron */10)
                              (raw / clean / rag / train)          payload → commit → ack → پاک‌شدنِ ردیف‌ها
```

- Worker **هیچ‌وقت چیزی بیرون نمی‌فرستد** جز payloadِ خواندنی؛ فقط کشف/برداشت/پاک‌سازی/بسته‌بندی.
- ارسال به HF فقط از GitHub Actions انجام می‌شود، چون توکنِ HF آن‌جاست ( Worker توکنِ HF ندارد).
- D1 صف است، نه بایگانی: به‌محضِ `ack`شدنِ یک بسته، ردیف‌هایش پاک می‌شوند (سقفِ ۵۰۰MB).
- مصرفِ دیتاست هم نیمه‌خودکار است: `validate_dataset.py` صافیِ داده را اثبات می‌کند،
  `make_train_split.py` تقسیمِ بدونِ نشت می‌سازد، و دو فایلِ `train/llama-factory/` آموزش را اجرا می‌کنند.

## نصبِ کامل از صفر

همهٔ مراحل، با دستورهای واقعی، در **[BUILD.md §۱۵ — ساختِ صفر تا صد](BUILD.md)** آمده است.
خلاصه:

```bash
npm install                                  # فقط wrangler
npx wrangler d1 create qscanner_rag          # id را در wrangler.toml بگذارید
npm run db:apply                             # schema.sql (۹ جدول) روی D1ِ راه دور
npx wrangler kv namespace create PANEL_KV    # id را در wrangler.toml بگذارید
npx wrangler secret put ADMIN_TOKEN          # و EXPORT_TOKEN
npx wrangler versions upload                   # ساختِ نسخه بدونِ تغییرِ ترافیک (اراده‌ی تست)
npx wrangler deploy                            # [assets] binding="ASSETS" لازم است (BUILD.md §۱۷.۲)
npm run db:seed                              # کاشتِ هدف‌های پیش‌فرض (اختیاری — کرون خودش می‌کاشد)
```

سپس در GitHub: `HF_TOKEN` + `QS_EXPORT_TOKEN` (+ `QS_ADMIN_TOKEN`) را به‌عنوان Actions secret
بگذارید؛ workflow در `.github/workflows/hf-upload.yml` است و هر ۱۰ دقیقه اجرا می‌شود. اگر
پرچمِ امنیتیِ گیت‌هاب، Actionsِ حساب را موقتاً بخواباند (§۲۴ BUILD)، پلِ کم‌دخالت همان
`python3 tools/hf_upload.py` روی ماشینِ خودتان است — هیچ کدی باید عوض نشود و داده‌ای پاک نمی‌شود.

## دستورهای روزمره

| کار | دستور |
|---|---|
| تست‌های واحد (۱۱ فایل) | `npm test` |
| دیپلوی | `npm run deploy` |
| خودآزماییِ کاملِ سرویس (چراغ‌ها پویا: پلتفرم، صف‌ها، ریتم، آپلود) | `curl -s $BASE/api/export/preflight -H "authorization: Bearer $EXPORT_TOKEN"` |
| تازه‌کردنِ عددِ سند | `npm run docs` (و سنجشِ اسناد با کد: `npm run docs:check`) |
| تیکِ اجباریِ کرون | `curl -s -X POST $BASE/api/scan/trigger -H "authorization: Bearer $ADMIN_TOKEN" -d '{"force":true}'` |
| بسته‌بندیِ فوری | `curl -s -X POST $BASE/api/export/pack -H "authorization: Bearer $EXPORT_TOKEN" -d '{}'` |
| پیش‌نمایشِ آپلود (بدونِ ارسال) | `python3 tools/hf_upload.py --dry-run` |
| اجرای فوریِ آپلودر از CLI | `gh workflow run hf-upload.yml -f mode=one -f batch=<id>` |
| Actions حساب قفل است؟ | `python3 tools/hf_upload.py` محلی (همین بارِ #۸ این‌طور رفت) |
| بازنشانیِ یک بستهٔ گیرکرده | `curl -s -X POST $BASE/api/export/fail -d '{"batch_id":<id>}'` |
| ممیزیِ دیتاستِ دانلودشده (پیشِ آموزش) | `python3 tools/validate_dataset.py hf-staging` (خودسنجی: `--self-test`) |
| ساختِ تقسیمِ train/eval میزبان‌محور | `python3 tools/make_train_split.py hf-staging --out train-data` |
| آموزشِ Qwen (روی ماشینِ GPUدار) | `llamafactory-cli train train/llama-factory/qwen25_7b_iron_lora_sft.yaml` |
| توکنِ HF باطل شد | `./tools/rotate_hf_token.sh set` بعد `verify` (فقط Actions secret؛ بدونِ دیپلوی) |
| گذاشتن/برداشتنِ رمزِ ورودِ پنل | `POST`/`DELETE $BASE/api/access` با `ADMIN_TOKEN` (BUILD.md §۱۳) |

## وضعیتِ امروز (خودکار ساخته می‌شود)

جدولِ عددِ زنده (شمارنده‌ها، ریتم، حجم D1، وضعیتِ خودآزمایی) در **BUILD.md §۲۰** است و با
`python3 tools/check_docs.py status --refresh-samples` از خودِ سرویس بازتولید می‌شود — پس هیچ‌وقت
«اسکرین‌شاتِ کهنه» نیست. سازگاریِ اسناد با کد را هم همین اسکریپت می‌سنجد:

```bash
python3 tools/check_docs.py check     # مسیرها/نمادها/varها/عددِ §۲۰ ← اگر کد عوض شده و سند نه، قرمز
```

## چرا «اسکن و آپلود» هیچ دخالتی لازم ندارد

۱. کرونِ Worker هر ۵ دقیقه بیدار می‌شود و در هر تیک فقط **یک** کار انجام می‌دهد (زیرِ سقف‌های پلن رایگان).
۲. هر `upload_hours` ساعت، ردیف‌های آماده را در یک بسته می‌چیند (`export_batches`).
۳. Actions هر ۱۰ دقیقه بستهٔ `open` را برمی‌دارد، به HF می‌فرستد، و بعد از **تأییدِ خواندن از راه دور**،
   `ack` می‌زند تا ردیف‌ها از D1 پاک شوند (اگر Actionsِ حساب خواب باشد، همین بند را `tools/hf_upload.py`
   محلی انجام می‌دهد؛ `preflight` با `upload.loop` می‌گوید کدام بسته بی‌صاحب مانده).
۴. اگر جایی خطا بدهد (توکن، شبکه، سقف): بسته `open`/`failed` می‌ماند و **هیچ داده‌ای پاک نمی‌شود**؛
   بعد از رفع، اجرای بعدی همان بسته را می‌برد. هزینه فقط تأخیر است.
۵. تنها چیزی که باید زنده بماند `HF_TOKEN` در Actions secrets است. `preflight` اگر همین هم بیداد کند،
   با چراغِ قرمزِ `upload.loop` و دستورِ دقیقش می‌گوید.

## نقشهٔ فایل‌ها

```
src/      worker: index.js (دروازه+روتینگ) api.js (۲۸ مسیر) tick.js finder.js harvest.js
          pipeline.js clean.js rag.js lex.js classify.js export.js db.js usage.js limits.js
          access.js (قفلِ پنل) preflight.js (خودآزمایی) util.js hash.js targets.js engines.js
public/   index.html — پنل تک‌فایل، RTL، بدونِ هیچ وابستگیِ بیرونی
tools/    hf_upload.py (آپلودرِ HF)  rotate_hf_token.sh (چرخشِ HF_TOKEN)  check_docs.py (سنجهٔ سند)
          seed-targets.mjs  dev-fixture.sql
          validate_dataset.py (ممیزیِ دیتاست، مثالِ نقض‌محور)  make_train_split.py (تقسیمِ میزبان‌محور)
train/    llama-factory/*.yaml — پیکربندیِ آمادهٔ آموزشِ Qwen2.5-7B (LoRA SFT و ادغام)
test/     ۱۱ فایل تستِ واحد با ماکِ D1 (بدونِ شبکه، بدونِ wrangler): از بودجهٔ پلن تا قفلِ پنل
.github/  workflows/hf-upload.yml — ارسالِ خودکار، هر ۱۰ دقیقه، حالت‌های auto/one/dry
schema.sql wipe.sql BUILD.md docs/
```

## نکاتِ امنیتی که عمداً این‌طور انتخاب شده

- رمزِ ورودِ پنل **فقط درِ صفحه** را می‌بندد؛ `/api/*` مثل قبل با توکن کار می‌کند تا کرون و Actions
  هرگز بلوکه نشوند. خودِ رمز هیچ‌جا ذخیره نمی‌شود (فقط خروجیِ PBKDF2 روی KV).
- هیچ رازی در مخزن نیست: نه در کد، نه در workflow، نه در تست‌ها. `HF_TOKEN` فقط در Actions است و
  Worker هرگز نمی‌تواند چیزی منتشر کند. جزئیات و دستورِ چرخشِ کلیدها: [BUILD.md §۱۱](BUILD.md).
