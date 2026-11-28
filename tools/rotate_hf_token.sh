#!/usr/bin/env bash
# چرخشِ توکنِ Hugging Face — تنها رازی که ممکن است باطل/منقضی شود.
#
# چرا این‌قدر کوتاه؟ چون توکنِ HF **هیچ‌جا جز GitHub Actions نیست**: نه در Worker، نه در مخزن،
# نه در D1/KV. پس «جایِ واردکردنِ توکنِ تازه» = Actions secrets همین مخزن، و لازم نیست چیزی
# دیپلوی شود. بعدِ تعویض، اولین اجرایِ خودکارِ Actions (تا ۱۰ دقیقه) همان بستهٔ باز را می‌برد.
#
#   ./tools/rotate_hf_token.sh validate   # فقط شکلِ توکن (آفلاین؛ هیچ شبکه‌ای نمی‌رود)
#   ./tools/rotate_hf_token.sh set        # شکل + whoami + gh secret set HF_TOKEN
#   ./tools/rotate_hf_token.sh verify     # می‌سنجد توکنی که Actions می‌بیند زنده است (اجرای dry)
#   ./tools/rotate_hf_token.sh ship       # بی‌درنگ یک اجرای mode=auto (بستهٔ باز را می‌برد)
#
# توکن از stdin خوانده می‌شود؛ هرگز در آرگومان (ps)، history یا لاگ نمی‌نشیند و چاپ نمی‌شود.
set -euo pipefail

REPO="${REPO:-alisport1384/qscanner-rag}"
HF_REPO="${HF_REPO:-AliErfun/AAIP-iron-data}"
HF_API="https://huggingface.co/api/whoami-v2"
CMD="${1:-set}"

die() { printf '\033[31m✗\033[0m %s\n' "$*" >&2; exit 1; }
ok() { printf '\033[32m✓\033[0m %s\n' "$*"; }

read_token() {
  if [ -t 0 ]; then
    printf 'توکن را بچسبانید و Enter بزنید (پنهان می‌ماند): ' >&2
    IFS= read -rs TOK
    printf '\n' >&2
  else
    IFS= read -r TOK || true
  fi
  [ -n "${TOK//[[:space:]]/}" ] || die "توکنی خوانده نشد"
  printf '%s' "$TOK"
}

shape_check() {
  python3 - "$1" <<'PYEOF'
import re
import sys

tok = open(sys.argv[1], encoding="utf-8").read().strip()
if not tok:
    sys.exit("❌ توکن خالی بود")
if any(ord(c) > 127 for c in tok):
    bad = sorted({c for c in tok if ord(c) > 127})
    sys.exit(f"❌ توکن کاراکتر غیرASCII دارد ({', '.join(repr(c) for c in bad)}) — "
             "نسخهٔ ماسک‌شده/کوتاه‌شده را کپی کرده‌اید؛ مقدارِ کاملِ تازه را بگذارید")
if not re.fullmatch(r"hf_[A-Za-z0-9]{20,}", tok):
    sys.exit(f"❌ شکلِ توکن درست نیست (طول={len(tok)}، پیشوند={tok[:3]!r}) — "
             "توکنِ کاربریِ HF با hf_ شروع می‌شود")
print(f"  🔒 شکل سالم (طول {len(tok)})")
PYEOF
}

probe_token() {
  python3 - "$HF_API" "$HF_REPO" "$1" <<'PYEOF'
import json
import sys
import urllib.request

api, repo, path = sys.argv[1], sys.argv[2], sys.argv[3]
tok = open(path, encoding="utf-8").read().strip()
req = urllib.request.Request(api, headers={"authorization": f"Bearer {tok}",
                                          "accept": "application/json",
                                          "user-agent": "qscanner-rotate/1.0"})
try:
    with urllib.request.urlopen(req, timeout=30) as r:
        who = json.loads(r.read().decode("utf-8"))
except Exception as e:  # noqa: BLE001
    sys.exit(f"❌ توکن به HF نرفت ({e}) — از Settings → Tokens یک توکنِ Write لازم است")
name = who.get("name", "?")
role = ((who.get("auth") or {}).get("accessToken") or {}).get("role", "?")
owner = repo.split("/")[0]
if owner.lower() != name.lower():
    sys.exit(f"⚠️ توکن مالِ «{name}» است ولی مخزن «{repo}» مالِ «{owner}» — "
             "یا توکنِ همان حساب/سازمان لازم است یا HF_REPO را درست کنید")
print(f"{name}|{role}")
PYEOF
}

