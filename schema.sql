-- QScanner-RAG — لایهٔ داده روی Cloudflare D1 (پلن رایگان)
--
-- معماری پنج‌لایه (مطابق §۸ گزارش HF/RAG):
--   targets  : هدف‌های اسکن (قابل ویرایش از پنل) — «برای چه چیزی بگردم»
--   sources  : ثبت منابع دائمی — کجاها این کالاها خریدوفروش می‌شوند (هرگز با آپلود پاک نمی‌شود)
--   docs     : لایهٔ ۱ و ۲ — برداشت خام + پاک‌سازی‌شده و طبقه‌بندی‌شده
--   chunks   : لایهٔ ۳ — آماده RAG / برداری (چانک جمله‌محور ۴۵۰توکنی)
--   labels   : برچسب تأییدشدهٔ انسانی برای لایهٔ ۴ (دیتاست آموزش)
--   counters : ارقام تجمعی عمر پروژه — بعد از آپلود موفق پاک **نمی‌شوند**

CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

-- شمارنده‌های تجمعی: هیچ مسیری جز /api/counters/reset این‌ها را پاک نمی‌کند
CREATE TABLE IF NOT EXISTS counters (
  name TEXT PRIMARY KEY,
  value INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS targets (
  key TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  keywords TEXT NOT NULL DEFAULT '[]',
  synonyms TEXT NOT NULL DEFAULT '[]',
  negatives TEXT NOT NULL DEFAULT '[]',
  parts TEXT NOT NULL DEFAULT '[0,1,2]',
  category TEXT NOT NULL DEFAULT 'industrial',
  per_cycle INTEGER NOT NULL DEFAULT 2,
  priority INTEGER NOT NULL DEFAULT 0,
  harvest_interval_hours INTEGER NOT NULL DEFAULT 24,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS sources (
  key TEXT PRIMARY KEY,
  url TEXT NOT NULL,
  kind TEXT NOT NULL,
  part INTEGER NOT NULL,
  host TEXT NOT NULL DEFAULT '',
  handle TEXT NOT NULL DEFAULT '',
  name TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL DEFAULT '',
  site_name TEXT NOT NULL DEFAULT '',
  contact TEXT NOT NULL DEFAULT '',
  city TEXT NOT NULL DEFAULT 'نامشخص',
  has_table INTEGER NOT NULL DEFAULT 0,
  readable INTEGER NOT NULL DEFAULT 0,
  state TEXT NOT NULL DEFAULT 'new',
  verify_tries INTEGER NOT NULL DEFAULT 0,
  depth INTEGER NOT NULL DEFAULT 0,
  is_inner INTEGER NOT NULL DEFAULT 0,
  hinted INTEGER NOT NULL DEFAULT 0,
  origin TEXT NOT NULL DEFAULT 'search',
  matched_target TEXT NOT NULL DEFAULT '',
  discovered_from TEXT NOT NULL DEFAULT '',
  provider TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  next_retry_at INTEGER NOT NULL DEFAULT 0,
  next_harvest_at INTEGER NOT NULL DEFAULT 0,
  harvest_interval_ms INTEGER NOT NULL DEFAULT 86400000,
  harvest_tries INTEGER NOT NULL DEFAULT 0,
  harvest_failures INTEGER NOT NULL DEFAULT 0,
  last_harvest_at INTEGER NOT NULL DEFAULT 0,
  docs_total INTEGER NOT NULL DEFAULT 0,
  docs_ready INTEGER NOT NULL DEFAULT 0,
  discovered_at INTEGER NOT NULL,
  verified_at INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sources_state_retry ON sources(state, next_retry_at, depth, discovered_at);
CREATE INDEX IF NOT EXISTS idx_sources_harvest ON sources(state, next_harvest_at, last_harvest_at);
CREATE INDEX IF NOT EXISTS idx_sources_part_state ON sources(part, state, verified_at DESC);
CREATE INDEX IF NOT EXISTS idx_sources_host ON sources(host);
CREATE INDEX IF NOT EXISTS idx_sources_target ON sources(matched_target);

CREATE TABLE IF NOT EXISTS search_tasks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL,
  part INTEGER NOT NULL,
  target_key TEXT NOT NULL DEFAULT '',
  query TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  tries INTEGER NOT NULL DEFAULT 0,
  cycle_id INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  UNIQUE(kind, query)
);

CREATE INDEX IF NOT EXISTS idx_tasks_status ON search_tasks(status, id);

-- لایهٔ ۱/۲: برداشت خام + متن پاک‌سازی و طبقه‌بندی‌شده
CREATE TABLE IF NOT EXISTS docs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  doc_key TEXT NOT NULL UNIQUE,
  source_key TEXT NOT NULL,
  url TEXT NOT NULL,
  host TEXT NOT NULL DEFAULT '',
  target TEXT NOT NULL DEFAULT '',
  category TEXT NOT NULL DEFAULT 'other',
  subcategory TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL DEFAULT '',
  lang TEXT NOT NULL DEFAULT 'fa',
  text TEXT NOT NULL DEFAULT '',
  raw_head TEXT NOT NULL DEFAULT '',
  raw_len INTEGER NOT NULL DEFAULT 0,
  text_len INTEGER NOT NULL DEFAULT 0,
  content_hash TEXT NOT NULL DEFAULT '',
  sig TEXT NOT NULL DEFAULT '',
  dup_of INTEGER,
  quality REAL NOT NULL DEFAULT 0,
  signals TEXT NOT NULL DEFAULT '{}',
  published_hint TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending',
  reject_reason TEXT NOT NULL DEFAULT '',
  batch_id INTEGER NOT NULL DEFAULT 0,
  chunk_count INTEGER NOT NULL DEFAULT 0,
  fetched_at INTEGER NOT NULL,
  first_seen_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_docs_status ON docs(status, batch_id, id);
CREATE INDEX IF NOT EXISTS idx_docs_hash ON docs(content_hash);
CREATE INDEX IF NOT EXISTS idx_docs_source ON docs(source_key, fetched_at);
CREATE INDEX IF NOT EXISTS idx_docs_target_cat ON docs(target, category, status);
CREATE INDEX IF NOT EXISTS idx_docs_batch ON docs(batch_id);

-- لایهٔ ۳: چانک‌های Qwen-ready (ساختار برداری-آماده؛ امبدینگ در لایهٔ export افزوده می‌شود)
CREATE TABLE IF NOT EXISTS chunks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  chunk_key TEXT NOT NULL UNIQUE,
  doc_id INTEGER NOT NULL,
  source_key TEXT NOT NULL,
  url TEXT NOT NULL DEFAULT '',
  target TEXT NOT NULL DEFAULT '',
  category TEXT NOT NULL DEFAULT 'other',
  subcategory TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL DEFAULT '',
  idx INTEGER NOT NULL,
  n_chunks INTEGER NOT NULL,
  text TEXT NOT NULL,
  chars INTEGER NOT NULL,
  est_tokens INTEGER NOT NULL DEFAULT 0,
  overlap_chars INTEGER NOT NULL DEFAULT 0,
  offset INTEGER NOT NULL DEFAULT 0,
  lang TEXT NOT NULL DEFAULT 'fa',
  quality REAL NOT NULL DEFAULT 0,
  meta TEXT NOT NULL DEFAULT '{}',
  batch_id INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_chunks_doc ON chunks(doc_id, idx);
CREATE INDEX IF NOT EXISTS idx_chunks_batch ON chunks(batch_id);
CREATE INDEX IF NOT EXISTS idx_chunks_cat ON chunks(category, target, batch_id);

-- برچسب تأییدشده (لایهٔ ۴): بدون این، نمونهٔ train فقط پیش‌نویس خودکار است
CREATE TABLE IF NOT EXISTS labels (
  doc_id INTEGER PRIMARY KEY,
  target TEXT NOT NULL DEFAULT '',
  category TEXT NOT NULL,
  subcategory TEXT NOT NULL DEFAULT '',
  verdict TEXT NOT NULL DEFAULT 'keep',
  answer TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  reviewer TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS export_batches (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  status TEXT NOT NULL DEFAULT 'open',
  records INTEGER NOT NULL DEFAULT 0,
  docs_rows INTEGER NOT NULL DEFAULT 0,
  chunks_rows INTEGER NOT NULL DEFAULT 0,
  bytes INTEGER NOT NULL DEFAULT 0,
  sha256 TEXT NOT NULL DEFAULT '',
  layers TEXT NOT NULL DEFAULT 'clean,rag,train',
  note TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  packed_at INTEGER NOT NULL DEFAULT 0,
  uploaded_at INTEGER NOT NULL DEFAULT 0,
  acked_at INTEGER NOT NULL DEFAULT 0,
  purged_rows INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_batches_status ON export_batches(status, id);
