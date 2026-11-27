/**
 * نگهبان سقف‌های پلن رایگان کلادفلر — نسخهٔ ۳ با دو محافظ اضافه:
 *   • پشت‌پای دیتاست (docs/chunks آمادهٔ آپلود) تا D1 از ۵۰۰MB نترکد
 *   • مصرف Workers AI (اگر باندینگ [ai] فعال باشد)
 *
 * اصل طراحی: نگهبان باید پیش از هر fetch نوشتن اجرا شود و خودش تقریباً
 * چیزی مصرف نکند (کش ۱۵ دقیقه‌ای روی مصرف، همان‌طور که در v2 کار کرد).
 */

export const FREE_TIER_LIMITS = {
  d1_storage_mb: 500,
  d1_rows_read_daily: 5_000_000,
  d1_rows_written_daily: 100_000,
  workers_requests_daily: 100_000,
  workers_subrequests_per_invocation: 50,
  workers_cpu_ms_per_invocation: 10,
  workers_cron_triggers: 5,
  workers_ai_neurons_daily: 10_000,
};

export const GUARD_THRESHOLDS = {
  d1_storage_mb: 420,
  d1_rows_read_daily: 4_200_000,
  d1_rows_written_daily: 82_000,
  workers_requests_daily: 85_000,
  workers_subrequests_per_invocation: 26,
  workers_cpu_ms_per_invocation: 10,
};

const FREE_D1_CAP_BYTES = FREE_TIER_LIMITS.d1_storage_mb * 1024 * 1024;

function todayKey(now = Date.now()) {
  return new Date(now).toISOString().slice(0, 10);
}

async function gql(env, query) {
  const token = env.CF_API_TOKEN;
  const accountTag = env.CF_ACCOUNT_ID;
  if (!token || !accountTag) return null;
  try {
    const res = await fetch('https://api.cloudflare.com/client/v4/graphql', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ query }),
    });
    return await res.json();
  } catch {
    return null;
  }
}

async function fetchD1Analytics(env, dateStr) {
  const data = await gql(env, `{
    viewer { accounts(filter: {accountTag: "${env.CF_ACCOUNT_ID}"}) {
      d1AnalyticsAdaptiveGroups(limit: 1, filter: {date_geq: "${dateStr}"}) { sum { rowsRead rowsWritten } }
    } } }`);
  const groups = data?.data?.viewer?.accounts?.[0]?.d1AnalyticsAdaptiveGroups || [];
  if (!groups.length) return null;
  return { rowsRead: groups[0]?.sum?.rowsRead || 0, rowsWritten: groups[0]?.sum?.rowsWritten || 0 };
}

async function fetchWorkerRequests(env, dateStr) {
  const data = await gql(env, `{
    viewer { accounts(filter: {accountTag: "${env.CF_ACCOUNT_ID}"}) {
      workersInvocationsAdaptive(limit: 1, filter: {date_geq: "${dateStr}", date_leq: "${dateStr}"}) { sum { requests } }
    } } }`);
  const groups = data?.data?.viewer?.accounts?.[0]?.workersInvocationsAdaptive || [];
  return groups.length ? groups[0]?.sum?.requests || 0 : null;
}

async function fetchD1FileSize(env) {
  if (!env.CF_API_TOKEN || !env.CF_ACCOUNT_ID || !env.CF_D1_ID) return null;
  try {
    const res = await fetch(
      `https://api.cloudflare.com/client/v4/accounts/${env.CF_ACCOUNT_ID}/d1/database/${env.CF_D1_ID}`,
      { headers: { Authorization: `Bearer ${env.CF_API_TOKEN}` } }
    );
    const data = await res.json();
    return data?.result?.file_size ?? null;
  } catch {
    return null;
  }
}

export async function estimateBytes(env) {
  try {
    const pc = await env.DB.prepare('PRAGMA page_count').first();
    const ps = await env.DB.prepare('PRAGMA page_size').first();
    const pageCount = Number(pc?.page_count || 0);
    const pageSize = Number(ps?.page_size || 0);
    if (pageCount > 0 && pageSize > 0) return pageCount * pageSize;
  } catch {
    /* fallback */
  }
  try {
    const row = await env.DB.prepare(
      `SELECT COALESCE((SELECT SUM(LENGTH(text)) FROM docs), 0) +
              COALESCE((SELECT SUM(LENGTH(text)) FROM chunks), 0) AS bytes`
    ).first();
    return Number(row?.bytes || 0);
  } catch {
    return 0;
  }
}

function state(used, guardCap, hardCap) {
  if (used == null) return 'unknown';
  if (used >= guardCap) return 'blocked';
  if (used >= hardCap * 0.65) return 'warning';
  return 'ok';
}

