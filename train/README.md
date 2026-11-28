# آموزشِ Qwen روی دیتاستِ QScanner-RAG — مسیرِ شش‌گام

این پوشه فقط دو فایلِ پیکربندیِ LLaMA-Factory دارد؛ همه‌چیزِ دیگری از همین‌جا فرمان داده می‌شود.
اصلِ طراحی: **هیچ مرحله‌ای کلیدِ Worker یا دخلِ مستقیمِ D1 لازم ندارد** — داده را از Hugging Face
می‌خوانیم و همان‌جا هم ممیزی می‌کنیم.

## گام‌ها

```bash
# ۱) دانلودِ دیتاستِ خصوصی (توکنِ HF با خواندنِ دیتاست کافی است)
hf download AliErfun/AAIP-iron-data --repo-type dataset --local-dir ../hf-staging

# ۲) ممیزی — باید «۰ خطایِ قطعی» بدهد (توزیعِ ایرادها را چاپ می‌کند؛ --self-test برای خودِ ابزار)
python3 ../tools/validate_dataset.py ../hf-staging

# ۳) اگر لایۀ train خالی گزارش شد: یعنی برچسبِ انسانی کم است. در پنل یا با ADMIN_TOKEN:
#    POST /api/labels  {"doc_id": N, "verdict": "reject"|"keep", "note": "…"}
#    و در آپلودِ بعد: hf_upload.py --include-draft-train (فقط برای پیش‌نویسِ آزمون)

# ۴) تقسیمِ train/eval میزبان‌محور (بدونِ نشت؛ manifest و dataset_info.json کنارش می‌سازد)
python3 ../tools/make_train_split.py ../hf-staging --out train-data

# ۵) آموزش (GPU: دو کارتِ ۲۴GB برای bf16، یا یک کارت با quantization_bit: 4)
pip install "llamafactory[torch,metrics]"
llamafactory-cli train llama-factory/qwen25_7b_iron_lora_sft.yaml

# ۶) ادغامِ LoRA و انتشار
llamafactory-cli export llama-factory/qwen25_7b_iron_merge.yaml
```

## بازبینیِ کیفیتِ مدل (نه فقط نمره)

- `eval_loss` تنها معیارِ انتخابِ چک‌پوینت است (`load_best_model_at_end` در yaml روشن است).
- پس از آموزش، روی ۲۰ پرسشِ دستیِ بازار (قیمتِ روز، مقایسۀ گرید، «موجود نیست») تولید بگیرید و
  با چشمِ خودِ `validate_dataset`ِ متنِ خروجی را بسنجید: هر پاسخی که عدد/تاریخِ در دسترس
  نداشت ولی عدد ساخت، مثالِ نقضِ grounding است و باید به `train` برگردد، نه به model card.
- اگر خواستید سهمِ لایه‌ها عوض شود: `--layer clean --cutoff 1600` در validate؛ عددِ cutoff را
  با همان `est_tokens`ها تنظیم کنید که `rag.js` با نسبتِ ۲٫۲ تولید می‌کند.

جزئیاتِ تصمیم‌ها و باگ‌هایِ گرفته‌شده: `BUILD.md` §۲۳ و §۲۴.
