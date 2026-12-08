-- Daily cap on rows written by the telemetry Worker (see WRITE_BUDGET_PER_DAY).
-- D1's free limits are per account, so this keeps forged traffic from starving
-- other databases on the same account.
CREATE TABLE IF NOT EXISTS ingest_budget (
  day TEXT PRIMARY KEY,                  -- YYYY-MM-DD (UTC)
  writes INTEGER NOT NULL
) WITHOUT ROWID;
