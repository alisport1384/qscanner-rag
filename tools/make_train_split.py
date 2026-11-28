#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""تقسیم train/eval بر پایهٔ **میزبان** — نه بردارِ تصادفی.

چرا؟ اگر تقسیم تصادفی باشد، دو چانک از یک صفحهٔ یک سایت یکی در train و دیگری در eval
می‌نشیند؛ مدل همان متن را دیده و نمرهٔ eval توهمی بالا می‌دهد (نشتِ داده). تنها تقسیمِ
امن برای دادهٔ وب‌محور: همهٔ میزبان‌هایِ eval از train بیرون بمانند.

    python3 tools/make_train_split.py hf-staging --out train-data
    python3 tools/make_train_split.py --self-test

خروجی: train-data/{sft-train.jsonl, sft-eval.jsonl, split-manifest.json}
قانونِ مثالِ نقض: هیچ میزبانی نباید در هر دو فایل باشد — خودآزمون همین را فریاد می‌زند.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import random
import shutil
import sys
import tempfile
from collections import defaultdict
from pathlib import Path

EVAL_HOST_RATIO = 0.12
MAX_EVAL_HOSTS = 40
MIN_DOCS_PER_EVAL_HOST = 1  # میزبانِ تک‌رکوردی بارِ ارزیابی ندارد؛ به train می‌رود


def load_records(root: Path):
    """رکوردهای (layer, rec) را از چیدمانِ data/<layer>/… بیرون می‌کشد."""
    base = root / "data" if (root / "data").is_dir() else root
    for p in sorted(base.rglob("*.jsonl")):
        rel = p.relative_to(base).as_posix()
        lay = rel.split("/", 1)[0]
        with p.open(encoding="utf-8") as fh:
            for line in fh:
                line = line.strip()
                if line:
                    yield lay, json.loads(line)


def host_of(rec: dict) -> str:
    return str(rec.get("host") or "unknown").lower()


def plan_split(records, *, seed: int = 20261128, eval_ratio: float = EVAL_HOST_RATIO,
                max_eval_hosts: int = MAX_EVAL_HOSTS):
    """hostها را قطعی (بدونِ تصادفِ وابسته‌به‌ترتیبِ فایل) تقسیم می‌کند.

    hashِ host+seed ترتیب را می‌سازد؛ بنابراین دو اجرای جدا روی دادهٔ متفاوت
    میزبان‌های ثابتی را به eval می‌دهد و «جابجاییِ آهستهٔ مرز» پیش نمی‌آید.
    """
    by_host: dict[str, list[dict]] = defaultdict(list)
    for rec in records:
        by_host[host_of(rec)].append(rec)
    if not by_host:
        return {"train": set(), "eval": set(), "counts": {}}
    def rank(h: str) -> str:
        return hashlib.sha256(f"{seed}|{h}".encode()).hexdigest()
    ranked = sorted(by_host, key=rank)
    n_eval = max(1, min(max_eval_hosts, round(len(ranked) * eval_ratio)))
    eval_hosts = {h for h in ranked[:n_eval] if len(by_host[h]) >= MIN_DOCS_PER_EVAL_HOST}
    counts = {h: len(v) for h, v in by_host.items()}
    return {"train": set(by_host) - eval_hosts, "eval": eval_hosts, "counts": counts}


