-- Riftor telemetry ingest schema (issue #59, PR C).
-- No column stores an IP address, user agent, or anything outside the
-- contract in packages/contracts/src/telemetry.ts.
--
-- Free-tier budget: D1 counts index entries as rows written, so every table is
-- WITHOUT ROWID with no secondary index. A heartbeat then costs ~1 row written
-- (the installs_live upsert); the install_days row is written once per day.

-- Latest heartbeat per install. Powers the "live now" count.
CREATE TABLE IF NOT EXISTS installs_live (
  install_id TEXT PRIMARY KEY,
  last_seen INTEGER NOT NULL,            -- unix ms
  version TEXT NOT NULL,
  os TEXT NOT NULL,
  arch TEXT NOT NULL,
  install_method TEXT NOT NULL,
  sessions_running TEXT NOT NULL,
  nodes_online TEXT NOT NULL
) WITHOUT ROWID;

-- One row per install per UTC day it sent a heartbeat. Powers DAU / WAU / MAU and
-- version / platform mix.
CREATE TABLE IF NOT EXISTS install_days (
  day TEXT NOT NULL,                     -- YYYY-MM-DD (UTC)
  install_id TEXT NOT NULL,
  version TEXT NOT NULL,
  os TEXT NOT NULL,
  arch TEXT NOT NULL,
  install_method TEXT NOT NULL,
  PRIMARY KEY (day, install_id)
) WITHOUT ROWID;

-- Which (install, day) rollups were already counted, so a client retry after a
-- lost response can never double-count.
CREATE TABLE IF NOT EXISTS rollup_receipts (
  install_id TEXT NOT NULL,
  day TEXT NOT NULL,
  received_at INTEGER NOT NULL,
  PRIMARY KEY (install_id, day)
) WITHOUT ROWID;

-- Per day, runtime and model totals summed across installs.
CREATE TABLE IF NOT EXISTS model_daily (
  day TEXT NOT NULL,
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  installs INTEGER NOT NULL DEFAULT 0,
  sessions_started INTEGER NOT NULL DEFAULT 0,
  sessions_settled INTEGER NOT NULL DEFAULT 0,
  cost_cents INTEGER NOT NULL DEFAULT 0,
  findings_created INTEGER NOT NULL DEFAULT 0,
  reviews_approved INTEGER NOT NULL DEFAULT 0,
  reviews_rejected INTEGER NOT NULL DEFAULT 0,
  reviews_need_more_evidence INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, provider, model)
) WITHOUT ROWID;

-- Per day report generations by format, summed across installs.
CREATE TABLE IF NOT EXISTS reports_daily (
  day TEXT NOT NULL,
  format TEXT NOT NULL,
  redacted INTEGER NOT NULL DEFAULT 0,
  unredacted INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, format)
) WITHOUT ROWID;
