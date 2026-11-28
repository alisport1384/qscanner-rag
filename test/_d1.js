/**
 * D1 جعلی برای آزمون — یک مفسر SQL کوچک برای زیرمجموعهٔ عباراتی که پروژه استفاده می‌کند.
 *
 * چرا لازم است: آزمون‌ها باید کد واقعی (finder/harvest/pipeline/export/db) را اجرا کنند،
 * نه یک بازنویسی تستی از منطقش. این فایل فقط در test/ است و در Worker بارگذاری نمی‌شود.
 *
 * پشتیبانی: CREATE/INSERT(ON CONFLICT DO NOTHING|DO UPDATE)/UPDATE با CASE و ||/
 *           DELETE/SELECT با WHERE(=,!=,<=,>=,IN,instr,LIKE)/ORDER BY/LIMIT/COUNT(*)/GROUP BY.
 */

function unquote(v) {
  const s = String(v).trim();
  if (/^'.*'$/.test(s)) return s.slice(1, -1).replace(/''/g, "'");
  if (/^-?\d+(\.\d+)?$/.test(s)) return Number(s);
  return s;
}

function splitTop(input, sep = ',') {
  const out = [];
  let depth = 0;
  let quote = false;
  let cur = '';
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (ch === "'") quote = !quote;
    if (!quote) {
      if (ch === '(') depth++;
      else if (ch === ')') depth--;
      else if (ch === sep && depth === 0) {
        out.push(cur);
        cur = '';
        continue;
      }
    }
    cur += ch;
  }
  if (cur.trim()) out.push(cur);
  return out.map((s) => s.trim()).filter(Boolean);
}

class Table {
  constructor(name, pk) {
    this.name = name;
    this.pk = pk;
    this.rows = [];
    this.seq = 1;
  }
  byPk(value, pk = this.pk) {
    // pk را بپذیر: ON CONFLICT(doc_key) به primary key جدول («id») ربطی ندارد —
    // قبلاً همیشه روی id جست‌وجو می‌شد و ردیف تکراری بی‌صدا وارد می‌شد.
    if (value === undefined || value === null) return undefined;
    return this.rows.find((r) => String(r[pk]) === String(value));
  }
}

const TABLES = {
  meta: 'key',
  counters: 'name',
  targets: 'key',
  sources: 'key',
  search_tasks: 'id',
  docs: 'id',
  chunks: 'id',
  labels: 'doc_id',
  export_batches: 'id',
};

