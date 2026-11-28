#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""سنجهٔ کیفیتِ دیتاست QScanner-RAG — پیش از آن‌که آموزشِ Qwen شروع شود.

چرا این فایل هست؟ چون «دیتاست ساخته شد» با «دیتاست قابلِ آموزش است» یکی نیست. هر سنجه در
اینجا یک مثالِ نقضِ واقعی دارد که در `--self-test` هم تزریق می‌شود (سنجه‌ای که مثالِ نقضش
را نگیرد، فقط توهمِ امنیت است).

    python3 tools/validate_dataset.py hf-staging            # یا پوشهٔ دانلودشده از Hub
    python3 tools/validate_dataset.py . --layer clean --json out.json
    python3 tools/validate_dataset.py --self-test           # اثباتِ اینکه سنجه‌ها کار می‌کنند

چیدمانِ فایل‌ها (همان چیزی که `tools/hf_upload.py` می‌نویسد):
    data/<layer>/<category>/<YYYY-MM-DD>.jsonl      لایه‌ها: raw | clean | rag | train

خروجی: گزارشِ فارسی + شمارشِ FAIL/WARN؛ کدِ خروج ۱ اگر هیچ FAIL نبود و ۱+ اگر چیزی شکست.
"""
from __future__ import annotations

import argparse
import json
import os
import re
import sys
import tempfile
import unicodedata
from collections import Counter, defaultdict
from pathlib import Path

LAYERS = ("raw", "clean", "rag", "train")
SCHEMA_VERSION = "qscanner-rag-v1"

ENVELOPE_KEYS = ("id", "scanned_at", "updated_at", "source", "target", "category", "schema_version")
REQUIRED = {
    "raw": ("doc_id", "url", "host", "raw_head"),
    "clean": ("doc_id", "url", "host", "text", "chars", "quality", "lang", "dedupe", "signals"),
    "rag": ("chunk_key", "doc_id", "url", "idx", "n_chunks", "chars", "est_tokens", "text"),
    "train": ("task", "messages", "prompt", "completion", "label_status", "doc_id"),
}
# باقی‌ماندهٔ HTML/CSS: همان کلاسی که ۲۸ خطِ زباله در بدنه می‌گذاشت
MARKUP_RE = re.compile(r"</?[a-zA-Z][a-zA-Z0-9\"'/][^<>]{0,120}>|&#x?[0-9a-fA-F]{2,6};|&[a-z]{2,8};")
# فقط آکولادِ واقعی یا declaration با مقدارِ فنیِ ASCII؛ «background: آبی» در توضیحِ محصول خطا نیست
CSS_RE = re.compile(r"\{[^{}]{0,80}\}\s*;?|\b(?:display|margin|padding|font-size|background-color|border|text-align|line-height)\s*:\s*(?:#[0-9a-fA-F]{3,8}|\d+(?:px|em|rem|%|vh|vw)|[a-z]{3,10}\s*!important|[^\s;{}\u0600-\u06FF]{1,24};)")
CODE_LINE_RE = re.compile(r"^[{};]|^\s*(html|body|div|span|ul|li|table|td|tr|@media|!important)\b", re.I)
# PII: شمارهٔ تماس/ایمیل/کارت/ملی/آیدیِ پیام‌رسان — در clean/rag/train ممنوع (raw آزاد است)
FA_DIGITS = str.maketrans("۰۱۲۳۴۵۶۷۸۹٠١٢٣٤٥٦٧٨٩", "01234567890123456789")
PII_RES = {
    "email": re.compile(r"[\w.+-]+@[\w-]+\.[\w.-]{2,}"),
    "mobile": re.compile(r"(?<!\d)0?9\d{9}(?!\d)"),
    "landline": re.compile(r"(?<!\d)0[1-8]\d{8,9}(?!\d)"),
    "contact_word": re.compile(r"(?:تلفن|موبایل|تماس|شماره\s+(?:همراه|ثابت)|واتساپ|واٹس‌اپ|skype)\s*[:=]?\s*[\d+\-\s()/]{7,}", re.I),
    "card16": re.compile(r"(?<!\d)(?:6\d{15}|(?:5022|6037|6063|6273)\d{12})(?!\d)"),
    "national_id": re.compile(r"(?<!\d)\d{10}(?!\d)"),
    "tg_id": re.compile(r"(?:@|[A-Za-z]+/)\b(?:ir|iran|ahangir|iron|steel)?[\w_]{4,}\b\s*(?:کانال|channel)?", re.I),
}
TOKEN_RATIO = 2.2  # همان برآوردِ estimateTokens در src/rag.js
MIN_TEXT_CHARS = 200


def fa_digits(s: str) -> str:
    return str(s).translate(FA_DIGITS)


def norm_text(s: str) -> str:
    return re.sub(r"\s+", " ", unicodedata.normalize("NFKC", fa_digits(s or ""))).strip().lower()


def find_files(root: Path, layer: str | None) -> list[tuple[str, Path]]:
    out: list[tuple[str, Path]] = []
    for base in (root / "data", root):
        if not base.is_dir():
            continue
        for p in sorted(base.rglob("*.jsonl")):
            rel = p.relative_to(base).as_posix()
            found = rel.split("/", 1)[0]
            if found not in LAYERS:
                continue
            if layer and found != layer:
                continue
            out.append((found, p))
        if out:
            break
    return out


def iter_records(path: Path):
    with path.open(encoding="utf-8") as fh:
        for n, line in enumerate(fh, 1):
            line = line.strip()
            if not line:
                continue
            try:
                yield n, json.loads(line)
            except json.JSONDecodeError as e:
                yield n, {"__parse_error__": str(e)}


def evidence_tokens(text: str) -> set[str]:
    return {w for w in re.findall(r"[\w\u0600-\u06FF]{4,}", norm_text(text))}


class Report:
    def __init__(self) -> None:
        self.items: list[dict] = []

    def add(self, level: str, check: str, msg: str, *, where: str = "", count: int = 1) -> None:
        self.items.append({"level": level, "check": check, "msg": msg, "where": where, "count": count})

    def fail(self, check, msg, **kw):
        self.add("fail", check, msg, **kw)

    def warn(self, check, msg, **kw):
        self.add("warn", check, msg, **kw)

    def ok(self, check, msg, **kw):
        self.add("ok", check, msg, **kw)

    def by(self, level: str) -> list[dict]:
        return [i for i in self.items if i["level"] == level]


def validate(root: Path, *, layer=None, cutoff=2048, min_verified_ratio=0.0, require_eval_hosts=12) -> Report:
    r = Report()
    files = find_files(root, layer)
    if not files:
        r.fail("layout", f"هیچ فایلِ jsonl در {root} (یا {root}/data) پیدا نشد — چیدمان باید data/<layer>/<category>/*.jsonl باشد")
        return r
    by_layer: dict[str, list[Path]] = defaultdict(list)
    for lay, p in files:
        by_layer[lay].append(p)
    for lay in LAYERS:
        if not by_layer[lay]:
            r.warn("layout", f"لایهٔ «{lay}» هیچ فایل ندارد", where=str(root))

    seen_ids: dict[str, str] = {}
    layer_ids: dict[str, int] = Counter()
    hashes: dict[str, str] = {}
    hosts: Counter[str] = Counter()
    clean_hosts: Counter[str] = Counter()
    token_hist: Counter[int] = Counter()
    over_cutoff = 0
    train_total = train_verified = 0
    ungrounded = 0
    stats = Counter()

    for lay, path in files:
        rel = path.relative_to(root).as_posix()
        for n, rec in iter_records(path):
            loc = f"{rel}:{n}"
            if "__parse_error__" in rec:
                r.fail("jsonl", f"خطِ {n} JSON نیست: {rec['__parse_error__'][:70]}", where=rel)
                continue
            rec_layer = str(rec.get("record_type") or "")
            if rec_layer != lay:
                r.fail("layout", f"record_type={rec_layer!r} داخلِ فایلِ لایهٔ «{lay}»", where=loc)
            missing = [k for k in ENVELOPE_KEYS if k not in rec]
            if missing:
                r.fail("schema", f"کلیدهایِ پوششِ رکورد نیست: {','.join(missing)}", where=loc)
            missing = [k for k in REQUIRED[lay] if rec.get(k) in (None, "", [])]
            if missing:
                r.fail("schema", f"«{lay}» بدونِ {','.join(missing)}", where=loc)
            sv = rec.get("schema_version")
            if sv and sv != SCHEMA_VERSION:
                r.warn("schema", f"schema_version={sv} (انتظار {SCHEMA_VERSION})", where=loc)

            rid = str(rec.get("id") or "")
            if rid:
                # یک سندِ واحد عمداً سه رکورد با id مشترک می‌سازد (raw/clean/rag)؛
                # تکرارِ واقعی = همان id دو بار در همان لایه. (مثالِ نقضِ خودِ این اصلاح:
                # سنجشِ فرا-لایه‌ای ۱۸۴ «تکرار» دروغین روی hf-staging تولید می‌کرد.)
                key = f"{lay}|{rid}"
                if key in seen_ids:
                    r.fail("duplicate", f"idِ تکراری درونِ «{lay}»: {rid[:60]} (باز هم در {seen_ids[key]})", where=loc)
                else:
                    seen_ids[key] = loc
                layer_ids[lay] += 1
            host = str(rec.get("host") or "")
            if host:
                hosts[host] += 1
                if lay in ("clean", "rag", "train"):
                    clean_hosts[host] += 1

            text = str(rec.get("text") or rec.get("raw_head") or "")
            if lay in ("clean", "rag"):
                if len(text) < MIN_TEXT_CHARS:
                    r.warn("size", f"متن {len(text)} نویسه (کمتر از {MIN_TEXT_CHARS})", where=loc)
                if MARKUP_RE.search(text):
                    r.fail("markup_residue", f"باقی‌ماندهٔ HTML/entity: {MARKUP_RE.search(text).group(0)[:50]!r}", where=loc)
                if CSS_RE.search(text):
                    r.fail("css_residue", f"باقی‌ماندهٔ CSS: {CSS_RE.search(text).group(0)[:50]!r}", where=loc)
                bad = [l for l in text.split("\n") if CODE_LINE_RE.match(l.strip())]
                if len(bad) >= 3:
                    r.fail("css_residue", f"{len(bad)} خطِ کد/تگ در بدنه (نمونه: {bad[0][:40]!r})", where=loc)
                chash = str((rec.get("dedupe") or {}).get("content_hash") or "")
                if lay == "clean" and chash:
                    if chash in hashes:
                        r.fail("duplicate", f"content_hashِ تکراری با {hashes[chash]} (یک سند، دو بار در لایهٔ آموزش)", where=loc)
                    else:
                        hashes[chash] = loc
                est = rec.get("est_tokens")
                if isinstance(est, (int, float)) and est and lay == "rag":
                    guess = round(len(text) / TOKEN_RATIO)
                    if abs(guess - est) > max(40, 0.45 * guess):
                        r.fail("tokens", f"est_tokens={est} با متن نمی‌خواند (برآورد {guess}) — تخمینِ توکن در cutoff دروغ می‌گوید", where=loc)
                    if est > cutoff:
                        over_cutoff += 1
                    token_hist[min(40, int(est // 200))] += 1

            if lay != "raw":
                for name, rx in PII_RES.items():
                    if name in ("tg_id", "national_id", "landline"):
                        continue  # زیادِ پرخطا
                    m = rx.search(norm_text(fa_digits(f"{text} {rec.get('title','')}")))
                    if m:
                        r.fail("pii_leak", f"{name}: {m.group(0)[:40]!r}", where=loc)
            else:
                if rec.get("pii_redacted") is not True:
                    r.fail("pii_leak", "رکوردِ raw باید pii_redacted:true داشته باشد (سقفِ قولِ ما: در raw هم کلید/تماس سرخ می‌شود)", where=loc)

            if lay == "train":
                train_total += 1
                if str(rec.get("label_status")) == "verified":
                    train_verified += 1
                msgs = rec.get("messages") or []
                user = next((m.get("content", "") for m in msgs if isinstance(m, dict) and m.get("role") == "user"), "")
                comp = str(rec.get("completion") or "")
                if not user or not comp:
                    r.fail("train_pair", f"messages/completion خالی (user={len(user)}، completion={len(comp)})", where=loc)
                    continue
                if comp.strip() not in user:
                    ov = evidence_tokens(comp) & evidence_tokens(user)
                    need = max(2, int(0.5 * len(evidence_tokens(comp))))
                    if len(ov) < need:
                        ungrounded += 1
                        if ungrounded <= 6:
                            r.fail("grounding", f"پاسخ در متنِ منبع نیست (همپوشانیِ {len(ov)}/{need}) → مدل «توهّم» را یاد می‌گیرد", where=loc)

    total = sum(layer_ids.values()) or 1
    if train_total:
        ratio = train_verified / train_total
        if min_verified_ratio and ratio < min_verified_ratio:
            r.fail("train_ready_ratio", f"سهمِ برچسب‌خوردهٔ human_verified = {ratio:.0%} (انتظار ≥ {min_verified_ratio:.0%})")
        else:
            r.ok("train_ready_ratio", f"{train_total} نمونه، {train_verified} تأییدشده ({ratio:.0%})")
    if over_cutoff:
        r.warn("cutoff", f"{over_cutoff} رکورد بالایِ {cutoff} توکنِ تخمینی — با cutoffِ واقعی نصف/quota می‌شوند", count=over_cutoff)
    uniq_hosts = len(clean_hosts)
    # فقط لایه‌هایی که در این ممیزی خوانده شده‌اند (نه کلِ رویِ دیسک) مجاز به قضاوت‌اند
    train_layers_present = any(lay in ("clean", "rag", "train") for lay, _ in files)
    if not train_layers_present:
        pass  # ممیزیِ تک‌لایه (مثلاً --layer raw) دربارهٔ تقسیمِ آموزش قضاوت نمی‌کند
    elif uniq_hosts < require_eval_hosts:
        r.fail("eval_split", f"فقط {uniq_hosts} میزبانِ یکتا در لایه‌هایِ آموزش؛ با این، تقسیمِ تصادفی حتماً نشتِ داده می‌دهد (split با نگهبانیِ host لازم است)")
    else:
        r.ok("eval_split", f"{uniq_hosts} میزبانِ یکتا → تقسیمِ host-held-out ممکن است")
    if stats.get("empty"):
        r.warn("size", f"{stats['empty']} رکوردِ بی‌متن")
    r.ok("volume", f"{total} رکورد در {len(files)} فایل • {len(hosts)} میزبان • schema {SCHEMA_VERSION}")
    return r


def distribution(r: Report) -> str:
    hist = Counter(i["check"] for i in r.items if i["level"] in ("fail", "warn"))
    return "، ".join(f"{k}={v}" for k, v in hist.most_common()) or "هیچ"


def print_report(r: Report, *, show_ok=True) -> None:
    icon = {"fail": "🔴", "warn": "🟡", "ok": "🟢"}
    for lvl in ("fail", "warn", "ok"):
        for i in r.by(lvl):
            if lvl == "ok" and not show_ok:
                continue
            where = f"  ← {i['where']}" if i["where"] else ""
            print(f"  {icon[lvl]} [{i['check']}] {i['msg']}{where}")
    f, w = len(r.by("fail")), len(r.by("warn"))
    print(f"\n  جمع: {f} خطایِ قطعی، {w} هشدار • توزیع: {distribution(r)}")


# ───────────────────────── خودآزمون (مثالِ نقض برای هر سنجه) ─────────────────────────
def _rec(lay: str, i: int, *, text: str = "", host: str = "ahan-test.ir", **over) -> dict:
    body = {
        "id": f"{lay}-doc-{i}",
        "scanned_at": "2026-11-28T06:00:00.000Z",
        "updated_at": "2026-11-28T06:00:00.000Z",
        "source": "src-1",
        "target": "rebar",
        "category": "price_list",
        "schema_version": SCHEMA_VERSION,
        "record_type": lay,
        "doc_id": i,
        "host": host,
        "url": f"https://{host}/p/{i}",
        "title": "قیمت میلگرد آجدار",
        "text": text or ("قیمت میلگرد آجدار سایز ۱۸ کارخانه کازرون ۲۲٬۵۰۰ تومان هر کیلوگرم. " * 6),
        "chars": 420,
        "quality": 0.81,
        "lang": "fa",
        "dedupe": {"content_hash": f"h{i:04d}", "minhash_sig": f"s{i:04d}", "dup_of": None},
        "signals": {"has_table": True, "city": "شیراز", "evidence": {}, "scrubbed": True},
        "raw_head": "متن خامِ برداشت‌شده برای ممیزی",
        "raw_len": 34,
        "pii_redacted": True,
        "chunk_key": f"ck{i:04d}",
        "idx": 0,
        "n_chunks": 1,
        "est_tokens": 191,
        "task": "grounded_qa",
        "messages": [],
        "prompt": "",
        "completion": "",
        "label_status": "verified",
    }
    if lay == "train":
        ev = "قیمت میلگرد آجدار سایز ۱۸ در جدول ۲۲٬۵۰۰ تومان است"
        body["messages"] = [{"role": "user", "content": f"سوال\n\n\"\"\"\n{ev}\n\"\"\""}]
        body["prompt"] = "قیمت چند است؟"
        body["completion"] = ev
    body.update(over)
    return {k: v for k, v in body.items() if v not in (None,)}


def _write_layer(root: Path, lay: str, records: list[dict]) -> None:
    d = root / "data" / lay / "price_list"
    d.mkdir(parents=True, exist_ok=True)
    with (d / "2026-11-28.jsonl").open("w", encoding="utf-8") as fh:
        for rec in records:
            fh.write(json.dumps(rec, ensure_ascii=False) + "\n")


def self_test() -> int:
    cases = [
        ("markup_residue", "clean", lambda r: r.update({"text": r["text"] + "\n<div class='price'>۲۲۵۰۰</div>"})),
        ("css_residue", "clean", lambda r: r.update({"text": ".price-table { display: block; }\n" + r["text"]})),
        ("pii_leak", "clean", lambda r: r.update({"text": r["text"] + "\nتماس: 09121234567"})),
        ("schema", "clean", lambda r: r.pop("text")),
        ("duplicate", "clean", lambda r: r.update({"id": "clean-doc-9", "dedupe": {"content_hash": "h0001"}})),
        ("grounding", "train", lambda r: r.update({"completion": "قیمت ورق ۳۰ هزار یورو است", "messages": r["messages"]})),
        ("tokens", "rag", lambda r: r.update({"est_tokens": 99999})),
        ("layout", "clean", lambda r: r.update({"record_type": "raw"})),
    ]
    fails = 0
    with tempfile.TemporaryDirectory() as td:
        root = Path(td)
        base = {lay: [_rec(lay, i) for i in range(1, 15)] for lay in LAYERS}
        hosts = [f"site{i}.ir" for i in range(1, 15)]
        for lay, recs in base.items():
            for i, rec in enumerate(recs):
                rec["host"] = hosts[i % len(hosts)]
                rec["url"] = f"https://{rec['host']}/p/{i}"
                rec["id"] = f"{lay}-doc-{i}"
                if lay == "clean":
                    rec["dedupe"]["content_hash"] = f"clean{i:04d}"
            _write_layer(root, lay, recs)
        rep = validate(root)
        if rep.by("fail"):
            print("  ✗ دادهٔ سالم هم خطا داد:")
            print_report(rep)
            fails += 1
        else:
            print("  🟢 مرجعِ سالم: بدونِ هیچ خطا (یعنی سنجه‌ها روی دادهٔ درست سکوت می‌کنند)")

        for check, lay, mutate in cases:
            with tempfile.TemporaryDirectory() as td2:
                root2 = Path(td2)
                recs = [dict(json.loads(json.dumps(x))) for x in base[lay]]
                for i, rec in enumerate(recs):
                    rec["host"] = hosts[i % len(hosts)]
                    rec["id"] = f"{lay}-doc-{i}"
                    if lay == "clean":
                        rec["dedupe"]["content_hash"] = f"clean{i:04d}"
                mutate(recs[3])
                for other in LAYERS:
                    if other == lay:
                        continue
                    recs2 = [dict(json.loads(json.dumps(x))) for x in base[other]]
                    for i, rec in enumerate(recs2):
                        rec["host"] = hosts[i % len(hosts)]
                        rec["id"] = f"{other}-doc-{i}"
                        if other == "clean":
                            rec["dedupe"]["content_hash"] = f"c{i:04d}"
                    _write_layer(root2, other, recs2)
                _write_layer(root2, lay, recs)
                rep2 = validate(root2)
                hit = [i for i in rep2.by("fail") if i["check"] == check]
                if hit:
                    print(f"  ✓ مثالِ نقضِ «{check}» گرفته شد: {hit[0]['msg'][:70]}")
                else:
                    print(f"  ✗ «{check}» بی‌واکنش ماند (سنجه مرده است)")
                    fails += 1

        # نشتِ تقسیم: فقط دو میزبان → eval_split باید قرمز شود
        with tempfile.TemporaryDirectory() as td3:
            root3 = Path(td3)
            for lay in LAYERS:
                recs = [_rec(lay, i, host="only-one.ir") for i in range(1, 6)]
                _write_layer(root3, lay, recs)
            rep3 = validate(root3)
            if any(i["check"] == "eval_split" for i in rep3.by("fail")):
                print("  ✓ مثالِ نقضِ «eval_split» (میزبانِ کم = تقسیمِ تصادفی حتماً نشت می‌کند)")
            else:
                print("  ✗ eval_split بی‌واکنش بود")
                fails += 1
            # و raw باید تماسِ سرخ‌نشده را تحمل کند (مرزِ سانسور در لبهٔ انتشار است)
            raw_ok = validate(root3, layer="raw")
            if not raw_ok.by("fail"):
                print("  ✓ لایهٔ raw از سنجه‌هایِ clean تأثیر نمی‌گیرد (مرزِ درستِ سانسور)")
            else:
                print(f"  ✗ raw هم بازخواست شد: {raw_ok.by('fail')[0]['msg']}")
                fails += 1
    print("خودآزمونِ validate_dataset " + ("✓ — همهٔ سنجه‌ها مثالِ نقضِ خودشان را می‌گیرند" if not fails else f"✗ — {fails} سنجهٔ مرده"))
    return 1 if fails else 0


def main() -> int:
    ap = argparse.ArgumentParser(description="سنجهٔ کیفیتِ دیتاستِ QScanner-RAG")
    ap.add_argument("root", nargs="?", default="hf-staging", help="پوشهٔ دارایِ data/<layer>/…")
    ap.add_argument("--layer", choices=LAYERS, default=None)
    ap.add_argument("--cutoff", type=int, default=2048, help="cutoff_lenِ آموزش برای هشدارِ برش")
    ap.add_argument("--min-verified-ratio", type=float, default=0.0, help="مثلاً 0.6 → اگر سهمِ human_verified کمتر بود قرمز")
    ap.add_argument("--require-eval-hosts", type=int, default=12)
    ap.add_argument("--json", default="", help="خروجیِ ماشین‌خوان")
    ap.add_argument("--quiet", action="store_true")
    ap.add_argument("--self-test", action="store_true", help="تزریقِ مثالِ نقض و سنجشِ خودِ سنجه‌ها")
    a = ap.parse_args()
    if a.self_test:
        return self_test()
    rep = validate(Path(a.root), layer=a.layer, cutoff=a.cutoff, min_verified_ratio=a.min_verified_ratio,
                   require_eval_hosts=a.require_eval_hosts)
    if not a.quiet:
        print(f"🔎 validate_dataset — {a.root}")
        print_report(rep)
    if a.json:
        Path(a.json).write_text(json.dumps({"summary": dict(Counter(i["level"] for i in rep.items)), "items": rep.items},
                                           ensure_ascii=False, indent=1), encoding="utf-8")
    return 1 if rep.by("fail") else 0


if __name__ == "__main__":
    sys.exit(main())
