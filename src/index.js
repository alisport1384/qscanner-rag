/**
 * QScanner-RAG — نقطهٔ ورود Worker.
 *
 * دو رویداد:
 *   fetch     → API + پنل ایستا (assets از ./public)
 *   scheduled → کرون هر پنج دقیقه: یک برش از پایپ‌لاین (کشف → برداشت → پاک‌سازی/چانک → بسته‌بندی)
 *
 * طراحی بر پایهٔ «هر تیک کوچک و بی‌ضرر» است: در حالت بیکاری فقط چند خواندن
 * ایندکسی مصرف می‌شود و هیچ درخواست خروجی‌ای زده نمی‌شود.
 */

import { handleApi } from './api.js';
import { runTick } from './tick.js';
import { ensureSeedTargets } from './db.js';
import { normalizeTarget, seedTargets } from './targets.js';

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname.startsWith('/api/')) {
      return handleApi(request, env, ctx);
    }
    // اولین تماس: اگر جدول targets خالی بود، هدف‌های پیش‌فرض کاشته می‌شوند
    if (!globalThis.__seeded) {
      globalThis.__seeded = true;
      ctx.waitUntil(ensureSeedTargets(env, { now: Date.now(), seedTargets, normalizeTarget }).catch(() => {}));
    }
    if (env.ASSETS) return env.ASSETS.fetch(request);
    return new Response('QScanner-RAG worker online', { status: 200 });
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(
      runTick(env, {
        now: Date.now(),
        forceTrigger: false,
        cron: event?.cron,
      }).catch(async (err) => {
        console.error('tick error:', err?.message || err);
        try {
          const { getState, setState } = await import('./finder.js');
          const st = await getState(env);
          st.last_error = String(err?.message || err).slice(0, 200);
          st.last_tick_at = Date.now();
          await setState(env, st, Date.now());
        } catch {
          /* ignore */
        }
      })
    );
  },
};
