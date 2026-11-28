/**
 * بودجه‌بندیِ پلن رایگان — «چیزی که در wrangler.toml می‌نویسیم واقعاً اجرا می‌شود؟»
 *
 * این فایل عددِ varها را از خودِ wrangler.toml می‌خواند و سه خانوادهٔ invariant را می‌سنجد:
 *  ۱) هر var داخلِ بازهٔ clampEnvIntِ خودش باشد (اگر بیرون باشد بی‌سروصدا clip می‌شود و
 *     «تنظیمِ ریتم» هیچ اثری ندارد — همان باگی که یک بار باعث شد فکر کنیم سریع‌تر می‌کاود).
 *  ۲) بدترین حالتِ درخواست‌های خروجیِ هر تیک ≤ سقفِ کدشده ≤ سقفِ پلن (۵۰).
 *  ۳) برآوردِ نوشتن/خواندنِ روزانه زیرِ GUARD_THRESHOLDS بماند (با حاشزهٔ ۲ برابر).
 * آزمونِ شبکه نمی‌زند؛ فقط متنِ کانفیگ و ثابت‌های کد.
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { clampEnvInt } from '../src/limits.js';
import { FREE_TIER_LIMITS, GUARD_THRESHOLDS } from '../src/usage.js';

const toml = readFileSync(new URL('../wrangler.toml', import.meta.url), 'utf8');
const vars = {};
for (const m of toml.matchAll(/^([A-Z][A-Z0-9_]*) = "([^"]*)"/gm)) vars[m[1]] = m[2];
for (const m of toml.matchAll(/^\s{1,}([A-Z][A-Z0-9_]*) = "([^"]*)"/gm)) vars[m[1]] ??= m[2];

function varOf(k) {
  assert.ok(k in vars, `varِ ${k} در wrangler.toml نیست`);
  return vars[k];
}

/** بازه‌هایی که src/tick.js و src/finder.js با clampEnvInt/clampInt اعمال می‌کنند. */
const CLAMPS = {
  MAX_SUBREQUESTS_PER_TICK: [6, 40, 26],
  SEARCH_QUERIES_PER_TICK: [1, 6, 3],
  VERIFIES_PER_TICK: [1, 12, 5],
  HARVEST_PER_TICK: [1, 10, 3],
  RAG_DOCS_PER_TICK: [1, 12, 3],
  EXPORT_ROWS_PER_BATCH: [50, 2000, 500],
  DEFAULT_REFRESH_HOURS: [1, 168, 24],
  DEFAULT_HARVEST_HOURS: [1, 336, 24],
  DEFAULT_UPLOAD_HOURS: [1, 168, 24],
};

/* ── ۱) هر var باید «عبور کند» از clamp، یعنی بیرون از بازه نباشد ── */
const eff = {};
for (const [k, [min, max, dflt]] of Object.entries(CLAMPS)) {
  const raw = varOf(k);
  const clamped = clampEnvInt(raw, min, max, dflt);
  eff[k] = clamped;
  assert.equal(clamped, Number(raw), `${k}=${raw} خارج از بازهٔ (${min}..${max}) است → بی‌سروصدا به ${clamped} کلیپ می‌شود`);
}
assert.ok(eff.SEARCH_QUERIES_PER_TICK >= 3 && eff.HARVEST_PER_TICK >= 3 && eff.VERIFIES_PER_TICK >= 5,
  'تیک باید حداقلِ کارِ معنادار را بکند (وگرنه چرخه‌ها فقط سن می‌شوند)');

/* ── ۲) درخواستِ خروجیِ هر تیک ── */
// پرسش‌ها ممکن است یک بار fallback هم بزنند؛ راستی‌آزمایی و برداشت هرکدام یک fetch.
const worstFetches = eff.SEARCH_QUERIES_PER_TICK * 2 + eff.VERIFIES_PER_TICK + eff.HARVEST_PER_TICK;
assert.ok(worstFetches <= eff.MAX_SUBREQUESTS_PER_TICK,
  `بدترین حالتِ fetch در تیک ${worstFetches} از سقفِ کدشدهٔ ${eff.MAX_SUBREQUESTS_PER_TICK} بیشتر است`);
