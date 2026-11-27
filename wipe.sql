-- بازنشانی کامل جداول داده — شمارنده‌های تجمعی و تنظیمات هم پاک می‌شوند
-- (برای پاک‌سازی فقط payload آپلودشده، از /api/export/purge استفاده کنید، نه این فایل)
DROP TABLE IF EXISTS chunks;
DROP TABLE IF EXISTS docs;
DROP TABLE IF EXISTS labels;
DROP TABLE IF EXISTS export_batches;
DROP TABLE IF EXISTS export_items;
DROP TABLE IF EXISTS search_tasks;
DROP TABLE IF EXISTS sources;
DROP TABLE IF EXISTS targets;
DROP TABLE IF EXISTS counters;
DROP TABLE IF EXISTS meta;
