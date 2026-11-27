#!/usr/bin/env node
/**
 * کاشت/به‌روزرسانی هدف‌های پیش‌فرض در D1.
 *
 *   node tools/seed-targets.mjs --local          # دیتابیس محلی (برای wrangler dev)
 *   node tools/seed-targets.mjs --remote         # دیتابیس واقعی
 *   node tools/seed-targets.mjs --print-sql      # فقط SQL را نشان بده (بدون اجرا)
 *   node tools/seed-targets.mjs --extra t.json   # فایل هدف‌های سفارشی (آرایهٔ JSON)
 *
 * بی‌ضرر است: ON CONFLICT DO UPDATE فقط زمینهایی را که در فایل/targets.js آمده
 * به‌روز می‌کند و هدف دستیِ اضافه‌شده از پنل را پاک نمی‌کند.
 */

import { readFileSync, writeFileSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { DEFAULT_TARGETS, normalizeTarget } from '../src/targets.js';

const args = process.argv.slice(2);
const has = (f) => args.includes(f);
const val = (f, d) => {
  const i = args.indexOf(f);
  return i >= 0 && args[i + 1] ? args[i + 1] : d;
};

const q = (v) => (v == null ? 'NULL' : `'${String(v).replace(/'/g, "''")}'`);
const now = Date.now();

const seeds = DEFAULT_TARGETS.map((t) => normalizeTarget(t));
if (val('--extra', '')) {
  const custom = JSON.parse(readFileSync(val('--extra', ''), 'utf8'));
  const list = Array.isArray(custom) ? custom : custom.targets || [];
  for (const t of list) seeds.push(normalizeTarget({ ...t, seeded: false }));
}

if (!seeds.length) {
  console.error('هیچ هدفی برای کاشت نبود.');
  process.exit(1);
}

const lines = seeds.map((t) =>
  `INSERT INTO targets (key, label, keywords, synonyms, negatives, category, parts, per_cycle, priority, harvest_interval_hours, enabled, created_at, updated_at)
   VALUES (${q(t.key)}, ${q(t.label)}, ${q(t.keywords.join(','))}, ${q(t.synonyms.join(','))}, ${q(t.negatives.join(','))}, ${q(t.category)}, ${q(t.parts.join(','))}, ${t.per_cycle}, ${t.priority}, ${t.harvest_interval_hours}, ${t.enabled ? 1 : 0}, ${t.created_at || now}, ${now})
   ON CONFLICT(key) DO UPDATE SET
     label = excluded.label, keywords = excluded.keywords, synonyms = excluded.synonyms,
     negatives = excluded.negatives, category = excluded.category, parts = excluded.parts,
     per_cycle = excluded.per_cycle, priority = excluded.priority,
     harvest_interval_hours = excluded.harvest_interval_hours, updated_at = excluded.updated_at;`
);

// بدون BEGIN/COMMIT: حالت محلیِ wrangler (miniflare) تراکنش صریح SQL را رد می‌کند،
// خودِ d1 execute هم همه را در یک صف اجرا می‌کند.
const sql = `-- کاشت هدف‌ها — ${seeds.length} هدف — ${new Date().toISOString()}\n${lines.join('\n')}\nSELECT COUNT(*) AS targets_total FROM targets;\n`;

if (has('--print-sql')) {
  console.log(sql);
  process.exit(0);
}

const local = has('--local') || !has('--remote');
// SQL را در فایل موقت می‌ریزیم: مقدارِ --command که با «--» شروع شود (خط توضیح SQL)
// توسط آرگومان‌خوان wrangler پرچم جدید حساب می‌شود و دستور رد می‌شود.
const tmp = join(tmpdir(), `qscanner-seed-${process.pid}.sql`);
writeFileSync(tmp, sql, 'utf8');
const cmd = [
  'd1',
  'execute',
  val('--db', 'qscanner_rag'),
  local ? '--local' : '--remote',
  '--file',
  tmp,
];
if (has('--dry-run')) cmd.push('--dry-run');

console.log(`› wrangler ${cmd.slice(0, 4).join(' ')} … (${seeds.length} هدف، حالت ${local ? 'local' : 'remote'})`);
const res = spawnSync('npx', ['wrangler', ...cmd], { stdio: 'inherit', cwd: new URL('..', import.meta.url).pathname });
unlinkSync(tmp);
if (res.status !== 0) {
  console.error('اجرای wrangler ناموفق بود. اگر دیتابیس محلی خالی است، اول: npm run db:apply:local');
  process.exit(res.status ?? 1);
}
console.log('✅ هدف‌ها کاشته شدند. برای دیدنشان: GET /api/targets');