assert.ok(eff.MAX_SUBREQUESTS_PER_TICK <= FREE_TIER_LIMITS.workers_subrequests_per_invocation,
  'سقفِ کدشده نباید از سقفِ پلن (۵۰) رد شود');

/* ── ۳) برآوردِ روزانه (۲۸۸ تیک در روز؛ کرون پنج‌دقیقه‌ای) ── */
const TICKS_PER_DAY = 288;
const harvestPerDay = Math.min(eff.HARVEST_PER_TICK * TICKS_PER_DAY, 4000); // MAX_PENDING_DOCS هم نگهبان است
const avgChunksPerDoc = 6; // ۱٬۶۴۰ چانک / ۲۹۵ سندِ واقعیِ میدانی ≈ ۵٫۶
const discoveriesPerDay = eff.SEARCH_QUERIES_PER_TICK * TICKS_PER_DAY * 2; // ~۲ منبعِ تازه به‌ازای پرسش
const writesPerDay =
  harvestPerDay * (1 + 1 + avgChunksPerDoc) + // doc insert + doc update + chunk inserts
  discoveriesPerDay * 1.2 + // source insert/merge
  eff.VERIFIES_PER_TICK * TICKS_PER_DAY * 1.1 + // state update
  eff.RAG_DOCS_PER_TICK * TICKS_PER_DAY; // doc status updates
const readsPerDay = writesPerDay * 45; // نسبتِ اندازه‌گیری‌شده روی D1ِ واقعی (۷۶۱K خواندن به ازای ۱۷٫۵K نوشتن)

assert.ok(writesPerDay < GUARD_THRESHOLDS.d1_rows_written_daily / 2,
  `برآوردِ نوشتنِ روزانه ${Math.round(writesPerDay)} از نصفِ نگهبان (${GUARD_THRESHOLDS.d1_rows_written_daily / 2}) بیشتر است`);
assert.ok(readsPerDay < GUARD_THRESHOLDS.d1_rows_read_daily / 2,
  `برآوردِ خواندنِ روزانه ${Math.round(readsPerDay)} از نصفِ نگهبان رد می‌شود`);

/* ── ۴) ریتم‌ها باید با هم جور باشند: برداشتِ تازه‌تر از بسته‌بندیِ دوباره ── */
assert.ok(eff.DEFAULT_HARVEST_HOURS <= eff.DEFAULT_UPLOAD_HOURS * 4,
  'اگر برداشت خیلی کندتر از بسته‌بندی باشد، بسته‌ها همیشه خالی می‌چیند');
assert.ok(eff.DEFAULT_REFRESH_HOURS <= eff.DEFAULT_HARVEST_HOURS,
  'کشف نباید از برداشت کندتر باشد؛ وگرنه صفِ تأییدشده‌ها خشک می‌شود');

/* ── ۵) خودترمیمِ کانفیگِ لنگ: next_upload_at=0 یعنی «هنوز شروع نشده» ── */
const { defaultState } = await import('../src/finder.js');
const st = defaultState(1795809183299, 8);
assert.equal(st.next_upload_at, 0, 'next_upload_at باید ۰ باشد نه Date.now() (تستِ ساعتی نشکند)');
assert.ok(st.next_scan_at > 1795809183299, 'نوبتِ کشف از پیش‌فرضِ refresh_hours ساخته می‌شود');

console.log(
  `✅ budget.test.js — بودجهٔ تیک ${worstFetches}/${eff.MAX_SUBREQUESTS_PER_TICK} fetch • نوشتنِ روزانه ≈${Math.round(writesPerDay / 1000)}K/${GUARD_THRESHOLDS.d1_rows_written_daily / 1000}K • خواندن ≈${Math.round(readsPerDay / 1e6)}M/${FREE_TIER_LIMITS.d1_rows_read_daily / 1e6}M`
);
