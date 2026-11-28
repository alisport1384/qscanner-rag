/**
 * هماهنگ‌کنندهٔ تیک — تنها نقطه‌ای که کرون صدا می‌زند.
 *
 * بودجه‌بندی: سقف subrequests در یک شیء مشترک بین فازها، و بررسی زمان
 * فقط «بین» آیتم‌ها (نه میانهٔ نوشتن). درس نسخهٔ ۱٫۹٫۱: قطع کردن حلقهٔ
 * ذخیره باعث می‌شد نتایج fetch‌شده دور ریخته شود — اینجا هر آیتم کامل
 * نوشته می‌شود و بعد تصمیم قطع گرفته می‌شود.
 */

import { timedFetch } from './engines.js';
import { DAY_MS, getState, purgeSources, runDiscoverySlice, setConfig, startCycle } from './finder.js';
import { runHarvestSlice } from './harvest.js';
import { runRagSlice } from './pipeline.js';
import { dueUpload, notifyUploader, packBatch } from './export.js';
import { checkFreeTierGuards, refreshUsage } from './usage.js';
import { bumpMany, clampEnvInt } from './limits.js';
import { getConfig, setState } from './finder.js';

export const TICK_PHASES = ['discover', 'harvest', 'rag', 'pack'];

export async function runTick(
  env,
  { now = Date.now(), forceTrigger = false, fetchFn = timedFetch, onlyPhase = null, maxPagesOverride = null } = {}
) {
  const cfg = await getConfig(env);
  const state = await getState(env);
  const startedAt = Date.now();
  const budgetMs = Math.max(5000, Number(env?.TICK_BUDGET_MS) || 120_000);
  const timeLeft = () => budgetMs - (Date.now() - startedAt);

  const cap = clampEnvInt(env?.MAX_SUBREQUESTS_PER_TICK, 6, 40, 26);
  const budget = { used: 0, cap };

  /* ── ۱. دروازهٔ بی‌کاری: دو خواندن ایندکسی، بدون fetch و بدون نوشتن ── */
  const dueScan = cfg.auto_enabled !== false && now >= (state.next_scan_at || 0);
  const dueUploadInfo = await dueUpload(env, { now });
  if (!forceTrigger && !onlyPhase) {
    const [pendingTask, pendingVerify, pendingRaw, pendingHarvest] = await Promise.all([
      env.DB.prepare(`SELECT 1 AS ok FROM search_tasks WHERE status = 'pending' LIMIT 1`).first(),
      env.DB.prepare(`SELECT 1 AS ok FROM sources WHERE state = 'new' AND next_retry_at <= ?1 LIMIT 1`).bind(now).first(),
      env.DB.prepare(`SELECT 1 AS ok FROM docs WHERE status = 'raw' LIMIT 1`).first(),
      env.DB.prepare(`SELECT 1 AS ok FROM sources WHERE state = 'ok' AND readable = 1 AND next_harvest_at <= ?1 LIMIT 1`).bind(now).first(),
    ]);
    // «dueScan» هم کار است: مثالِ نقضِ production ۲۰۲۶-۱۱-۲۸ — بعد از ackِ بچ #۸ همهٔ صف‌ها
    // خالی شد و next_scan_at سررسید، ولی دروازه به اسکنِ رسیده نگاه نمی‌کرد و چرخه تا
    // سررسید برداشتِ بعدی (۳ ساعت بعد) نخوابید. کشفِ خودتداوم‌بخش نباید منتظرِ کارِ بقیه بماند.
    const work = Boolean(pendingTask || pendingVerify || pendingRaw || pendingHarvest) || state.active || dueUploadInfo.due || dueScan;
    if (!work) {
      const light = { ...state, last_tick_at: now };
      await setState(env, light, now);
      return {
        idle: true,
        active: false,
        next_scan_at: state.next_scan_at,
        next_upload_at: state.next_upload_at,
        ms: Date.now() - startedAt,
      };
    }
  }

  /* ── ۲. نگهبان سقف‌های پلن رایگان ── */
  let guard = await checkFreeTierGuards(env, { now });
  if (guard.blocked && guard.blocked_by === 'd1_storage' && cfg.auto_prune_enabled !== false) {
    await env.DB.prepare(`DELETE FROM sources WHERE state IN ('rejected', 'unreachable')`).run();
    await purgeSources(env, { mode: 'older', months: cfg.retention_months, now });
    await refreshUsage(env, { now, force: true });
    guard = await checkFreeTierGuards(env, { now, maxAgeMs: 0 });
  }
  if (guard.blocked && !forceTrigger) {
    const s = await getState(env);
    s.last_tick_at = now;
    s.last_tick_summary = guard.reason;
    s.last_error = guard.reason;
    await setState(env, s, now);
    return { idle: true, budget_paused: true, guard_blocked: true, blocked_by: guard.blocked_by, reason: guard.reason, guards: guard.guards };
  }

  const summary = { phases: {}, subrequests: 0, guard: guard.overall };

  /* ── ۳. کشف منابع ── */
  const wantDiscover = !onlyPhase || onlyPhase === 'discover';
  const hasPendingTasks = await env.DB.prepare(`SELECT 1 AS ok FROM search_tasks WHERE status = 'pending' LIMIT 1`).first();
  if (wantDiscover && timeLeft() > 15000 && (forceTrigger || dueScan || state.active || hasPendingTasks)) {
    if (!hasPendingTasks && !state.active && (forceTrigger || dueScan)) {
      const started = await startCycle(env, { now, force: forceTrigger });
      summary.phases.cycle = { queued: started.queued, targets: started.targets, cycle_id: started.cycleId };
    }
    const maxSearches = clampEnvInt(env?.SEARCH_QUERIES_PER_TICK, 1, 6, 3);
    const maxVerifies = clampEnvInt(env?.VERIFIES_PER_TICK, 1, 12, 5);
    const d = await runDiscoverySlice(env, {
      now,
      fetchFn,
      maxSearches,
      maxVerifies,
      subrequests: budget,
    });
    summary.phases.discover = d;
  }

  /* ── ۴. برداشت متن ── */
  if ((!onlyPhase || onlyPhase === 'harvest') && cfg.harvest_enabled !== false && timeLeft() > 12000) {
    const backlog = Number(guard.usage?.pending_docs || 0);
    const backlogCap = Math.max(200, Number(env?.MAX_PENDING_DOCS) || 4000);
    if (backlog >= backlogCap) {
      summary.phases.harvest = { skipped: true, reason: `پشت‌پای ${backlog} ردیف به سقف ${backlogCap} رسید — آپلود را جلو بیندازید` };
    } else {
      const maxPages = maxPagesOverride ?? clampEnvInt(env?.HARVEST_PER_TICK, 1, 10, 3);
      summary.phases.harvest = await runHarvestSlice(env, { now, fetchFn, maxPages, subrequests: budget });
    }
  }

  /* ── ۵. تمیزکاری + طبقه‌بندی + چانک ── */
  if ((!onlyPhase || onlyPhase === 'rag') && cfg.rag_enabled !== false && timeLeft() > 6000) {
    summary.phases.rag = await runRagSlice(env, { now, maxDocs: clampEnvInt(env?.RAG_DOCS_PER_TICK, 1, 12, 3) });
  }

  /* ── ۶. بسته‌بندی برای آپلود ── */
  if ((!onlyPhase || onlyPhase === 'pack') && cfg.export_enabled !== false && (dueUploadInfo.due || onlyPhase === 'pack' || forceTrigger === 'pack')) {
    const packed = await packBatch(env, {
      now,
      maxRows: clampEnvInt(env?.EXPORT_ROWS_PER_BATCH, 50, 2000, 500),
    });
    summary.phases.pack = packed.batch
      ? { batch_id: packed.batch.id, docs: packed.batch.docs_rows, chunks: packed.batch.chunks_rows, bytes: packed.batch.bytes, reused: packed.reused }
      : { skipped: true, reason: packed.reason };
    if (packed.batch && !packed.reused) {
      summary.phases.pack.notify = await notifyUploader(env, { batchId: packed.batch.id, now });
    }
  }

  /* ── ۷. نگهداری (retention) روی فهرست منابع ── */
  if (!onlyPhase && cfg.auto_prune_enabled !== false && now - (state.last_prune_at || 0) > 7 * DAY_MS) {
    const pruned = await purgeSources(env, { mode: 'older', months: cfg.retention_months, now });
    const s = await getState(env);
    s.last_prune_at = now;
    await setState(env, s, now);
    summary.phases.prune = { deleted: pruned.deleted, retention_months: pruned.retention_months };
    await bumpMany(env, {}, now);
  }

  summary.subrequests = budget.used;
  summary.wall_clock_ms = Date.now() - startedAt;
  summary.state = await getState(env);
  return summary;
}

export { setConfig };
