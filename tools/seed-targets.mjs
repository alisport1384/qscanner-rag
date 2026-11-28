#!/usr/bin/env node
/**
 * کاشت/به‌روزرسانی هدف‌های پیش‌فرض در D1.
 *
 *   node tools/seed-targets.mjs --local          # دیتابیس محلی (برای wrangler dev)
 *   node tools/seed-targets.mjs --remote         # دیتابیس واقعی
 *   node tools/seed-targets.mjs --print-sql      # فقط SQL را نشان بده (بدون اجرا)
 *   node tools/seed-targets.mjs --extra t.json   # فایل هدف‌های سفارشی (آرایهٔ JSON)
 *
 * بی‌ضرر است: ON CONFLICT DO UPDATE فقط زمینهایی را که در targets.js/fایل آمده به‌روز
 * می‌کند و هدفِ دستیِ اضافه‌شده از پنل را پاک نمی‌کند.
 *
 * ⚠️ نکتهٔ تاریخچه: این فایل روزی `keywords.join(',')` می‌نوشت در حالی که `listTargets`
 * همان را با JSON می‌خواند؛ نتیجه `keywords: []` بود و کل کشف، بدونِ negatives و synonyms،
 * لنگ می‌ماند. حالا هر دو سو از `serializeTargetList`/`parseTargetList` در `src/db.js`
 * رد می‌شوند و `test/targets.test.js` همین رفت‌وبرگشت را می‌سنجد.
 */

import { readFileSync, writeFileSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { DEFAULT_TARGETS, normalizeTarget } from '../src/targets.js';
import { serializeTargetList } from '../src/db.js';

const q = (v) => (v == null ? 'NULL' : `'${String(v).replace(/'/g, "''")}'`);

//** جمله‌های SQLِ کاشت (بدونِ الحامه) — تا تست بتواند تک‌تک اجرا کند. */
export function seedStatements(seeds, now = Date.now()) {
  return seeds.map((t) => {
    const row = normalizeTarget(t);
    return `INSERT INTO targets (key, label, keywords, synonyms, negatives, category, parts, per_cycle, priority, harvest_interval_hours, enabled, created_at, updated_at)
   VALUES (${q(row.key)}, ${q(row.label)}, ${q(serializeTargetList(row.keywords))}, ${q(serializeTargetList(row.synonyms))}, ${q(serializeTargetList(row.negatives))}, ${q(row.category)}, ${q(serializeTargetList(row.parts.length ? row.parts : [0, 1, 2]))}, ${row.per_cycle}, ${row.priority}, ${row.harvest_interval_hours}, ${row.enabled ? 1 : 0}, ${t.created_at || now}, ${now})
   ON CONFLICT(key) DO UPDATE SET
     label = excluded.label, keywords = excluded.keywords, synonyms = excluded.synonyms,
     negatives = excluded.negatives, category = excluded.category, parts = excluded.parts,
     per_cycle = excluded.per_cycle, priority = excluded.priority,
     harvest_interval_hours = excluded.harvest_interval_hours, updated_at = excluded.updated_at;`;
  });
}

/** SQLِ کاملِ کاشت؛ export شده تا تستِ رفت‌وبرگشت همان را اجرا کند. */
export function buildSeedSql(seeds, now = Date.now()) {
  // بدون BEGIN/COMMIT: حالت محلیِ wrangler (miniflare) تراکنشِ صریح SQL را رد می‌کند،
  // خودِ d1 execute هم همه را در یک صف اجرا می‌کند.
  const lines = seedStatements(seeds, now);
  return `-- کاشت هدف‌ها — ${seeds.length} هدف — ${new Date(now).toISOString()}\n${lines.join('\n')}\nSELECT COUNT(*) AS targets_total FROM targets;\n`;
}

export function collectSeeds({ extraPath = '', now = Date.now() } = {}) {
  const seeds = DEFAULT_TARGETS.map((t) => normalizeTarget(t));
  if (extraPath) {
    const custom = JSON.parse(readFileSync(extraPath, 'utf8'));
    const list = Array.isArray(custom) ? custom : custom.targets || [];
    for (const t of list) seeds.push(normalizeTarget({ ...t, seeded: false }));
  }
  return seeds;
}

/** فقط وقتی مستقیم اجرا شود (نه وقتی تست import می‌کند). */
const invokedDirectly = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
  const args = process.argv.slice(2);
  const has = (f) => args.includes(f);
  const val = (f, d) => {
    const i = args.indexOf(f);
    return i >= 0 && args[i + 1] ? args[i + 1] : d;
  };
  const now = Date.now();
  const seeds = collectSeeds({ extraPath: val('--extra', ''), now });
  if (!seeds.length) {
    console.error('هیچ هدفی برای کاشت نبود.');
    process.exit(1);
  }
  const sql = buildSeedSql(seeds, now);
  if (has('--print-sql')) {
    console.log(sql);
    process.exit(0);
  }
  const local = has('--local') || !has('--remote');
  const tmp = join(tmpdir(), `qscanner-seed-${process.pid}.sql`);
  writeFileSync(tmp, sql, { encoding: 'utf8', mode: 0o600 });
  const cmd = ['d1', 'execute', val('--db', 'qscanner_rag'), local ? '--local' : '--remote', '--file', tmp];
  if (has('--dry-run')) cmd.push('--dry-run');
  console.log(`› wrangler ${cmd.slice(0, 4).join(' ')} … (${seeds.length} هدف، حالت ${local ? 'local' : 'remote'})`);
  const res = spawnSync('npx', ['wrangler', ...cmd], { stdio: 'inherit', cwd: new URL('..', import.meta.url).pathname });
  unlinkSync(tmp);
  if (res.status !== 0) {
    console.error('اجرای wrangler ناموفق بود. اگر دیتابیس محلی خالی است، اول: npm run db:apply:local');
    process.exit(res.status ?? 1);
  }
  console.log('✅ هدف‌ها کاشته شدند. برای دیدنشان: GET /api/targets');
}
