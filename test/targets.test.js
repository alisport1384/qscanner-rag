import assert from 'node:assert/strict';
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

console.log('✅ targets.test.js — هدف‌ها، نرمال‌سازی، چرخش پرسش‌ها، تطبیق و رد اقلام');
