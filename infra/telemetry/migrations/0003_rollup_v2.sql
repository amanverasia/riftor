-- Rollup v2: per-day token totals, usage-reporting session counts, and probe class runs (issue #59).
ALTER TABLE model_daily ADD COLUMN sessions_reporting_usage INTEGER NOT NULL DEFAULT 0;
ALTER TABLE model_daily ADD COLUMN tokens_input INTEGER NOT NULL DEFAULT 0;
ALTER TABLE model_daily ADD COLUMN tokens_output INTEGER NOT NULL DEFAULT 0;
ALTER TABLE model_daily ADD COLUMN tokens_cache_read INTEGER NOT NULL DEFAULT 0;
ALTER TABLE model_daily ADD COLUMN tokens_cache_write INTEGER NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS probes_daily (
  day TEXT NOT NULL,
  probe_class TEXT NOT NULL,
  runs INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, probe_class)
) WITHOUT ROWID;
