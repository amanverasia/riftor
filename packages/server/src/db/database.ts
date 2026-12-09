import { Database } from "bun:sqlite";

export function openDatabase(dbPath: string): Database {
  const db = new Database(dbPath, { create: true });
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA foreign_keys = ON;");
  migrateSchema(db);
  return db;
}

export function migrateSchema(db: Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS engagements (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      slug TEXT NOT NULL UNIQUE,
      workdir TEXT NOT NULL,
      scope_json TEXT NOT NULL,
      noise_profile TEXT NOT NULL DEFAULT 'balanced',
      budget_usd REAL,
      status TEXT NOT NULL DEFAULT 'active',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS machines (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      kind TEXT NOT NULL,
      ssh_target TEXT,
      ssh_port INTEGER,
      ssh_identity_file TEXT,
      remote_workdir TEXT,
      daemon_url TEXT,
      status TEXT NOT NULL DEFAULT 'unknown',
      capabilities_json TEXT NOT NULL,
      last_probed_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS assets (
      id TEXT PRIMARY KEY,
      engagement_id TEXT NOT NULL REFERENCES engagements(id) ON DELETE CASCADE,
      kind TEXT NOT NULL,
      value TEXT NOT NULL,
      normalized_value TEXT NOT NULL,
      parent_asset_id TEXT,
      coverage_status TEXT NOT NULL DEFAULT 'untested',
      tags_json TEXT NOT NULL DEFAULT '[]',
      metadata_json TEXT NOT NULL DEFAULT '{}',
      discovered_by_session_id TEXT,
      machine_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(engagement_id, kind, normalized_value)
    );

    CREATE TABLE IF NOT EXISTS exploration_nodes (
      id TEXT PRIMARY KEY,
      engagement_id TEXT NOT NULL REFERENCES engagements(id) ON DELETE CASCADE,
      kind TEXT NOT NULL,
      title TEXT NOT NULL,
      detail TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'open',
      parent_id TEXT,
      assigned_session_id TEXT,
      anchor_asset_ids_json TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS findings (
      id TEXT PRIMARY KEY,
      engagement_id TEXT NOT NULL REFERENCES engagements(id) ON DELETE CASCADE,
      number INTEGER NOT NULL,
      title TEXT NOT NULL,
      severity TEXT NOT NULL,
      confidence TEXT NOT NULL DEFAULT 'medium',
      status TEXT NOT NULL DEFAULT 'open',
      description TEXT NOT NULL DEFAULT '',
      endpoint TEXT,
      steps_json TEXT NOT NULL DEFAULT '[]',
      impact TEXT NOT NULL DEFAULT '',
      remediation TEXT,
      cvss TEXT,
      cwe TEXT,
      references_json TEXT NOT NULL DEFAULT '[]',
      tags_json TEXT NOT NULL DEFAULT '[]',
      asset_ids_json TEXT NOT NULL DEFAULT '[]',
      evidence_ids_json TEXT NOT NULL DEFAULT '[]',
      created_by_session_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS evidence (
      id TEXT PRIMARY KEY,
      engagement_id TEXT NOT NULL REFERENCES engagements(id) ON DELETE CASCADE,
      finding_id TEXT,
      asset_id TEXT,
      kind TEXT NOT NULL,
      title TEXT NOT NULL,
      filename TEXT,
      file_path TEXT,
      caido_request_id TEXT,
      raw_request TEXT,
      raw_response TEXT,
      curl_command TEXT,
      sha256 TEXT NOT NULL,
      prev_hash TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    -- Anchored tip of each engagement's evidence hash chain (issue #70). Kept
    -- outside the evidence table so deleting/truncating the newest receipts
    -- still leaves the expected tip hash and row count behind for verification.
    CREATE TABLE IF NOT EXISTS evidence_chain_anchors (
      engagement_id TEXT PRIMARY KEY REFERENCES engagements(id) ON DELETE CASCADE,
      tip_hash TEXT NOT NULL,
      evidence_count INTEGER NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS methodology_items (
      id TEXT PRIMARY KEY,
      engagement_id TEXT NOT NULL REFERENCES engagements(id) ON DELETE CASCADE,
      category TEXT NOT NULL,
      name TEXT NOT NULL,
      checked INTEGER NOT NULL DEFAULT 0,
      notes TEXT,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS notes (
      id TEXT PRIMARY KEY,
      engagement_id TEXT NOT NULL REFERENCES engagements(id) ON DELETE CASCADE,
      text TEXT NOT NULL,
      author TEXT NOT NULL,
      author_session_id TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY,
      engagement_id TEXT NOT NULL REFERENCES engagements(id) ON DELETE CASCADE,
      machine_id TEXT NOT NULL,
      provider TEXT NOT NULL,
      role TEXT NOT NULL,
      title TEXT NOT NULL,
      model TEXT,
      thinking_level TEXT,
      workdir TEXT NOT NULL,
      session_dir TEXT,
      status TEXT NOT NULL,
      status_detail TEXT,
      parent_session_id TEXT,
      intent_node_id TEXT,
      cost_usd REAL NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS session_messages (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      seq INTEGER NOT NULL,
      role TEXT NOT NULL,
      kind TEXT NOT NULL,
      content TEXT NOT NULL,
      tool_name TEXT,
      tool_call_id TEXT,
      tool_input_json TEXT,
      is_error INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS approvals (
      id TEXT PRIMARY KEY,
      engagement_id TEXT NOT NULL REFERENCES engagements(id) ON DELETE CASCADE,
      session_id TEXT NOT NULL,
      machine_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      title TEXT NOT NULL,
      message TEXT NOT NULL,
      details_json TEXT NOT NULL DEFAULT '{}',
      options_json TEXT,
      rpc_request_id TEXT,
      status TEXT NOT NULL DEFAULT 'pending',
      decision_note TEXT,
      response_value_json TEXT,
      created_at TEXT NOT NULL,
      resolved_at TEXT,
      resolved_by TEXT
    );

    CREATE TABLE IF NOT EXISTS access_tokens (
      id TEXT PRIMARY KEY,
      label TEXT NOT NULL,
      role TEXT NOT NULL,
      engagement_id TEXT,
      token_hash TEXT NOT NULL UNIQUE,
      token_prefix TEXT NOT NULL,
      created_at TEXT NOT NULL,
      expires_at TEXT,
      last_used_at TEXT,
      revoked_at TEXT
    );

    CREATE TABLE IF NOT EXISTS node_tokens (
      id TEXT PRIMARY KEY,
      label TEXT NOT NULL,
      token_hash TEXT NOT NULL UNIQUE,
      token_prefix TEXT NOT NULL,
      machine_id TEXT,
      created_at TEXT NOT NULL,
      expires_at TEXT,
      last_used_at TEXT,
      revoked_at TEXT
    );

    CREATE TABLE IF NOT EXISTS orchestration_events (
      id TEXT PRIMARY KEY,
      engagement_id TEXT NOT NULL REFERENCES engagements(id) ON DELETE CASCADE,
      kind TEXT NOT NULL,
      from_session_id TEXT NOT NULL,
      to_session_id TEXT,
      label TEXT NOT NULL,
      detail TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS activity_events (
      id TEXT PRIMARY KEY,
      engagement_id TEXT NOT NULL REFERENCES engagements(id) ON DELETE CASCADE,
      type TEXT NOT NULL,
      actor TEXT NOT NULL,
      actor_kind TEXT NOT NULL DEFAULT 'system',
      session_id TEXT,
      machine_id TEXT,
      target_id TEXT,
      target_kind TEXT,
      summary TEXT NOT NULL,
      detail_json TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_activity_engagement_created
      ON activity_events (engagement_id, created_at DESC);

    -- Usage telemetry (issue #59): local per-day counters for facts not otherwise
    -- stored (report generations), and sender bookkeeping kept out of telemetry.json
    -- so the sender never rewrites an admin's opt-out.
    CREATE TABLE IF NOT EXISTS telemetry_counters (
      day TEXT NOT NULL,
      key TEXT NOT NULL,
      count INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (day, key)
    );
    CREATE TABLE IF NOT EXISTS telemetry_state (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS session_token_watermarks (
      session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
      input_tokens INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0,
      cache_read_tokens INTEGER NOT NULL DEFAULT 0,
      cache_write_tokens INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS telemetry_token_daily (
      day TEXT NOT NULL,
      session_id TEXT NOT NULL,
      provider TEXT NOT NULL,
      model TEXT NOT NULL,
      input_tokens INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0,
      cache_read_tokens INTEGER NOT NULL DEFAULT 0,
      cache_write_tokens INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (day, session_id, provider, model)
    );
  `);

  const noteCols = db.query("PRAGMA table_info(notes)").all() as Array<{ name: string }>;
  if (!noteCols.some((column) => column.name === "author_session_id")) {
    db.exec("ALTER TABLE notes ADD COLUMN author_session_id TEXT;");
  }

  const sessionCols = db.query("PRAGMA table_info(sessions)").all() as Array<{ name: string }>;
  const existingCols = new Set(sessionCols.map((c) => c.name));
  if (!existingCols.has("session_dir")) {
    db.exec("ALTER TABLE sessions ADD COLUMN session_dir TEXT;");
  }
  if (!existingCols.has("summary")) {
    db.exec("ALTER TABLE sessions ADD COLUMN summary TEXT;");
  }
  if (!existingCols.has("last_activity")) {
    db.exec("ALTER TABLE sessions ADD COLUMN last_activity TEXT;");
  }
  if (!existingCols.has("settled_at")) {
    db.exec("ALTER TABLE sessions ADD COLUMN settled_at TEXT;");
  }
  if (!existingCols.has("archived_at")) {
    db.exec("ALTER TABLE sessions ADD COLUMN archived_at TEXT;");
  }
  if (!existingCols.has("error_category")) {
    db.exec("ALTER TABLE sessions ADD COLUMN error_category TEXT;");
  }
  if (!existingCols.has("connection_warning")) {
    db.exec("ALTER TABLE sessions ADD COLUMN connection_warning TEXT;");
  }
  const findingCols = db.query("PRAGMA table_info(findings)").all() as Array<{ name: string }>;
  const findingMigrations: Array<[string, string]> = [
    ["review_state", "ALTER TABLE findings ADD COLUMN review_state TEXT NOT NULL DEFAULT 'needs_review'"],
    ["review_rationale", "ALTER TABLE findings ADD COLUMN review_rationale TEXT"],
    ["reviewed_by", "ALTER TABLE findings ADD COLUMN reviewed_by TEXT"],
    ["reviewed_at", "ALTER TABLE findings ADD COLUMN reviewed_at TEXT"],
  ];
  for (const [column, migration] of findingMigrations) {
    if (!findingCols.some((c) => c.name === column)) {
      db.exec(migration);
    }
  }

  const evidenceColumns = db.query("PRAGMA table_info(evidence)").all() as Array<{ name: string }>;
  const evidenceMigrations = {
    created_by_session_id: "TEXT",
    machine_id: "TEXT",
    source: "TEXT",
    hash_version: "INTEGER",
  };
  for (const [column, type] of Object.entries(evidenceMigrations)) {
    if (!evidenceColumns.some((existing) => existing.name === column)) {
      db.exec(`ALTER TABLE evidence ADD COLUMN ${column} ${type}`);
    }
  }

  const approvalCols = db.query("PRAGMA table_info(approvals)").all() as Array<{ name: string }>;
  if (!approvalCols.some((c) => c.name === "resolved_by")) {
    db.exec("ALTER TABLE approvals ADD COLUMN resolved_by TEXT;");
  }
}
