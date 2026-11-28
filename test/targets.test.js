import assert from 'node:assert/strict';
import { createMockD1 } from './_d1.js';
import { ensureSeedTargets, listTargets, parseTargetList, serializeTargetList, upsertTarget } from '../src/db.js';
import { buildSeedSql, collectSeeds, seedStatements } from '../tools/seed-targets.mjs';
import {
  DEFAULT_TARGETS,
  directoryQueries,
  isIndustryRelevant,
  matchTarget,
  normalizeTarget,
  seedTargets,
  targetQueries,
} from '../src/targets.js';

/* ── seed و normalize ── */
const seeds = seedTargets(1000);
assert.equal(seeds.length, DEFAULT_TARGETS.length);
assert.ok(seeds.every((s) => s.key && s.label && s.keywords.length >= 1));
assert.ok(seeds.find((s) => s.key === 'rebar').keywords.includes('میلگرد'));
for (const s of seeds) assert.ok(s.negatives.includes('قرص آهن'), `${s.key} باید «قرص آهن» را رد کند`);

const norm = normalizeTarget({ label: 'میلگرد A4', keywords: 'میلگرد، آجدار', negatives: [], synonyms: 'rebar' });
assert.deepEqual(norm.keywords, ['میلگرد', 'آجدار']);
assert.deepEqual(norm.synonyms, ['rebar']);
assert.equal(norm.enabled, 1);
assert.equal(/^[a-z0-9-]+$/.test(normalizeTarget({ key: 'x y/z', label: 'x' }).key), true, 'کلید باید slug-safe بماند');
assert.equal(normalizeTarget({ key: 'x y/z', label: 'x' }).key, 'x-yz');
assert.equal(normalizeTarget({ label: 'l', keywords: ['k'], enabled: false }).enabled, 0);

/* ── سقف‌های ایمنی normalize (ورودی پنل قابل‌اعتماد نیست) ── */
const big = normalizeTarget({ key: 'k', label: 'L'.repeat(500), keywords: Array.from({ length: 200 }, (_, i) => `w${i}`) });
assert.equal(big.label.length, 60, 'برچسب بریده می‌شود');
assert.equal(big.keywords.length, 40, 'حداکثر ۴۰ کلیدواژه');
assert.equal(normalizeTarget({ key: 'k', keywords: ['a'] }).category, 'industrial');
assert.equal(normalizeTarget({ key: 'k', keywords: ['a'], category: 'Bad Cat!' }).category, 'bad_cat_'.replace('_!','')|| 'bad_cat', 'دسته به [a-z0-9_] نرمال می‌شود');

/* ── چرخش پرسش‌ها: راندهای متفاوت ⇒ پرسش متفاوت (اسکن دائمی، نه ۵ پرسش تکراری) ── */
const t = seeds[0];
const r0 = targetQueries(t, 0, 0);
const r1 = targetQueries(t, 1, 0);
assert.ok(r0.length >= 1 && r1.length >= 1);
assert.notDeepEqual(r0, r1, 'راند بعدی باید پرسش تازه بدهد');
const social = targetQueries(t, 0, 1);
assert.ok(social.some((q) => q.includes('t.me')), 'بخش شبکه‌های اجتماعی باید پرسش t.me بسازد');
const domestic = targetQueries(t, 0, 2);
assert.ok(domestic.some((q) => /eitaa|ble\.ir|rubika/i.test(q)), 'پیام‌رسان داخلی هم پوشش داده شود');
assert.equal(directoryQueries(t, 3).length, 2);
assert.ok(!r0.some((q) => /\{\}|undefined|null/.test(q)), 'الگوی جای‌خالی‌نشده نباید به موتور برود');

/* ── رد اقلام غیرصنعتی (§۴ سند طراحی: «قرص آهن» منبع فولاد نیست) ── */
assert.equal(isIndustryRelevant('قیمت میلگرد آجدار A400 هر کیلو ۲۵ هزار تومان'), true);
assert.equal(isIndustryRelevant('قیمت قرص آهن برای کم‌خونی'), false);
assert.equal(isIndustryRelevant('خرید کپسول آهن برای بارداری'), false);
assert.equal(isIndustryRelevant(''), false);

