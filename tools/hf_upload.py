#!/usr/bin/env python3
"""
آپلود بسته‌های QScanner-RAG به دیتاست Hugging Face.

جریان کار (همان پیمانِ آزمون test/api.test.js):

    1) GET  /api/export/status      → بفهمیم چیزی برای ارسال هست یا نه
    2) POST /api/export/pack         → بستهٔ باز بساز یا بستهٔ باز قبلی را بگیر (idempotent)
    3) GET  /api/export/payload      → NDJSON؛ خط آخر manifest است، بقیه رکوردها
    4) نوشتن فایل‌ها به شکل  data/<layer>/<category>/<YYYY-MM-DD>.jsonl
    5) (اختیاری) پرکردن embedding ردیف‌های rag با sentence-transformers
    6) آپلود پوشه به دیتاست خصوصی HF
    7) POST /api/export/uploaded     → گزارش رکورد/بایت/sha256 (همین عدد در شمارنده می‌نشیند)
    8) POST /api/export/ack          → Worker فقط در این حالت payload را از D1 پاک می‌کند
       هر خطای دیگر → POST /api/export/fail تا ردیف‌ها دوباره «آمادهٔ ارسال» شوند

نکتهٔ مهم: شمارنده‌ها با ack پاک نمی‌شوند؛ فقط ردیف‌های ارسال‌شده از D1 می‌روند.
پیش‌فرضِ آموزشی: ردیف‌های train با label_status=auto_draft ارسال نمی‌شوند
(قاعدهٔ گزارش: فقط دادهٔ تأییدشدهٔ انسانی وارد train/). با --include-draft-train باز می‌شود.

نیاز آپلود واقعی:  pip install huggingface_hub   (اختیاری: sentence-transformers)
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import shutil
import sys
import time
import urllib.error
import urllib.request
from collections import defaultdict
from pathlib import Path

# Cloudflare با امضای مرورگرِ پیش‌فرضِ urllib مخالفت می‌کند (خطای ۱۰۱۰). یک UA
# شناسا و بی‌ضرر بفرستید؛ با --user-agent قابل تغییر است اگر منطقه‌ای سخت‌تر بود.
USER_AGENT = "qscanner-rag-uploader/3.0 (+https://github.com/alisport1384/qscanner-rag)"

SAFE = re.compile(r"[^a-z0-9._-]+")
LAYERS = ("raw", "clean", "rag", "train")


def log(msg: str) -> None:
    print(msg, flush=True)


def api(base: str, path: str, *, token: str = "", method: str = "GET", body=None, retries: int = 3, ua: str = USER_AGENT):
    """یک فراخوانی به Worker. پاسخ /api/export/payload متن خام NDJSON است، بقیه JSON."""
    url = base.rstrip("/") + path
    data = None
    headers = {"accept": "application/json", "user-agent": ua}
    if token:
        headers["authorization"] = f"Bearer {token}"
    if body is not None:
        data = json.dumps(body).encode("utf-8")
        headers["content-type"] = "application/json"

    last_err = None
    for attempt in range(1, retries + 1):
        req = urllib.request.Request(url, data=data, headers=headers, method=method)
        try:
            with urllib.request.urlopen(req, timeout=180) as res:
                raw = res.read().decode("utf-8")
                ctype = res.headers.get("content-type") or ""
            if "ndjson" in ctype or "jsonl" in ctype:
                return raw
            return json.loads(raw)
        except urllib.error.HTTPError as e:
            txt = e.read().decode("utf-8", "replace")[:400]
            if e.code in (429, 500, 502, 503, 504) and attempt < retries:
                wait = 2 ** attempt
                log(f"  ⚠️ HTTP {e.code} — تلاش دوباره پس از {wait}s: {txt[:120]}")
                time.sleep(wait)
                last_err = f"HTTP {e.code}: {txt}"
                continue
            raise SystemExit(f"❌ HTTP {e.code} در {path}: {txt}")
        except (urllib.error.URLError, TimeoutError, json.JSONDecodeError) as e:
            last_err = f"{e.__class__.__name__}: {e}"
            if attempt < retries:
                time.sleep(2 ** attempt)
                continue
            raise SystemExit(f"❌ {url} → {last_err}")
    raise SystemExit(f"❌ ناموفق: {last_err}")


def slug(value: str, fallback: str = "misc") -> str:
    s = SAFE.sub("-", str(value or "").strip().lower()).strip("-")
    return (s or fallback)[:48]


def fetch_batch(base: str, token: str, batch_id: int, page_limit: int, ua: str = USER_AGENT):
    """
    همهٔ صفحه‌های یک بسته. manifest خطِ آخر هر صفحه است و شمارنده‌های
    returned_* فقط به همان صفحه مربوط‌اند، پس برای کل بسته جمع می‌کنیم.
    """
    lines = []
    offset = 0
    last = None
    seen_docs = seen_chunks = 0
    while True:
        raw = api(base, f"/api/export/payload?batch={batch_id}&offset={offset}&limit={page_limit}", token=token, ua=ua)
        parts = [p for p in raw.strip().split("\n") if p.strip()]
        if not parts:
            raise SystemExit("❌ payload خالی برگشت")
        recs = [json.loads(p) for p in parts]
        manifest, page_lines = recs[-1], recs[:-1]
        if manifest.get("record_type") != "batch_meta":
            raise SystemExit("❌ خط آخر payload باید manifest باشد")
        if int(manifest.get("batch_id", -1)) != batch_id:
            raise SystemExit(f"❌ manifest بستهٔ {manifest.get('batch_id')} است، نه {batch_id}")
        lines.extend(page_lines)
        seen_docs += int(manifest.get("returned_docs", 0))
        seen_chunks += int(manifest.get("returned_chunks", 0))
        last = manifest
        if manifest.get("done"):
            break
        nxt = manifest.get("next_offset")
        if nxt in (None, offset):
            raise SystemExit("❌ done=false ولی next_offset نیست — پروتکل شکسته است")
        offset = int(nxt)
        log(f"  … صفحهٔ بعدی از offset={offset} (تا حالا {len(lines)} رکورد)")
    return lines, last, {"docs": seen_docs, "chunks": seen_chunks}


def verify(lines, manifest, seen) -> None:
    """سالم‌بودن بسته پیش از آپلود؛ اگر نخورد، هرچه ack را نباید بفرستیم."""
    n_raw = sum(1 for l in lines if l["record_type"] == "raw")
    n_clean = sum(1 for l in lines if l["record_type"] == "clean")
    n_rag = sum(1 for l in lines if l["record_type"] == "rag")
    if not (n_raw == n_clean == seen["docs"]):
        raise SystemExit(f"❌ لایه‌های raw/clean با ردیف‌ها نمی‌خوانند: {n_raw}/{n_clean} vs {seen['docs']}")
    if n_rag != seen["chunks"]:
        raise SystemExit(f"❌ چانک‌ها نمی‌خوانند: {n_rag} vs {seen['chunks']}")
    if seen["docs"] != manifest["docs_total"] or seen["chunks"] != manifest["chunks_total"]:
        raise SystemExit(
            f"❌ صفحه‌ها کامل نیستند: {seen['docs']}/{manifest['docs_total']} ردیف، "
            f"{seen['chunks']}/{manifest['chunks_total']} چانک"
        )
    keys = set()
    for l in lines:
        k = (l["record_type"], l.get("doc_id"), l.get("chunk_key"), l.get("task"))
        if k in keys:
            raise SystemExit(f"❌ رکورد تکراری: {k}")
        keys.add(k)
    for l in lines:
        if l["record_type"] in ("clean", "rag") and not str(l.get("text", "")).strip():
            raise SystemExit(f"❌ {l['record_type']} بدون متن")
    log(f"  ✅ verify: {len(lines)} رکورد • {seen['docs']} ردیف • {seen['chunks']} چانک • بدون تکرار")


def fill_embeddings(lines, model_name: str) -> int:
    try:
        from sentence_transformers import SentenceTransformer  # type: ignore
    except Exception as e:  # noqa: BLE001
        log(f"  ⚠️ sentence-transformers در دسترس نیست ({e.__class__.__name__}) — embedding خالی می‌ماند")
        return 0
    todo = [l for l in lines if l["record_type"] == "rag"]
    if not todo:
        return 0
    model = SentenceTransformer(model_name)
    log(f"  … embedding برای {len(todo)} چانک با {model_name}")
    vecs = model.encode([l["text"] for l in todo], batch_size=32, normalize_embeddings=True)
    for l, v in zip(todo, vecs):
        l["embedding"] = [round(float(x), 6) for x in v]
        l["embedding_model"] = model_name
    return len(todo)


def write_layers(lines, staging: Path, include_draft_train: bool):
    """data/<layer>/<category>/<YYYY-MM-DD>.jsonl — دسته از خودِ رکورد گرفته می‌شود."""
    if staging.exists():
        shutil.rmtree(staging)
    buckets = defaultdict(list)
    skipped = defaultdict(int)
    for l in lines:
        layer = l["record_type"]
        if layer not in LAYERS:
            skipped[layer] += 1
            continue
        if layer == "train" and l.get("label_status") != "verified" and not include_draft_train:
            skipped["train_auto_draft"] += 1
            continue
        day = str(l.get("scanned_at") or "")[:10] or time.strftime("%Y-%m-%d", time.gmtime())
        buckets[(layer, slug(l.get("category", "misc")), day)].append(l)

    files = []
    for (layer, cat, day), recs in sorted(buckets.items()):
        out = staging / "data" / layer / cat / f"{day}.jsonl"
        out.parent.mkdir(parents=True, exist_ok=True)
        with out.open("w", encoding="utf-8") as f:
            for r in recs:
                # The Worker can return JSON containing UTF-16 surrogate code units
                # (for example emoji from escaped API payloads). With ensure_ascii=False,
                # Python cannot UTF-8 encode those lone surrogates and aborts the batch.
                # ASCII-escaped JSON is valid JSONL and round-trips to the same Unicode.
                f.write(json.dumps(r, ensure_ascii=True, separators=(",", ":")) + "\n")
        files.append(out)
    if skipped:
        log("  ⏭️  کنار گذاشته: " + ", ".join(f"{k}={v}" for k, v in skipped.items() if v))
    return files


def sha256_of(files):
    h = hashlib.sha256()
    total = 0
    for f in sorted(files, key=lambda p: str(p)):
        b = f.read_bytes()
        h.update(b)
        total += len(b)
    return h.hexdigest(), total


def check_hf_deps() -> None:
    """پیش‌سنجیِ وابستگی — خطای روشن به‌جای ModuleNotFoundError وسط آپلود.

    لازم است چون آپلودر روی ماشین/cronِ شما اجرا می‌شود و آنجا ممکن است
    huggingface_hub نصب نباشد (یا در محیط virtualenv دیگری باشد).
    """
    try:
        import huggingface_hub  # noqa: F401
    except Exception as e:  # noqa: BLE001
        raise SystemExit(
            "❌ پکیج huggingface_hub نصب نیست/خراب است "
            f"({e}) — نصبش کنید: python3 -m pip install --upgrade huggingface_hub"
        ) from e


def check_hf_token(token: str, ua: str = USER_AGENT) -> str:
    """اعتبارسنجی زودهنگامِ توکن، پیش از آن‌که کاری سوخته شود.

    دقیقاً همان اشتباهی که یک بار کل آپلود را با `UnicodeEncodeError` بی‌صدا خراب کرد:
    توکنِ ماسک‌شده (که در لاگ/چت با «…» کوتاه می‌شود) کپی می‌شود. هدر HTTP فقط ASCII
    می‌پذیرد، پس خطا جای واقعی را نشان نمی‌دهد. این تابع زود و صریح می‌گوید کجاست.
    """
    if not token:
        raise SystemExit("❌ HF_TOKEN خالی است")
    if any(ord(c) > 127 for c in token):
        bad = sorted({c for c in token if ord(c) > 127})
        raise SystemExit(
            f"❌ توکن HF کاراکتر غیرASCII دارد ({', '.join(repr(c) for c in bad)}) — "
            "احتمالاً نسخهٔ ماسک‌شده/کوتاه‌شده را کپی کرده‌اید؛ خودِ مقدار کامل را بگذارید"
        )
    if not token.startswith("hf_"):
        raise SystemExit("❌ توکن HF باید با `hf_` شروع شود")
    req = urllib.request.Request(
        "https://huggingface.co/api/whoami-v2",
        headers={"authorization": f"Bearer {token}", "accept": "application/json", "user-agent": ua},
    )
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            who = json.loads(r.read().decode("utf-8"))
    except Exception as e:  # noqa: BLE001
        raise SystemExit(f"❌ توکن HF رد شد ({e}) — از https://huggingface.co/settings/tokens نوع Write لازم است") from e
    name = who.get("name", "?")
    role = ((who.get("auth") or {}).get("accessToken") or {}).get("role", "?")
    log(f"  🔑 HF: {name} (نقش: {role})")
    return name


def transient_error(e: Exception) -> bool:
    """خطاهای شبکه/سرویس که با صبرکردن درست می‌شوند (نه ۴۰۱/۴۰۴/۴۲۲)."""
    status = getattr(e, "status_code", None) or getattr(getattr(e, "response", None), "status_code", None)
    try:
        status = int(status) if status is not None else None
    except (TypeError, ValueError):
        status = None
    if status is not None:
        return status == 429 or status >= 500
    text = f"{type(e).__name__} {e}".lower()
    return any(k in text for k in ("timed out", "timeout", "connection", "reset by peer",
                                    "temporarily unavailable", "bad gateway", "service unavailable",
                                    "502", "503", "504", "eof occurred"))


def check_remote(repo: str, token: str, staging: Path, files, ua: str = USER_AGENT) -> None:
    """هر فایلِ ساخته‌شده باید در راه دور با همان اندازه باشد؛ وگرنه ack نمی‌فرستیم.

    بدون این، یک کامیت نصفه باعث می‌شد ردیف‌ها از D1 پاک شوند در حالی که داده روی HF
    کامل نیست. ACK آخرین گام است *چون* غیرقابل‌بازگشت‌ترین گام است (§۸.۵).
    """
    req = urllib.request.Request(
        f"https://huggingface.co/api/datasets/{repo}/tree/main?recursive=true",
        headers={"authorization": f"Bearer {token}", "accept": "application/json", "user-agent": ua},
    )
    try:
        with urllib.request.urlopen(req, timeout=60) as r:
            rows = json.loads(r.read().decode("utf-8"))
    except Exception as e:  # noqa: BLE001
        raise SystemExit(f"❌ راستی‌آزمایی راه دور ممکن نشد ({e}) — ack نفرستادم؛ بسته open می‌ماند") from e
    remote = {x["path"]: int(x.get("size", -1)) for x in rows if x.get("type") == "file"}
    missing, mismatch = [], []
    for f in files:
        rel = Path(f).relative_to(staging).as_posix()
        want = Path(f).stat().st_size
        got = remote.get(rel)
        if got is None:
            missing.append(rel)
        elif got != want:
            mismatch.append(f"{rel} (محلی {want:,} • راه دور {got:,})")
    if missing or mismatch:
        raise SystemExit(
            "❌ کامیت ناقص روی HF: " + " • ".join(
                x for x in (f"{len(missing)} فایل نایاب" if missing else "",
                            f"{len(mismatch)} فایل با اندازهٔ ناهمخوان" if mismatch else "") if x)
            + f" — {'; '.join((missing + mismatch)[:3])} | ack نفرستادم، ردیف‌ها در D1 سالم‌اند"
        )
    log(f"  🔍 راه دور تأیید شد: {len(files)} فایل، اندازه‌ها یکسان")


def upload_to_hf(files, staging: Path, repo: str, token: str, private: bool, tag: str) -> str:
    from huggingface_hub import HfApi  # type: ignore

    client = HfApi(token=token)
    try:
        client.create_repo(repo_id=repo, repo_type="dataset", private=private, exist_ok=True)
    except Exception as e:  # noqa: BLE001
        log(f"  ⚠️ create_repo (شاید از وب ساخته شده): {e}")
    kwargs = {
        "repo_id": repo,
        "repo_type": "dataset",
        "folder_path": str(staging),
        "commit_message": f"qscanner-rag batch {tag} ({len(files)} فایل)",
    }
    # huggingface_hub ≥1.0 پارامتر ignore_metadata_errors را برداشته؛ فقط اگر نسخهٔ
    # محلی پشتیبانی‌اش کرد پاس می‌دهیم (وگرنه TypeError).
    import inspect

    if "ignore_metadata_errors" in inspect.signature(client.upload_folder).parameters:
        kwargs["ignore_metadata_errors"] = True
    commit = client.upload_folder(**kwargs)
    return str(getattr(commit, "commit_url", commit))


def main() -> int:
    ap = argparse.ArgumentParser(description="آپلود بسته‌های qscanner-rag به Hugging Face")
    ap.add_argument("--api", default=os.environ.get("QS_API", "http://127.0.0.1:8788"), help="آدرس Worker")
    ap.add_argument("--token", default=os.environ.get("QS_EXPORT_TOKEN", ""), help="EXPORT_TOKEN (یا ADMIN_TOKEN)")
    ap.add_argument("--repo", default=os.environ.get("HF_REPO", ""), help="دیتاست HF مثل me/qscanner-rag-data")
    ap.add_argument("--hf-token", default=os.environ.get("HF_TOKEN", ""), help="توکن نوشتن HF")
    ap.add_argument("--batch", type=int, default=0, help="شمارهٔ بسته (پیش‌فرض: بستهٔ باز یا تازه)")
    ap.add_argument("--limit", type=int, default=300, help="ردیف هر صفحهٔ payload")
    ap.add_argument("--staging", default="hf-staging", help="پوشهٔ محلی ساخت فایل‌ها")
    ap.add_argument("--embed-model", default="", help="مثلاً sentence-transformers/paraphrase-multilingual-MiniLM-L12-v2")
    ap.add_argument("--include-draft-train", action="store_true", help="نمونه‌های پیش‌نویس train را هم بفرست")
    ap.add_argument("--public", action="store_true", help="دیتاست عمومی (پیش‌فرض: خصوصی)")
    ap.add_argument("--user-agent", default=USER_AGENT, help="اگر Cloudflare خطای ۱۰۱۰ داد، یک UA مرورگرگونه بدهید")
    ap.add_argument("--dry-run", action="store_true", help="بخوان و بساز، ولی آپلود/ack نکن")
    ap.add_argument("--only-when-due", action="store_true",
                    help="اگر Worker خودش را وقتِ بسته‌بندی ندید، بی‌کار خارج شو (برای cron پرفرکانس)")
    ap.add_argument("--force", action="store_true",
                    help="قفلِ ریتم را کنار بزن و همین حالا بسته بساز/بفرست")
    args = ap.parse_args()

    # توکن HF عمداً *اینجا* سنجیده نمی‌شود: اگر پیش از دروازهٔ ریتم سنجیده شود،
    # هر اجرای بی‌کارِ cron (که هیچ چیزی برای ارسال ندارد) هم با توکنِ نبود/منقضی
    # قرمز می‌شود. سنجش به لحظهٔ «واقعاً می‌خواهم آپلود کنم» موکول شده — پایینِ همان
    # بلوک، درست پیش از upload_to_hf. ببین: «اعتبارسنجی توکن» در ادامه.

    st = api(args.api, "/api/export/status", token=args.token, ua=args.user_agent)
    if not st.get("ok"):
        raise SystemExit(f"❌ /api/export/status: {st}")
    c = st.get("counters", {})
    log(f"📦 آمادهٔ ارسال: {st['due'].get('ready', 0)} • بسته‌ها: {len(st.get('batches', []))} "
        f"• تاکنون: {c.get('records_uploaded', 0)} رکورد / {c.get('uploads_bytes', 0)} بایت")

    open_batch = next((b for b in st.get("batches", []) if b.get("status") == "open"), None)

    # دروازهٔ ریتم: برای این‌که cron بتواند هر ۱۰ دقیقه بیدار شود و کاری نکند،
    # تصمیم «وقتش هست یا نه» را خودِ Worker می‌گیرد (از config پنل) — نه اینجا.
    # نکتهٔ مهم: بستهٔ *باز* همیشه فرستاده می‌شود، حتی اگر وقتش نرسیده باشد —
    # وگرنه ردیف‌های قفل‌شدهٔ آن بسته تا ابد معلق می‌مانند.
    due = bool((st.get("due") or {}).get("due"))
    if args.only_when_due and not due and not args.force and not args.batch and not open_batch:
        log(f"⏳ وقتِ ارسال نیست: {(st.get('due') or {}).get('reason', '')} — چیزی pack/apلود نشد")
        return 0
    if args.only_when_due and not due and open_batch and not args.force and not args.batch:
        log(f"↩️ وقت ریتم نرسیده، اما بستهٔ #{open_batch['id']} باز است — همان را می‌برم")

    batch_id = args.batch or (int(open_batch["id"]) if open_batch else 0)
    if not batch_id:
        packed = api(args.api, "/api/export/pack", token=args.token, method="POST", body={"max_rows": args.limit}, ua=args.user_agent)
        if not packed.get("batch"):
            log(f"ℹ️ چیزی برای ارسال نیست: {packed.get('reason') or st['due'].get('reason')}")
            return 0
        batch_id = int(packed["batch"]["id"])
    if args.force:
        log("⚡ اجرای forced: ریتم پنل نادیده گرفته شد")
    log(f"→ بستهٔ #{batch_id}")

    lines = []
    try:
        lines, manifest, seen = fetch_batch(args.api, args.token, batch_id, args.limit, args.user_agent)
        verify(lines, manifest, seen)

        if args.embed_model:
            fill_embeddings(lines, args.embed_model)

        staging = Path(args.staging)
        files = write_layers(lines, staging, args.include_draft_train)
        digest, total_bytes = sha256_of(files)
        day = time.strftime("%Y%m%d-%H%M", time.gmtime())
        log(f"  🗂  {len(files)} فایل • {total_bytes:,} بایت • sha256 {digest[:16]}…")
        for f in files:
            n = len(f.read_text(encoding="utf-8").strip().splitlines())
            log(f"      {f.relative_to(staging)}  ({n} خط)")

        if args.dry_run:
            log("🧪 dry-run: آپلود و ack انجام نشد؛ بسته open می‌ماند و بی‌ضرر قابل تکرار است.")
            return 0

        if not args.repo:
            raise SystemExit("❌ --repo لازم است (یا HF_REPO)")
        hf_token = args.hf_token or os.environ.get("HF_TOKEN", "")
        check_hf_deps()
        who = check_hf_token(hf_token, args.user_agent)  # خطای روشن، پیش از سوختنِ زمان
        ns = args.repo.split("/")[0] if "/" in args.repo else ""
        if ns and ns != who:
            raise SystemExit(
                f"❌ فضای ریپو «{ns}» با دارندهٔ توکن «{who}» یکی نیست "
                "(حساس به بزرگی/کوچکی حرف‌ها) — آدرس پروفایل HF را ببینید"
            )

        # خطاهای گذرا (شبکه/۵xx/۴۲۹) ارزش بی‌کار‌رفتنِ یک بسته را ندارند:
        # سه تلاش با بازگشت، و فقط اگر *واقعاً* نشد بسته failed می‌شود (ردیف‌ها می‌مانند).
        url = ""
        for try_no in range(1, 4):
            try:
                url = upload_to_hf(files, staging, args.repo, hf_token,
                                   private=not args.public, tag=f"#{batch_id}/{day}")
                break
            except SystemExit:
                raise
            except Exception as e:  # noqa: BLE001
                if not transient_error(e) or try_no == 3:
                    raise
                wait = 20 * try_no
                log(f"  ⚠️ تلاش {try_no} خطای گذرا داد ({type(e).__name__}: {str(e)[:110]}) — {wait} ثانیه صبر و دوباره")
                time.sleep(wait)
        log(f"  ⬆️  {url}")

        # ack پیش از تأییدِ presence یعنی پریدنِ داده؛ پس اول راه دور را می‌سنجیم.
        check_remote(args.repo, hf_token, staging, files, args.user_agent)

        api(args.api, "/api/export/uploaded", token=args.token, method="POST", body={
            "batch_id": batch_id, "records": len(lines), "bytes": total_bytes, "sha256": digest, "note": url[:180],
        }, ua=args.user_agent)
        acked = api(args.api, "/api/export/ack", token=args.token, method="POST", body={"batch_id": batch_id}, ua=args.user_agent)
        if not acked.get("ok"):
            raise SystemExit(f"❌ ack نشد: {acked}")
        log(f"✅ بسته تأیید شد • {acked.get('purged_rows', 0)} ردیف از D1 پاک شد • شمارنده‌ها سالم ({acked.get('counters_intact')})")
        return 0
    except SystemExit as e:
        if not args.dry_run and batch_id:
            log(f"↩️ بسته را «failed» علامت می‌زنم تا ردیف‌ها قفل نمانند… ({e})")
            try:
                api(args.api, "/api/export/fail", token=args.token, method="POST",
                    body={"batch_id": batch_id, "note": str(e)[:180]}, ua=args.user_agent)
            except Exception as e2:  # noqa: BLE001
                log(f"⚠️ /api/export/fail هم نشد: {e2} — بسته open می‌ماند (بازخوانی بی‌ضرر است)")
        raise


if __name__ == "__main__":
    sys.exit(main())