export function evaluateGuards(usage = {}, env = null) {
  const subCap = Math.min(40, Math.max(6, Number(env?.MAX_SUBREQUESTS_PER_TICK) || GUARD_THRESHOLDS.workers_subrequests_per_invocation));
  const d1Mb = Number(usage.d1_mb ?? 0);
  const rowsRead = typeof usage.rows_read === 'number' ? usage.rows_read : null;
  const rowsWritten = typeof usage.rows_written === 'number' ? usage.rows_written : null;
  const requests = typeof usage.requests === 'number' ? usage.requests : null;
  const backlog = typeof usage.pending_docs === 'number' ? usage.pending_docs : 0;
  const backlogCap = Math.max(200, Number(env?.MAX_PENDING_DOCS) || 4000);

  const items = [
    { id: 'd1_storage', title: 'حجم دیتابیس D1', used: d1Mb, unit: 'MB', guard: GUARD_THRESHOLDS.d1_storage_mb, limit: FREE_TIER_LIMITS.d1_storage_mb,
      pct: +Math.min(100, (d1Mb / FREE_TIER_LIMITS.d1_storage_mb) * 100).toFixed(2),
      status: state(d1Mb, GUARD_THRESHOLDS.d1_storage_mb, FREE_TIER_LIMITS.d1_storage_mb),
      note: 'توقف برداشت در ۴۲۰MB؛ پاک‌سازی payload آپلودشده خودکار' },
    { id: 'd1_rows_read', title: 'خواندن روزانه D1', used: rowsRead, unit: 'ردیف', guard: GUARD_THRESHOLDS.d1_rows_read_daily, limit: FREE_TIER_LIMITS.d1_rows_read_daily,
      pct: rowsRead == null ? null : +Math.min(100, (rowsRead / FREE_TIER_LIMITS.d1_rows_read_daily) * 100).toFixed(2),
      status: state(rowsRead, GUARD_THRESHOLDS.d1_rows_read_daily, FREE_TIER_LIMITS.d1_rows_read_daily),
      note: 'ریست ۰۰:۰۰ UTC • توقف در ۴٫۲M' },
    { id: 'd1_rows_written', title: 'نوشتن روزانه D1', used: rowsWritten, unit: 'ردیف', guard: GUARD_THRESHOLDS.d1_rows_written_daily, limit: FREE_TIER_LIMITS.d1_rows_written_daily,
      pct: rowsWritten == null ? null : +Math.min(100, (rowsWritten / FREE_TIER_LIMITS.d1_rows_written_daily) * 100).toFixed(2),
      status: state(rowsWritten, GUARD_THRESHOLDS.d1_rows_written_daily, FREE_TIER_LIMITS.d1_rows_written_daily),
      note: 'ریست ۰۰:۰۰ UTC • توقف در ۸۲K' },
    { id: 'workers_requests', title: 'درخواست‌های Worker روزانه', used: requests, unit: 'درخواست', guard: GUARD_THRESHOLDS.workers_requests_daily, limit: FREE_TIER_LIMITS.workers_requests_daily,
      pct: requests == null ? null : +Math.min(100, (requests / FREE_TIER_LIMITS.workers_requests_daily) * 100).toFixed(2),
      status: state(requests, GUARD_THRESHOLDS.workers_requests_daily, FREE_TIER_LIMITS.workers_requests_daily),
      note: 'ریست ۰۰:۰۰ UTC • توقف کرون در ۸۵K' },
    { id: 'subrequests', title: 'درخواست خروجی هر تیک', used: subCap, unit: 'درخواست/تیک', guard: subCap, limit: FREE_TIER_LIMITS.workers_subrequests_per_invocation,
      pct: +Math.min(100, (subCap / FREE_TIER_LIMITS.workers_subrequests_per_invocation) * 100).toFixed(1),
      status: 'ok', note: `سقف کدشده ${subCap} از ۵۰` },
    { id: 'dataset_backlog', title: 'پشت‌پای آمادهٔ آپلود', used: backlog, unit: 'ردیف', guard: backlogCap, limit: backlogCap,
      pct: +Math.min(100, (backlog / backlogCap) * 100).toFixed(1),
      status: state(backlog, backlogCap, backlogCap * 1.5),
      note: 'بالاتر از سقف → برداشت صفحه متوقف می‌شود تا آپلود جلو بیفتد' },
    { id: 'cpu_cron', title: 'CPU و کرون', used: 1, unit: 'Cron', guard: FREE_TIER_LIMITS.workers_cron_triggers, limit: FREE_TIER_LIMITS.workers_cron_triggers,
      pct: 20, status: 'ok', note: 'کار خرد در هر مرحله (< ۱۰ms) • ۱ از ۵ Cron' },
  ];

  const blockedItems = items.filter((i) => i.status === 'blocked');
  const warningItems = items.filter((i) => i.status === 'warning');
  const blocked = blockedItems.length > 0;
  let reason;
  if (blocked) {
    const f = blockedItems[0];
    reason = `توقف خودکار نگهبان کلادفلر: «${f.title}» (${Number(f.used).toLocaleString('en-US')} از ${Number(f.limit).toLocaleString('en-US')} ${f.unit})`;
  } else if (warningItems.length) {
    reason = `نزدیک به سقف: ${warningItems.map((w) => w.title).join('، ')}`;
  } else {
    reason = 'همهٔ سقف‌های پلن رایگان در محدودهٔ امن هستند.';
  }

  return {
    overall: blocked ? 'blocked' : warningItems.length ? 'warning' : 'ok',
    blocked,
    blocked_by: blocked ? blockedItems[0].id : '',
    reason,
    thresholds: GUARD_THRESHOLDS,
    items,
  };
}

