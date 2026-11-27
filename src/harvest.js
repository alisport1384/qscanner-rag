/**
 * برداشت متن از منابع تأییدشده (Phase B) — «منابع دائمی، دادهٔ تازه».
 *
 * هر منبع state='ok' یک برداشت دوره‌ای دارد (harvest_interval_ms، پیش‌فرض ۲۴ ساعت).
 * خروجی این فاز یک ردیف خام در docs است (status='raw')؛ تمیزکاری و چانک در
 * pipeline.js انجام می‌شود تا بودجهٔ CPU هر فاز مستقل بماند.
 *
 *副作用 مفید: همان برداشت، کانال‌های تازهٔ معرفی‌شده در صفحه را هم به
 * فهرست منابع اضافه می‌کند — کشف واقعاً «دائمی» است، نه فقط در فاز جستجو.
 */

import { classifyLink, previewUrl as previewUrlOf } from './classify.js';
import { isNonIndustry, normalizeText } from './lex.js';
import { judgePage, parsePage } from './verifier.js';
import { matchTarget } from './targets.js';
import { DAY_MS, getConfig, getState, makeAcceptor, setState } from './finder.js';
import { bumpMany, insertDoc, insertSources, listTargets, loadCapacitySnapshot } from './db.js';

/** کلید روزانهٔ برداشت — همان روز یک ردیف (جلوگیری از تورم دیتابیس). */
export function harvestDocKey(sourceKey, url, now) {
  const day = new Date(now).toISOString().slice(0, 10);
  const path = String(url || '')
    .replace(/^https?:\/\//, '')
    .replace(/\/$/, '');
  return `${sourceKey}|${normalizeText(path)}|${day}`;
}

export async function runHarvestSlice(env, { now = Date.now(), fetchFn, maxPages = 3, subrequests = { used: 0, cap: 26 } } = {}) {
  const out = { harvested: 0, docs: 0, failed: 0, skipped: 0, channels_found: 0, subrequestsUsed: 0, notes: [] };
  if (!fetchFn) return { ...out, error: 'no_fetch_fn' };

  const cfg = await getConfig(env);
  if (cfg.harvest_enabled === false) return { ...out, disabled: true };

  const due = await env.DB.prepare(
    `SELECT 1 AS ok FROM sources WHERE state = 'ok' AND readable = 1 AND next_harvest_at <= ?1 LIMIT 1`
  )
    .bind(now)
    .first();
  if (!due) return { ...out, idle: true };

  const targets = await listTargets(env, { enabledOnly: true });
  const maxDocChars = Number(env?.MAX_DOC_CHARS) || 16000;
  const harvestIntervalMs = (cfg.harvest_hours || 24) * 3600_000;
  const cap = await loadCapacitySnapshot(env);
  const accept = makeAcceptor(cap, { now, harvestIntervalMs });

  const candidates =
    (
      await env.DB.prepare(
        `SELECT * FROM sources
         WHERE state = 'ok' AND readable = 1 AND next_harvest_at <= ?1
         ORDER BY next_harvest_at ASC LIMIT ?2`
      )
        .bind(now, maxPages * 2)
        .all()
    ).results || [];

  for (const entry of candidates) {
    if (out.harvested >= maxPages || subrequests.used >= subrequests.cap) break;
    subrequests.used++;
    out.subrequestsUsed++;

    const url = previewUrlOf(entry.kind, entry.url);
    const interval = Number(entry.harvest_interval_ms) || harvestIntervalMs;
    let res = null;
    let body = '';
    try {
      res = await fetchFn(url, { timeoutMs: Number(env?.FETCH_TIMEOUT_MS) || 9000 });
      if (res.status === 200) body = await res.text();
    } catch {
      res = null;
    }

    if (!res || !res.ok) {
      const tries = (entry.harvest_tries || 0) + 1;
      out.failed++;
      await env.DB.prepare(
        `UPDATE sources SET harvest_tries = ?2, harvest_failures = harvest_failures + 1,
         next_harvest_at = ?3, last_harvest_at = ?4, updated_at = ?4,
         harvest_interval_ms = CASE WHEN ?2 >= 4 THEN ?5 ELSE harvest_interval_ms END,
         note = CASE WHEN ?2 >= 4 THEN 'چهار برداشت ناموفق — فاصله دوبرابر شد' ELSE note END
         WHERE key = ?1`
      )
        .bind(entry.key, tries, now + interval * (tries >= 4 ? 2 : 1), now, interval * 2)
        .run();
      continue;
    }

    const page = parsePage(url, body, { maxText: Math.max(maxDocChars * 2, 20000) });
    const target = targets.find((t) => (entry.matched_target || '').split(',').includes(t.key));
    const keywords = target ? [...(target.keywords || []), ...(target.synonyms || [])] : [];
    const judged = judgePage(url, body, { targetKeywords: keywords });

    if (page.textLength < 180 || isNonIndustry(normalizeText(page.text))) {
      out.skipped++;
      await env.DB.prepare(
        `UPDATE sources SET last_harvest_at = ?2, next_harvest_at = ?3, updated_at = ?2, note = ?4 WHERE key = ?1`
      )
        .bind(entry.key, now, now + interval, page.textLength < 180 ? 'متن کافی برای داده‌گیری نداشت' : 'محتوای غیرصنعتی')
        .run();
      continue;
    }

    const match = matchTarget(`${page.title}\n${page.text}`, targets);
    const doc = {
      doc_key: harvestDocKey(entry.key, entry.url, now),
      source_key: entry.key,
      url: entry.url,
      host: entry.host || entry.kind,
      target: entry.matched_target || match?.key || 'general',
      category: 'raw',
      subcategory: '',
      title: (page.title || entry.title || '').slice(0, 160),
      lang: 'fa',
      text: page.text.slice(0, maxDocChars),
      raw_head: page.text.slice(0, 900),
      raw_len: page.text.length,
      text_len: Math.min(page.text.length, maxDocChars),
      content_hash: '',
      sig: '',
      dup_of: null,
      quality: 0,
      signals: {
        kind: entry.kind,
        part: entry.part,
        origin: entry.origin,
        depth: entry.depth || 0,
        provider: entry.provider || '',
        has_table: Boolean(page.table),
        city: entry.city || '',
        evidence_goods: judged.evidence?.goods || 0,
        evidence_score: judged.evidence?.score || 0,
        page_links: page.links.length,
      },
      published_hint: page.dateHint?.type === 'none' ? '' : String(page.dateHint?.value || '').slice(0, 40),
      status: 'raw',
      fetched_at: now,
    };

    if (await insertDoc(env, doc)) out.docs++;
    out.harvested++;

    await env.DB.prepare(
      `UPDATE sources SET last_harvest_at = ?2, next_harvest_at = ?3, harvest_tries = 0, updated_at = ?2,
       docs_total = docs_total + 1, title = CASE WHEN title = '' THEN ?4 ELSE title END,
       has_table = ?5 WHERE key = ?1`
    )
      .bind(entry.key, now, now + interval, (page.title || '').slice(0, 160), page.table ? 1 : 0)
      .run();

    // کانال‌های معرفی‌شده در همین صفحه → فهرست منابع (کشف دائمی)
    const batch = [];
    for (const a of page.links.slice(0, 80)) {
      const link = classifyLink(a.url);
      if (!link || link.kind === 'site') continue;
      const c = accept(link, {
        depth: Math.min(2, (entry.depth ?? 0) + 1),
        origin: 'harvest_referral',
        target: doc.target === 'general' ? '' : doc.target,
        from: entry.url,
        provider: 'harvest',
        name: a.text,
      });
      if (c && !c.duplicate) batch.push(c);
      else if (c?.duplicate) out.channels_found++;
      if (batch.length >= 6) break;
    }
    if (batch.length) {
      out.channels_found += await insertSources(env, batch, { harvestIntervalMs });
    }
    out.notes.push(`${entry.host}: +${batch.length} کانال از همین برداشت`);
  }

  const state = await getState(env);
  state.last_tick_at = now;
  state.last_tick_summary = `برداشت ${out.harvested} صفحه • ${out.docs} ردیف خام • ${out.channels_found} کانال تازه`;
  await setState(env, state, now);

  await bumpMany(env, { pages_harvested: out.harvested, harvest_failed: out.failed, docs_stored: out.docs, sources_discovered: out.channels_found }, now);
  return out;
}

export { DAY_MS };
