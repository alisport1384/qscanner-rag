/**
 * روتر REST — پنل، API عمومی منابع، و قرارداد تحویل داده به آپلودر HF.
 *
 * امنیت: خواندن‌ها بازند (پنل/اپ). نوشتن‌ها اگر ADMIN_TOKEN تنظیم شده باشد
 * توکن می‌خواهند؛ مسیرهای export با EXPORT_TOKEN (یا همان ADMIN_TOKEN) کار می‌کنند.
 */

import {
  DAY_MS,
  getConfig,
  getEngineStats,
  getState,
  probeEngines,
  purgeSources,
  setConfig,
  startCycle,
} from './finder.js';
import { runTick, TICK_PHASES } from './tick.js';
import { bumpMany, ensureSeedTargets, listTargets, loadCounters, resetCounters, upsertTarget } from './db.js';
import { DEFAULT_TARGETS, normalizeTarget, seedTargets } from './targets.js';
import {
  ackBatch,
  batchPayload,
  dueUpload,
  EXPORT_LAYERS,
  failBatch,
  listBatches,
  markUploaded,
  packBatch,
  uploadCadence,
} from './export.js';
import { evaluateGuards, getUsage, refreshUsage } from './usage.js';
import { preflight } from './preflight.js';
import {
  SESSION_DAYS,
  clearCookie,
  clearFailedLogins,
  clearPanelPassword,
  getPasswordRecord,
  recordHint,
  COOKIE,
  gateStatus,
  issueSession,
  isAuthorizedRequest,
  loginThrottle,
  noteFailedLogin,
  setPanelPassword,
  sessionCookie,
  verifyPasswordRecord,
} from './access.js';
import { CATEGORIES, CATEGORY_LABELS } from './clean.js';
import { SCHEMA_VERSION } from './rag.js';

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, X-Scanner-Token, Authorization',
};

function json(data, status = 200, extra = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...CORS, ...extra },
  });
}

function ndjson(text) {
  return new Response(text, {
    headers: { 'Content-Type': 'application/x-ndjson; charset=utf-8', 'Cache-Control': 'no-store', ...CORS },
  });
}

async function readBody(request) {
  try {
    return await request.json();
  } catch {
    return {};
  }
}

function authorized(request, env, secretName = 'ADMIN_TOKEN') {
  const expected = env?.[secretName];
  if (!expected) return true; // تنظیم‌نشده = پنل باز (همان رویکرد نسخهٔ ۲)
  const given =
    request.headers.get('x-scanner-token') ||
    request.headers.get('authorization')?.replace(/^Bearer\s+/i, '') ||
    new URL(request.url).searchParams.get('token') ||
    '';
  return given === expected;
}

/** فقط اعداد/رشته‌های کوتاه از query — هیچ ورودی کاربر مستقیم در SQL قرار نمی‌گیرد. */
function safeLimit(raw, def, max = 500) {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.min(max, Math.round(n)) : def;
}