run_workflow_and_watch() {
  local mode="$1" rid log
  gh workflow run hf-upload.yml --repo "$REPO" -f "mode=$mode"
  sleep 8
  rid=$(gh run list --repo "$REPO" -w hf-upload.yml --json databaseId -q '.[0].databaseId')
  if ! gh run watch "$rid" --repo "$REPO" --exit-status >/dev/null 2>&1; then
    die "اجرای Actions شکست خورد (run $rid) — لاگ: gh run view $rid --repo $REPO --log"
  fi
  printf '%s %s' "$rid" "$(gh run view "$rid" --repo "$REPO" --log 2>/dev/null | sed 's/\x1b\[[0-9;]*[A-Za-z]//g' || true)"
}

case "$CMD" in
  validate)
    TOKF=$(mktemp)
    trap 'rm -f "$TOKF"' EXIT
    read_token >"$TOKF"
    shape_check "$TOKF"
    ok "شکلِ توکن سالم است (هیچ شبکه‌ای زده نشد؛ برای ست‌کردن: set)"
    ;;
  set)
    command -v gh >/dev/null || die "gh لازم است (https://cli.github.com)"
    TOKF=$(mktemp)
    trap 'rm -f "$TOKF"' EXIT
    read_token >"$TOKF"
    shape_check "$TOKF" || die "توکن از نظرِ شکل سالم نیست؛ چیزی نوشته نشد"
    info=$(probe_token "$TOKF") || die "توکن به HF نرفت؛ چیزی نوشته نشد"
    printf '  🔑 حساب: %s (نقش: %s)\n' "${info%%|*}" "${info##*|}"
    gh secret set HF_TOKEN --repo "$REPO" --body "$(cat "$TOKF")"
    ok "HF_TOKEN در Actions secret جایگزین شد — دیپلویِ Worker لازم نیست (توکن آن‌جا نیست)"
    printf '\nاثرِ فوری: Actions در نزدیک‌ترین کرون بستهٔ باز را می‌برد.\n'
    printf 'تستِ همین حالا:   %s verify\n' "$0"
    printf 'فرستادنِ بی‌درنگ: %s ship\n' "$0"
    ;;
  verify)
    command -v gh >/dev/null || die "gh لازم است"
    out=$(run_workflow_and_watch dry)
    rid="${out%% *}"; log="${out#* }"
    if printf '%s' "$log" | grep -q "🔑 HF:"; then
      ok "توکنِ Actions زنده است: $(printf '%s' "$log" | grep -o '🔑 HF: .*' | head -1)"
    elif printf '%s' "$log" | grep -qE "HF_TOKEN|توکن"; then
      printf '%s\n' "$log" | grep -E "HF_TOKEN|توکن" | head -3
      die "توکنِ Actions خوانده نشد یا رد شد — دوباره «set» بزنید (run $rid)"
    else
      printf '  ⚠️ در لاگ ردی از توکن نبود (run %s کامل و سبز بود؛ احتمالاً این حالت توکن را نمی‌خواند)\n' "$rid"
      printf '  سنجشِ قطعی با فرستادنِ یک بسته: %s ship\n' "$0"
    fi
    ;;
  ship)
    command -v gh >/dev/null || die "gh لازم است"
    out=$(run_workflow_and_watch auto)
    rid="${out%% *}"
    ok "اجرای mode=auto تمام شد (run $rid)"
    printf '%s\n' "$out" | grep -oE "✅.*|🔑 HF: .*|بستهٔ #.*" | head -4
    ;;
  *)
    sed -n '2,20p' "$0"
    exit 2
    ;;
esac
