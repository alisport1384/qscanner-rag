/**
 * خودآزمایی («preflight») — جوابِ این پرسش که «آیا همه‌چیز بدون دخالت من می‌چرخد؟»
 *
 * هر check چیزی را *واقعاً* امتحان می‌کند، نه فقط نگاه‌کردن به یک عدد:
 *   • نوشتنِ واقعی روی D1 (ردیفِآزمایی + پاک‌کردنش)
 *   • نوشتنِ واقعی روی KV، اگر PANEL_KV بایند باشد
 *   • زنده‌بودن کرون از روی سنِ آخرین تیک
 *   • و مهم‌ترینش: **حلقهٔ آپلود بسته می‌شود یا نه** — بسته‌ای که بیش از
 *     STALL_HOURS ساعت «open» مانده یعنی آپلودر (GitHub Actions) سراغش نیامده.
 *     داده جایش امن است، ولی به HF نرفته.
 *
 * نکتهٔ معماری: این endpoint عمداً توکن HF را نمی‌سنجد، چون Worker آن را ندارد و
 * نباید داشته باشد (BUILD.md §۸.۸). «آپلودر زنده است» از self-report خودش در
 * جدول export_batches خوانده می‌شود.
 */

import { getMeta, loadCounters, setMeta } from './db.js';
import { getEngineStats, getConfig, getState } from './finder.js';
import { dueUpload, listBatches } from './export.js';
import { evaluateGuards, getUsage } from './usage.js';
import { gateStatus } from './access.js';

const HOUR_MS = 3_600_000;
/** بعد از این مدت، «بستهٔ بازِ بی‌صاحب» = آپلودر خواب است. */
export const STALL_HOURS = 24;
/** اگر کرون پیرتر از این شد، چیزی در کرون گیر کرده. */
const CRON_STALE_MIN = 20;

const OK = 'ok';
const WARN = 'warn';
const FAIL = 'fail';

function mk(id, title, status, detail = '', fix = '') {
  return { id, title, status, detail: String(detail ?? '').slice(0, 300), fix };
}

/** رقم‌های لاتین را به فارسی می‌برد (کدپوینت می‌سازیم تا متنِ دست‌کاری‌شده در نیاید) */
function fa(v) {
  return String(v).replace(/[0-9]/g, (d) => String.fromCharCode(0x06f0 + Number(d)));
}