export async function handleApi(request, env, ctx) {
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });

  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, '') || '/';
  const method = request.method;
  const now = Date.now();

  /* ─────────────── سلامت و وضعیت ─────────────── */

  if (path === '/api/health' && method === 'GET') {
    return json({ ok: true, mode: 'scan→clean→rag→hf', version: '3.0.0', schema: SCHEMA_VERSION });
  }

  if (path === '/api/status' && method === 'GET') {
    const [cfg, state, usage, counters, targets, engines, queue] = await Promise.all([
      getConfig(env),
      getState(env),
      getUsage(env, { now }),
      loadCounters(env),
      listTargets(env),
      getEngineStats(env),
      loadQueueCounts(env, now),
    ]);
    const due = await dueUpload(env, { now });
    const guards = usage.guards || evaluateGuards(usage, env);
    return json({
      ok: true,
      now,
      schema: SCHEMA_VERSION,
      config: cfg,
      state,
      counters,
      queue,
      targets: targets.map((t) => ({ ...t, enabled: Boolean(t.enabled) })),
      engines: Object.values(engines).map((e) => ({
        ...e,
        cooldown_remaining_sec: e.cooldown_until > now ? Math.ceil((e.cooldown_until - now) / 1000) : 0,
      })),
      usage,
      guards,
      upload: due,
      cadence: await uploadCadence(env),
      categories: CATEGORIES.map((c) => ({ key: c, label: CATEGORY_LABELS[c] })),
    });
  }

  /* ─────────────── API عمومی منابع (برای اپ/اسکریپت) ─────────────── */

  if (path === '/api/sources' && method === 'GET') {
    const part = url.searchParams.get('part');
    const target = (url.searchParams.get('target') || '').trim().slice(0, 40);
    const wantState = url.searchParams.get('state') || 'ok';
    // «state=all» برای پنل لازم است: دیدن منبعِ در انتظار تأیید، نه فقط تأییدشده‌ها
    const stateFilter = ['new', 'ok', 'rejected', 'unreachable'].includes(wantState) ? wantState : null;
    const limit = safeLimit(url.searchParams.get('limit'), 1000, 1500);
    const where = stateFilter ? ['state = ?1'] : ['1=1'];
    const binds = stateFilter ? [stateFilter] : [];
    if (['0', '1', '2'].includes(part)) {
      binds.push(Number(part));
      where.push(`part = ?${binds.length}`);
    }
    if (target) {
      binds.push(target);
      where.push(`instr(matched_target, ?${binds.length}) > 0`);
    }
    const st = await getState(env);
    const rows =
      (
        await env.DB.prepare(
          `SELECT key, url, kind, part, readable, host, handle, name, title, site_name, city,
                  has_table, matched_target, origin, discovered_from, provider, note, state,
                  docs_total, docs_ready, harvest_tries, harvest_failures, last_harvest_at, next_harvest_at, harvest_interval_ms,
                  verified_at
           FROM sources WHERE ${where.join(' AND ')}
           ORDER BY part ASC, verified_at DESC LIMIT ?${binds.length + 1}`
        )
          .bind(...binds, limit)
          .all()
      ).results || [];

    const sources = rows.map((r) => ({
      key: r.key,
      url: r.url,
      kind: r.kind,
      part: Number(r.part),
      readable: Boolean(r.readable),
      host: r.host || '',
      handle: r.handle || '',
      name: r.name || r.site_name || r.title || r.host || r.handle || '',
      title: r.title || '',
      city: r.city || 'نامشخص',
      has_table: Boolean(r.has_table),
      targets: String(r.matched_target || '').split(',').filter(Boolean),
      origin: r.origin || '',
      discovered_from: r.discovered_from || '',
      provider: r.provider || '',
      note: r.note || '',
      state: r.state || '',
      docs_ready: Number(r.docs_ready || 0),
      harvest_tries: Number(r.harvest_tries || 0),
      harvest_failures: Number(r.harvest_failures || 0),
      next_harvest_at: Number(r.next_harvest_at || 0) || null,
      harvest_interval_ms: Number(r.harvest_interval_ms || 0) || null,
      docs_total: Number(r.docs_total || 0),
      last_harvest: r.last_harvest_at ? new Date(Number(r.last_harvest_at)).toISOString() : null,
      verified_at: r.verified_at ? new Date(Number(r.verified_at)).toISOString() : null,
    }));

    return json({
      format: 'qscanner-sources-v1',
      schema: SCHEMA_VERSION,
      generated_at: new Date(now).toISOString(),
      epoch: st.epoch ?? 1,
      counts: {
        total: sources.length,
        readable: sources.filter((s) => s.readable).length,
        sites: sources.filter((s) => s.part === 0).length,
        social: sources.filter((s) => s.part === 1).length,
        domestic: sources.filter((s) => s.part === 2).length,
      },
      sources,
    });
  }

  /* ─────────────── کنترل چرخه ─────────────── */

  if (path === '/api/scan/trigger' && method === 'POST') {
    if (!authorized(request, env)) return json({ ok: false, error: 'توکن لازم است' }, 401);
    const body = await readBody(request);
    const onlyPhase = TICK_PHASES.includes(body.phase) ? body.phase : null;
    const tick = await runTick(env, { now, forceTrigger: body.force !== false, onlyPhase });
    return json({ ok: true, tick });
  }

  if (path === '/api/cycle/start' && method === 'POST') {
    if (!authorized(request, env)) return json({ ok: false, error: 'توکن لازم است' }, 401);
    const started = await startCycle(env, { now, force: true });
    return json({ ok: true, ...started });
  }

  if (path === '/api/config' && method === 'GET') return json({ ok: true, config: await getConfig(env) });

  if (path === '/api/config' && method === 'POST') {
    if (!authorized(request, env)) return json({ ok: false, error: 'توکن لازم است' }, 401);
    const body = await readBody(request);
    const config = await setConfig(env, body, now);
    return json({ ok: true, config, state: await getState(env) });
  }

  /* ─────────────── ورود پنل (کوکی) و رمز روی KV ─────────────── */

  if (path === '/api/login' && method === 'POST') {
    const body = await readBody(request);
    const gate = await gateStatus(env);
    if (!gate.enabled) return json({ ok: false, error: 'قفلِ پنل خاموش است؛ چیزی برای ورود نیست' }, 400);
    const th = await loginThrottle(env, request);
    if (th.blocked) {
      return json(
        { ok: false, blocked: true, error: 'چند بار اشتباه زدید؛ کمی صبر کنید', attempts: th.attempts, limit: th.limit, retry_after_s: th.retry_after_s },
        429,
        { 'retry-after': String(th.retry_after_s) }
      );
    }
    let record = null;
    try {
      record = await getPasswordRecord(env);
    } catch (err) {
      return json({ ok: false, error: `خواندنِ رکوردِ رمز ناموفق: ${String(err?.message || err)}` }, 500);
    }
    if (!record) {
      // رقابتِ واقعیِ KV: کلید را همین حالا نوشته‌ایم و هنوز در همهٔ POPها دیده نمی‌شود.
      // این را «رمزِ غلط» جا نزنیم (نه شمارشِ تلاش، نه پیامِ گمراه‌کننده).
      return json(
        { ok: false, error: 'رکوردِ رمز هنوز از این منطقه دیده نشد؛ چند ثانیه دیگر دوباره امتحان کنید', retry_after_s: 10 },
        409,
        { 'retry-after': '10' }
      );
    }
    let good = false;
    try {
      good = await verifyPasswordRecord(record, String(body.password ?? ''));
    } catch (err) {
      // خطای KDF = اختلالِ زیرساخت، نه تلاشِ ناموفق: نه می‌شماریمش، نه «رمز غلط» می‌گوییم
      console.error('[qs-login] KDF error:', err?.message || err);
      return json({ ok: false, error: `رمزگشایی ممکن نشد (${String(err?.message || err).slice(0, 120)})` }, 500);
    }
    // ⚠ تشخیصِ موقت (بعد از ریشه‌یابی پاک می‌شود)
    if (!good) {
      const n = await noteFailedLogin(env, request);
      return json(
        {
          ok: false,
          error: 'رمز درست نیست',
          attempts: n.attempts,
          attempts_left: Math.max(0, n.limit - n.attempts),
          retry_after_s: n.retry_after_s,
        },
        401,
        { 'retry-after': String(n.retry_after_s) }
      );
    }
    await clearFailedLogins(env, request);
    const token = await issueSession(env);
    return json({ ok: true, session_days: SESSION_DAYS }, 200, { 'set-cookie': sessionCookie(token) });
  }

  if (path === '/api/logout' && method === 'POST') {
    return json({ ok: true }, 200, { 'set-cookie': clearCookie() });
  }

  // تنظیم/دیدنِ قفل — فقط با توکن admin (نه با کوکی، تا کسی از داخل پنل نتواند قفل را خاموش کند)
  if (path === '/api/access' && method === 'GET') {
    if (!authorized(request, env)) return json({ ok: false, error: 'توکن admin لازم است' }, 401);
    const gate = await gateStatus(env);
    const record = await getPasswordRecord(env);
    return json({
      ok: true,
      ...gate,
      record: recordHint(record),
      session_days: SESSION_DAYS,
      cookie: COOKIE,
      note: 'قفل فقط ورودِ پنل است؛ /api/* مثل قبل با توکن کار می‌کند',
    });
  }

  if (path === '/api/access' && method === 'POST') {
    if (!authorized(request, env)) return json({ ok: false, error: 'توکن admin لازم است' }, 401);
    const body = await readBody(request);
    const pw = String(body.password ?? '');
    if (!pw) return json({ ok: false, error: 'password لازم است (یا DELETE برای خاموش‌کردن)' }, 400);
    try {
      const res = await setPanelPassword(env, pw, now);
      return json({ ok: true, ...res, note: 'فقط خروجی PBKDF2 ذخیره شد؛ خودِ رمز هیچ‌جا نوشته نمی‌شود' });
    } catch (err) {
      return json({ ok: false, error: String(err?.message || err) }, 400);
    }
  }

  if (path === '/api/access' && method === 'DELETE') {
    if (!authorized(request, env)) return json({ ok: false, error: 'توکن admin لازم است' }, 401);
    return json({ ok: true, ...(await clearPanelPassword(env)) });
  }

  /* ─────────────── خودآزمایی ─────────────── */

  if ((path === '/api/export/preflight' || path === '/api/preflight') && method === 'GET') {
    // یا توکن (export/admin) یا نشستِ معتبرِ پنل — تا دکمهٔ «خودآزمایی» با همان
    // رمزی که وارد پنل شده‌اید کار کند، ولی نتواند چیزی بنویسد.
    const byToken = exportAuthorized(request, env);
    const bySession = await isAuthorizedRequest(request, env).catch(() => false);
    if (!byToken && !bySession) return json({ ok: false, error: 'توکن یا نشستِ پنل لازم است' }, 401);
    return json(await preflight(env, { now }));
  }

  /* ─────────────── هدف‌ها ─────────────── */

  if (path === '/api/targets' && method === 'GET') {
    const rows = await listTargets(env);
    return json({ ok: true, targets: rows, defaults: DEFAULT_TARGETS.map((t) => normalizeTarget(t)) });
  }

  if (path === '/api/targets' && method === 'POST') {
    if (!authorized(request, env)) return json({ ok: false, error: 'توکن لازم است' }, 401);
    const body = await readBody(request);
    const t = normalizeTarget(body);
    if (!t.key || (!t.keywords.length && !t.synonyms.length)) {
      return json({ ok: false, error: 'کلید و دست‌کم یک کلیدواژه لازم است' }, 400);
    }
    await upsertTarget(env, { ...t, created_at: now, updated_at: now }, now);
    if (body.start_cycle !== false) await startCycle(env, { now, force: false }).catch(() => {});
    return json({ ok: true, target: t }, 201);
  }

  if (path === '/api/targets' && method === 'DELETE') {
    if (!authorized(request, env)) return json({ ok: false, error: 'توکن لازم است' }, 401);
    const key = (url.searchParams.get('key') || '').trim().slice(0, 40);
    if (!key) return json({ ok: false, error: 'پارامتر key لازم است' }, 400);
    await env.DB.prepare('DELETE FROM targets WHERE key = ?1').bind(key).run();
    await env.DB.prepare(`DELETE FROM search_tasks WHERE target_key = ?1 AND status = 'pending'`).bind(key).run();
    return json({ ok: true, removed: key });
  }

  if (path === '/api/targets/seed' && method === 'POST') {
    if (!authorized(request, env)) return json({ ok: false, error: 'توکن لازم است' }, 401);
    const body = await readBody(request);
    const res = await ensureSeedTargets(env, { now, force: Boolean(body.force), seedTargets, normalizeTarget });
    return json({ ok: true, ...res });
  }

  /* ─────────────── ردیف‌های داده و چانک‌ها ─────────────── */

  if (path === '/api/docs' && method === 'GET') {
    const status = ['raw', 'ready', 'duplicate', 'rejected'].includes(url.searchParams.get('status') || '')
      ? url.searchParams.get('status')
      : null;
    const limit = safeLimit(url.searchParams.get('limit'), 40, 200);
    const where = status ? 'status = ?1' : '1=1';
    const rows =
      (
        await env.DB.prepare(
          `SELECT id, doc_key, source_key, url, host, target, category, subcategory, title, lang,
                  text_len, quality, status, reject_reason, published_hint, chunk_count, fetched_at, batch_id,
                  raw_len, content_hash, sig
           FROM docs WHERE ${status ? where : '1=1'} ORDER BY id DESC LIMIT ?${status ? 2 : 1}`
        )
          .bind(...(status ? [status, limit] : [limit]))
          .all()
      ).results || [];
    return json({ ok: true, docs: rows.map((r) => ({ ...r, fetched_at: r.fetched_at ? new Date(Number(r.fetched_at)).toISOString() : null })) });
  }

  if (path === '/api/labels' && method === 'POST') {
    if (!authorized(request, env)) return json({ ok: false, error: 'توکن لازم است' }, 401);
    const body = await readBody(request);
    const docId = Number(body.doc_id);
    if (!Number.isInteger(docId) || docId <= 0) return json({ ok: false, error: 'doc_id نامعتبر' }, 400);
    const category = CATEGORIES.includes(body.category) ? body.category : 'other';
    const verdict = ['keep', 'drop'].includes(body.verdict) ? body.verdict : 'keep';
    // ویرایش جزئی برچسب نباید ردپای انسانی قبلی را پاک کند: اگر فیلدی نیامده،
    // مقدار محفوظ را نگه می‌داریم (برچسب سابقهٔ ممیزی است، نه فرم بی‌حافظه).
    const prev =
      (await env.DB.prepare(`SELECT target, category, subcategory, verdict, answer, note, reviewer FROM labels WHERE doc_id = ?1`).bind(docId).first()) || {};
    const keepOr = (incoming, previous, max) => (incoming == null || String(incoming) === '' ? String(previous ?? '') : String(incoming)).slice(0, max);
    await env.DB.prepare(
      `INSERT INTO labels (doc_id, target, category, subcategory, verdict, answer, note, reviewer, updated_at)
       VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9)
       ON CONFLICT(doc_id) DO UPDATE SET target = excluded.target, category = excluded.category,
         subcategory = excluded.subcategory, verdict = excluded.verdict, answer = excluded.answer,
         note = excluded.note, reviewer = excluded.reviewer, updated_at = excluded.updated_at`
    )
      .bind(
        docId,
        keepOr(body.target, prev.target, 40),
        category,
        keepOr(body.subcategory, prev.subcategory, 30),
        verdict,
        keepOr(body.answer, prev.answer, 4000),
        keepOr(body.note, prev.note, 300),
        keepOr(body.reviewer, prev.reviewer, 40) || 'owner',
        now
      )
      .run();
    // برچسب انسانی می‌تواند ردیف ردشده را به دیتاست برگرداند.
    // اگر ردیف در بستهٔ *باز* است همان‌جا می‌ماند (مکافات‌پذیر)، وگرنه به ابتدای
    // صف ارسال برمی‌گردد؛ در غیر این صورت «تأیید انسانی» هرگز به HF نمی‌رسید.
    let queued = false;
    if (verdict === 'keep' && body.restore !== false) {
      const row = await env.DB.prepare(`SELECT id, batch_id, status FROM docs WHERE id = ?1`).bind(docId).first();
      const lock = Number(row?.batch_id || 0);
      let inOpenBatch = false;
      if (lock > 0) {
        const b = await env.DB.prepare(`SELECT status FROM export_batches WHERE id = ?1`).bind(lock).first();
        inOpenBatch = String(b?.status || '') === 'open';
      }
      // توجه: docs.category عمداً بازنویسی نمی‌شود — دستهٔ ماشین «مشاهده» است و
      // برچسب انسان «تفسیر»؛ لایهٔ export هر دو را کنار هم می‌گذارد (category_auto).
      // اگر اینجا بازنویسی کنیم، afterwards هیچ‌وقت نمی‌توان دید ماشین و انسان چقدر اختلاف داشته‌اند.
      await env.DB.prepare(
        inOpenBatch
          ? `UPDATE docs SET status = 'ready', reject_reason = '' WHERE id = ?1`
          : `UPDATE docs SET status = 'ready', reject_reason = '', batch_id = 0 WHERE id = ?1`
      )
        .bind(docId)
        .run();
      if (!inOpenBatch) {
        queued = true;
        // شمارنده فقط برای رویدادِ « تازه ready شد» بالا می‌رود، نه هر ویرایش برچسب
        if (String(row?.status || '') !== 'ready') await bumpMany(env, { docs_ready: 1 }, now).catch(() => {});
      }
    }
    return json({ ok: true, doc_id: docId, category, verdict, queued_for_export: queued });
  }

  /* ─────────────── تحویل دیتاست به آپلودر ─────────────── */

  if (path === '/api/export/status' && method === 'GET') {
    return json({
      ok: true,
      schema: SCHEMA_VERSION,
      layers: EXPORT_LAYERS,
      cadence: await uploadCadence(env),
      due: await dueUpload(env, { now }),
      batches: await listBatches(env, { limit: 10 }),
      counters: await loadCounters(env),
    });
  }

  if (path === '/api/export/pack' && method === 'POST') {
    if (!exportAuthorized(request, env)) return json({ ok: false, error: 'توکن export لازم است' }, 401);
    const packed = await packBatch(env, { now, maxRows: safeLimit((await readBody(request)).max_rows, 500, 2000) });
    return json({ ok: true, ...packed });
  }

  if (path === '/api/export/payload' && method === 'GET') {
    if (!exportAuthorized(request, env)) return json({ ok: false, error: 'توکن export لازم است' }, 401);
    const batchId = Number(url.searchParams.get('batch') || 0);
    if (!batchId) return json({ ok: false, error: 'پارامتر batch لازم است' }, 400);
    const res = await batchPayload(env, batchId, {
      offset: Number(url.searchParams.get('offset') || 0),
      limit: safeLimit(url.searchParams.get('limit'), 300, 1000),
      includeTrain: url.searchParams.get('train') !== '0',
      now,
    });
    if (res.error) return json({ ok: false, error: res.error }, res.status || 404);
    const body = [...res.lines.map((l) => JSON.stringify(l)), JSON.stringify(res.manifest)].join('\n') + '\n';
    return ndjson(body);
  }

  if (path === '/api/export/uploaded' && method === 'POST') {
    if (!exportAuthorized(request, env)) return json({ ok: false, error: 'توکن export لازم است' }, 401);
    const body = await readBody(request);
    const res = await markUploaded(env, Number(body.batch_id) || 0, {
      records: Number(body.records) || 0,
      bytes: Number(body.bytes) || 0,
      sha256: String(body.sha256 || '').slice(0, 80),
      note: String(body.note || '').slice(0, 200),
      now,
    });
    return json(res);
  }

  if (path === '/api/export/ack' && method === 'POST') {
    if (!exportAuthorized(request, env)) return json({ ok: false, error: 'توکن export لازم است' }, 401);
    const body = await readBody(request);
    const res = await ackBatch(env, Number(body.batch_id) || 0, { now, purge: body.purge !== false });
    const usage = await refreshUsage(env, { now, force: true }).catch(() => null);
    return json({ ...res, counters: await loadCounters(env), usage: usage ? { d1_mb: usage.d1_mb, pending_docs: usage.pending_docs } : null });
  }

  if (path === '/api/export/fail' && method === 'POST') {
    if (!exportAuthorized(request, env)) return json({ ok: false, error: 'توکن export لازم است' }, 401);
    const body = await readBody(request);
    return json(await failBatch(env, Number(body.batch_id) || 0, { note: String(body.note || 'آپلود ناموفق').slice(0, 200), now }));
  }

  /* ─────────────── مصرف، موتورها، پاک‌سازی ─────────────── */

  if (path === '/api/usage' && method === 'GET') return json({ ok: true, usage: await getUsage(env, { now }) });
  if (path === '/api/usage/refresh' && method === 'POST') {
    const usage = await refreshUsage(env, { now, force: true });
    return json({ ok: true, usage, guards: usage.guards });
  }

  if (path === '/api/engines/probe' && method === 'GET') {
    const res = await probeEngines(env, {
      now,
      query: (url.searchParams.get('query') || 'قیمت میلگرد امروز').slice(0, 80),
      only: (url.searchParams.get('only') || '').slice(0, 200) || null,
    });
    return json({ ok: true, ...res });
  }

  if (path === '/api/sources/purge' && method === 'POST') {
    if (!authorized(request, env)) return json({ ok: false, error: 'توکن لازم است' }, 401);
    const body = await readBody(request);
    const res = await purgeSources(env, { mode: body.mode === 'all' ? 'all' : 'older', months: body.months, now });
    return json(res);
  }

  if (path === '/api/counters/reset' && method === 'POST') {
    if (!authorized(request, env)) return json({ ok: false, error: 'توکن لازم است' }, 401);
    const body = await readBody(request);
    if (body.confirm !== 'RESET') return json({ ok: false, error: 'برای پاک‌کردن شمارنده‌ها confirm="RESET" بفرستید' }, 400);
    await resetCounters(env, now);
    return json({ ok: true, counters: await loadCounters(env) });
  }

  if (path === '/api/reset' && method === 'POST') {
    if (!authorized(request, env)) return json({ ok: false, error: 'توکن لازم است' }, 401);
    const body = await readBody(request);
    if (body.confirm !== 'NUKE') return json({ ok: false, error: 'برای پاک‌سازی کامل confirm="NUKE" لازم است' }, 400);
    const cur = await getState(env);
    const epoch = (cur.epoch || 1) + 1;
    await env.DB.batch([
      env.DB.prepare('DELETE FROM chunks'),
      env.DB.prepare('DELETE FROM docs'),
      env.DB.prepare('DELETE FROM labels'),
      env.DB.prepare('DELETE FROM export_batches'),
      env.DB.prepare('DELETE FROM search_tasks'),
      env.DB.prepare(body.keep_sources ? 'DELETE FROM sources WHERE state != \'ok\'' : 'DELETE FROM sources'),
      ...(body.keep_counters ? [] : [env.DB.prepare('DELETE FROM counters')]),
    ]);
    const cfg = await getConfig(env);
    await env.DB.prepare(`INSERT INTO meta (key, value, updated_at) VALUES ('scanner_state', ?1, ?2)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`)
      .bind(
        JSON.stringify({
          ...defaultStateFor(now, cfg.refresh_hours),
          epoch,
          last_tick_summary: 'پایگاه داده بازنشانی شد (شمارنده‌ها ' + (body.keep_counters ? 'حفظ' : 'پاک') + ')',
        }),
        now
      )
      .run();
    return json({ ok: true, epoch, sources_kept: Boolean(body.keep_sources), counters_kept: Boolean(body.keep_counters) });
  }

  if (path === '/api/tail' && method === 'GET') {
    const rows =
      (
        await env.DB.prepare(
          `SELECT id, doc_key, status, category, quality, text_len, reject_reason, fetched_at
           FROM docs ORDER BY id DESC LIMIT 40`
        ).all()
      ).results || [];
    return json({ ok: true, docs: rows });
  }

  return json({ ok: false, error: 'Not Found' }, 404);
}