/* ── تطبیق هدف: اولویت بالاتر برنده، مترادف لاتین هم شمرده می‌شود ── */
assert.equal(matchTarget('لیست قیمت ورق گالوانیزه 0.5 امروز', seeds).key, 'sheet');
const m2 = matchTarget('galvanized sheet price today', seeds);
assert.ok(m2 && ['sheet', 'stainless'].includes(m2.key), `مترادف لاتین باید بخورد: ${m2 && m2.key}`);
assert.equal(matchTarget('قیمت مس شمش امروز', seeds).key, 'copper');
assert.equal(matchTarget('قیمت لوله استیل 316 و 304', seeds).key, 'stainless');
assert.equal(matchTarget('بیل مکانیکی کوماتسو 2018 قیمت', seeds).key, 'machinery');
assert.equal(matchTarget('قیمت قرص آهن', seeds), null, 'منفی‌ها باید مانع تطبیق شوند');
assert.equal(matchTarget('متن بی‌ربط کامل', seeds), null);
assert.equal(matchTarget('میلگرد', []), null, 'بدون هدف فعال، هیچ تطبیقی نباید ساخته شود');
assert.equal(matchTarget('میلگرد', seeds.filter((x) => x.key !== seeds[0].key)), null, 'بدون هدف مرتبط، برچسب جعلی ساخته نمی‌شود');