export function createMockD1() {
  const tables = new Map();
  for (const [name, pk] of Object.entries(TABLES)) tables.set(name, new Table(name, pk));
  const log = [];

  function tbl(name) {
    const key = name.replace(/[`"]/g, '').trim();
    if (!tables.has(key)) tables.set(key, new Table(key, key === 'sources' ? 'key' : 'id'));
    return tables.get(key);
  }

  function resolve(expr, binds, row) {
    const e = String(expr).trim();
    const ph = e.match(/^\?(\d+)$/);
    if (ph) return binds[Number(ph[1]) - 1];
    const co = /^COALESCE\((([\s\S]*))\)$/i.exec(e);
    if (co) {
      for (const part of splitTop(co[1])) {
        const v = resolve(part, binds, row);
        if (v !== null && v !== undefined) return v;
      }
      return null;
    }
    const nf = /^NULLIF\((([\s\S]*))\)$/i.exec(e);
    if (nf) {
      const [a, b] = splitTop(nf[1]);
      const av = resolve(a, binds, row);
      const bv = resolve(b, binds, row);
      return String(av ?? null) === String(bv ?? null) ? null : av;
    }
    const len = /^LENGTH\(([\s\S]*?)\)$/i.exec(e);
    if (len) {
      const v = resolve(len[1], binds, row);
      return v == null ? 0 : String(v).length;
    }
    if (/^'.*'$/.test(e) || /^-?\d+(\.\d+)?$/.test(e)) return unquote(e);
    if (/^[a-z_]+(\.[a-z_]+)?$/.test(e) && row) {
      const col = e.includes('.') ? e.split('.')[1] : e;
      return row[col];
    }
    const add = e.match(/^(\w+(?:\.\w+)?)\s*\+\s*(.+)$/);
    if (add) {
      const baseCol = add[1].includes('.') ? add[1].split('.')[1] : add[1];
      const left = row ? Number(row[baseCol] || 0) : 0;
      const rightRaw = add[2].trim();
      const right = /^\?\d+$/.test(rightRaw) ? Number(binds[Number(rightRaw.slice(1)) - 1] || 0) : Number(rightRaw);
      return left + (Number.isFinite(right) ? right : 0);
    }
    if (e.includes('||')) {
      return splitTop(e, '|').length
        ? e
            .split('||')
            .map((p) => {
              const v = resolve(p, binds, row);
              return v == null ? '' : String(v);
            })
            .join('')
        : e;
    }
    return unquote(e);
  }

  function evalCase(expr, binds, row) {
    // CASE WHEN <c> THEN <a> ELSE <b> END   |   فقط شرط‌های ساده پشتیبانی می‌شوند
    const m = expr.match(/^CASE\s+WHEN\s+(.+?)\s+THEN\s+([\s\S]+?)\s+ELSE\s+([\s\S]+?)\s+END$/i);
    if (!m) return resolve(expr, binds, row);
    if (evalCond(m[1], binds, row)) return resolve(m[2], binds, row);
    return resolve(m[3], binds, row);
  }

  function evalCond(cond, binds, row) {
    const c = String(cond).trim();
    if (/^1=1$/.test(c)) return true;
    // AND
    if (/\s+AND\s+/i.test(c) && !/^\(/.test(c)) {
      return splitTopOn(c, /\s+AND\s+/i).every((part) => evalCond(part, binds, row));
    }
    if (/\s+OR\s+/i.test(c)) return splitTopOn(c, /\s+OR\s+/i).some((part) => evalCond(part, binds, row));

    let m = c.match(/^instr\(\s*([a-z_.]+)\s*,\s*(.+?)\s*\)\s*(>=|>|<=|<|=)\s*(\S+)$/i);
    if (m) {
      const hay = String(resolve(m[1], binds, row) ?? '');
      const needle = resolve(m[2], binds, row);
      const want = Number(resolve(m[4], binds, row));
      const found = hay.indexOf(String(needle ?? ''));
      const v = found > 0 ? found : found === 0 ? 0 : -1;
      return cmp(v, m[3], want > 0 ? 1 : 0);
    }
    // مقایسهٔ عبارت‌های تو‌در‌تو (COALESCE/NULLIF/LENGTH) — با اسکن عمق پرانتز.
    // قبلاً این شرط‌ها «همیشه true» برگردانده می‌شدند و آزمونِ retention را بی‌معنا می‌کردند.
    {
      const scanned = scanCompare(c);
      if (scanned) {
        const left = resolve(scanned[0], binds, row);
        const right = resolve(scanned[2], binds, row);
        return cmp(left, scanned[1], right);
      }
    }

    // ستون IN / NOT IN (SELECT col FROM other) — فهرست از جدول دیگر ساخته می‌شود.
    // بدون این، «DELETE FROM labels WHERE doc_id NOT IN (SELECT id FROM docs)»
    // همهٔ برچسب‌ها را می‌برد و آزمونِ ماندگاری داده را بی‌معنا می‌کرد.
    m = c.match(/^([a-z_.]+)\s+(NOT\s+)?IN\s*\(\s*SELECT\s+([a-z_.]+)\s+FROM\s+(\w+)\s*\)$/i);
    if (m) {
      const col = m[1].includes('.') ? m[1].split('.')[1] : m[1];
      const val = row[col];
      if (val === undefined || val === null) return false; // مثل SQLite: NULL در IN نتیجه‌اش NULL است
      const oc = m[3].includes('.') ? m[3].split('.')[1] : m[3];
      const list = new Set(tbl(m[4]).rows.map((r) => String(r[oc] ?? '')));
      const has = list.has(String(val));
      return m[2] ? !has : has;
    }

    m = c.match(/^([a-z_.]+)\s+IN\s*\(([^)]*)\)$/i);
    if (m) {
      const val = String(resolve(m[1], binds, row) ?? '');
      const list = splitTop(m[2]).map((x) => String(resolve(x, binds, row) ?? ''));
      return list.includes(val);
    }
    m = c.match(/^([a-z_.]+)\s+(NOT\s+IN)\s*\(([^)]*)\)$/i);
    if (m) {
      const val = String(resolve(m[1], binds, row) ?? '');
      const list = splitTop(m[3]).map((x) => String(resolve(x, binds, row) ?? ''));
      return !list.includes(val);
    }
    m = c.match(/^([a-z_.]+)\s+(LIKE|NOT LIKE)\s+(.+)$/i);
    if (m) {
      const val = String(resolve(m[1], binds, row) ?? '');
      const pat = String(resolve(m[3], binds, row) ?? '').replace(/%/g, '.*');
      const ok = new RegExp(`^${pat}$`, 'i').test(val);
      return /not/i.test(m[2]) ? !ok : ok;
    }
    m = c.match(/^(\?\d+|[a-z_.]+)\s*(>=|<=|!=|=|>|<)\s*(.+)$/);
    if (m) {
      const left = resolve(m[1], binds, row);
      const right = resolve(m[3], binds, row);
      return cmp(left, m[2], right);
    }
    return true; // شرط ناشناخته = بی‌خطر ردیف را نگه دار
  }

  function scanCompare(str) {
    let depth = 0;
    let quote = false;
    for (let i = 0; i < str.length; i++) {
      const ch = str[i];
      if (ch === "'") quote = !quote;
      if (quote) continue;
      if (ch === '(') depth++;
      else if (ch === ')') depth--;
      else if (depth === 0) {
        const rest = str.slice(i);
        const m = rest.match(/^(<=|>=|!=|=|<|>)/);
        if (m) {
          const left = str.slice(0, i).trim();
          const right = str.slice(i + m[1].length).trim();
          if (left && right && !/\b(IS)\b/i.test(m[1])) return [left, m[1], right];
        }
      }
    }
    return null;
  }

  function splitTopOn(str, re) {
    const parts = str.split(re);
    return parts.length > 1 ? parts : [str];
  }

  function cmp(a, op, b) {
    if (op === '=') return String(a ?? '') === String(b ?? '');
    if (op === '!=') return String(a ?? '') !== String(b ?? '');
    if (a === null || a === undefined || b === null || b === undefined) return false;
    if (op === '<' ) return Number(a) < Number(b);
    if (op === '<=') return Number(a) <= Number(b);
    if (op === '>' ) return Number(a) > Number(b);
    if (op === '>=') return Number(a) >= Number(b);
    return true;
  }

  function selectCols(cols, row) {
    if (cols.trim() === '*') return { ...row };
    const out = {};
    for (const raw of splitTop(cols)) {
      const m = raw.match(/^([a-z_.]+?)(?:\s+AS\s+([a-z_]+))?$/i);
      if (!m) continue;
      const col = m[1].includes('.') ? m[1].split('.')[1] : m[1];
      out[m[2] || col] = row[col];
    }
    return out;
  }

  function run(rawSql, binds) {
    const sql = rawSql.replace(/\s+/g, ' ').trim().replace(/;+$/, '');
    log.push(sql.slice(0, 110));

    if (/^PRAGMA/i.test(sql)) {
      if (/page_count/i.test(sql)) return [{ page_count: 30 }];
      return [{ page_size: 4096 }];
    }

    // پرانتز داخل مقدارِ متنی (مثل «فولاد ضد زنگ (استیل)») باگِ قدیمیِ این ماک بود:
    // [^)]+ سرِ اولین پرانتز می‌شکست و مقدارِ ناقص می‌نشست. حالا تا آخرین ) که بعدش
    // ON CONFLICT/RETURNING/پایانِ جمله باشد می‌رویم و dُم را جدا می‌گیریم.
    let m = sql.match(/^INSERT INTO (\w+) \(([^)]+)\) VALUES \((.*)\)(?=\s*(?:ON CONFLICT|RETURNING|$))/is);
    if (m) {
      m = [m[0], m[1], m[2], m[3], sql.slice(m[0].length)];
      const t = tbl(m[1]);
      const cols = splitTop(m[2]);
      const vals = splitTop(m[3]);
      const tail = m[4] || '';
      const conflict = tail.match(/ON CONFLICT\(([^)]+)\)/i);
      const row = {};
      cols.forEach((c, i) => {
        row[c] = resolve(vals[i], binds, undefined);
      });
      const pk = conflict ? conflict[1].trim() : t.pk;
      const existing = t.byPk(row[pk], pk);
      if (existing) {
        if (/DO NOTHING/i.test(tail)) return [{ changes: 0 }];
        const sets = tail.replace(/^[\s\S]*?DO UPDATE SET\s*/i, '').replace(/\s+WHERE[\s\S]*$/i, '');
        for (const assign of splitTop(sets)) {
          const [col, ...rest] = assign.split(/\s*=\s*/);
          const expr = rest.join('=');
          if (/^excluded\./.test(expr.trim())) {
            const src = expr.trim().slice('excluded.'.length);
            existing[col.trim()] = row[src] ?? existing[col.trim()];
          } else {
            // ارجاع جدولی (counters.value) باید به ردیفِ *موجود* اشاره کند، نه به
            // کاندیدای INSERT؛ با ترتیب معکوس، «SET value = counters.value + ?2»
            // روی مقدار کاندیدا حساب می‌کرد و شمارنده‌ها بی‌صدا جا می‌زدند.
            existing[col.trim()] = evalCase(expr, binds, { ...row, ...existing });
          }
        }
        return [{ changes: 1 }];
      }
      // هر جدولی که کلید اصلی‌اش AUTOINCREMENT است (docs/chunks/search_tasks/export_batches)
      // باید خودش id بگیرد؛ قبلاً فقط سه‌تای خاص پوشش داده می‌شد و id داک‌ها گم می‌شد.
      if (t.pk === 'id' && row.id === undefined) row.id = t.seq++;
      if (t.name === 'docs' && row.first_seen_at === undefined) row.first_seen_at = row.fetched_at;
      t.rows.push(row);
      return [{ changes: 1, lastRowId: row.id }];
    }

    m = sql.match(/^UPDATE (\w+) SET ([\s\S]+?) WHERE ([\s\S]+)$/i);
    if (m) {
      const t = tbl(m[1]);
      let n = 0;
      for (const row of t.rows) {
        if (!evalCond(m[3], binds, row)) continue;
        for (const assign of splitTop(m[2])) {
          const idx = assign.indexOf('=');
          const col = assign.slice(0, idx).trim();
          const expr = assign.slice(idx + 1).trim();
          row[col] = /^CASE/i.test(expr) ? evalCase(expr, binds, row) : resolve(expr, binds, row);
        }
        n++;
      }
      return [{ changes: n }];
    }

    m = sql.match(/^UPDATE (\w+) SET ([\s\S]+?)(?: WHERE ([\s\S]+))?$/i);
    if (m) {
      const t = tbl(m[1]);
      let n = 0;
      for (const row of t.rows) {
        if (m[3] && !evalCond(m[3], binds, row)) continue;
        for (const assign of splitTop(m[2])) {
          const idx = assign.indexOf('=');
          row[assign.slice(0, idx).trim()] = resolve(assign.slice(idx + 1).trim(), binds, row);
        }
        n++;
      }
      return [{ changes: n }];
    }

    m = sql.match(/^DELETE FROM (\w+)(?: WHERE ([\s\S]+))?$/i);
    if (m) {
      const t = tbl(m[1]);
      const before = t.rows.length;
      t.rows = t.rows.filter((row) => (m[2] ? !evalCond(m[2], binds, row) : false));
      return [{ changes: before - t.rows.length }];
    }

    m = sql.match(/^SELECT COUNT\(\*\) AS (\w+) FROM (\w+)(?: WHERE ([\s\S]+))?$/i);
    if (m) {
      const t = tbl(m[2]);
      const rows = m[3] ? t.rows.filter((r) => evalCond(m[3], binds, r)) : t.rows;
      return [{ [m[1]]: rows.length }];
    }

    m = sql.match(/^SELECT ([\s\S]+?) FROM (\w+)(?: WHERE ([\s\S]+?))?(?: GROUP BY (\w+))?(?: ORDER BY ([\s\S]+?))?(?: LIMIT (\?\d*|\d+))?$/i);
    if (m) {
      const cols = m[1];
      const t = tbl(m[2]);
      let rows = m[3] ? t.rows.filter((r) => evalCond(m[3], binds, r)) : [...t.rows];

      if (/COALESCE\(SELECT/i.test(cols)) {
        let bytes = 0;
        for (const r of t.rows) bytes += String(r.text || '').length;
        return [{ b: bytes }];
      }

      if (m[4]) {
        const g = m[4];
        const map = new Map();
        for (const r of rows) {
          const k = String(r[g]);
          map.set(k, (map.get(k) || 0) + 1);
        }
        return [...map.entries()].map(([k, c]) => ({ [g]: k === 'null' ? null : isNaN(Number(k)) ? k : Number(k), c }));
      }

      if (/SUM\(LENGTH/.test(cols)) {
        let b = 0;
        for (const r of rows) b += String(r.text || '').length;
        return [{ b }];
      }

      if (m[5]) {
        for (const term of splitTop(m[5]).reverse()) {
          const [col, dir] = term.split(/\s+/);
          rows.sort((a, b) => {
            const av = a[col];
            const bv = b[col];
            const r = typeof av === 'number' && typeof bv === 'number' ? av - bv : String(av).localeCompare(String(bv));
            return /DESC/i.test(dir || '') ? -r : r;
          });
        }
      }
      let limit = Infinity;
      if (m[6] !== undefined) {
        if (/^\?\d+$/.test(m[6])) limit = Number(binds[Number(m[6].slice(1)) - 1]);
        else if (m[6] === '?') limit = Number(binds[binds.length - 1]);
        else limit = Number(m[6]);
      }
      rows = rows.slice(0, Number.isFinite(limit) ? limit : Infinity);
      if (/^1 AS ok$/i.test(cols.trim())) return rows.length ? [{ ok: 1 }] : [];
      return rows.map((r) => selectCols(cols, r));
    }

    return [];
  }

  return {
    prepare: (sql) => ({
      bind: (...args) => {
        const bound = args;
        return {
          async first() {
            const r = run(sql, bound);
            return r[0] ?? null;
          },
          async all() {
            return { results: run(sql, bound), success: true, meta: { changes: 0 } };
          },
          async run() {
            const r = run(sql, bound);
            return { success: true, meta: { changes: r[0]?.changes ?? 0, lastRowId: r[0]?.lastRowId ?? null }, results: r };
          },
        };
      },
      first: async () => (run(sql, [])[0] ?? null),
      all: async () => ({ results: run(sql, []), success: true }),
      run: async () => ({ success: true, meta: { changes: run(sql, [])[0]?.changes ?? 0 } }),
      batch: async () => ({ results: run(sql, []) }),
    }),
    async batch(list) {
      const out = [];
      for (const item of list) {
        const r = item && typeof item.run === 'function' ? await item.run() : await item;
        out.push({ success: true, meta: r?.meta ?? { changes: 1 }, results: r?.results ?? [] });
      }
      return out;
    },
    __tables: tables,
    __log: log,
  };
}

export function makeEnv(overrides = {}) {
  const DB = createMockD1();
  return {
    DB,
    DEFAULT_REFRESH_HOURS: '24',
    DEFAULT_UPLOAD_HOURS: '24',
    DEFAULT_HARVEST_HOURS: '24',
    MAX_SUBREQUESTS_PER_TICK: '26',
    MAX_DOC_CHARS: '4000',
    CHUNK_TARGET_CHARS: '900',
    CHUNK_OVERLAP_CHARS: '140',
    CHUNK_MIN_CHARS: '200',
    MAX_CHUNKS_PER_DOC: '20',
    DEDUP_WINDOW: '600',
    DEDUP_MIN_SIMILARITY: '0.72',
    SEARCH_QUERIES_PER_TICK: '2',
    VERIFIES_PER_TICK: '4',
    HARVEST_PER_TICK: '2',
    RAG_DOCS_PER_TICK: '3',
    EXPORT_ROWS_PER_BATCH: '500',
    MAX_PENDING_DOCS: '4000',
    FETCH_TIMEOUT_MS: '1500',
    ...overrides,
    __DB: DB,
  };
}

export function dump(env, name) {
  return [...env.DB.__tables.get(name).rows];
}

/** پاسخ‌دهندهٔ جعلی شبکه: نگاشت پیشوند-آدرس → بدنه. */
export function fakeFetch(routes, { statusFor = () => 200 } = {}) {
  const calls = [];
  const fn = async (url, opts = {}) => {
    calls.push(url);
    for (const [match, body] of Object.entries(routes)) {
      if (url.includes(match)) {
        const text = typeof body === 'function' ? body(url) : body;
        return {
          ok: statusFor(url) < 400,
          status: statusFor(url),
          url,
          async text() {
            return text;
          },
        };
      }
    }
    return { ok: false, status: 404, url, async text() { return 'not found'; } };
  };
  fn.calls = calls;
  return fn;
}
