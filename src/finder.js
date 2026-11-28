/**
 * کشف دائمی منابع (Phase A) — «برای چه چیزی بگردم و کجا پیدایش کنم».
 *
 * تفاوت با نسخهٔ ۲:
 *   • هر پرسش به یک «هدف» (target) گره خورده است؛ منبع یافت‌شده برچسب هدف می‌گیرد.
 *   • منبع «مصرف‌شدنی» نیست: بعد از تأیید، منبعِ برداشتِ مکرر می‌شود (next_harvest_at)
 *     و تا ابد در فهرست می‌ماند؛ فقط payload آن پس از آپلود پاک می‌شود.
 *   • صف‌ها در انتهای هر چرخه دوباره پر می‌شوند (دائمی)، نه یک‌بار.
 */

import { classifyLink, isDirectoryHost } from './classify.js';
import {
  DIRECTORY_PROVIDERS,
  SEARCH_PROVIDERS,
  activeProviders,
  answersQuestion,
  cooldownMsFor,
  isChallengeOrBlocked,
  querySearchProvider,
  readSearchResults,
  saysNoResults,
  timedFetch,
} from './engines.js';
import { usesSiteOperator } from './lex.js';
import { directoryQueries, matchTarget, PARTS, targetQueries } from './targets.js';
import { judgePage } from './verifier.js';
import { refreshUsage } from './usage.js';
import {
  SOURCE_CAPS,
  bumpMany,
  ensureSeedTargets,
  getMetaJson,
  insertSources,
  listTargets,
  loadCapacitySnapshot,
  mergeSourceTarget,
  setMetaJson,
} from './db.js';
import { clampInt } from './util.js';
import { seedTargets, normalizeTarget } from './targets.js';
import { isIndustryRelevant } from './targets.js';

const DAY_MS = 24 * 3600_000;
export { DAY_MS };

export function defaultConfig(env) {
  return {
    refresh_hours: clampInt(env?.DEFAULT_REFRESH_HOURS, 1, 168, 24),
    upload_hours: clampInt(env?.DEFAULT_UPLOAD_HOURS, 1, 168, 24),
    harvest_hours: clampInt(env?.DEFAULT_HARVEST_HOURS, 1, 24 * 14, 24),
    auto_enabled: true,
    harvest_enabled: true,
    rag_enabled: true,
    export_enabled: true,
    retention_months: clampInt(env?.DEFAULT_RETENTION_MONTHS, 1, 36, 6),
    auto_prune_enabled: true,
  };
}

export async function getConfig(env) {
  return getMetaJson(env, 'scanner_config', defaultConfig(env));
}

const NUM_KEYS = ['refresh_hours', 'upload_hours', 'harvest_hours', 'retention_months'];
const BOOL_KEYS = ['auto_enabled', 'harvest_enabled', 'rag_enabled', 'export_enabled', 'auto_prune_enabled'];

export async function setConfig(env, patch = {}, now = Date.now()) {
  const cur = await getConfig(env);
  const next = { ...cur };
  for (const k of NUM_KEYS) {
    if (patch[k] != null) {
      const [lo, hi] = k === 'retention_months' ? [1, 36] : [1, 168];
      next[k] = clampInt(patch[k], lo, hi, cur[k]);
    }
  }
  for (const k of BOOL_KEYS) if (patch[k] != null) next[k] = Boolean(patch[k]);
  await setMetaJson(env, 'scanner_config', next, now);

  const state = await getState(env);
  const anchor = state.last_cycle_started_at || now;
  state.next_scan_at = anchor + next.refresh_hours * 3600_000;
  state.next_upload_at = (state.last_upload_at || now) + next.upload_hours * 3600_000;
  await setMetaJson(env, 'scanner_state', state, now);
  return next;
}

