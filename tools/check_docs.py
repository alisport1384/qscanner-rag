#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""سازندهٔ بخشِ «عددِ امروز» در BUILD.md + نگهبانِ سازگاریِ اسناد.

دو کار:
  check_docs.py --status   ← از $QS_STATUS/$QS_PREFLIGHT (یا فایل‌ها) بخشِ زندهٔ BUILD.md را بازنویسی می‌کند
  check_docs.py --check    ← همهٔ ادعاهای BUILD.md/README.md را با کد می‌سنجد؛ خطا → exit 1

استدلالِ وجودی: سند باید **از کد** تولید/سنجیده شود، نه از حافظهٔ آدم. اگر چیزی در کد عوض شد و
سند نه، این اسکریپت قرمز می‌شود.
"""
from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import re
import subprocess
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
BEGIN = "<!-- STATUS:BEGIN (با `npm run docs` ساخته می‌شود) -->"
END = "<!-- STATUS:END -->"
FA = str.maketrans("0123456789", "۰۱۲۳۴۵۶۷۸۹")


def fa(x) -> str:
    return str(x).translate(FA)


def num(n) -> str:
    return fa(f"{int(n):,}".replace(",", "٬"))


def read(path: str) -> str:
    with open(os.path.join(ROOT, path), encoding="utf-8") as fh:
        return fh.read()


def load_json(spec: str):
    """از فایل، یا از URL با توکنِ محیطی."""
    if spec.startswith("http"):
        tok = os.environ.get("QS_EXPORT_TOKEN") or os.environ.get("QS_TOKEN") or ""
        sess = os.environ.get("QS_SESSION") or ""       # qs_panel=… — راهِ بدونِ توکن (فقط preflight)
        cmd = ["curl", "-sS", spec, "-A", "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/120.0 Safari/537.36"]
        if tok:
            cmd += ["-H", f"authorization: Bearer {tok}"]
        if sess:
            cmd += ["-b", sess]
        raw = subprocess.run(cmd, capture_output=True, text=True, timeout=90).stdout
        try:
            return json.loads(raw)
        except json.JSONDecodeError:
            raise SystemExit(f"JSON نیامد از {spec} — احتمالاً توکن/نشست لازم است: {raw[:120]}")
    with open(spec if os.path.isabs(spec) else os.path.join(ROOT, spec), encoding="utf-8") as fh:
        return json.load(fh)


# ─────────────────────────── بخشِ زنده ───────────────────────────
def build_status_block(status: dict, pre: dict, counts: dict | None) -> str:
    c = status.get("counters", {})
    cad = status.get("cadence", {})
    eng = status.get("engines") or pre.get("counts") or {}
    rows = [
        ("منبع کشف‌شده", "sources_discovered", num(c.get("sources_discovered", 0))),
        ("منبع تأییدشده", "sources_confirmed", num(c.get("sources_confirmed", 0))),
        ("سند ذخیره‌شده", "docs_stored", num(c.get("docs_stored", 0))),
        ("آمادهٔ بسته‌بندی", "docs_ready", num(c.get("docs_ready", 0))),
        ("چانک نوشته‌شده", "chunks_written", num(c.get("chunks_written", 0))),
        ("بستهٔ چیده‌شده (کل عمر)", "export_batches_open", num(c.get("export_batches_open", 0))),
        ("بستهٔ تأییدشده روی HF", "export_batches_uploaded", num(c.get("export_batches_uploaded", 0))),
        ("بستهٔ failed (تاریخی)", "export_batches_failed", num(c.get("export_batches_failed", 0))),
        ("رکورد روی HF", "records_uploaded", num(c.get("records_uploaded", 0))),
        ("بایت روی HF", "uploads_bytes", num(c.get("uploads_bytes", 0))),
        ("ردیف پاک‌شده پس از ack", "rows_purged_after_upload", num(c.get("rows_purged_after_upload", 0))),
        ("ریتم بسته‌بندی", "upload_hours", f"{fa(cad.get('upload_hours', '—'))} ساعت"),
        ("ردیف‌های آمادهٔ ارسال", "upload.ready", num((status.get("upload") or {}).get("ready", 0))),
    ]
    lines = ["| عدد | منبع (شمارنده) | ارزش |\n|---|---|---|"]
    lines += [f"| {a} | `{b}` | {v} |" for a, b, v in rows]
    g = next((x for x in pre.get("checks", []) if x["id"] == "guards"), {})
    d1mb = re.search(r"([\d.]+)\s*MB", g.get("detail", "") or "")
    lines.append(f"| حجم D1 | `usage.d1_mb` | {fa(d1mb.group(1)) if d1mb else '—'} MB (سقفِ نگهبان ۴۲۰) |")
    counts = pre.get("counts", {})
    eng_line = next((x.get("detail") for x in pre.get("checks", []) if x["id"] == "engines"), "")
    lines.append(f"| موتورها | `engine_stats` | {fa(eng_line)} |")
    stamp = os.environ.get("DOC_STAMP") or fa(subprocess.run(
        ["date", "-u", "+%F %H:%M UTC"], capture_output=True, text=True).stdout.strip())
    body = "\n".join(lines)
    pf = f"`verdict={pre.get('verdict')}` • 🟢 {fa(counts.get('ok', 0))} • 🟡 {fa(counts.get('warn', 0))} • 🔴 {fa(counts.get('fail', 0))} از {fa(counts.get('total', 0))}"
    warns = [f"`{x['id']}`" for x in pre.get("checks", []) if x["status"] != "ok"]
    extra = f"\n\nچراغ‌های غیرسبز: {', '.join(warns)} — توضیحِ هر کدام در §۱۴." if warns else ""
    return f"{BEGIN}\n{body}\n\n**خودآزمایی در همین لحظه**: {pf}{extra}\n\n_ساخته‌شده: {stamp}_\n{END}"


def refresh_samples(base: str) -> None:
    """تازه‌کردنِ فایل‌های docs/ از Worker (برای §۲۰)."""
    for path, name in ((f"{base}/api/status", "docs/status-sample.json"),
                       (f"{base}/api/export/preflight", "docs/preflight-sample.json")):
        payload = load_json(path)
        # مثالِ نقضِ تجربه‌شده ۲۸/۱۱: بدونِ QS_EXPORT_TOKEN، preflight پاسخِ «توکن لازم است» را
        # داد و ۵۷ نویسه‌ایِ خطا جای نمونهٔ ۳٫۴KBِ سالم را گرفت. نمونه فقط با پاسخِ سالم بازنویسی می‌شود.
        if (not isinstance(payload, dict)) or payload.get("ok") is False or len(str(payload)) < 200:
            print(f"  ⚠️  {name}: پاسخِ خطا/کوتاه ← فایلِ کهنه نگه داشته شد (توکن لازم؟ QS_EXPORT_TOKEN)")
            continue
        data = json.dumps(payload, ensure_ascii=False, indent=1) + "\n"
        with open(os.path.join(ROOT, name), "w", encoding="utf-8") as fh:
            fh.write(data)
        print(f"  نو شد: {name} ({len(data)} نویسه)")


def cmd_status(args) -> int:
    if args.refresh_samples:
        refresh_samples(args.base)
    status = load_json(args.status)
    pre = load_json(args.preflight)
    counts = None
    if args.sql_counts:
        counts = json.loads(args.sql_counts)
    text = read("BUILD.md")
    block = build_status_block(status, pre, counts)
    if BEGIN in text and END in text:
        head, rest = text.split(BEGIN, 1)
        _, tail = rest.split(END, 1)
        text = head + block + tail
    else:
        m = re.search(r"## ۲۰\) عددِ امروز[^\n]*\n(.*?)(?=\n## )", text, re.S)
        if not m:
            print("بخشِ §۲۰ پیدا نشد", file=sys.stderr); return 1
        text = text[: m.start(1)] + block + "\n" + text[m.end(1):]
    with open(os.path.join(ROOT, "BUILD.md"), "w", encoding="utf-8") as fh:
        fh.write(text)
    print("بخشِ §۲۰ِ BUILD.md از دادهٔ زنده بازنویسی شد ✓")
    return 0


# ─────────────────────────── سنجشِ ادعاها ───────────────────────────
IGNORE_SYM = {
    "api", "src", "tools", "docs", "open", "curl", "json", "http", "https", "workflow",
    "payload", "chunk", "chunks", "localStorage", "unzip", "python3", "readable", "databases",
    "namespaces", "workers", "datasets", "workersdev", "namespace", "backups", "secret",
    # APIهایِ پلتفرم (نه نمادِ پروژه) — تنها استثناهایِ مجازِ قاعدهٔ camelCase:
    "node_modules", "readFileSync", "writeFileSync", "cpuTime", "safeLoad", "jsonl", "ndjson",
}
ALLOW_EXTRA_PATH = {"https://huggingface.co", "https://github.com"}

# ── جاروبِ املایِ فارسی (در سند و کد) ─────────────────────────────────────
# این نویسه‌ها شکلِ عربی‌اند و در فارسی غلطِ املایی حساب می‌شوند؛ تنها جایِ درستِ آنها
# کلاس‌هایِ رجیکسِ نرمال‌ساز است (src/util.js) یا ورودیِ تستِ همان نرمال‌ساز.
ARABIC_GLYPHS = {   # خودِ نویسه‌ها با escape می‌آیند تا این فایل هم به ترازِ خودش پایبند بماند
    "\u064a": "یِ عربی (U+064A) ← «ی» فارسی",
    "\u0649": "الف مقصوره (U+0649) ← «ی» فارسی",
    "\u0643": "کاف عربی (U+0643) ← «ک» فارسی",
    "\u0629": "ت مربوطهٔ عربی (U+0629) ← «ه»",
    "\u0624": "واو همزه‌دار عربی (U+0624) ← «و»",
    "\u0640": "تطویل (U+0640) ← حذف",
}
LINT_ALLOW_FILE = {"src/util.js"}          # خودِ نرمال‌ساز
LINT_ALLOW_MARK = ("normalizeText(", "replace([", "RE = /", "buildTermRe", "خـیابان", "(?=$|")
LINT_EXT = (".js", ".py", ".md", ".toml", ".html", ".sql", ".yml", ".sh")


def lint_persian() -> list[str]:
    out: list[str] = []
    for root, dirs, files in os.walk(ROOT):
        dirs[:] = [d for d in dirs if d not in ("node_modules", ".git", ".wrangler", "hf-staging", ".cache")]
        for fn in sorted(files):
            if not fn.endswith(LINT_EXT):
                continue
            p = os.path.relpath(os.path.join(root, fn), ROOT)
            if p in LINT_ALLOW_FILE:
                continue
            for i, line in enumerate(open(os.path.join(root, fn), encoding="utf-8").read().split("\n"), 1):
                if any(m in line for m in LINT_ALLOW_MARK):
                    continue
                for ch, why in ARABIC_GLYPHS.items():
                    if ch in line:
                        j = line.index(ch)
                        out.append(f"املایِ عربی در {p}:{i} → {why} :: …{line[max(0, j - 22):j + 16].strip()}…")
    return out


def cmd_check(_args) -> int:
    docs = {p: read(p) for p in ("BUILD.md", "README.md")}
    src = {f"src/{f}": read("src/" + f) for f in os.listdir(os.path.join(ROOT, "src")) if f.endswith(".js")}
    src["public/index.html"] = read("public/index.html")
    src[".github/workflows/hf-upload.yml"] = read(".github/workflows/hf-upload.yml")
    tdir = os.path.join(ROOT, "tools")
    for fn in sorted(os.listdir(tdir)):
        if os.path.isfile(os.path.join(tdir, fn)) and not fn.startswith(".") and "__pycache__" not in fn:
            src[f"tools/{fn}"] = read(f"tools/{fn}")
    src["wrangler.toml"] = read("wrangler.toml")
    src["package.json"] = read("package.json")
    allsrc = "\n".join(src.values())
    # کلیدهای تنظیماتِ آموزشِ Qwen در train/llama-factory هم «پشتوانه» شمرده می‌شوند
    for q in sorted(Path(ROOT, "train").rglob("*.yaml")) if Path(ROOT, "train").is_dir() else []:
        allsrc += "\n" + q.read_text(encoding="utf-8")
    schema = read("schema.sql")
    scripts = set(json.loads(read("package.json")).get("scripts", {}).keys())
    bad: list[str] = []

    for name, t in docs.items():
        for m in re.finditer(r"/api/[a-z][a-z0-9/-]*", t):
            ep = m.group(0).rstrip(".,")
            prev = t[max(0, m.start() - 40):m.start()].rsplit(" ", 1)[-1]
            if "://" in prev:
                continue  # آدرسِ میزبانِ بیرونی (نمونه: huggingface.co/api/whoami-v2) — نه مسیرِ ما
            if ep not in src["src/api.js"] and not ep.startswith("/api/dataset"):
                bad.append(f"endpointِ بدونِ پشتوانه در api.js → {ep}")
        for f in sorted(set(re.findall(r"(?:src|tools|public|test|docs|\.github(?:/workflows)?)/[\w./-]*[\w-]\.[a-z]{2,5}(?![\w.])", t))):
            if not os.path.exists(os.path.join(ROOT, f)):
                bad.append(f"مسیرِ نبودن → {f}")
        for sc in sorted(set(re.findall(r"npm run ([a-z:0-9-]+)", t))):
            if sc not in scripts:
                bad.append(f"اسکریپتِ package.json نیست → npm run {sc}")
        # هر tokenِ camelCase در سند باید یا داخل src باشد یا در فهرستِ استثناها
        for tok in sorted(set(re.findall(r"\b[a-z]{2,}[A-Z][A-Za-z0-9]{2,}\b", t))):
            if tok in IGNORE_SYM or tok in allsrc:
                continue
            bad.append(f"نمادِ بی‌منبع (camelCase) → {tok}")
        for fn in sorted(set(re.findall(r"`([a-z][a-zA-Z]{4,})`", t))):
            if fn in IGNORE_SYM or fn in allsrc:
                continue
            bad.append(f"نمادِ ناشناخته → {fn}")
        for tok in sorted(set(re.findall(r"`([a-z_]{5,}(?:_[a-z0-9]+)+)`", t))):
            if tok in schema or tok in allsrc or tok in src["wrangler.toml"]:
                continue
            bad.append(f"نامکِ ناشناخته (ستون/کلید/var) → {tok}")
        # عددِ KEY=VALUE باید با varِ واقعی بخواند
        for k, v in re.findall(r"`([A-Z][A-Z0-9_]{3,})=([\d._]+)`", t):
            m = re.search(rf'{k} = "([\d._]+)"', src["wrangler.toml"]) or re.search(rf"{k} = ([\d._]+)", allsrc)
            if not m:
                bad.append(f"varِ ناشناخته → {k}")
            elif m.group(1).replace("_", "") != v.replace("_", "").replace(".0", ""):
                bad.append(f"عددِ {k} در سند {v} ولی در کد {m.group(1)}")
        for ln, line in enumerate(t.split("\n"), 1):
            # دقیقاً همان الگویِ آلودگی: سه‌نقطه چسبیده‌بینِ دو نویسهٔ شناسه (panel:p…word)
            if re.search(r"[A-Za-z0-9_\u0600-\u06FF][…][A-Za-z0-9_\u0600-\u06FF]", line):
                bad.append(f"«…» چسبیده در شناسه (آلودگیِ ماسکه‌سازی) → {ln}: {line.strip()[:60]}")
            if any(0x4E00 <= ord(ch) <= 0x9FFF for ch in line):
                bad.append(f"نویسهٔ CJK (نشتِ ترجمه) → {ln}: {line.strip()[:60]}")
    bad.extend(lint_persian())
    if BEGIN not in docs["BUILD.md"] or END not in docs["BUILD.md"]:
        bad.append("BUILD.md نشانهٔ STATUS ندارد → §۲۰ دستی شده است")
    # §۲۰ باید دقیقاً همان چیزی باشد که از نمونه‌های docs/ بازتولید می‌شود (نه عددِ دستی)
    try:
        live = build_status_block(
            json.load(open(os.path.join(ROOT, "docs/status-sample.json"), encoding="utf-8")),
            json.load(open(os.path.join(ROOT, "docs/preflight-sample.json"), encoding="utf-8")),
            None,
        )
        cur = docs["BUILD.md"].split(BEGIN, 1)[1].split(END, 1)[0]
        fresh = live.split(BEGIN, 1)[1].split(END, 1)[0]
        # خطِ زمانِ ساخت می‌تواند فرق کند؛ بقیه باید مو‌به‌مو یکی باشد
        strip = lambda b: "\n".join(l for l in b.split("\n") if not l.startswith("_ساخته‌شده"))
        if strip(cur).strip() != strip(fresh).strip():
            d = [l for l in strip(fresh).split("\n") if l.strip() and l not in strip(cur)]
            bad.append("§۲۰ با نمونه‌های docs/ نمی‌خواند → `python3 tools/check_docs.py status` اجرا کن؛ "
                       f"تفاوت: {d[:2]}")
    except FileNotFoundError as e:
        bad.append(f"نمونهٔ docs/ نیست → {e.filename}")
    uniq = []
    for b in bad:
        if b not in uniq:
            uniq.append(b)
    if uniq:
        print(f"✗ {len(uniq)} ناسازگاری:")
        for b in uniq:
            print("  •", b)
        return 1
    print(f"✓ {sum(len(read(p).splitlines()) for p in ('BUILD.md', 'README.md'))} خط سند با کد سازگار است "
          f"(مسیرها، نامک‌ها، varها، املایِ فارسیِ کل مخزن)")
    return 0


def main() -> int:
    ap = argparse.ArgumentParser()
    sub = ap.add_subparsers(dest="cmd", required=True)
    s = sub.add_parser("status")
    s.add_argument("--status", default=os.environ.get("QS_STATUS_JSON", "docs/status-sample.json"))
    s.add_argument("--preflight", default=os.environ.get("QS_PREFLIGHT_JSON", "docs/preflight-sample.json"))
    s.add_argument("--sql-counts", default="")
    s.add_argument("--refresh-samples", action="store_true",
                   help="اول docs/{status,preflight}-sample.json را از API تازه کند")
    s.add_argument("--base", default=os.environ.get("QS_BASE", "https://qscanner-rag.alisport1384.workers.dev"))
    s.set_defaults(func=cmd_status)
    c = sub.add_parser("check")
    c.set_defaults(func=cmd_check)
    a = ap.parse_args()
    return a.func(a)


if __name__ == "__main__":
    sys.exit(main())