def write_split(root: Path, out: Path, *, seed: int, eval_ratio: float, drop_singleton_docs=True):
    train_recs, eval_recs = [], []
    per_host = defaultdict(lambda: {"train": 0, "eval": 0})
    seen_ids: set[str] = set()

    def sft_row(rec: dict) -> dict:
        """ردِف آمادهٔ LLaMA-Factory: گفتگو باید با چرخهٔ assistant تمام شود."""
        msgs = [m for m in (rec.get("messages") or []) if isinstance(m, dict) and m.get("content")]
        comp = str(rec.get("completion") or "")
        if not msgs or msgs[-1].get("role") != "assistant":
            if not comp:
                raise SystemExit(f"رکوردِ train بدونِ completion و بیassistant: {rec.get('id')}")
            msgs = msgs + [{"role": "assistant", "content": comp}]
        return {"messages": msgs, "id": rec.get("id"), "task": rec.get("task") or "",
                "host": host_of(rec), "label_status": rec.get("label_status") or ""}
    # اول فقط لایهٔ train را برای «چه سندی برگزیده است» نگاه کن؛ نمونهٔ آموزشیِ
    # بی‌متنِ clean/rag فایده ندارد — LLaMA-Factory همین messages/prompt را می‌خواهد.
    train_layer = [rec for lay, rec in load_records(root) if lay == "train"]
    if not train_layer:
        raise SystemExit("لایهٔ train خالی است — یعنی همهٔ نمونه‌ها label_status=auto_draft بوده‌اند"
                         " و hf_upload.py آن‌ها را کنار گذاشته. اول برچسبِ انسانی بزن (POST /api/labels).")
    plan = plan_split(train_layer, seed=seed, eval_ratio=eval_ratio)
    for rec in train_layer:
        identity = f"{rec.get('record_type')}|{rec.get('id')}|{rec.get('doc_id')}|{rec.get('chunk_idx')}"
        if identity in seen_ids:
            continue  # یک رکوردِ تکراری هرگز نباید دو بار آموزش ببیند
        seen_ids.add(identity)
        h = host_of(rec)
        bucket = "eval" if h in plan["eval"] else "train"
        (eval_recs if bucket == "eval" else train_recs).append(sft_row(rec))
        per_host[h][bucket] += 1
    out.mkdir(parents=True, exist_ok=True)
    (out / "sft-train.jsonl").write_text("".join(json.dumps(r, ensure_ascii=False) + "\n" for r in train_recs), encoding="utf-8")
    (out / "sft-eval.jsonl").write_text("".join(json.dumps(r, ensure_ascii=False) + "\n" for r in eval_recs), encoding="utf-8")
    shared = [h for h, c in per_host.items() if c["train"] and c["eval"]]
    manifest = {
        "method": "host-held-out",
        "seed": seed,
        "eval_ratio_requested": eval_ratio,
        "train_records": len(train_recs),
        "eval_records": len(eval_recs),
        "eval_hosts": sorted(plan["eval"]),
        "hosts_total": len(per_host),
        "leaked_hosts": shared,  # باید همیشه [] باشد — این «مثالِ نقضِ نشت» است
    }
    (out / "split-manifest.json").write_text(json.dumps(manifest, ensure_ascii=False, indent=1), encoding="utf-8")
    # LLaMA-Factory فایلِ آشناسازیِ مجموعه‌داده را کنارِ خودِ jsonl می‌خواهد
    (out / "dataset_info.json").write_text(json.dumps({
        "qscanner_sft": {"file_name": "sft-train.jsonl", "formatting": "sharegpt",
                         "columns": {"messages": "messages"},
                         "tags": {"role_tag": "role", "content_tag": "content",
                                  "user_tag": "user", "assistant_tag": "assistant"}},
        "qscanner_eval": {"file_name": "sft-eval.jsonl", "formatting": "sharegpt",
                          "columns": {"messages": "messages"},
                          "tags": {"role_tag": "role", "content_tag": "content",
                                   "user_tag": "user", "assistant_tag": "assistant"}},
    }, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
    return manifest, shared


def self_test() -> int:
    fails = 0
    with tempfile.TemporaryDirectory() as td:
        root = Path(td) / "src"
        out = Path(td) / "out"
        recs_dir = root / "data" / "train" / "price_list"
        recs_dir.mkdir(parents=True)
        hosts = [f"site{i:02d}.ir" for i in range(1, 21)]
        lines = []
        for i, h in enumerate(hosts):
            for j in range(3):  # سه رکورد از هر میزبان: اگر نشت باشد همان‌جا دیده می‌شود
                ev = f"قیمت میلگرد سایز {j} برابر {20000 + i * 10 + j} تومان است"
                lines.append(json.dumps({
                    "record_type": "train", "id": f"train-doc-{h}-{j}", "doc_id": i, "chunk_idx": j,
                    "schema_version": "qscanner-rag-v1", "scanned_at": "2026-11-28T06:00:00.000Z",
                    "updated_at": "2026-11-28T06:00:00.000Z", "source": "s", "target": "rebar",
                    "category": "price_list", "host": h, "url": f"https://{h}/p{j}", "task": "grounded_qa",
                    "label_status": "verified", "prompt": "قیمت چند است؟", "completion": ev,
                    "messages": [{"role": "user", "content": f"سوال\n\n\"\"\"\n{ev}\n\"\"\""}],
                }, ensure_ascii=False))
        (recs_dir / "2026-11-28.jsonl").write_text("\n".join(lines) + "\n", encoding="utf-8")
        man, shared = write_split(root, out, seed=7, eval_ratio=0.15)
        # هر خطِ خروجی باید گفتگویِ بسته باشد (آخرین چرخه assistant) و dataset_info کنارش باشد
        for fname in ("sft-train.jsonl", "sft-eval.jsonl"):
            rows = [json.loads(l) for l in (out / fname).read_text(encoding="utf-8").splitlines() if l.strip()]
            assert rows and all(r["messages"][-1]["role"] == "assistant" and r["messages"][-1]["content"] for r in rows), fname + ": چرخهٔ assistant کامل نیست"
            assert all(any(m["role"] == "user" for m in r["messages"]) for r in rows), fname + ": بی‌سوال"
        di = json.loads((out / "dataset_info.json").read_text(encoding="utf-8"))
        assert set(di) == {"qscanner_sft", "qscanner_eval"}, "dataset_info باید هر دو کلید را داشته باشد"
        print("  ✓ خطوطِ خروجی گفتگویِ بسته‌اند و dataset_info.json ساخته شد")
        if shared:
            print(f"  ✗ نشتِ میزبان در تقسیم: {shared[:3]}")
            fails += 1
        else:
            print(f"  ✓ بدونِ نشت: {man['train_records']} train / {man['eval_records']} eval روی {man['hosts_total']} میزبان ({len(man['eval_hosts'])} میزبانِ eval)")
        # تکرارِ اجرا = همان تقسیم (قطعی بودنِ seed)
        man2, _ = write_split(root, out, seed=7, eval_ratio=0.15)
        print("  ✓ " + ("دو اجرا، یک تقسیم (قطعی)" if man2["eval_hosts"] == man["eval_hosts"] else "قطعی نبود!"))
        if man2["eval_hosts"] != man["eval_hosts"]:
            fails += 1
        # رکوردِ تکراری (همان id دو بار در فایل) نباید دوباره وارد train شود
        dup = json.loads(lines[0])
        with (recs_dir / "2026-11-28.jsonl").open("a", encoding="utf-8") as fh:
            fh.write(json.dumps(dup, ensure_ascii=False) + "\n")
        man3, _ = write_split(root, out, seed=7, eval_ratio=0.15)
        if man3["train_records"] + man3["eval_records"] == man["train_records"] + man["eval_records"]:
            print("  ✓ رکوردِ تکراری حذف شد (تعداد بالا نرفت)")
        else:
            print("  ✗ رکوردِ تکراری وارد آموزش شد")
            fails += 1
        # لایهٔ train خالی → باید با پیامِ درست رد شود، نه صامت
        empty = Path(td) / "empty"
        (empty / "data" / "clean" / "other").mkdir(parents=True)
        (empty / "data" / "clean" / "other" / "x.jsonl").write_text(
            json.dumps({"record_type": "clean"}) + "\n", encoding="utf-8")
        try:
            write_split(empty, Path(td) / "o2", seed=1, eval_ratio=0.1)
            print("  ✗ stagingِ بی‌train بی‌صدا رد شد")
            fails += 1
        except SystemExit as e:
            print(f"  ✓ ورودیِ بی‌train رد شد: {str(e)[:60]}…")
    print("خودآزمونِ make_train_split " + ("✓" if not fails else f"✗ ({fails})"))
    return 1 if fails else 0


def main() -> int:
    ap = argparse.ArgumentParser(description="تقسیم train/eval میزبان‌محور برای آموزشِ Qwen")
    ap.add_argument("root", nargs="?", default="hf-staging")
    ap.add_argument("--out", default="train-data")
    ap.add_argument("--seed", type=int, default=20261128)
    ap.add_argument("--eval-ratio", type=float, default=EVAL_HOST_RATIO)
    ap.add_argument("--self-test", action="store_true")
    a = ap.parse_args()
    if a.self_test:
        return self_test()
    man, shared = write_split(Path(a.root), Path(a.out), seed=a.seed, eval_ratio=a.eval_ratio)
    print(f"📤 train: {man['train_records']} • eval: {man['eval_records']} • میزبانِ eval: {len(man['eval_hosts'])}")
    if shared:
        print("🔴 نشتِ میزبان:", shared)
        return 1
    print(f"✅ بدونِ نشت — manifest: {a.out}/split-manifest.json")
    return 0


if __name__ == "__main__":
    sys.exit(main())