function exportAuthorized(request, env) {
  if (!env?.EXPORT_TOKEN && !env?.ADMIN_TOKEN) return true;
  return authorized(request, env, 'EXPORT_TOKEN') || authorized(request, env, 'ADMIN_TOKEN');
}

async function loadQueueCounts(env, now) {
  const [pendingTasks, newSources, dueHarvest, rawDocs, readyDocs, readyChunks, openBatch] = await Promise.all([
    env.DB.prepare(`SELECT COUNT(*) AS c FROM search_tasks WHERE status = 'pending'`).first(),
    env.DB.prepare(`SELECT COUNT(*) AS c FROM sources WHERE state = 'new'`).first(),
    env.DB.prepare(`SELECT COUNT(*) AS c FROM sources WHERE state = 'ok' AND readable = 1 AND next_harvest_at <= ?1`).bind(now).first(),
    env.DB.prepare(`SELECT COUNT(*) AS c FROM docs WHERE status = 'raw'`).first(),
    env.DB.prepare(`SELECT COUNT(*) AS c FROM docs WHERE status = 'ready' AND batch_id = 0`).first(),
    env.DB.prepare(`SELECT COUNT(*) AS c FROM chunks WHERE batch_id = 0`).first(),
    env.DB.prepare(`SELECT id, records, bytes FROM export_batches WHERE status IN ('open','uploaded') ORDER BY id DESC LIMIT 1`).first(),
  ]);
  return {
    pending_tasks: Number(pendingTasks?.c || 0),
    sources_awaiting_verify: Number(newSources?.c || 0),
    sources_due_harvest: Number(dueHarvest?.c || 0),
    docs_raw: Number(rawDocs?.c || 0),
    docs_ready_unexported: Number(readyDocs?.c || 0),
    chunks_ready_unexported: Number(readyChunks?.c || 0),
    open_batch: openBatch || null,
  };
}

function defaultStateFor(now, hours) {
  return {
    round: 0,
    cycle_id: 0,
    active: false,
    phase: 'idle',
    last_cycle_started_at: 0,
    last_cycle_finished_at: 0,
    next_scan_at: now + (hours || 24) * 3600_000,
    next_upload_at: 0, // ببین src/finder.js — صفر یعنی «بلافاصله آمادهٔ اولین بسته»
    last_upload_at: 0,
    last_tick_at: now,
    last_tick_summary: 'بازنشانی شد',
    searches_total: 0,
    pages_verified_total: 0,
    cycle_searches: 0,
    cycle_verifications: 0,
    engine_cursor: 0,
    directory_cursor: 0,
    epoch: 1,
    last_error: '',
  };
}

export { DAY_MS };
