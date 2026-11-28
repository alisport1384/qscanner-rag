/**
 * تستِ پنل در سطحِ «رفتارِ واقعی»، نه سینتکس.
 *
 * چرا لازم است: باگِ TDZِ ۲۸/۱۱ («Cannot access 'src' before initialization») با
 * node --check و ماک‌ها رد شد، ولی کل بارِ پنل در مرورگر کاربر ترکید — چون
 * render هرگز فراخوانی نمی‌شد. اینجا خودِ <script>ِ داخلِ public/index.html را با
 * DOM/fetchِ جعلی اجرا و ادعا می‌کنیم که رندر کامل شد و لاگِ پنل تمیز است.
 * مثالِ نقضِ خودِ این تست: اگر خطِ sCount پیش از `const src` برگردد، قرمز می‌شود
 * (دو بار امتحان شد: روی فایلِ باگ‌دارِ git دقیقاً همان پیامِ کاربر را گرفت).
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const html = readFileSync(join(ROOT, 'public/index.html'), 'utf8');
const m = html.match(/<script>([\s\S]*?)<\/script>/);
assert.ok(m, 'اسکریپتِ درون‌خطیِ پنل پیدا شد');
const panelSrc = `(async () => {\n${m[1]}\n})()`;

const NOW = Date.UTC(2026, 10, 28, 17, 0, 0);
const FIXTURES = {
  '/api/status': {
    ok: true, now: NOW, schema: 'qscanner-rag-v1',
    config: { upload_hours: 6, refresh_hours: 8, harvest_hours: 12, retention_months: 6, auto_enabled: true, harvest_enabled: true, rag_enabled: true, export_enabled: true },
    counters: { sources_discovered: 2085, sources_confirmed: 627, docs_ready: 276, records_uploaded: 2041, chunks_written: 1640, pages_harvested: 300 },
    queue: { pending_tasks: 30, sources_awaiting_verify: 4, docs_raw: 2, docs_ready_unexported: 11 },
    cadence: { upload_hours: 6, next_upload_at: NOW + 3600e3, last_upload_at: NOW - 3600e3 },
    state: { phase: 'search', active: true, epoch: 2, round: 7, next_scan_at: NOW + 28800e3, last_tick_at: NOW - 60e3, last_tick_summary: 'پردازش ۶ ردیف' },
    guards: { overall: 'ok', blocked: false, items: [{ id: 'subrequests', used: 24, guard: 40, limit: 50 }] },
    targets: [{ key: 'rebar', label: 'میلگرد', category: 'steel_long', priority: 100, per_cycle: 3, harvest_interval_hours: 12, enabled: 1 }],
    engines: [{ id: 'ddg', title: 'DuckDuckGo', group: 'engine', tier: 1, status: 'ready', note: 'ok', cooldown_remaining_sec: 0, last_hits: 10, last_run_at: NOW }],
    categories: { price_list: 120, news: 40 },
    upload: { due: false, reason: '', ready: 11, next_upload_at: NOW + 3600e3 },
  },
  '/api/export/status': {
    ok: true,
    batches: [{ id: 8, status: 'acked', docs_rows: 11, chunks_rows: 55, records: 94, bytes: 233494, layers: 'raw,clean,rag', packed_at: '2026-11-28T16:00:00Z', uploaded_at: '2026-11-28T16:25:00Z', purged_rows: 66, note: '' }],
  },
  '/api/sources': {
    ok: true,
    sources: [{ key: 'site:x.ir', kind: 'site', targets: ['rebar'], state: 'ok', readable: 1, harvest_tries: 3, harvest_failures: 0, docs_total: 5, docs_ready: 4, last_harvest: '2026-11-28T16:00:00Z', next_harvest_at: NOW + 3600e3 }],
    counts: { total: 2085, readable: 1900, sites: 1500, social: 300, domestic: 285 },
  },
  '/api/access': { ok: true, enabled: false },
  '/api/access/status': { ok: true, enabled: false },
};

const els = new Map();
const makeEl = () => ({
  value: '', checked: false, textContent: '', innerHTML: '', className: '', title: '', disabled: false,
  style: new Proxy({}, { get: () => '', set: () => true }), dataset: {}, children: [],
  tBodies: [{ innerHTML: '', appendChild() {}, children: [] }, { innerHTML: '', appendChild() {}, children: [] }, { innerHTML: '', appendChild() {}, children: [] }],
  addEventListener() {}, removeEventListener() {}, appendChild() {}, removeChild() {}, remove() {},
  querySelector: () => makeEl(), querySelectorAll: () => [], closest: () => null,
  focus() {}, click() {}, blur() {}, insertAdjacentHTML() {}, setSelectionRange() {}, select() {},
});
const $ = (id) => { if (!els.has(id)) els.set(id, makeEl()); return els.get(id); };

const documentStub = {
  getElementById: $, querySelector: () => makeEl(), querySelectorAll: () => [],
  createElement: () => makeEl(), addEventListener() {}, removeEventListener() {},
  body: makeEl(), head: makeEl(), documentElement: makeEl(), visibilityState: 'visible', hidden: false,
  activeElement: { tagName: 'BODY' },
};

const ctx = {
  console, document: documentStub,
  localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
  sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
  location: { origin: 'http://t', href: 'http://t/', pathname: '/', hash: '', search: '' },
  fetch: async (u) => {
    const path = String(u).split('?')[0];
    const fx = FIXTURES[path];
    if (!fx) {
      const err = JSON.stringify({ ok: false, error: `ناشناخته ${path}` });
      return { ok: false, status: 404, json: async () => JSON.parse(err), text: async () => err };
    }
    const body = JSON.stringify(fx);
    return { ok: true, status: 200, json: async () => JSON.parse(body), text: async () => body };
  },
  setTimeout: () => 1, clearTimeout() {}, setInterval: () => 1, clearInterval() {},
  navigator: { clipboard: { writeText: async () => {} }, userAgent: 'test' },
  alert() {}, confirm: () => true, prompt: () => '',
  URL, URLSearchParams, Math, JSON, Date, Object, Array, Promise, String, Number, Boolean,
  encodeURIComponent, decodeURIComponent, Intl, RegExp, Error, parseInt, parseFloat, isNaN,
  btoa: (s) => Buffer.from(s, 'binary').toString('base64'), atob: (s) => Buffer.from(s, 'base64').toString('binary'),
  TextEncoder, TextDecoder,
  Event: class {}, CustomEvent: class { constructor(_, o) { this.detail = o?.detail; } },
};
ctx.window = ctx; ctx.globalThis = ctx; ctx.self = ctx;
ctx.window.document = documentStub; ctx.window.location = ctx.location;
ctx.window.addEventListener = () => {};

vm.runInNewContext(panelSrc, ctx, { timeout: 8000 });

const realSetTimeout = globalThis.setTimeout;
const fa2en = (x) => String(x).replace(/[\u06F0-\u06F9]/g, (c) => String(c.charCodeAt(0) - 0x06f0)).replace(/[^\d]/g, '');

let log = '';
for (let i = 0; i < 400; i++) {
  await new Promise((r) => realSetTimeout(r, 0));
  log = String($('log')?.textContent || '');
  const done = String($('sCount')?.textContent || '').includes('منبع در این نما');
  if (done || log.includes('بارگذاری ناموفق')) break;
}

assert.ok(!log.includes('بارگذاری ناموفق'), `پنل در بارگذاری ترکید: ${log.slice(0, 200)}`);
assert.ok(!log.includes('خطا '), `پنل خطایِ API گزارش کرد: ${log.slice(0, 200)}`);
assert.ok(String($('sCount').textContent).includes('منبع در این نما'), 'شمارندۀ ردیفِ منابع رندر شد');
assert.equal(fa2en($('sCount').textContent).slice(0, 4), '2085', 'سهمِ فیلترِ state از counts می‌آید، نه حدس');
assert.equal(fa2en($('nFound').textContent), '2085', 'پنج عددِ بالای پنل پر شدند');
assert.equal(fa2en($('nUp').textContent), '2041', 'رکوردهایِ آپلودشده');
assert.ok(String($('tBatches').tBodies[0].innerHTML).includes('>8<'), 'ردیفِ بچ #۸ در جدولِ بسته‌ها');
assert.ok(fa2en($('tBatches').tBodies[0].innerHTML).includes('94'), 'ستونِ recordsِ بچِ acked عددِ واقعی دارد');
assert.ok(String($('tSources').tBodies[0].innerHTML).includes('site:x.ir'), 'جدولِ منابع رندر شد');

console.log('✅ panel.test.js — رندرِ واقعیِ پنل با ماکِ DOM/fetch، بدونِ خطایِ اجرا و با پنج عددِ پرشده');