/* ── رفت‌وبرگشتِ ذخیره/خواندنِ هدف (باگِ تاریخی: CLI با «,» می‌نوشت، خواننده JSON می‌خواست) ── */
{
  const schema = (await import('node:fs')).readFileSync(new URL('../schema.sql', import.meta.url), 'utf8');
  const db = createMockD1(schema);
  const env = { DB: db };

  // ۱) SQLِ ابزارِ CLI باید همان چیزی را بسازد که listTargets می‌فهمد
  const sql = buildSeedSql(collectSeeds({ now: 1000 }), 1000);
  assert.ok(!/\[object Object\]/.test(sql), 'هیچ آبجکتی در SQL نباید رشته شود');
  for (const stmt of seedStatements(collectSeeds({ now: 1000 }), 1000)) await db.prepare(stmt.replace(/;$/, '')).run();
  const viaCli = await listTargets(env);
  assert.equal(viaCli.length, DEFAULT_TARGETS.length, 'همهٔ هدف‌ها نشستند');
  for (const t of viaCli) {
    assert.ok(t.keywords.length >= 3, `${t.key}: keywords تهی شد (${JSON.stringify(t.keywords)}) — همان باگِ join(',')`);
    assert.ok(t.negatives.includes('قرص آهن'), `${t.key}: negatives از دست رفت`);
    assert.ok(t.synonyms.length >= 1, `${t.key}: synonyms از دست رفت`);
    assert.deepEqual(t.parts, [0, 1, 2], `${t.key}: parts`);
  }

  // ۲) ردیفِ کهنهٔ کاماجدا هم باید خوانده شود (مهاجرتِ بی‌دخالت)
  const legacy = { key: 'legacy-x', label: ' قدیمی ', keywords: 'میلگرد، آجدار,ریختگی', synonyms: '', negatives: 'قرص آهن', parts: '0,1', per_cycle: 2, priority: 50, harvest_interval_hours: 24, enabled: 1, created_at: 1, updated_at: 1 };
  await db.prepare(`INSERT INTO targets (key, label, keywords, synonyms, negatives, parts, category, per_cycle, priority, harvest_interval_hours, enabled, created_at, updated_at)
                    VALUES ('legacy-x','قدیمی','میلگرد، آجدار,ریختگی','','قرص آهن','0,1','industrial',2,50,24,1,1,1)`).run();
  const legacyRow = (await listTargets(env)).find((t) => t.key === 'legacy-x');
  assert.deepEqual(legacyRow.keywords, ['میلگرد', 'آجدار', 'ریختگی'], 'رشتهٔ کهنه هم باید به لیست تبدیل شود');
  assert.deepEqual(legacyRow.parts, [0, 1], 'partsِ کهنه هم عدد می‌شود');
  assert.equal(legacyRow.synonyms.length, 0, 'رشتهٔ خالی = لیستِ خالی');

  // ۳) خودترمیم: فقط ردیف‌های کور درست می‌شوند، هدفِ دستیِ سالم دست‌نخورده می‌ماند
  await db.prepare(`DELETE FROM targets WHERE key='legacy-x'`).run();
  await upsertTarget(env, { key: 'rebar', label: 'میلگرد و آرماتور', keywords: [], synonyms: [], negatives: [], parts: [0, 1, 2], category: 'steel_long', per_cycle: 2, priority: 100, harvest_interval_hours: 24, enabled: 1 }, 2000);
  await upsertTarget(env, { key: 'mine', label: 'معدن من', keywords: ['سنگ‌آهن'], synonyms: ['ore'], negatives: ['قرص آهن'], parts: [0], category: 'industrial', per_cycle: 3, priority: 77, harvest_interval_hours: 30, enabled: 1 }, 2000);
  const fixed = await ensureSeedTargets(env, { now: 3000, seedTargets, normalizeTarget });
  assert.equal(fixed.seeded, 0, 'چیزی از نو کاشته نشد');
  assert.deepEqual(fixed.repaired_keys, ['rebar'], `فقط ردیفِ کور ترمیم شد: ${JSON.stringify(fixed)}`);
  const after = await listTargets(env);
  assert.ok(after.find((t) => t.key === 'rebar').keywords.includes('میلگرد'), 'rebar دوباره keywords دارد');
  const mine = after.find((t) => t.key === 'mine');
  assert.equal(mine.per_cycle, 3, 'هدفِ دستیِ سالم دست‌نخورده ماند');
  assert.deepEqual(mine.keywords, ['سنگ‌آهن'], 'و کلیدواژه‌های خودش را دارد');
  const again = await ensureSeedTargets(env, { now: 4000, seedTargets, normalizeTarget });
  assert.deepEqual({ s: again.seeded, r: again.repaired }, { s: 0, r: 0 }, 'اجرای دوم بی‌کار است (idempotent)');

  // ۳.۵) کلیدِ تازه‌درون‌کد باید درج شود — نقصِ productionِ ۲۸/۱۱ (سه هدفِ تازه هرگز متولد نشدند)
  await db.prepare(`DELETE FROM targets WHERE key='wire-mesh'`).run();
  const reborn = await ensureSeedTargets(env, { now: 4100, seedTargets, normalizeTarget });
  assert.equal(reborn.seeded, 1, `کلیدِ نبودنی در جدولِ پر هم کاشته می‌شود: ${JSON.stringify(reborn)}`);
  assert.deepEqual(reborn.added_keys, ['wire-mesh']);
  const withWM = await listTargets(env);
  assert.ok(withWM.find((t) => t.key === 'wire-mesh').keywords.length >= 3, 'و با keywordsِ کامل، نه ردیفِ کور');
  const calm = await ensureSeedTargets(env, { now: 4200, seedTargets, normalizeTarget });
  assert.deepEqual({ s: calm.seeded, r: calm.repaired }, { s: 0, r: 0 }, 'درجِ تکراری انجام نمی‌شود');

  // ۴) سریال‌ساز باید ورودیِ رشته‌ای را هم ببلعد (پنل رشته می‌فرستد)
  assert.deepEqual(JSON.parse(serializeTargetList('a، b ,c')), ['a', 'b', 'c'], 'رشتهٔ فارسی/انگلیسی');
  assert.deepEqual(JSON.parse(serializeTargetList([0, 1, 2])), [0, 1, 2], 'parts باید عدد بماند (وگرنه includes(0) دروغ می‌گوید)');
  assert.deepEqual(parseTargetList(serializeTargetList(null)), [], 'تهی → تهی');
  console.log('  رفت‌وبرگشتِ ذخیره/خواندنِ هدف ✓');
}

console.log('✅ targets.test.js — هدف‌ها، نرمال‌سازی، چرخش پرسش‌ها، تطبیق و رد اقلام');