function ageText(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '—';
  const m = Math.floor(ms / 60_000);
  if (m < 1) return 'همین حالا';
  if (m < 60) return `${fa(m)} دقیقه پیش`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${fa(h)} ساعت و ${fa(m % 60)} دقیقه پیش`;
  return `${fa(Math.floor(h / 24))} روز پیش`;
}

export async function preflight(env, { now = Date.now() } = {}) {
  const checks = [];

  /* ── ۱) بایندها ── */
  checks.push(env?.DB?.prepare
    ? mk('binding.d1', 'بایند D1', OK, 'env.DB متصل است')
    : mk('binding.d1', 'بایند D1', FAIL, 'env.DB تعریف نشده', 'بخش [[d1_databases]] در wrangler.toml'));
  // قفلِ پنل یعنی «/» از Worker می‌گذرد؛ بدون env.ASSETS آن‌وقت پنل سرو نمی‌شود
  checks.push(env?.ASSETS?.fetch
    ? mk('binding.assets', 'پنل ایستا (assets)', OK, 'env.ASSETS متصل است → پنل سرو می‌شود')
    : mk('binding.assets', 'پنل ایستا (assets)', FAIL, 'env.ASSETS نیست → «/» پشتِ قفل می‌ماند و پنل سرو نمی‌شود',
      'در wrangler.toml داخل [assets] بنویسید: binding = "ASSETS" سپس wrangler deploy'));
  checks.push(env?.PANEL_KV
    ? mk('binding.kv', 'Workers KV', OK, 'PANEL_KV متصل است (رمز پنل اینجا می‌نشیند)')
    : mk('binding.kv', 'Workers KV', WARN, 'PANEL_KV نیست → رمز پنل در جدول meta دیتابیس می‌نشیند',
      'برای KV: [[kv_namespaces]] در wrangler.toml و یک redeploy'));

  /* ── ۲) نوشتن واقعی روی D1 ── */
  const probe = `preflight:${now}`;
  try {
    await setMeta(env, probe, 'probe', now);
    const back = await getMeta(env, probe);
    await env.DB.prepare('DELETE FROM meta WHERE key = ?1').bind(probe).run();
    checks.push(back === 'probe'
      ? mk('d1.write', 'خواندن/نوشتن D1', OK, 'یک ردیف نوشته، خوانده و پاک شد')
      : mk('d1.write', 'خواندن/نوشتن D1', FAIL, `نوشتم ولی خوانده نشد (برگشت: ${String(back).slice(0, 40)})`,
        'schema روی remote اعمال نشده؟ npx wrangler d1 execute qscanner_rag --remote --file=./schema.sql'));
  } catch (err) {
    checks.push(mk('d1.write', 'خواندن/نوشتن D1', FAIL, String(err?.message || err).slice(0, 160),
      'یا schema اعمال نشده یا binding دیتابیس به این Worker نرسیده'));
  }

  /* ── ) نوشتن واقعی روی KV (فقط اگر بایند باشد) ── */
  if (env?.PANEL_KV) {
    try {
      await env.PANEL_KV.put(probe, 'probe');
      const v = await env.PANEL_KV.get(probe);
      await env.PANEL_KV.delete(probe);
      checks.push(v === 'probe'
        ? mk('kv.write', 'خواندن/نوشتن KV', OK, 'put/get/delete سالم')
        : mk('kv.write', 'خواندن/نوشتن KV', FAIL, 'نوشت ولی خوانده نشد'));
    } catch (err) {
      checks.push(mk('kv.write', 'خواندن/نوشتن KV', FAIL, String(err?.message || err).slice(0, 160),
        'آیا id نِیمسپیس در همین اکانت کلادفلر وجود دارد؟'));
    }
  }

  /* ── ۴) توکن‌های خودِ Worker ── */
  for (const [name, label] of [['EXPORT_TOKEN', 'توکن export'], ['ADMIN_TOKEN', 'توکن admin']]) {
    checks.push(env?.[name]
      ? mk(`token.${name}`, label, OK, 'ست شده → نوشتن‌ها احراز هویت می‌خواهند')
      : mk(`token.${name}`, label, WARN, 'ست نشده → این مسیرها بازند', `npx wrangler secret put ${name}`));
  }

  /* ── ) قفلِ ورود پنل ── */
  try {
    const gate = await gateStatus(env);
    checks.push(gate.enabled
      ? mk('panel.gate', 'رمز ورود پنل', OK, `روشن (ذخیره: ${gate.where}) — فقط صفحهٔ پنل؛ API‌ها با توکن کار می‌کنند`)
      : mk('panel.gate', 'رمز ورود پنل', WARN, 'خاموش → هرکس آدرس را داشته باشد پنل را می‌بیند',
        'POST /api/access با بدنهٔ {"password": "..."} و توکن admin'));
  } catch (err) {
    checks.push(mk('panel.gate', 'رمز ورود پنل', FAIL, String(err?.message || err).slice(0, 140)));
  }

  /* ── ۶) کرون + خطای آخر ── */
  let state = {};
  try {
    state = (await getState(env)) || {};
    const last = Number(state.last_tick_at || 0);
    if (!last) {
      checks.push(mk('cron.alive', 'تیکِ کرون', WARN, 'هنوز تیکی ثبت نشده (دیپلوی تازه؟)',
        'برای یک تیک دستی: POST /api/scan/trigger {"force":true}'));
    } else if (now - last > CRON_STALE_MIN * 60_000) {
      checks.push(mk('cron.alive', 'تیکِ کرون', FAIL, `آخرین تیک ${ageText(now - last)} — کرون باید هر ۵ دقیقه بزند`,
        'Cloudflare → Workers → qscanner-rag → Settings → Triggers (Cron)، سپس wrangler deploy • برای یک تیکِ دستی همین حالا: POST /api/scan/trigger {"force":true}'));
    } else {
      checks.push(mk('cron.alive', 'تیکِ کرون', OK,
        `آخرین تیک ${ageText(now - last)} • فاز ${state.phase || '—'} • ${state.last_tick_summary || ''}`));
    }
    if (state.last_error) {
      checks.push(mk('cron.last_error', 'آخرین خطای تیک', WARN, String(state.last_error).slice(0, 200)));
    }
  } catch (err) {
    checks.push(mk('cron.alive', 'تیکِ کرون', FAIL, String(err?.message || err).slice(0, 140)));
  }

  /* ── ) نگهبان سقف‌ها (از کش ۱۰دقیقه‌ای usage) ── */
  try {
    const usage = await getUsage(env, { now });
    const guards = usage?.guards || evaluateGuards(usage || {}, env);
    checks.push(guards.blocked
      ? mk('guards', 'نگهبان سقف‌ها', FAIL, guards.reason || 'متوقف‌شده', 'اول آپلود/پاک‌سازی، بعد خودش ادامه می‌دهد')
      : guards.overall === 'warning'
        ? mk('guards', 'نگهبان سقف‌ها', WARN, guards.reason || 'نزدیک سقف')
        : mk('guards', 'نگهبان سقف‌ها', OK, `${guards.reason || 'ok'} • D1 ${usage?.d1_mb ?? '?'}MB`));
  } catch (err) {
    checks.push(mk('guards', 'نگهبان سقف‌ها', WARN, String(err?.message || err).slice(0, 140)));
  }

  /* ── ) موتورها ── */
  try {
    const stats = Object.values((await getEngineStats(env)) || {});
    const ready = stats.filter((e) => e?.status === 'ready').length;
    const cooldown = stats.filter((e) => e?.status === 'cooldown').length;
    const blocked = stats.filter((e) => e?.status === 'blocked').length;
    checks.push(!stats.length
      ? mk('engines', 'موتورهای جست‌وجو', WARN, 'هنوز آماری نیست (تیکِ کشف نزده؟)')
      : ready === 0
        ? mk('engines', 'موتورهای جست‌وجو', FAIL, `هیچ موتور آماده‌ای نیست (بلاک ${blocked} • کول‌داون ${cooldown} • از ${stats.length})`,
          'چند دور صبر کنید؛ /api/engines/probe را بزنید')
        : mk('engines', 'موتورهای جست‌وجو', OK, `آماده ${ready} • کول‌داون ${cooldown} • بلاک ${blocked} (از ${stats.length})`));
  } catch (err) {
    checks.push(mk('engines', 'موتورهای جست‌وجو', WARN, String(err?.message || err).slice(0, 140)));
  }

  /* ── ) ریتم بسته‌بندی ── */
  try {
    const [cfg, due] = await Promise.all([getConfig(env), dueUpload(env, { now })]);
    checks.push(mk('cadence', 'ریتم بسته‌بندی', OK,
      `upload_hours=${cfg?.upload_hours ?? '—'} • ${due?.reason || ''} • آماده: ${due?.ready ?? 0} سند`));
  } catch (err) {
    checks.push(mk('cadence', 'ریتم بسته‌بندی', FAIL, String(err?.message || err).slice(0, 140)));
  }

  /* ── ) حلقهٔ آپلود بسته می‌شود؟ ── */
  let open = null;
  let stalled = false; // بستهٔ باز بیش از STALL_HOURS قد کشیده → منتظرِ کرون نیست
  try {
    const [batches, counters] = await Promise.all([listBatches(env, { limit: 8 }), loadCounters(env)]);
    open = (batches || []).find((b) => b.status === 'open') || null;
    const lastDone = (batches || []).find((b) => b.status === 'acked' || b.status === 'uploaded') || null;
    const lastFailed = (batches || []).find((b) => b.status === 'failed') || null;

    if (open) {
      const age = now - Number(open.packed_at || open.created_at || now);
      stalled = age > STALL_HOURS * HOUR_MS;
      checks.push(stalled
        ? mk('upload.loop', 'حلقهٔ آپلود (Actions)', FAIL,
          `بستهٔ #${open.id} از ${ageText(age)} باز مانده (${open.docs_rows || 0} سند / ${open.chunks_rows || 0} چانک) — آپلودر سراغش نیامده`,
          `gh workflow run hf-upload.yml -f mode=one -f batch=${open.id} • یا برگرداندن به صف: POST /api/export/fail {"batch_id":${open.id}}`)
        : mk('upload.loop', 'حلقهٔ آپلود (Actions)', OK,
          `بستهٔ #${open.id} باز است (${ageText(age)} • ${open.docs_rows || 0} سند / ${open.chunks_rows || 0} چانک) — در اجرای بعدیِ Actions (≤۱۰ دقیقه) می‌رود`));
    } else if (lastDone) {
      const age = now - Number(lastDone.acked_at || lastDone.uploaded_at || lastDone.packed_at || lastDone.created_at || now);
      checks.push(mk('upload.loop', 'حلقهٔ آپلود (Actions)', OK,
        `آخرین بسته (#${lastDone.id}) در ${ageText(age)} تأیید و payloadش پاک شد • تاکنون ${counters?.records_uploaded || 0} رکورد / ${counters?.uploads_bytes || 0} بایت`));
    } else {
      checks.push(mk('upload.loop', 'حلقهٔ آپلود (Actions)', WARN,
        'هنوز هیچ بسته‌ای تأیید نشده — اگر تازه ساخته‌اید طبیعی است (اولین بسته در ریتم بعدی می‌رود)'));
    }
    if (lastFailed) {
      const fAt = Number(lastFailed.packed_at || lastFailed.created_at || 0);
      const dAt = lastDone ? Number(lastDone.acked_at || lastDone.uploaded_at || lastDone.packed_at || lastDone.created_at || 0) : 0;
      // یک بستهٔ موفقِ **بعد از** خطا یعنی بازیابی: خطای تاریخی نباید همیشه زرد بماند،
      // وگرنه چراغ بی‌معنی می‌شود و خطایِ واقعیِ تازه لابه‌لای یادداشت‌های کهنه گم می‌شود.
      const recovered = fAt > 0 && dAt > fAt;
      const age = now - (fAt || now);
      checks.push(mk('upload.last_failure', 'آخرین بستهٔ ناموفق', recovered ? OK : WARN,
        `#${lastFailed.id} • ${ageText(age)} • ${String(lastFailed.note || 'بی‌یادداشت').slice(0, 120)}` +
        (recovered
          ? ` — بازیابی شد: بستهٔ #${lastDone.id} پس از آن تأیید و پاک شد`
          : ' — ردیف‌هایش به صف برگشته و هنوز بستهٔ موفقی پس از آن نرفته')
      ));
    }
  } catch (err) {
    checks.push(mk('upload.loop', 'حلقهٔ آپلود (Actions)', FAIL, String(err?.message || err).slice(0, 140)));
  }

  /* ── ) صف‌ها + چانک‌های بی‌سند ── */
  try {
    const q = await env.DB.prepare(
      `SELECT (SELECT COUNT(*) FROM search_tasks WHERE status='pending') tasks,
              (SELECT COUNT(*) FROM sources WHERE state='new') awaiting,
              (SELECT COUNT(*) FROM docs WHERE status='raw') raw_docs,
              (SELECT COUNT(*) FROM docs WHERE status='ready' AND batch_id=0) ready_docs,
              (SELECT COUNT(*) FROM chunks c WHERE NOT EXISTS (SELECT 1 FROM docs d WHERE d.id=c.doc_id)) orphans`
    ).first();
    const orphans = Number(q?.orphans || 0);
    checks.push(mk('queue', 'صف‌ها', orphans ? WARN : OK,
      `پرسش در صف ${q?.tasks ?? 0} • در انتظار تأیید ${q?.awaiting ?? 0} • خام ${q?.raw_docs ?? 0} • آمادهٔ ارسال ${q?.ready_docs ?? 0}` +
      (orphans ? ` • ${orphans} چانک بی‌سند` : ''),
      orphans ? 'معمولاً خودش درست می‌شود؛ اگر ماند: POST /api/export/fail برای بستهٔ مربوطه' : ''));
  } catch (err) {
    checks.push(mk('queue', 'صف‌ها', WARN, String(err?.message || err).slice(0, 140)));
  }

  const fails = checks.filter((c) => c.status === FAIL);
  const warns = checks.filter((c) => c.status === WARN);
  const fixes = [...fails, ...warns].map((c) => c.fix).filter(Boolean);
  const next = Number(state?.next_upload_at || 0);

  return {
    ok: fails.length === 0,
    verdict: fails.length ? 'fail' : warns.length ? 'warn' : 'ok',
    at: now,
    needs_you: fixes.length === 0 ? 'هیچ. کرون می‌کاود، بسته می‌چیند و Actions می‌فرستد.' : '',
    auto_next: stalled
      ? `همین حالا: بستهٔ #${open?.id} باز است؛ اجرای بعدیِ Actions (کرونِ هر ۱۰ دقیقه) باید بربدش — اگر نشد fixِ بالا را ببین`
      : next > now
      ? `بسته‌بندی بعدی ≈ ${Math.round((next - now) / 60_000)} دقیقه دیگر؛ سپس Actions حداکثر ۱۰ دقیقه بعد`
      : 'همین حالا: در تیک بعدیِ کرون (≤۵ دقیقه) بسته‌بندی و سپس آپلود می‌شود',
    open_batch: open ? { id: open.id, records: open.records || 0, age_ms: now - Number(open.packed_at || open.created_at || now) } : null,
    fixes,
    counts: { total: checks.length, ok: checks.length - fails.length - warns.length, warn: warns.length, fail: fails.length },
    checks,
  };
}
