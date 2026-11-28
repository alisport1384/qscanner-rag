/**
 * QScanner-RAG — نقطهٔ ورود Worker.
 *
 * دو رویداد:
 *   fetch     → API + پنل ایستا (assets از ./public)
 *   scheduled → کرون هر پنج دقیقه: یک برش از پایپ‌لاین (کشف → برداشت → پاک‌سازی/چانک → بسته‌بندی)
 *
 * طراحی بر پایهٔ «هر تیک کوچک و بی‌ضرر» است: در حالت بیکاری فقط چند خواندن
 * ایندکسی مصرف می‌شود و هیچ درخواست خروجی‌ای زده نمی‌شود.
 *
 * قفلِ ورود: اگر روی KV (یا meta) رمز گذاشته شده باشد، *فقط* صفحهٔ پنل پشت
 * فرمِ ورود می‌نشیند. مسیرهای /api/* دست‌نخورده با توکن کار می‌کنند، چون
 * آپلودرِ cron شما نباید کوکی داشته باشد. (منطق در src/access.js)
 */

import { handleApi } from './api.js';
import { runTick } from './tick.js';
import { ensureSeedTargets } from './db.js';
import { normalizeTarget, seedTargets } from './targets.js';
import { clearCookie, gateStatus, isAuthorizedRequest } from './access.js';

const PANEL_PATHS = new Set(['/', '/index.html', '/panel', '/panel/']);

const LOGIN_PAGE = `<!doctype html>
<html lang="fa" dir="rtl" data-view="login"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>ورود — پنل QScanner RAG</title>
<style>
:root{color-scheme:dark}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0d1117;color:#e6edf3;
 font:15px/1.9 system-ui,-apple-system,"Segoe UI",Vazirmatn,Tahoma,sans-serif}
.card{width:min(92vw,380px);background:#161b22;border:1px solid #30363d;border-radius:14px;padding:22px}
h1{font-size:17px;margin:0 0 4px}
p{margin:0 0 16px;color:#8b949e;font-size:12.5px}
label{display:block;font-size:12.5px;color:#8b949e;margin-bottom:6px}
input{width:100%;padding:11px 12px;border-radius:9px;border:1px solid #30363d;background:#0d1117;
 color:#e6edf3;font:inherit}
input:focus{outline:2px solid #388bfd;border-color:#388bfd}
button{width:100%;margin-top:12px;padding:11px;border-radius:9px;border:0;background:#238636;color:#fff;
 font:inherit;font-weight:600;cursor:pointer}
button:disabled{opacity:.6;cursor:wait}
.err{color:#f85149;font-size:12.5px;margin-top:10px;min-height:18px}
.hint{margin-top:14px;font-size:11.5px;color:#6e7681;line-height:1.7}
</style></head>
<body><form class="card" id="login-form" autocomplete="on">
 <h1>پنل QScanner RAG</h1>
 <p>داده‌ها و API‌ها باز می‌مانند؛ این فرم فقط جلوی دیدنِ پنل را می‌گیرد.</p>
 <label for="p">رمز ورود</label>
 <input id="p" name="password" type="password" autofocus autocomplete="current-password">
 <button id="go" type="submit">ورود</button>
 <div class="err" id="err" data-role="error"></div>
 <div class="hint">نشست تا ۳۰ روز روی همین مرورگر می‌ماند. اگر رمز را گم کردید، با
 توکن admin قابل عوض‌کردن است: <code>POST /api/access</code></div>
</form>
<script>
const f=document.getElementById('login-form'),b=document.getElementById('go'),e=document.getElementById('err');
f.onsubmit=async(ev)=>{ev.preventDefault();b.disabled=true;e.textContent='';
 try{
  const r=await fetch('/api/login',{method:'POST',headers:{'content-type':'application/json'},
   body:JSON.stringify({password:document.getElementById('p').value})});
  const d=await r.json().catch(()=>({}));
  if(r.ok&&d.ok){location.reload();return;}
  e.textContent=d.error||('ورود رد شد ('+r.status+')');
  if(d.retry_after_s) e.textContent+=' — '+Math.ceil(d.retry_after_s/60)+' دقیقه صبر';
 }catch(err){e.textContent='خطای شبکه: '+err.message}
 b.disabled=false;};
</script></body></html>`;

function html(body, status = 200) {
  return new Response(body, {
    status,
    headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-robots-tag': 'noindex' },
  });
}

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

    /* ── قفلِ ورود پنل (فقط صفحه، نه API) ── */
    let gate = { enabled: false };
    try {
      gate = await gateStatus(env);
    } catch {
      gate = { enabled: false }; // اگر KV/D1 لحظه‌ای خطا داد، پنل باز می‌ماند (دسترس‌پذیری بر سفتی می‌چربد)
    }
    if (gate.enabled && PANEL_PATHS.has(url.pathname.replace(/\/+$/, '') || '/')) {
      let ok = false;
      try {
        ok = await isAuthorizedRequest(request, env);
      } catch {
        ok = false;
      }
      if (!ok) {
        // نشستی که بازنشسته شده (توکن admin عوض شده) را پاک می‌کنیم تا فرم تمیز بماند
        return html(LOGIN_PAGE, 200);
      }
      if (url.searchParams.get('logout') === '1') {
        return new Response(null, { status: 302, headers: { location: '/', 'set-cookie': clearCookie() } });
      }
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
