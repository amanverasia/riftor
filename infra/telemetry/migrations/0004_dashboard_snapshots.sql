-- Precomputed private JSON, with one row for the current dashboard format.
CREATE TABLE IF NOT EXISTS dashboard_snapshots (
  schema_version INTEGER PRIMARY KEY,
  generated_at INTEGER NOT NULL,
  snapshot TEXT NOT NULL
) WITHOUT ROWID;