export function defaultState(now = Date.now(), refreshHours = 24) {
  return {
    round: 0,
    cycle_id: 0,
    active: false,
    phase: 'idle',
    last_cycle_started_at: 0,
    last_cycle_finished_at: 0,
    next_scan_at: now + refreshHours * 3600_000,
    // صفر = «هنوز هیچ ریتمی شروع نشده»: به‌محضِ آماده‌شدنِ ردیف، اولین بسته چیده می‌شود.
    // (قبل‌تر `now` بود که یعنی «همین حالا» — ولی چون هر بار با ساعتِ واقعی ساخته می‌شد،
    // هر محاسبهٔ زمان‌بندی به Date.now()ِ پنهان وابسته می‌شد و تست‌ها ساعتی سبز/قرمز می‌شدند.)
    next_upload_at: 0,
    last_upload_at: 0,
    last_tick_at: 0,
    last_tick_summary: 'آمادهٔ شروع اولین چرخه',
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

export async function getState(env) {
  const cfg = await getConfig(env);
  return getMetaJson(env, 'scanner_state', defaultState(Date.now(), cfg.refresh_hours));
}

export async function setState(env, state, now = Date.now()) {
  await setMetaJson(env, 'scanner_state', state, now);
}

/* ─────────────────────────── سلامت موتورها ─────────────────────────── */

export async function getEngineStats(env, providers = null) {
  const list = providers || activeProviders([...SEARCH_PROVIDERS, ...DIRECTORY_PROVIDERS]);
  const base = {};
  for (const p of list) {
    base[p.id] = {
      id: p.id, title: p.title, group: p.group || 'engine', tier: p.tier || 1,
      status: 'ready', note: 'آماده', cooldown_until: 0, empty_streak: 0,
      ok_count: 0, fail_count: 0, last_hits: 0, last_run_at: 0, sources_added: 0,
    };
  }
  const saved = await getMetaJson(env, 'engine_stats', {});
  for (const id of Object.keys(base)) if (saved[id]) base[id] = { ...base[id], ...saved[id] };
  return base;
}

async function saveEngineStats(env, stats, now) {
  // فقط وضعیت موتورهایی که امشب تغییر کرده‌اند ذخیره می‌شود (حجم meta کوچک بماند)
  await setMetaJson(env, 'engine_stats', stats, now);
}

function pickProvider(providers, stats, cursor, now, query) {
  const needsSite = usesSiteOperator(query);
  for (let i = 0; i < providers.length; i++) {
    const idx = (cursor + i) % providers.length;
    const p = providers[idx];
    if (needsSite && p.siteOperator === false) continue;
    if ((stats[p.id]?.cooldown_until || 0) <= now) return { provider: p, nextCursor: (idx + 1) % providers.length };
  }
  return null;
}

/* ─────────────────────────── چرخهٔ کشف ─────────────────────────── */

/**
 * شروع یک چرخه: پرسش‌های چرخشی هر هدف × هر part + دایرکتوری‌ها.
 * round جابه‌جا می‌شود تا ترکیب پرسش‌ها در چرخه‌های بعدی متنوع بماند.
 */
export async function startCycle(env, { now = Date.now(), force = false } = {}) {
  const cfg = await getConfig(env);
  const state = await getState(env);
  await ensureSeedTargets(env, { now, seedTargets, normalizeTarget });

  const targets = await listTargets(env, { enabledOnly: true });
  const cycleId = (state.cycle_id || 0) + 1;
  const round = (state.round || 0) + 1;
  const tasks = [];

  for (const t of targets) {
    const parts = t.parts?.length ? t.parts : PARTS.all;
    for (const part of parts) {
      for (const q of targetQueries(t, round, part)) {
        tasks.push({ kind: 'search', part, target_key: t.key, query: q });
      }
    }
    for (const q of directoryQueries(t, round)) {
      tasks.push({ kind: 'directory', part: PARTS.social, target_key: t.key, query: q });
    }
  }

  const insert = env.DB.prepare(
    `INSERT INTO search_tasks (kind, part, target_key, query, status, tries, cycle_id, created_at)
     VALUES (?1, ?2, ?3, ?4, 'pending', 0, ?5, ?6)
     ON CONFLICT(kind, query) DO UPDATE SET status = 'pending', tries = 0, cycle_id = excluded.cycle_id,
       target_key = CASE WHEN excluded.target_key != '' THEN excluded.target_key ELSE search_tasks.target_key END`
  );
  for (let i = 0; i < tasks.length; i += 40) {
    await env.DB.batch(tasks.slice(i, i + 40).map((t) => insert.bind(t.kind, t.part, t.target_key, t.query, cycleId, now)));
  }

  // منابعی که قبلاً دسترس‌ناپذیر بودند پس از یک روز دوباره شانس می‌گیرند
  await env.DB.prepare(
    `UPDATE sources SET state = 'new', verify_tries = 0, next_retry_at = 0
     WHERE state = 'unreachable' AND next_retry_at <= ?1`
  )
    .bind(now)
    .run();

  const nextState = {
    ...state,
    round,
    cycle_id: cycleId,
    active: true,
    phase: 'search',
    last_cycle_started_at: now,
    next_scan_at: now + cfg.refresh_hours * 3600_000,
    cycle_searches: 0,
    cycle_verifications: 0,
    last_tick_summary: `چرخه #${cycleId} با ${tasks.length} پرسش برای ${targets.length} هدف`,
    last_error: '',
  };
  await setState(env, nextState, now);
  return { cycleId, round, queued: tasks.length, targets: targets.length, state: nextState };
}

/* ─────────────────────────── پذیرش کاندیدا ─────────────────────────── */

export function makeAcceptor(cap, { targetIndex, now, harvestIntervalMs }) {
  return function accept(link, extra = {}) {
    if (!link) return null;
    if (cap.known.has(link.key)) return { duplicate: true, key: link.key, target: extra.target || '' };
    if (cap.perPart[link.part] >= (cap.caps?.MAX_PER_PART ?? SOURCE_CAPS.MAX_PER_PART)) return null;
    if (link.kind === 'site' && link.host) {
      const hostCap = cap.caps?.MAX_PER_HOST ?? SOURCE_CAPS.MAX_PER_HOST;
      if ((cap.perHost.get(link.host) || 0) >= hostCap) return null;
      cap.perHost.set(link.host, (cap.perHost.get(link.host) || 0) + 1);
    }
    cap.perPart[link.part]++;
    cap.known.add(link.key);
    return {
      key: link.key,
      url: link.url,
      kind: link.kind,
      part: link.part,
      host: link.host || '',
      handle: link.handle || '',
      name: extra.name || '',
      depth: extra.depth || 0,
      is_inner: extra.isInner ? 1 : 0,
      hinted: extra.hinted === false ? 0 : 1,
      origin: extra.origin || 'search',
      matched_target: extra.target || '',
      discovered_from: extra.from || '',
      provider: extra.provider || '',
      now,
      harvestIntervalMs,
    };
  };
}

/* ─────────────────────────── برش کشف (یک تیک) ─────────────────────────── */

/**
 * یک برش از کشف + راستی‌آزمایی. بودجه‌ها از بیرون می‌آیند تا tick.js
 * بتواند بین فازها subrequest تقسیم کند.
 */
export async function runDiscoverySlice(
  env,
  { now = Date.now(), fetchFn = timedFetch, maxSearches = 3, maxVerifies = 5, subrequests = { used: 0, cap: 26 }, targetRows = [] } = {}
) {
  const cfg = await getConfig(env);
  const harvestIntervalMs = (cfg.harvest_hours || 24) * 3600_000;
  let state = await getState(env);
  const engineStats = await getEngineStats(env);
  const cap = await loadCapacitySnapshot(env);
  const targets = targetRows.length ? targetRows : await listTargets(env, { enabledOnly: true });
  const targetIndex = new Map(targets.map((t) => [t.key, t]));
  const accept = makeAcceptor(cap, { targetIndex, now, harvestIntervalMs });

  const out = { searches: 0, verified: 0, confirmed: 0, rejected: 0, added: 0, subrequestsUsed: 0, notes: [] };
  const consume = (n = 1) => {
    out.subrequestsUsed += n;
    subrequests.used += n;
    return subrequests.used < subrequests.cap;
  };

  const tasks =
    (
      await env.DB.prepare(`SELECT * FROM search_tasks WHERE status = 'pending' ORDER BY id ASC LIMIT ?1`)
        .bind(maxSearches)
        .all()
    ).results || [];

  for (const task of tasks) {
    if (subrequests.used >= subrequests.cap - 3) break;
    const isDir = task.kind === 'directory';
    const providers = activeProviders(isDir ? DIRECTORY_PROVIDERS : SEARCH_PROVIDERS);
    const picked = pickProvider(providers, engineStats, isDir ? state.directory_cursor || 0 : state.engine_cursor || 0, now, task.query);
    if (!picked) {
      await env.DB.prepare(
        `UPDATE search_tasks SET tries = tries + 1, status = CASE WHEN tries + 1 >= 3 THEN 'done' ELSE 'pending' END WHERE id = ?1`
      )
        .bind(task.id)
        .run();
      continue;
    }
    const { provider, nextCursor } = picked;
    if (isDir) state.directory_cursor = nextCursor;
    else state.engine_cursor = nextCursor;

    const st = engineStats[provider.id];
    st.last_run_at = now;
    const target = targetIndex.get(task.target_key);
    out.searches++;
    out.subrequestsUsed++;
    subrequests.used++;

    if (isDir) {
      // دایرکتوری: صفحهٔ نتایج را می‌خوانیم و کانال‌های مرتبط را برمی‌داریم
      let res;
      try {
        res = await fetchFn(provider.buildUrl(task.query), { timeoutMs: provider.timeoutMs });
      } catch {
        res = null;
      }
      const body = res && res.ok ? await res.text().catch(() => '') : '';
      if (!res || !res.ok || isChallengeOrBlocked(res.status, body)) {
        st.fail_count++;
        st.status = 'cooldown';
        st.cooldown_until = now + cooldownMsFor(provider, 'blocked');
        st.note = `پاسخ نام (${res?.status || 'net'}) — استراحت`;
        await touchTask(env, task, true);
      } else {
        const page = judgePage(provider.buildUrl(task.query), body, { targetKeywords: target ? [...(target.keywords || []), ...(target.synonyms || [])] : [] });
        const batch = [];
        for (const a of page.links) {
          const link = classifyLink(a.url);
          if (!link || link.kind === 'site') continue;
          const relevant = isIndustryRelevant(a.text) || isIndustryRelevant(page.text);
          if (!relevant) continue;
          const c = accept(link, { depth: 1, origin: 'directory', target: target?.key || '', from: `${provider.title}: ${task.query}`, provider: provider.id, name: a.text });
          if (c) batch.push(c);
        }
        const inserted = await insertSources(env, batch.filter((b) => !b.duplicate), { harvestIntervalMs });
        await mergeDuplicates(env, batch);
        out.added += inserted;
        st.ok_count++;
        st.status = 'ready';
        st.last_hits = batch.length;
        st.sources_added = (st.sources_added || 0) + inserted;
        st.note = `${batch.length} کانال دیده‌شد • ${inserted} تازه`;
        await touchTask(env, task, false);
      }
      continue;
    }

    const outcome = await querySearchProvider(provider, task.query, fetchFn);
    if (outcome.status === 'blocked') {
      st.fail_count++;
      st.status = 'cooldown';
      st.cooldown_until = now + cooldownMsFor(provider, outcome.reason);
      st.note = `محدودیت ${outcome.httpStatus || ''} — استراحت خودکار`;
      await touchTask(env, task, true);
    } else if (outcome.status === 'network' || outcome.status === 'http_error') {
      st.fail_count++;
      st.status = 'cooldown';
      st.cooldown_until = now + cooldownMsFor(provider, 'network');
      st.note = `${outcome.reason} — استراحت کوتاه`;
      await touchTask(env, task, true);
    } else if (!outcome.results.length) {
      if (saysNoResults(outcome.body)) {
        st.empty_streak = 0;
        st.status = 'ready';
        st.last_hits = 0;
        st.note = 'پاسخ معتبر بدون نتیجه';
        await touchTask(env, task, false);
      } else {
        st.empty_streak = (st.empty_streak || 0) + 1;
        if (st.empty_streak >= 3) {
          st.empty_streak = 0;
          st.status = 'cooldown';
          st.cooldown_until = now + cooldownMsFor(provider, 'empty');
          st.note = '۳ پاسخ خالی پیاپی — استراحت ۴۵ دقیقه';
        }
        await touchTask(env, task, true);
      }
    } else if (!answersQuestion(task.query, outcome.results)) {
      st.fail_count++;
      st.status = 'cooldown';
      st.cooldown_until = now + cooldownMsFor(provider, 'blocked');
      st.note = 'نتیجه بی‌ربط (احتمال صفحهٔ چالش) — استراحت';
      await touchTask(env, task, true);
    } else {
      st.empty_streak = 0;
      st.ok_count++;
      st.status = 'ready';
      st.last_hits = outcome.results.length;
      const batch = [];
      for (const r of outcome.results) {
        const link = classifyLink(r.url);
        if (!link) continue;
        const haystack = `${r.text} ${link.handle || link.host}`;
        if (!isIndustryRelevant(haystack) && link.kind === 'site') continue;
        const m = matchTarget(haystack, targets);
        const targetKey = task.target_key || m?.key || '';
        const c = accept(link, {
          depth: 0,
          hinted: m || isIndustryRelevant(haystack),
          origin: 'search',
          target: targetKey,
          from: `${provider.title}: ${task.query}`,
          provider: provider.id,
        });
        if (c) batch.push(c);
      }
      const inserted = await insertSources(env, batch.filter((b) => !b.duplicate), { harvestIntervalMs });
      await mergeDuplicates(env, batch);
      out.added += inserted;
      st.sources_added = (st.sources_added || 0) + inserted;
      st.note = `${outcome.results.length} نتیجه • ${inserted} منبع تازه`;
      await touchTask(env, task, false);
    }
  }

  /* ── راستی‌آزمایی کاندیداها ── */
  const pending =
    (
      await env.DB.prepare(
        `SELECT * FROM sources WHERE state = 'new' AND next_retry_at <= ?1
         ORDER BY depth ASC, discovered_at ASC LIMIT ?2`
      )
        .bind(now, maxVerifies * 2)
        .all()
    ).results || [];

  const hostCooldowns = await getMetaJson(env, 'host_cooldowns', {});
  let verified = 0;

  for (const entry of pending) {
    if (verified >= maxVerifies || subrequests.used >= subrequests.cap) break;
    const hostKey = entry.kind === 'site' ? entry.host : entry.kind;
    if ((hostCooldowns[`c:${hostKey}`] || 0) > now) continue;

    // شبکه‌های بدون پیش‌نمایش عمومی: با سرنخ معتبر فوراً ثبت می‌شوند (قابل برداشت نیستند)
    if (!entry.readable) {
      await env.DB.prepare(
        `UPDATE sources SET state = 'ok', verified_at = ?2, updated_at = ?2, next_harvest_at = 0,
         note = 'شبکه بدون پیش‌نمایش عمومی — ثبت‌شده از سرنخ' WHERE key = ?1`
      )
        .bind(entry.key, now)
        .run();
      out.confirmed++;
      verified++;
      continue;
    }

    const targetUrl = previewUrlOf(entry);
    subrequests.used++;
    out.subrequestsUsed++;
    let res = null;
    let body = '';
    try {
      res = await fetchFn(targetUrl, { timeoutMs: Number(env?.FETCH_TIMEOUT_MS) || 9000 });
      if (res.status === 200) body = await res.text();
    } catch {
      /* network error */
    }

    const target = targetIndex.get(entry.matched_target);
    const keywords = target ? [...(target.keywords || []), ...(target.synonyms || [])] : [];

    if (!res || res.status === 404 || res.status === 410) {
      if (res && (res.status === 404 || res.status === 410)) {
        await env.DB.prepare(`UPDATE sources SET state = 'rejected', note = ?2, updated_at = ?3 WHERE key = ?1`)
          .bind(entry.key, `عدم وجود صفحه (${res.status})`, now)
          .run();
        out.rejected++;
        verified++;
        continue;
      }
      const tries = (entry.verify_tries || 0) + 1;
      const failKey = `f:${hostKey}`;
      const fails = (hostCooldowns[failKey] || 0) + 1;
      hostCooldowns[failKey] = fails;
      if (fails >= 2) {
        hostCooldowns[`c:${hostKey}`] = now + 10 * 60_000;
        hostCooldowns[failKey] = 0;
      } else {
        hostCooldowns[`c:${hostKey}`] = now + 3 * 60_000;
      }
      await env.DB.prepare(
        `UPDATE sources SET state = CASE WHEN ?2 >= 3 THEN 'unreachable' ELSE 'new' END,
         verify_tries = ?2, next_retry_at = ?3, note = 'خطای اتصال؛ تلاش مجدد', updated_at = ?4 WHERE key = ?1`
      )
        .bind(entry.key, tries, tries >= 3 ? now + DAY_MS : now + 5 * 60_000, now)
        .run();
      verified++;
      continue;
    }

    if (res.status !== 200 || isChallengeOrBlocked(res.status, body)) {
      const tries = (entry.verify_tries || 0) + 1;
      await env.DB.prepare(
        `UPDATE sources SET verify_tries = ?2, state = CASE WHEN ?2 >= 3 THEN 'unreachable' ELSE 'new' END,
         next_retry_at = ?3, note = ?4, updated_at = ?5 WHERE key = ?1`
      )
        .bind(entry.key, tries, tries >= 3 ? now + DAY_MS : now + 10 * 60_000, `پاسخ ${res.status}`, now)
        .run();
      verified++;
      continue;
    }

    delete hostCooldowns[`c:${hostKey}`];
    delete hostCooldowns[`f:${hostKey}`];

    const finalUrl = res.url || targetUrl;
    if (entry.kind === 'site' && finalUrl !== targetUrl) {
      const re = classifyLink(finalUrl);
      if (!re || isDirectoryHost(re.host)) {
        await env.DB.prepare(`UPDATE sources SET state = 'rejected', note = 'ریدایرکت به دامنهٔ نامرتبط', updated_at = ?2 WHERE key = ?1`)
          .bind(entry.key, now)
          .run();
        out.rejected++;
        verified++;
        continue;
      }
    }

    const judged = judgePage(finalUrl, body, { targetKeywords: keywords });
    const targetOk = !keywords.length || judged.targetHit;
    if (!judged.sells || !targetOk) {
      if (entry.kind !== 'site' && entry.hinted && judged.textLength < 200) {
        await env.DB.prepare(
          `UPDATE sources SET state = 'ok', title = ?2, site_name = ?3, note = 'پیش‌نمایش خالی؛ ثبت با سرنخ',
           verified_at = ?4, next_harvest_at = ?5, updated_at = ?4 WHERE key = ?1`
        )
          .bind(entry.key, judged.title || entry.name, judged.site || '', now, now + harvestIntervalMs)
          .run();
        out.confirmed++;
      } else {
        await env.DB.prepare(
          `UPDATE sources SET state = 'rejected', note = ?2, updated_at = ?3 WHERE key = ?1`
        )
          .bind(entry.key, judged.sells ? 'مرتبط با هدف نبود' : 'شواهد عرضه/تقاضای صنعتی نبود', now)
          .run();
        out.rejected++;
      }
      verified++;
      continue;
    }

    await env.DB.prepare(
      `UPDATE sources SET state = 'ok', name = ?2, title = ?3, site_name = ?4, contact = ?5,
       city = ?6, has_table = ?7, note = ?8, verified_at = ?9, next_harvest_at = ?10,
       harvest_interval_ms = ?11, updated_at = ?9 WHERE key = ?1`
    )
      .bind(
        entry.key,
        judged.site || judged.title || entry.name || entry.host || entry.handle,
        (judged.title || '').slice(0, 160),
        judged.site || '',
        '', // شماره تماس در فهرست منبع نمی‌ماند؛ فقط «دارد/ندارد» در note
        judged.city || 'نامشخص',
        judged.table ? 1 : 0,
        `تأییدشده • شواهد ${judged.evidence.goods} کالا${judged.table ? ' • جدول قیمت' : ''}${judged.city ? ` • ${judged.city}` : ''}`,
        now,
        now, // همین حالا آمادهٔ برداشت
        harvestIntervalMs
      )
      .run();
    out.confirmed++;
    verified++;

    // پیمایش عمق ۲: زیرصفحه‌های قیمت و کانال‌های معرفی‌شده
    if ((entry.depth ?? 0) < (cap.caps?.MAX_DEPTH ?? SOURCE_CAPS.MAX_DEPTH)) {
      const batch = [];
      const sameHost = entry.kind === 'site' ? entry.host : '';
      let inner = 0;
      for (const a of judged.links) {
        const link = classifyLink(a.url);
        if (!link) continue;
        if (link.kind !== 'site') {
          const c = accept(link, { depth: (entry.depth ?? 0) + 1, origin: 'referral', target: entry.matched_target || '', from: entry.url, provider: 'crawl', name: a.text });
          if (c) batch.push(c);
        } else if (sameHost && link.host === sameHost && inner < 8 && /قیمت|price|list|محصول|product/i.test(a.text)) {
          const c = accept(link, { depth: (entry.depth ?? 0) + 1, isInner: true, origin: 'inner', target: entry.matched_target || '', from: entry.url, provider: 'crawl', name: a.text });
          if (c) {
            batch.push(c);
            inner++;
          }
        }
        if (batch.length >= 12) break;
      }
      const inserted = await insertSources(env, batch.filter((b) => !b.duplicate), { harvestIntervalMs });
      await mergeDuplicates(env, batch);
      out.added += inserted;
    }
  }

  await saveEngineStats(env, engineStats, now);
  await setMetaJson(env, 'host_cooldowns', hostCooldowns, now);

  state = await getState(env);
  state.searches_total = (state.searches_total || 0) + out.searches;
  state.cycle_searches = (state.cycle_searches || 0) + out.searches;
  state.pages_verified_total = (state.pages_verified_total || 0) + verified;
  state.cycle_verifications = (state.cycle_verifications || 0) + verified;
  state.last_tick_at = now;

  const stillPending = await env.DB.prepare(`SELECT 1 AS ok FROM search_tasks WHERE status = 'pending' LIMIT 1`).first();
  const stillNew = await env.DB.prepare(`SELECT 1 AS ok FROM sources WHERE state = 'new' LIMIT 1`).first();
  if (!stillPending && !stillNew) {
    state.active = false;
    state.phase = 'idle';
    state.last_cycle_finished_at = now;
    state.last_tick_summary = `چرخه #${state.cycle_id} تمام شد • ${out.searches} جستجو • ${verified} بررسی • ${out.confirmed} تأیید`;
  } else {
    state.phase = stillPending ? 'search' : 'verify';
  }
  await setState(env, state, now);

  await bumpMany(
    env,
    {
      sources_discovered: out.added,
      sources_confirmed: out.confirmed,
      sources_rejected: out.rejected,
      searches_run: out.searches,
    },
    now
  );

  return { ...out, verified, active: Boolean(state.active), phase: state.phase };
}

async function touchTask(env, task, failed) {
  await env.DB.prepare(
    failed
      ? `UPDATE search_tasks SET tries = tries + 1, status = CASE WHEN tries + 1 >= 3 THEN 'done' ELSE 'pending' END WHERE id = ?1`
      : `UPDATE search_tasks SET status = 'done' WHERE id = ?1`
  )
    .bind(task.id)
    .run();
}

async function mergeDuplicates(env, batch) {
  const dups = (batch || []).filter((b) => b.duplicate && b.target);
  if (!dups.length) return;
  const seen = new Set();
  for (const d of dups) {
    const k = `${d.key}|${d.target}`;
    if (seen.has(k)) continue;
    seen.add(k);
    await mergeSourceTarget(env, d.key, d.target, d.now || Date.now());
  }
}

function previewUrlOf(entry) {
  if (['telegram', 'bale', 'eitaa'].includes(entry.kind)) {
    try {
      const u = new URL(entry.url);
      const seg = u.pathname.split('/').filter(Boolean).pop() || '';
      return `https://${u.host}/s/${seg}`;
    } catch {
      return entry.url;
    }
  }
  return entry.url;
}

/** پاک‌سازی ثبت منابع بر پایهٔ نگهداری (پیش‌فرض ۶ ماه) یا دستی. */
export async function purgeSources(env, { mode = 'older', months, now = Date.now() } = {}) {
  const cfg = await getConfig(env);
  const retMonths = clampInt(months ?? cfg.retention_months, 1, 36, 6);
  let deleted = 0;
  if (mode === 'all') {
    const row = await env.DB.prepare('SELECT COUNT(*) AS c FROM sources').first();
    deleted = Number(row?.c || 0);
    await env.DB.batch([env.DB.prepare('DELETE FROM sources'), env.DB.prepare('DELETE FROM search_tasks')]);
  } else {
    const cutoff = now - retMonths * 30 * DAY_MS;
    const row = await env.DB.prepare(
      `SELECT COUNT(*) AS c FROM sources WHERE COALESCE(NULLIF(verified_at, 0), NULLIF(discovered_at, 0), updated_at) < ?1`
    )
      .bind(cutoff)
      .first();
    deleted = Number(row?.c || 0);
    if (deleted) {
      await env.DB.prepare(
        `DELETE FROM sources WHERE COALESCE(NULLIF(verified_at, 0), NULLIF(discovered_at, 0), updated_at) < ?1`
      )
        .bind(cutoff)
        .run();
    }
  }
  const usage = await refreshUsage(env, { now, force: true }).catch(() => null);
  const state = await getState(env);
  state.last_tick_at = now;
  state.last_tick_summary = mode === 'all' ? `پاک‌سازی کامل فهرست منابع: ${deleted}` : `پاک‌سازی منابع قدیمی‌تر از ${retMonths} ماه: ${deleted}`;
  await setState(env, state, now);
  return { ok: true, mode, retention_months: retMonths, deleted, guards: usage?.guards || null };
}

/** پرچم سلامت زندهٔ موتورها — از همان egress که Worker کار می‌کند. */
export async function probeEngines(env, { now = Date.now(), fetchFn = timedFetch, query = 'قیمت میلگرد امروز', only = null } = {}) {
  const list = activeProviders([...SEARCH_PROVIDERS, ...DIRECTORY_PROVIDERS]).filter(
    (p) => !only || only.split(',').includes(p.id)
  );
  const results = [];
  for (const p of list) {
    const t0 = Date.now();
    let entry = { id: p.id, title: p.title, group: p.group || 'engine', tier: p.tier || 1, ms: 0, status: 'unknown', results: 0, hosts: 0, note: '' };
    try {
      const res = await fetchFn(p.buildUrl(query), { timeoutMs: p.timeoutMs });
      const body = await res.text().catch(() => '');
      entry.ms = Date.now() - t0;
      if (isChallengeOrBlocked(res.status, body)) {
        entry.status = 'blocked';
        entry.note = `HTTP ${res.status} + نشانهٔ چالش`;
      } else if (res.status >= 400) {
        entry.status = 'http_error';
        entry.note = `HTTP ${res.status}`;
      } else {
        const hits = p.group === 'directory' ? [] : readResultsOf(p, body);
        const hosts = new Set();
        for (const h of hits) {
          try {
            hosts.add(new URL(h.url).hostname);
          } catch {
            /* ignore */
          }
        }
        entry.status = hits.length ? 'ok' : saysNoResults(body) ? 'empty_valid' : 'no_parse';
        entry.results = hits.length;
        entry.hosts = hosts.size;
        // ⚠️ hosts یک Set است؛ hosts.length همیشه undefined بود و نتیجهٔ هر موتور
        // را «برداشت صفر» نشان می‌داد (پروبهٔ واقعی این را لو داد).
        entry.note = hosts.size ? [...hosts].slice(0, 4).join('، ') : 'برداشت صفر از بدنه';
      }
    } catch (err) {
      entry.ms = Date.now() - t0;
      entry.status = 'error';
      entry.note = err?.name === 'AbortError' ? 'timeout' : String(err?.message || err).slice(0, 80);
    }
    results.push(entry);
  }
  return { probed_at: new Date(now).toISOString(), query, engines: results, usable: results.filter((r) => r.status === 'ok').length };
}

function readResultsOf(provider, body) {
  return readSearchResults(body, provider.id);
}