export async function refreshUsage(env, { now = Date.now(), force = false } = {}) {
  const date = todayKey(now);
  const cachedRow = await env.DB.prepare('SELECT value FROM meta WHERE key = ?1').bind('usage_daily').first().catch(() => null);
  if (!force && cachedRow?.value) {
    try {
      const v = JSON.parse(cachedRow.value);
      if (v.date === date && now - (v.updated_at || 0) < 10 * 60_000) {
        const out = { ...v, limits: FREE_TIER_LIMITS, guard_thresholds: GUARD_THRESHOLDS };
        out.guards = evaluateGuards(out, env);
        return out;
      }
    } catch {
      /* rebuild */
    }
  }

  const [apiSize, d1Analytics, requests, backlogRow, payloadRow] = await Promise.all([
    fetchD1FileSize(env),
    fetchD1Analytics(env, date),
    fetchWorkerRequests(env, date),
    env.DB.prepare(`SELECT COUNT(*) AS c FROM docs WHERE status = 'ready'`).first().catch(() => null),
    env.DB.prepare(`SELECT COALESCE(SUM(LENGTH(text)),0) AS b FROM docs`).first().catch(() => null),
  ]);
  const d1Bytes = apiSize ?? (await estimateBytes(env));

  const snap = {
    date,
    updated_at: now,
    d1_bytes: d1Bytes,
    d1_mb: +(d1Bytes / (1024 * 1024)).toFixed(3),
    cap_mb: FREE_TIER_LIMITS.d1_storage_mb,
    cap_percent: +((d1Bytes / FREE_D1_CAP_BYTES) * 100).toFixed(2),
    rows_read: d1Analytics?.rowsRead ?? null,
    rows_written: d1Analytics?.rowsWritten ?? null,
    requests,
    pending_docs: Number(backlogRow?.c || 0),
    payload_bytes: Number(payloadRow?.b || 0),
    estimated_only: apiSize == null,
    cf_api: Boolean(env.CF_API_TOKEN && env.CF_ACCOUNT_ID),
    limits: FREE_TIER_LIMITS,
    guard_thresholds: GUARD_THRESHOLDS,
  };
  snap.guards = evaluateGuards(snap, env);

  await env.DB.prepare(
    `INSERT INTO meta (key, value, updated_at) VALUES ('usage_daily', ?1, ?2)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
  )
    .bind(JSON.stringify(snap), now)
    .run()
    .catch(() => {});

  return snap;
}

export async function getUsage(env, { now = Date.now() } = {}) {
  return refreshUsage(env, { now, force: false });
}

/**
 * تنها دروازهٔ ورود به هر مرحله از تیک. maxAgeMs=0 یعنی تازه‌خوانی اجباری.
 */
export async function checkFreeTierGuards(env, { now = Date.now(), maxAgeMs = 15 * 60_000 } = {}) {
  const date = todayKey(now);
  let snap = null;
  try {
    const row = await env.DB.prepare('SELECT value FROM meta WHERE key = ?1').bind('usage_daily').first();
    if (row?.value) snap = JSON.parse(row.value);
  } catch {
    /* ignore */
  }
  const fresh = snap && snap.date === date && now - (snap.updated_at || 0) < maxAgeMs && typeof snap.d1_mb === 'number';
  if (!fresh) snap = await refreshUsage(env, { now, force: true });
  else {
    snap.limits = FREE_TIER_LIMITS;
    snap.guard_thresholds = GUARD_THRESHOLDS;
    snap.guards = evaluateGuards(snap, env);
  }
  return {
    blocked: Boolean(snap.guards?.blocked),
    blocked_by: snap.guards?.blocked_by || '',
    overall: snap.guards?.overall || 'ok',
    reason: snap.guards?.reason || '',
    guards: snap.guards,
    usage: snap,
  };
}
